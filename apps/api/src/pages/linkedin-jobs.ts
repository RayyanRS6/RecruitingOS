import { Hono } from "hono";
import { and, eq, sql } from "drizzle-orm";
import { RolePacket as RolePacketSchema, RolePosts, applyLinkFor, formatPayRange, trialPaused, type RolePacket } from "@ros/contracts";
import { applyByLabel, benefitsDescriptionFor, companyIsLive, jobNoticesFor, payShown } from "@ros/core";
import { companies, rolePackets, roles, withPlatform } from "@ros/db";
import type { Container } from "../container";
import type { Vars } from "../middleware/session";
import { linkedinTakesDescription } from "../services/share";
import { jobUrls } from "../services/job-urls";
import { descriptionBlocks } from "./description";

/**
 * Our LinkedIn job list (`/linkedin-jobs.xml`), in the shape LinkedIn reads from its job-list partners ("Basic Jobs",
 * LinkedIn's XML feed development guide). It holds every job a person approved on its Share tab that takes applications
 * now, of a company that is live: LinkedIn shows each under the company's own name, and its Apply button opens our job
 * page (`?src=linkedin`), where the candidate answers the company's questions. A job that is paused, stops taking
 * applications or closes leaves the list, and LinkedIn takes it down at its next read. Every value comes from the job
 * page's own record and the company's settings; no AI writes anything here. The list is public, as the job pages it
 * points to are, and is rebuilt at most once every five minutes per process.
 */
export const linkedinJobsPages = new Hono<Vars>();

export const LINKEDIN_JOBS_CACHE_MS = 5 * 60_000;

type Cached = { at: number; body: string };
const caches = new WeakMap<Container, Cached>();

/** Forgets this container's cached list (tests). */
export function resetLinkedInJobsCache(container: Container): void {
  caches.delete(container);
}

/** One approved job, as the list is written from it. */
export type ListedJob = {
  roleId: string;
  openedAt: string | null;
  createdAt: string;
  applicationsCloseOn: string | null;
  packet: RolePacket;
  company: Pick<typeof companies.$inferSelect, "name" | "slug" | "locations" | "settings">;
};

/**
 * Open jobs that take applications and that a person approved for LinkedIn, of companies that are live and whose trial
 * has not ended: the same gate the sitemap asks, plus the approval. Platform read: the list spans every company.
 */
async function listedJobs(container: Container): Promise<ListedJob[]> {
  const rows = await withPlatform(container.db, (tx) =>
    tx
      .select({ id: roles.id, openedAt: roles.openedAt, createdAt: roles.createdAt, applicationsCloseOn: roles.applicationsCloseOn, posts: roles.posts, packet: rolePackets.packet, name: companies.name, slug: companies.slug, locations: companies.locations, settings: companies.settings, planKey: companies.planKey })
      .from(roles)
      .innerJoin(companies, eq(companies.id, roles.companyId))
      .innerJoin(rolePackets, and(eq(rolePackets.roleId, roles.id), eq(rolePackets.version, roles.currentPacketVersion)))
      .where(and(eq(roles.status, "open"), eq(roles.acceptingApplications, true), companyIsLive, sql`jsonb_typeof(${roles.posts} -> 'linkedinJob') = 'object'`))
      .orderBy(roles.openedAt),
  );
  const now = container.engine.clock();
  const jobs: ListedJob[] = [];
  for (const r of rows) {
    if (!RolePosts.safeParse(r.posts).data?.linkedinJob || trialPaused({ planKey: r.planKey, settings: r.settings }, now)) continue;
    const packet = RolePacketSchema.safeParse(r.packet);
    if (!packet.success || !linkedinTakesDescription(packet.data)) continue;
    jobs.push({ roleId: r.id, openedAt: r.openedAt, createdAt: r.createdAt, applicationsCloseOn: r.applicationsCloseOn, packet: packet.data, company: { name: r.name, slug: r.slug, locations: r.locations, settings: r.settings } });
  }
  return jobs;
}

/**
 * A value inside CDATA, as LinkedIn's guide writes every value. LinkedIn reads the description's HTML and takes no
 * escaped entities, so angle brackets in the words themselves are left out; characters XML cannot carry are dropped,
 * and a "]]>" in the words is split so it cannot end the section.
 */
const words = (s: string) => s.replace(/[<>]/g, "").replace(/[^\t\n\r -퟿-�]/g, "");
const cdata = (s: string) => `<![CDATA[${s.replace(/[^\t\n\r -퟿-�]/g, "").replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
const tag = (name: string, value: string, indent = "    ") => `${indent}<${name}>${cdata(value)}</${name}>`;

/** LinkedIn's dates: MM/DD/YYYY. */
const usDate = (value: string) => {
  const [y, m, d] = value.slice(0, 10).split("-");
  return `${m}/${d}/${y}`;
};

/** LinkedIn's job types; a kind of job it has no word for (temporary, per diem) is left out rather than misnamed. */
const LINKEDIN_JOB_TYPE: Record<string, string> = { full_time: "FULL_TIME", part_time: "PART_TIME", contract: "CONTRACT", internship: "INTERNSHIP" };
const LINKEDIN_WORKPLACE: Record<string, string> = { onsite: "On-site", hybrid: "Hybrid", remote: "Remote" };
/** LinkedIn takes at most seven more places beside the first. */
const MORE_PLACES_MAX = 7;
const SKILLS_MAX = 10;

/**
 * The description in the few HTML tags LinkedIn keeps (p, b, br, ul, li): the job page's headings, paragraphs and lists,
 * then the facts a pay transparency law asks the ad itself to carry, as the job page shows them: the pay, the schedule,
 * the benefits and the last day to apply.
 */
export function linkedinDescription(job: Pick<ListedJob, "packet" | "company" | "applicationsCloseOn">): string {
  const { packet, company } = job;
  const html = descriptionBlocks(packet.description.publicJobDescription).map((b) => {
    if (b.kind === "heading") return `<p><b>${words(b.text)}</b></p>`;
    if (b.kind === "paragraph") return `<p>${words(b.text).split("\n").join("<br>")}</p>`;
    return `<ul>${b.items.map((i) => `<li>${words(i)}</li>`).join("")}</ul>`;
  });
  const notices = jobNoticesFor({ jobLocations: packet.identity.locations, companyLocations: company.locations, overrides: company.settings.notices });
  const benefits = benefitsDescriptionFor(packet.compensation, company.settings);
  const facts: Array<[string, string | null]> = [
    ["Pay", payShown(packet.compensation, notices) ? formatPayRange(packet.compensation) : null],
    ["Schedule", packet.identity.schedule?.trim() || null],
    ["Benefits", benefits],
  ];
  for (const [label, value] of facts) if (value) html.push(`<p><b>${label}:</b> ${words(value)}</p>`);
  if (job.applicationsCloseOn) html.push(`<p>${words(applyByLabel(job.applicationsCloseOn))}.</p>`);
  return html.join("");
}

/** "Denver, CO" for a place; "CO" or the country when the place names no city. */
const placeWords = (l: { city?: string; region?: string; country: string }) => [l.city, l.region].filter(Boolean).join(", ") || l.country;

/** One `<job>`: the fields of LinkedIn's guide that our job record holds, every one from the job page's own facts. */
function jobXml(env: Container["env"], job: ListedJob): string {
  const { packet, company } = job;
  const { identity, compensation } = packet;
  const [first, ...rest] = identity.locations;
  const lines = [
    tag("partnerJobId", job.roleId),
    tag("company", company.name),
    tag("title", identity.title),
    tag("description", linkedinDescription(job)),
    tag("applyUrl", applyLinkFor(jobUrls(env, { slug: company.slug, roleId: job.roleId }).job, "linkedin")),
    tag("location", placeWords(first)),
  ];
  if (first.city) lines.push(tag("city", first.city));
  if (first.region) lines.push(tag("state", first.region));
  lines.push(tag("country", first.country));
  if (first.postalCode) lines.push(tag("postalCode", first.postalCode));
  const more = [...new Set(rest.map((l) => `${placeWords(l)}, ${l.country}`))].slice(0, MORE_PLACES_MAX);
  if (more.length) lines.push(`    <alternateLocations>\n${more.map((p) => tag("alternateLocation", p, "      ")).join("\n")}\n    </alternateLocations>`);
  lines.push(tag("workplaceTypes", LINKEDIN_WORKPLACE[identity.remotePolicy] ?? "On-site"));
  if (LINKEDIN_JOB_TYPE[identity.employmentType]) lines.push(tag("jobtype", LINKEDIN_JOB_TYPE[identity.employmentType]));
  const skills = [...new Set(packet.competencies.map((s) => s.name.trim()).filter(Boolean))].slice(0, SKILLS_MAX);
  if (skills.length) lines.push(`    <skills>\n${skills.map((s) => tag("skill", s, "      ")).join("\n")}\n    </skills>`);
  // LinkedIn's amounts are whole numbers: a range in cents ($24.50) stays in the description's pay line only.
  const notices = jobNoticesFor({ jobLocations: identity.locations, companyLocations: company.locations, overrides: company.settings.notices });
  if (payShown(compensation, notices) && Number.isInteger(compensation.min) && Number.isInteger(compensation.max)) {
    const end = (name: string, amount: number) => `        <${name}>\n${tag("amount", String(amount), "          ")}\n${tag("currencyCode", compensation.currency, "          ")}\n        </${name}>`;
    lines.push(`    <salaries>\n      <salary>\n${end("highEnd", compensation.max)}\n${end("lowEnd", compensation.min)}\n${tag("period", compensation.basis === "hourly" ? "HOURLY" : "YEARLY", "        ")}\n${tag("type", "BASE_SALARY", "        ")}\n      </salary>\n    </salaries>`);
  }
  lines.push(tag("listDate", usDate(job.openedAt ?? job.createdAt)));
  if (job.applicationsCloseOn) lines.push(tag("expirationDate", usDate(job.applicationsCloseOn)));
  const contact = company.settings.hiringContact?.email;
  if (contact) lines.push(tag("posterEmail", contact));
  return `  <job>\n${lines.join("\n")}\n  </job>`;
}

/** The whole list: who publishes it, when it was built, how many jobs, then each job. */
export function linkedinJobsXml(env: Container["env"], jobs: ListedJob[], now: Date): string {
  const head = [`  <lastBuildDate>${now.toUTCString()}</lastBuildDate>`, tag("publisherUrl", env.JOBS_BASE_URL, "  "), tag("publisher", env.PRODUCT_NAME, "  "), `  <expectedJobCount>${jobs.length}</expectedJobCount>`];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<source>\n${[...head, ...jobs.map((j) => jobXml(env, j))].join("\n")}\n</source>\n`;
}

linkedinJobsPages.get("/linkedin-jobs.xml", async (c) => {
  const container = c.get("container");
  const now = container.engine.clock();
  const hit = caches.get(container);
  let body = hit && now.getTime() - hit.at < LINKEDIN_JOBS_CACHE_MS && now.getTime() >= hit.at ? hit.body : null;
  if (body === null) {
    body = linkedinJobsXml(container.env, await listedJobs(container), now);
    caches.set(container, { at: now.getTime(), body });
  }
  return c.body(body, 200, { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=300" });
});
