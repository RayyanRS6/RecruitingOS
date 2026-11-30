import { inArray } from "drizzle-orm";
import { formAnswerView, type Evidence, type EvidenceAssessment, type EvidenceSource, type Finding, type ResumeExtraction, type RolePacket } from "@ros/contracts";
import { outOfCredit, resumeExtractPrompt, runPromptDetached, runPromptsDetached, triageAssessPrompt, type AiRuntime, type RunMeta, type RunOutcome, type TriageInput } from "@ros/ai";
import { errorForLog, formAnswerSentences } from "@ros/core";
import { aiRuns, withTenant, type Db } from "@ros/db";
import { SCORING_VIEW_VERSION, restoreQuotes, scoringView, withoutPlaceholders, type ScoringIdentity, type ScoringView } from "./scoring-view";

export { PLACEHOLDER as SCORING_PLACEHOLDER, SCORING_VIEW_VERSION, hasPlaceholder, restoreQuotes, scoringView, withoutPlaceholders, type HiddenKind, type ScoringIdentity, type ScoringView } from "./scoring-view";

/**
 * The CV's facts, read by the model once per application. Quotes are verified against the source text in code: any quote
 * that is not in the CV is dropped, so nothing the model invented can be presented as evidence. The model is called with
 * no transaction open; the run is recorded in its own short one. The model is sent the CV's text and never the file's
 * name, which is whatever the candidate typed.
 */
export async function extractResume(db: Db, ai: AiRuntime, input: { companyId: string; workflowRunId?: string | null; text: string; documentId: string }): Promise<RunOutcome<ResumeExtraction>> {
  const out = await runPromptDetached(db, ai, resumeExtractPrompt, { text: input.text }, { companyId: input.companyId, workflowRunId: input.workflowRunId ?? null, inputRef: { documentId: input.documentId, chars: input.text.length } });
  if (!out.ok) return out;
  return { ...out, output: verifyQuotes(out.output, input.text) };
}

export function verifyQuotes(ex: ResumeExtraction, source: string): ResumeExtraction {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const src = norm(source);
  const check = (quote?: string) => (quote && src.includes(norm(quote)) ? quote : undefined);
  return {
    ...ex,
    positions: ex.positions.map((p) => ({ ...p, quote: check(p.quote) })),
    licenses: ex.licenses.map((l) => ({ ...l, quote: check(l.quote) })),
    certifications: ex.certifications.map((c) => ({ ...c, quote: check(c.quote) })),
  };
}

/**
 * Inputs to the CV reading; the workflow assembles them from the system of record. `identity` is who the application is
 * from (the candidate's record), used only to hide those details from the reading (`scoringInput`). Earlier
 * applications to the company are never an input.
 */
export type AssessInput = {
  companyId: string;
  workflowRunId?: string | null;
  applicationId: string;
  /**
   * The job as the reading takes it: the must-haves and skills of the version it is read against, and `formQuestions` as
   * this candidate answered them (the version they applied to), which the form's answers are read with.
   */
  packet: RolePacket;
  /**
   * The CV's facts as `extractResume` read them. The reading is never given them: only the name they found, which is
   * hidden, and their job titles, employers and skills, which are never hidden as a name (`scoringInput`).
   */
  extraction: ResumeExtraction | null;
  /** The CV's own text. An application whose file has no readable text is never read. */
  resumeText: string;
  /** The application form's answers by question key (`formAnswersOf` in @ros/core): every one reaches the reading. */
  formAnswers: Record<string, unknown>;
  identity: ScoringIdentity;
};

/**
 * The words the job is judged on, never hidden as a single name (scoring-view.ts `ScoringIdentity.keep`): the job's
 * title, must-haves, competencies and places, and the résumé's own job titles, employers and skills. Every part is read
 * with care: an older or partial packet may leave one out.
 */
export function jobWords(packet: Partial<Pick<RolePacket, "identity" | "requirements" | "competencies">> | null | undefined, extraction?: Pick<ResumeExtraction, "positions" | "skills"> | null): string[] {
  const p = packet ?? {};
  const out: string[] = [];
  if (p.identity?.title) out.push(p.identity.title);
  for (const l of p.identity?.locations ?? []) out.push([l.city, l.region].filter(Boolean).join(" "));
  for (const m of p.requirements?.mustHaves ?? []) out.push(m.text);
  for (const c of p.competencies ?? []) out.push(c.name ?? "");
  for (const pos of extraction?.positions ?? []) out.push(pos.title ?? "", pos.employer ?? "");
  for (const s of extraction?.skills ?? []) out.push(s);
  return out.filter(Boolean);
}

/**
 * What the CV reading is given: the CV and the form's answers, the only texts it may quote, as the scoring view shows
 * them (name, email, phone, street address and links replaced by placeholders), with the scoring view itself, which maps
 * a quote back to the original words and counts what was hidden. The CV's facts as another model read them
 * (`input.extraction`) are not given to it: a quote taken from them is not the candidate's words, so it failed the quote
 * check and took the finding down with it. They only tell the view which name to hide and which words to keep. The
 * form's answers go to the model as plain sentences, the question and the candidate's answer (`formAnswerLines`), never
 * as the form's field names. The sentences are the candidate's own words for the evidence rules (`assessmentSources`).
 */
export function scoringInput(input: Pick<AssessInput, "packet" | "extraction" | "resumeText" | "formAnswers" | "identity">): { promptInput: TriageInput; view: ScoringView } {
  const view = scoringView({ ...input.identity, fullName: input.identity.fullName ?? input.extraction?.fullName ?? null, keep: [...(input.identity.keep ?? []), ...jobWords(input.packet, input.extraction)] });
  const promptInput: TriageInput = {
    packet: input.packet,
    resumeText: view.text(input.resumeText),
    // the questions are the company's words; the answers go through the scoring view
    answerSentences: formAnswerLines(input.packet, view.deep(input.formAnswers)),
  };
  return { promptInput, view };
}

/**
 * The candidate's answers on the application form as the CV reading reads them, one line each: every answered question
 * as a sentence ("Do you hold an active CA RDH license? Yes.", `formAnswerSentences` in @ros/core, the same wording the
 * AI interview lists on "Check your answers", so a quote of one is always found again). Never a field name.
 */
export function formAnswerLines(packet: Pick<RolePacket, "formQuestions"> | null | undefined, answers: Readonly<Record<string, unknown>> | null | undefined): string[] {
  return formAnswerSentences(packet?.formQuestions ?? [], answers).map((s) => s.sentence);
}

/** How many times an application is read: the middle answer of three readings holds still where one reading moves (`combineReadings`). */
export const TRIAGE_READINGS = 3;

/**
 * The texts a CV reading may quote, by source, for the quote check. The application side is the candidate's own answers
 * as the sentences the reading was given (`formAnswerLines`), one per line, so a quote of one ("Do you hold an active CA
 * RDH license? Yes.") is the candidate's own words, and a field name is never found.
 */
export function assessmentSources(input: Pick<AssessInput, "resumeText" | "formAnswers" | "packet">): Partial<Record<EvidenceSource, string>> {
  return { resume: input.resumeText, application: formAnswerLines(input.packet, input.formAnswers).join("\n") };
}

/**
 * The CV reading. The model reads the application `TRIAGE_READINGS` times; code verifies every quote against the source
 * text and discards any claim whose quote cannot be found, so nothing invented reaches the team, then keeps the middle
 * answer of the readings for each finding. The readings ask the AI credit together (`runPromptsDetached`): with no room
 * for all of them none is made, and the caller waits for credit, rather than leaving this applicant with fewer readings
 * than the next.
 */
export async function assessApplication(db: Db, ai: AiRuntime, input: AssessInput): Promise<RunOutcome<EvidenceAssessment>> {
  const { promptInput, view } = scoringInput(input);
  // The record says which view the reading used and how many details it hid: counts only, never the values.
  const inputRef = { applicationId: input.applicationId, resumeChars: input.resumeText.length, scoringView: SCORING_VIEW_VERSION, hidden: view.counts() };
  const meta = (reading: number): RunMeta => ({ companyId: input.companyId, workflowRunId: input.workflowRunId ?? null, inputRef: { ...inputRef, reading } });
  const runs = await runPromptsDetached(db, ai, triageAssessPrompt, promptInput, Array.from({ length: TRIAGE_READINGS }, (_, i) => meta(i + 1)));
  // A reading lost to an outage is asked once more; one still lost fails the step, which the engine retries, rather than
  // leaving this applicant with fewer readings than the next.
  const settled = await Promise.all(runs.map((r, i) => (!r.ok && r.reason === "error" ? runPromptDetached(db, ai, triageAssessPrompt, promptInput, meta(i + 1)) : r)));
  const noCredit = settled.find(outOfCredit);
  if (noCredit) return noCredit;
  const outage = settled.find((r) => !r.ok && r.reason === "error");
  if (outage) return outage;
  const out = readingsOutcome(settled, view, input);
  await linkReadingRuns(db, input.companyId, out, settled);
  return out;
}

/**
 * The readings as the team sees them, combined into the middle answer of each finding, with the skill floor
 * (`skillFloor`), and then the must-haves the application form settles (`settleByForm`). Quotes are checked against the
 * ORIGINAL words and shown as the candidate wrote them: one the model wrote around a placeholder is mapped back first
 * (`restoreReadingQuotes`); one that cannot be fails the check. A note the model wrote keeps no placeholder either:
 * "[name]" reads "the candidate". Shared with the fairness evals (packages/evals), so they check exactly what the app
 * does after the model has answered.
 */
export function readingsOutcome(readings: ReadonlyArray<RunOutcome<Reading>>, view: Pick<ScoringView, "restore">, input: Pick<AssessInput, "resumeText" | "formAnswers" | "packet">): RunOutcome<Reading> {
  const sources = assessmentSources(input);
  const liftable = liftableQuote(sources);
  const checked = readings.map((r) => (r.ok ? { ...r, output: withoutPlaceholders(restoreReadingQuotes(r.output, view, sources)) } : r));
  const out = combineOutcomes(checked, sources, { skills: (settled, all) => skillFloor(settled, all, liftable) });
  return out.ok ? { ...out, output: settleByForm(out.output, input.packet, input.formAnswers) } : out;
}

/**
 * The must-haves the application form settles: a yes/no question that names one (`mustHaveKey`) sets it from the
 * candidate's own answer, whatever the readings said. "Yes" is shown and "No" is not met, each quoting the answer as
 * the reading would ("Do you have a current Oregon food handler card? No."). One rule for every must-have, a licence,
 * a card or anything else, so the same answer always gives the same finding. A question left unanswered, or one that
 * names no must-have of the job, settles nothing. Pure; exported for the tests and the evals.
 */
export function settleByForm<R extends Pick<EvidenceAssessment, "requirementFindings">>(reading: R, packet: Pick<RolePacket, "formQuestions" | "requirements">, formAnswers: Readonly<Record<string, unknown>> | null | undefined): R {
  // an older or partial job record may have no form at all
  const questions = packet.formQuestions ?? [];
  if (!questions.some((q) => q.kind === "yes_no" && q.mustHaveKey)) return reading;
  const sentences = new Map(formAnswerSentences(questions, formAnswers).map((s) => [s.key, s.sentence]));
  const mustHaves = new Set((packet.requirements?.mustHaves ?? []).map((m) => m.key));
  const settled = new Map<string, RequirementFinding>();
  for (const q of questions) {
    if (q.kind !== "yes_no" || !q.mustHaveKey || !mustHaves.has(q.mustHaveKey) || settled.has(q.mustHaveKey)) continue;
    const answer = formAnswerView(q, formAnswers?.[q.key]).answer;
    const quote = sentences.get(q.key);
    if ((answer !== "Yes" && answer !== "No") || !quote) continue;
    settled.set(q.mustHaveKey, { requirementKey: q.mustHaveKey, met: answer === "Yes" ? "yes" : "no", evidence: { source: "application", quote } });
  }
  if (!settled.size) return reading;
  const kept = reading.requirementFindings.map((f) => settled.get(f.requirementKey) ?? f);
  const added = [...settled.values()].filter((f) => !reading.requirementFindings.some((x) => x.requirementKey === f.requirementKey));
  return { ...reading, requirementFindings: [...kept, ...added] };
}

/** How a combined reading is settled after the middle answers are taken (`combineReadings`). */
export type ReadingSettlement<R extends Combinable> = {
  /** The skill findings once the middle answers are taken, settled further from the readings themselves (`skillFloor`). */
  skills?: (settled: Combinable["competencyFindings"], readings: readonly R[]) => Combinable["competencyFindings"];
};

/** Whether evidence carries a checked quote, as the CV score reads it: something quoted, and not marked "no quote". */
const checkedQuote = (e: Evidence | undefined): e is Evidence => !!e?.quote?.trim() && !e.unquoted;

/**
 * The skill floor of the CV reading: a competency whose middle
 * answer is "not evidenced", but which one of the readings showed (partly or fully) on a checked quote that may lift it
 * (`liftable`, `liftableQuote`: never a dated job line or a yes/no answer on the form), settles at "partially evidenced"
 * with that quote. Never higher than partly shown, never when any reading said "contradicted" on a checked quote, and
 * never for a must-have (only competency findings are read). It only ever moves a finding toward the candidate, so the
 * score stays monotonic, and the quote it keeps is chosen by the readings' content (partly before fully shown, then by
 * the quote), never by the order the readings came back in. Pure; exported for the tests.
 */
export function skillFloor(settled: Combinable["competencyFindings"], readings: readonly Pick<Combinable, "competencyFindings">[], liftable: (e: Evidence) => boolean): Combinable["competencyFindings"] {
  const rank = (f: CompetencyFinding) => (f.finding === "partially_evidenced" ? 0 : 1);
  return settled.map((f): CompetencyFinding => {
    if (f.finding !== "not_evidenced") return f;
    const said = readings.flatMap((r) => {
      const first = r.competencyFindings.find((x) => x.competencyKey === f.competencyKey);
      return first ? [first] : [];
    });
    if (said.some((x) => x.finding === "contradicted" && checkedQuote(x.evidence))) return f;
    const shown = said
      .filter((x) => (x.finding === "partially_evidenced" || x.finding === "evidenced") && checkedQuote(x.evidence) && liftable(x.evidence))
      .sort((a, b) => rank(a) - rank(b) || (a.evidence?.quote ?? "").localeCompare(b.evidence?.quote ?? "") || JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const lift = shown[0];
    if (!lift?.evidence) return f;
    return { competencyKey: f.competencyKey, finding: "partially_evidenced", evidence: lift.evidence, ...(lift.finding === "partially_evidenced" && lift.note ? { note: lift.note } : {}) };
  });
}

/**
 * A line with a span of years on it ("2016 - 2021", "2019 – Present", "2014 to 2019"): a job's title, employer and
 * dates, which on its own is no evidence of a competency (the prompt's own rule), so it never lifts one (`liftableQuote`).
 */
export const DATED_JOB_LINE = /\b(?:19|20)\d{2}\s*(?:-|–|—|to|until)\s*(?:(?:19|20)\d{2}|present|current|now|today)\b/i;

/** Whether a quote sits in an answer on the form that is a yes or a no to its question, whichever question it is (`yesOrNo`). */
function yesNoFormAnswer(quote: string, application: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const q = norm(quote);
  if (!q) return false;
  for (const raw of application.split(/\r?\n/)) {
    const line = raw.trim();
    if (!norm(line).includes(q)) continue;
    const asked = line.match(/^(.+\?)\s+(\S.*)$/);
    if (asked && yesOrNo(asked[2] ?? "")) return true;
  }
  return false;
}

/**
 * Which checked quotes may lift a skill under the skill floor (`skillFloor`), read from the candidate's texts by source
 * (`assessmentSources`): never a yes or no answer on the form ("Do you hold an active CA RDH license? Yes."), and never
 * a line with a span of years on it (`DATED_JOB_LINE`: a job title, an employer and dates), read as the whole line
 * around the quote (`sentenceAround`), or the quote itself when the line is not found. A title, an employer, years in a
 * job or a yes/no answer is not on its own evidence of a competency (the prompt's own rule). Anything else may.
 */
export function liftableQuote(sources: Partial<Record<EvidenceSource, string>>): (e: Evidence) => boolean {
  return (e) => {
    const quote = e.quote ?? "";
    if (e.source === "application" && yesNoFormAnswer(quote, sources.application ?? "")) return false;
    const line = sentenceAround(quote, sources[e.source] ?? "") ?? quote;
    return !DATED_JOB_LINE.test(line);
  };
}

/**
 * Every model run behind one stored reading, linked to the run the reading keeps as its own (`assessments.ai_run_id`):
 * each run's `final_outcome` says `readingOf` that run and lists all of them, so the audit trail from the reading the team
 * saw reaches all three runs. Bookkeeping only: a failure here is logged and never loses the reading.
 */
export async function linkReadingRuns(db: Db, companyId: string, kept: RunOutcome<unknown>, runs: ReadonlyArray<RunOutcome<unknown>>): Promise<void> {
  if (!kept.ok) return;
  const ids = [...new Set(runs.map((r) => r.runId).filter((id): id is string => !!id))];
  if (ids.length < 2) return;
  try {
    await withTenant(db, companyId, (q) => q.update(aiRuns).set({ finalOutcome: { readingOf: kept.runId, readings: ids } }).where(inArray(aiRuns.id, ids)));
  } catch (err) {
    console.warn(`[triage] could not link the readings' runs: ${errorForLog(err)}`);
  }
}

/**
 * A reading's quotes as the candidate wrote them: each quote with a placeholder mapped back to the original text of the
 * source it cites, else of any source. Exported for the tests.
 */
export function restoreReadingQuotes<T>(reading: T, view: Pick<ScoringView, "restore">, sources: Partial<Record<EvidenceSource, string>>): T {
  const all = Object.values(sources).filter((s): s is string => !!s);
  return restoreQuotes(reading, view, (source) => {
    const own = source ? sources[source as EvidenceSource] : undefined;
    return own ? [own, ...all.filter((s) => s !== own)] : all;
  });
}

/**
 * The line or sentence of `source` that holds `quote` (whitespace and case aside): the candidate's words around a
 * quote, so the skill floor reads a dated job line whole when a reading quoted only part of it (`liftableQuote`).
 * A quote over several lines gives all of them (at most six); one not found, null.
 */
export function sentenceAround(quote: string, source: string): string | null {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const q = norm(quote);
  if (!q) return null;
  const parts = source
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const normed = parts.map(norm);
  for (let len = 1; len <= Math.min(6, normed.length); len++) {
    for (let i = 0; i + len <= normed.length; i++) if (normed.slice(i, i + len).join(" ").includes(q)) return parts.slice(i, i + len).join(" ");
  }
  return null;
}

type Reading = EvidenceAssessment;
/** What `combineReadings` needs of a reading: its findings. */
type Combinable = Pick<EvidenceAssessment, "requirementFindings" | "competencyFindings">;

/**
 * The readings that came back, each through the evidence rules, combined into one (`combineReadings`). With fewer than
 * three (a reading refused or unusable) the first is used. With none, the failure: an outage when any reading had one,
 * so the step is retried.
 */
export function combineOutcomes(runs: ReadonlyArray<RunOutcome<Reading>>, sources: Partial<Record<EvidenceSource, string>>, settle?: ReadingSettlement<Reading>): RunOutcome<Reading> {
  return combineRunOutcomes(runs, (r) => verifyAssessmentQuotes(r, sources), TRIAGE_READINGS, settle);
}

/**
 * `combineOutcomes` with the evidence rules given: `check` puts each reading through them first. The run kept is the
 * first usable one; `linkReadingRuns` ties the others to it. The skill floor (`settle.skills`) applies only when all the
 * readings came back, as the first is used otherwise.
 */
export function combineRunOutcomes<R extends Combinable>(runs: ReadonlyArray<RunOutcome<R>>, check: (r: R) => R, count = TRIAGE_READINGS, settle?: ReadingSettlement<R>): RunOutcome<R> {
  const ok = runs.filter((r): r is Extract<RunOutcome<R>, { ok: true }> => r.ok);
  if (!ok.length) return runs.find((r): r is Extract<RunOutcome<R>, { ok: false }> => !r.ok && r.reason === "error") ?? runs[0]!;
  const readings = ok.map((r) => check(r.output));
  return { ...ok[0]!, output: readings.length >= count ? combineReadings(readings, settle) : readings[0]! };
}

const MET_ORDER = ["no", "unknown", "partially", "yes"] as const;
const FINDING_ORDER = ["contradicted", "not_evidenced", "partially_evidenced", "evidenced"] as const;

/**
 * The middle value on the finding's own order. For an even number the upper middle: a tie never resolves against the
 * candidate. Every reading gives exactly one value per key, so with three readings it is the true middle.
 */
export function middle<T extends string>(values: readonly T[], order: readonly T[]): T {
  const sorted = [...values].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * One reading from several of the same application (three, after the evidence rules), the same whatever order they
 * came back in:
 * - each reading gives exactly one answer per must-have and per skill (its first; a reading that left one out counts as
 *   "unknown" or "not evidenced"), and the result is the middle answer (must-haves ordered no, unknown, partially, yes;
 *   skills contradicted, not evidenced, partially, evidenced), with the evidence of a reading that gave it;
 * - with `skills` (`skillFloor`) the skill findings are settled further from the readings: a skill one reading of three
 *   showed on a checked quote of the candidate's own work is partly shown, never more; never over a verified
 *   "contradicted"; never from a dated job line or a yes/no answer; never for a must-have;
 * - anything else comes from one reading, the one that agrees with the most middle answers. The CV reading writes no
 *   words of its own since 1 December 2026: words taken from one reading beside the middle findings had said "the
 *   resume shows volume but not accuracy" under a skill the findings showed.
 */
export function combineReadings<R extends Combinable>(readings: readonly R[], opts: ReadingSettlement<R> = {}): R {
  const reqKeys = [...new Set(readings.flatMap((r) => r.requirementFindings.map((f) => f.requirementKey)))].sort();
  const compKeys = [...new Set(readings.flatMap((r) => r.competencyFindings.map((f) => f.competencyKey)))].sort();
  const reqOf = (r: R, k: string) => r.requirementFindings.find((f) => f.requirementKey === k);
  const compOf = (r: R, k: string) => r.competencyFindings.find((f) => f.competencyKey === k);
  const met = new Map(reqKeys.map((k) => [k, middle(readings.map((r) => reqOf(r, k)?.met ?? "unknown"), MET_ORDER)]));
  const found = new Map(compKeys.map((k) => [k, middle(readings.map((r) => compOf(r, k)?.finding ?? "not_evidenced"), FINDING_ORDER)]));
  // the closest reading: the most findings in common with the middle answers; a tie is settled by the reading's own
  // content, never by the order the readings came back in
  const agreement = (r: R) => reqKeys.filter((k) => reqOf(r, k)?.met === met.get(k)).length * 10 + compKeys.filter((k) => compOf(r, k)?.finding === found.get(k)).length;
  const ranked = [...readings].sort((a, b) => agreement(b) - agreement(a) || JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const requirementFindings = reqKeys.map((k) => ranked.map((r) => reqOf(r, k)).find((f) => f?.met === met.get(k)) ?? { requirementKey: k, met: met.get(k)! });
  const middleSkills = compKeys.map((k) => ranked.map((r) => compOf(r, k)).find((f) => f?.finding === found.get(k)) ?? { competencyKey: k, finding: found.get(k)! });
  const competencyFindings = opts.skills ? opts.skills(middleSkills, readings) : middleSkills;
  return { ...ranked[0]!, requirementFindings, competencyFindings };
}

/**
 * Checks every quote in a CV reading against the text it cites (through `applyEvidenceRules`). A
 * résumé reading is given only the candidate's own texts, so nothing else can be quoted in it: a quote citing any
 * other source (the AI interview, the owner's words, "verified") must
 * still be found in the candidate's texts, or it fails the check like an invented one. A claim citing such
 * a source with nothing quoted is no evidence of anything either, so it never scores in full (`cvScoreOf`).
 */
export function verifyAssessmentQuotes(a: EvidenceAssessment, sources: Partial<Record<EvidenceSource, string>>): EvidenceAssessment {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const normalized = new Map<string, string>();
  for (const [k, v] of Object.entries(sources)) normalized.set(k, norm(v ?? ""));
  return applyEvidenceRules(a, (e) => {
    const quote = norm(e.quote ?? "");
    const src = normalized.get(e.source);
    if (src !== undefined) return src.includes(quote);
    return [...normalized.values()].some((s) => !!s && s.includes(quote));
  });
}

/** The candidate's own record or words: a claim citing one of these must quote it, and the quote is checked. */
const CANDIDATE_EVIDENCE_SOURCES: ReadonlySet<EvidenceSource> = new Set<EvidenceSource>(["resume", "application", "candidate_statement", "screen"]);

/**
 * The fewest words a quote needs to count as evidence, not counting yes, no and the small words around them: "Yes",
 * "I do" or "Dentrix" alone show nothing a person could check.
 */
const MIN_QUOTE_WORDS = 2;
const FILLER_WORDS = new Set(["yes", "yeah", "yep", "no", "nope", "ok", "okay", "sure", "true", "false", "none", "maybe", "na", "n", "a", "i", "an", "the", "do", "did", "does", "am", "is", "it", "have", "has", "of", "and", "or", "to", "in", "on", "my"]);

/** Whether a quote says enough to be evidence: at least `MIN_QUOTE_WORDS` words besides yes, no and the like. */
export function meaningfulQuote(quote: string | null | undefined): boolean {
  const words = (quote ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.filter((w) => w.length > 1 && !FILLER_WORDS.has(w)).length >= MIN_QUOTE_WORDS;
}

/** The parts of a CV reading the evidence rules touch: its findings. */
type Readable = Pick<EvidenceAssessment, "competencyFindings" | "requirementFindings">;
/** A claim of a reading that writes some: the AI interview's scorecard (its strengths and concerns). */
type Claim = Finding;
type CompetencyFinding = EvidenceAssessment["competencyFindings"][number];
type RequirementFinding = EvidenceAssessment["requirementFindings"][number];

const YES_ANSWER = /^(?:yes|yeah|yep|yup|sure|correct|i do|i have|i am|i hold)\b/;
const NO_ANSWER = /^(?:no|nope|not really|i do not|i don['’]t|i have not|i haven['’]t|i am not|i['’]m not)\b/;
/** Whether an answer is a plain yes or a plain no ("Yes", "No, I don't"), whatever it answers. */
function yesOrNo(answer: string): boolean {
  const a = answer.replace(/\s+/g, " ").trim().toLowerCase();
  return YES_ANSWER.test(a) || NO_ANSWER.test(a);
}

type QuoteCheck = "verified" | "failed" | "thin" | "none";

/** The evidence as shown: the model's own `unquoted` flag removed, and set when a claim about the candidate has nothing quoted. */
function marked(e: Evidence): Evidence {
  const { unquoted: _unquoted, ...rest } = e;
  return !rest.quote?.trim() && CANDIDATE_EVIDENCE_SOURCES.has(rest.source) ? { ...rest, quote: undefined, unquoted: true } : rest;
}

/** The evidence as kept after its check: a failed or too-short quote taken off (the source stays), anything else as marked. */
function keptEvidence(e: Evidence, c: QuoteCheck): Evidence {
  return c === "failed" || c === "thin" ? marked({ source: e.source }) : marked(e);
}

/**
 * The claims of a reading (strengths, concerns) after the quote check: one whose quote is not in the source is dropped;
 * one quoting too little to show anything (`meaningfulQuote`), or nothing, is kept and marked "no quote". The AI
 * interview's scorecard passes its claims through it; the CV reading writes none.
 */
export function checkedClaims(claims: readonly Claim[], inSource: (e: Evidence) => boolean): Claim[] {
  return claims.flatMap((f) => {
    if (!f.evidence.quote?.trim()) return [{ ...f, evidence: marked(f.evidence) }];
    if (!meaningfulQuote(f.evidence.quote)) return [{ ...f, evidence: keptEvidence(f.evidence, "thin") }];
    return inSource(f.evidence) ? [{ ...f, evidence: marked(f.evidence) }] : [];
  });
}

/**
 * The evidence rules a CV reading passes before anyone sees it. `inSource(e)` says whether a non-empty quote is in the
 * candidate's own text.
 * - A skill or must-have finding whose quote is not in the source keeps its place without the quote: "evidenced" becomes
 *   "partially evidenced", a must-have "yes" becomes "partially".
 * - A must-have "no" stands only on a verified quote from the candidate; otherwise it becomes "unknown": a gap is a
 *   question to ask, never a conclusion.
 * - A quote too short to show anything (`meaningfulQuote`: a lone "yes", "I do", one word) is no evidence: it is taken
 *   off and the finding is marked "no quote", as if nothing were quoted (so a "yes" on it never scores in full).
 * - A finding about the candidate with nothing quoted is kept and marked `unquoted`, so the page says "no quote".
 * The model's own `unquoted` marks are never trusted: the flag is recomputed here. No rule reads what a must-have is
 * (a licence, a card, a skill): the application form settles the must-haves it asks about (`settleByForm`).
 */
export function applyEvidenceRules<T extends Readable>(a: T, inSource: (e: Evidence) => boolean): T {
  const check = (e: Evidence | undefined): QuoteCheck => {
    if (!e?.quote?.trim()) return "none";
    if (!meaningfulQuote(e.quote)) return "thin";
    return inSource(e) ? "verified" : "failed";
  };
  const competencyFindings = a.competencyFindings.map((f): CompetencyFinding => {
    const c = check(f.evidence);
    if (c !== "failed") return { ...f, evidence: f.evidence ? keptEvidence(f.evidence, c) : undefined };
    return { ...f, evidence: keptEvidence(f.evidence!, c), finding: f.finding === "evidenced" ? "partially_evidenced" : f.finding, note: [f.note, "quote could not be verified against the source"].filter(Boolean).join("; ") };
  });
  const requirementFindings = a.requirementFindings.map((f): RequirementFinding => {
    const c = check(f.evidence);
    const evidence = !f.evidence ? undefined : keptEvidence(f.evidence, c);
    if (f.met === "no" && c !== "verified") return { ...f, evidence, met: "unknown" };
    const met = c === "failed" && f.met === "yes" ? "partially" : f.met;
    return { ...f, evidence, met };
  });
  return { ...a, competencyFindings, requirementFindings };
}
