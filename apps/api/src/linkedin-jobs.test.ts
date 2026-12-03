import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { LINKEDIN_JOB_LINE, RolePacket, type ShareView } from "@ros/contracts";
import { events, roles, withPlatform } from "@ros/db";
import { createApp } from "./app";
import { createContainer, type Container } from "./container";
import { linkedinDescription, linkedinJobsXml, resetLinkedInJobsCache, type ListedJob } from "./pages/linkedin-jobs";
import { jobUrls } from "./services/job-urls";
import { plantJob, seedCompany, signInAs, testContainerOptions } from "./test-helpers";

/**
 * The LinkedIn job listing (docs/PRODUCT.md, D5; the owner's flow of 4 December 2026): the Share tab shows what LinkedIn
 * gets and a person approves it; an approved job that takes applications is in our LinkedIn job list under the
 * company's own name, with our job page as its Apply link; a paused, closed or taken-off job is not.
 */
describe("the LinkedIn job listing", () => {
  let container: Container;
  let app: ReturnType<typeof createApp>;
  let made = 0;
  const LONG = "Join a friendly family practice in Tustin. You will seat patients, take digital x-rays, chart periodontal findings and teach home care.";
  const json = (cookie: string, method: string, path: string, body?: unknown) => app.request(path, { method, headers: { "content-type": "application/json", cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const share = async (cookie: string, roleId: string) => (await (await json(cookie, "GET", `/api/v1/roles/${roleId}/share`)).json()) as ShareView;
  const approve = (cookie: string, roleId: string, approved = true) => json(cookie, "PUT", `/api/v1/roles/${roleId}/linkedin-job`, { approved });
  const list = async () => {
    resetLinkedInJobsCache(container);
    const res = await app.request("/linkedin-jobs.xml");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    return res.text();
  };
  const listed = (xml: string, roleId: string) => xml.includes(`<partnerJobId><![CDATA[${roleId}]]></partnerJobId>`);
  const newCompany = async () => {
    made += 1;
    return seedCompany(app, { email: `owner-${made}@linkedin.test`, name: `Tustin Smiles ${made}` });
  };
  const job = (companyId: string, input: { status?: "draft" | "open" | "paused" | "closed"; description?: string } = {}) =>
    plantJob(container, { companyId, title: "Dental Hygienist", status: input.status, packet: (p) => {
      p.identity.locations = [{ city: "Tustin", region: "CA", postalCode: "92780", country: "US" }, { city: "Irvine", region: "CA", country: "US" }];
      p.compensation = { ...p.compensation, min: 45, max: 55 };
      p.description.publicJobDescription = input.description ?? LONG;
    } });

  beforeAll(async () => {
    container = await createContainer(testContainerOptions({ JOBS_BASE_URL: "https://jobs.example.test" }));
    app = createApp(container);
  });
  afterAll(async () => {
    await container.close();
  });

  it("shows what LinkedIn gets; Approve puts the job in the list under the company's name, with our job page as its Apply link", async () => {
    const co = await newCompany();
    const roleId = await job(co.companyId);
    const jobUrl = jobUrls(container.env, { slug: co.slug, roleId }).job;
    const before = (await share(co.owner, roleId)).linkedinJob!;
    expect(before).toMatchObject({ approved: false, approvedAt: null, line: null, mayApprove: true });
    expect(before.facts).toEqual([
      { label: "Company", value: `Tustin Smiles ${made}` },
      { label: "Job", value: "Dental Hygienist" },
      { label: "Place", value: "Tustin, CA; Irvine, CA" },
      { label: "Workplace", value: "On site" },
      { label: "Job type", value: "Full time" },
      { label: "Pay", value: "$45–$55 an hour" },
      { label: "Apply", value: `${jobUrl}?src=linkedin` },
    ]);
    expect(listed(await list(), roleId)).toBe(false);

    const approved = await approve(co.owner, roleId);
    expect(approved.status).toBe(200);
    const after = ((await approved.json()) as ShareView).linkedinJob!;
    expect(after).toMatchObject({ approved: true, approvedAt: expect.any(String), line: LINKEDIN_JOB_LINE.approved, mayApprove: false });

    const xml = await list();
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<source>\n')).toBe(true);
    const entry = xml.slice(xml.indexOf(`<partnerJobId><![CDATA[${roleId}]]>`), xml.indexOf("</job>", xml.indexOf(roleId)));
    for (const line of [
      `<company><![CDATA[Tustin Smiles ${made}]]></company>`,
      "<title><![CDATA[Dental Hygienist]]></title>",
      `<applyUrl><![CDATA[${jobUrl}?src=linkedin]]></applyUrl>`,
      "<location><![CDATA[Tustin, CA]]></location>",
      "<city><![CDATA[Tustin]]></city>",
      "<state><![CDATA[CA]]></state>",
      "<country><![CDATA[US]]></country>",
      "<postalCode><![CDATA[92780]]></postalCode>",
      "<alternateLocation><![CDATA[Irvine, CA, US]]></alternateLocation>",
      "<workplaceTypes><![CDATA[On-site]]></workplaceTypes>",
      "<jobtype><![CDATA[FULL_TIME]]></jobtype>",
      "<skill><![CDATA[Chairside skill]]></skill>",
      "<amount><![CDATA[55]]></amount>",
      "<amount><![CDATA[45]]></amount>",
      "<period><![CDATA[HOURLY]]></period>",
      "<type><![CDATA[BASE_SALARY]]></type>",
    ]) expect(entry, line).toContain(line);
    // the job page's own words, and the pay and schedule as the job page shows them
    expect(entry).toContain(`<description><![CDATA[<p>${LONG}</p><p><b>Pay:</b> $45–$55 an hour</p><p><b>Schedule:</b> Monday to Friday, 8 to 5</p>`);
    expect(entry).toMatch(/<listDate><!\[CDATA\[\d{2}\/\d{2}\/\d{4}\]\]><\/listDate>/);

    // pressed twice: one approval, one event
    expect((await approve(co.owner, roleId)).status).toBe(200);
    const approvals = await withPlatform(container.db, (tx) => tx.select().from(events).where(and(eq(events.type, "role.linkedin_approved"), eq(events.subjectId, roleId))));
    expect(approvals).toHaveLength(1);
  });

  it("keeps the approval when the posts are written again, and leaves a paused job out of the list until it is resumed", async () => {
    const co = await newCompany();
    const roleId = await job(co.companyId);
    expect((await approve(co.owner, roleId)).status).toBe(200);
    expect((await json(co.owner, "POST", `/api/v1/roles/${roleId}/share/linkedin/rewrite`)).status).toBe(202);
    expect((await share(co.owner, roleId)).linkedinJob).toMatchObject({ approved: true });

    expect((await json(co.owner, "POST", `/api/v1/roles/${roleId}/pause`, {})).status).toBe(200);
    expect((await share(co.owner, roleId)).linkedinJob).toMatchObject({ approved: true, line: LINKEDIN_JOB_LINE.notTaking });
    expect(listed(await list(), roleId)).toBe(false);
    expect((await json(co.owner, "POST", `/api/v1/roles/${roleId}/resume`, {})).status).toBe(200);
    expect(listed(await list(), roleId)).toBe(true);

    // taken off: out of the list, and Approve can be pressed again
    const off = await approve(co.owner, roleId, false);
    expect(off.status).toBe(200);
    expect(((await off.json()) as ShareView).linkedinJob).toMatchObject({ approved: false, approvedAt: null, line: null, mayApprove: true });
    expect(listed(await list(), roleId)).toBe(false);
    const withdrawn = await withPlatform(container.db, (tx) => tx.select().from(events).where(and(eq(events.type, "role.linkedin_withdrawn"), eq(events.subjectId, roleId))));
    expect(withdrawn).toHaveLength(1);

    // a closed job keeps no listing to approve, and its approval no longer lists it
    expect((await approve(co.owner, roleId)).status).toBe(200);
    expect((await json(co.owner, "POST", `/api/v1/roles/${roleId}/close`, { confirm: true })).status).toBe(200);
    expect((await share(co.owner, roleId)).linkedinJob).toBeNull();
    expect(listed(await list(), roleId)).toBe(false);
  });

  it("is a choice for whoever may edit the job, on a published job whose description LinkedIn takes", async () => {
    const co = await newCompany();
    const roleId = await job(co.companyId);
    // a member may approve, as they may edit the posts
    const member = await signInAs(container, app, { companyId: co.companyId, role: "hiring_manager" });
    expect((await approve(member, roleId)).status).toBe(200);
    // another company's job is not found
    const other = await newCompany();
    expect((await approve(other.owner, roleId)).status).toBe(404);
    // a draft has no public page to list
    const draft = await job(co.companyId, { status: "draft" });
    expect((await approve(co.owner, draft)).status).toBe(409);
    expect((await share(co.owner, draft)).linkedinJob).toBeNull();
    // LinkedIn refuses a description under 100 characters: the tab says so and Approve is refused
    const short = await job(co.companyId, { description: "Seat patients, take digital x-rays and keep the rooms ready." });
    expect((await share(co.owner, short)).linkedinJob).toMatchObject({ mayApprove: false, line: LINKEDIN_JOB_LINE.tooShort });
    const refused = await approve(co.owner, short);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain(LINKEDIN_JOB_LINE.tooShort);
    // only true or false
    expect((await json(co.owner, "PUT", `/api/v1/roles/${roleId}/linkedin-job`, { approved: "yes" })).status).toBe(400);
    const [stored] = await container.db.select({ posts: roles.posts }).from(roles).where(eq(roles.id, short));
    expect(stored.posts?.linkedinJob ?? null).toBeNull();
  });
});

describe("the LinkedIn job list's words", () => {
  const env = { JOBS_BASE_URL: "https://jobs.example.test", PRODUCT_NAME: "Recruiting OS" } as Parameters<typeof linkedinJobsXml>[0];
  const packet = (over: (p: Record<string, any>) => void = () => {}) => {
    const p: Record<string, any> = {
      identity: { title: "Office Assistant", locations: [{ region: "CO", country: "US" }], employmentType: "temporary", remotePolicy: "remote" },
      compensation: { basis: "hourly", currency: "USD", min: 21.5, max: 24, discloseRange: true },
      description: { publicJobDescription: "What you will do:\n- Answer the phones <b>politely</b>\n- Keep the books ]]> tidy\n\nA calm, kind office in a quiet town, with a team that has been together for years." },
      requirements: { mustHaves: [{ key: "a", text: "Typing" }] },
      screening: { questions: ["a", "b", "c"].map((key) => ({ key, question: `Question ${key}?` })) },
      communication: { companyBlurb: "A small office.", signature: "The team", disclosureText: "AI helped.", humanAlternativeText: "Reply to reach a person." },
      compliance: {},
      provenance: {},
    };
    over(p);
    return RolePacket.parse(p);
  };
  const listedJob = (p: RolePacket, company: Partial<ListedJob["company"]> = {}): ListedJob => ({
    roleId: "role-1", openedAt: "2026-12-01T10:00:00.000Z", createdAt: "2026-11-30T10:00:00.000Z", applicationsCloseOn: "2026-12-31", packet: p,
    company: { name: "Front Range Office", slug: "front-range", locations: [], settings: { hiringContact: { email: "jobs@frontrange.example", name: null, setAt: "2026-11-01T00:00:00.000Z", setBy: { kind: "user", id: "u1" } }, benefitsSummary: "Health and paid time off" }, ...company } as ListedJob["company"],
  });

  it("writes the description in LinkedIn's few tags, never lets the words end a section or open a tag, and adds the pay, benefits and last day", () => {
    const html = linkedinDescription(listedJob(packet()));
    expect(html).toBe("<p><b>What you will do</b></p><ul><li>Answer the phones bpolitely/b</li><li>Keep the books ]] tidy</li></ul><p>A calm, kind office in a quiet town, with a team that has been together for years.</p><p><b>Pay:</b> $21.5–$24 an hour</p><p><b>Benefits:</b> Health and paid time off</p><p>Apply by Thursday, December 31, 2026.</p>");
  });

  it("a remote job names its state, a kind of job LinkedIn has no word for is left out, and pay in cents stays in the words only", () => {
    const xml = linkedinJobsXml(env, [listedJob(packet())], new Date("2026-12-04T03:00:00.000Z"));
    expect(xml).toContain("<lastBuildDate>Fri, 04 Dec 2026 03:00:00 GMT</lastBuildDate>");
    expect(xml).toContain("<publisherUrl><![CDATA[https://jobs.example.test]]></publisherUrl>");
    expect(xml).toContain("<publisher><![CDATA[Recruiting OS]]></publisher>");
    expect(xml).toContain("<expectedJobCount>1</expectedJobCount>");
    expect(xml).toContain("<location><![CDATA[CO]]></location>");
    expect(xml).toContain("<state><![CDATA[CO]]></state>");
    expect(xml).not.toContain("<city>");
    expect(xml).toContain("<workplaceTypes><![CDATA[Remote]]></workplaceTypes>");
    expect(xml).not.toContain("<jobtype>");
    expect(xml).not.toContain("<salaries>");
    expect(xml).toContain("<listDate><![CDATA[12/01/2026]]></listDate>");
    expect(xml).toContain("<expirationDate><![CDATA[12/31/2026]]></expirationDate>");
    expect(xml).toContain("<posterEmail><![CDATA[jobs@frontrange.example]]></posterEmail>");
    expect(xml).toContain("<applyUrl><![CDATA[https://jobs.example.test/careers/front-range/jobs/role-1?src=linkedin]]></applyUrl>");
    // one CDATA section per value: nothing in the words closes one early
    expect(xml.match(/<!\[CDATA\[/g)?.length).toBe(xml.match(/\]\]>/g)?.length);
  });

  it("a company with no contact of its own sends no poster address, and an empty list is still a list", () => {
    const xml = linkedinJobsXml(env, [listedJob(packet((p) => { p.identity.employmentType = "part_time"; p.compensation = { ...p.compensation, min: 21, max: 24 }; }), { settings: {} as ListedJob["company"]["settings"] })], new Date("2026-12-04T03:00:00.000Z"));
    expect(xml).not.toContain("<posterEmail>");
    expect(xml).toContain("<jobtype><![CDATA[PART_TIME]]></jobtype>");
    expect(xml).toContain("<amount><![CDATA[24]]></amount>");
    expect(linkedinJobsXml(env, [], new Date("2026-12-04T03:00:00.000Z"))).toBe('<?xml version="1.0" encoding="UTF-8"?>\n<source>\n  <lastBuildDate>Fri, 04 Dec 2026 03:00:00 GMT</lastBuildDate>\n  <publisherUrl><![CDATA[https://jobs.example.test]]></publisherUrl>\n  <publisher><![CDATA[Recruiting OS]]></publisher>\n  <expectedJobCount>0</expectedJobCount>\n</source>\n');
  });
});
