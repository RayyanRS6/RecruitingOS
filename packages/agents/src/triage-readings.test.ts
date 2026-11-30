import { describe, expect, it } from "vitest";
import type { RunOutcome } from "@ros/ai";
import type { EvidenceAssessment } from "@ros/contracts";
import { DATED_JOB_LINE, applyEvidenceRules, assessmentSources, combineOutcomes, combineReadings, combineRunOutcomes, liftableQuote, readingsOutcome, settleByForm, skillFloor, verifyAssessmentQuotes } from "./triage";

/**
 * One resume read three times can come back three ways. Three readings and their middle answer make the same
 * application read the same each time, and a skipped finding never lets one "no" win. Since 1 December 2026 a must-have
 * the application form asks about is settled by the candidate's answer (`settleByForm`), whatever it is.
 */
const RESUME = "Casey Morgan, RDH\nRegistered Dental Hygienist at Bayside Dental 2016 - 2021\nRDH license CA expired in 2021; renewal not started\nScaling and root planing, patient education";

type Met = EvidenceAssessment["requirementFindings"][number]["met"];
type Found = EvidenceAssessment["competencyFindings"][number]["finding"];

const reading = (licence: Met | null, perio: Met, chairside: Found, over: Partial<EvidenceAssessment> = {}): EvidenceAssessment => ({
  competencyFindings: [{ competencyKey: "chairside", finding: chairside, evidence: { source: "resume", quote: "Scaling and root planing" } }],
  requirementFindings: [
    ...(licence === null ? [] : [{ requirementKey: "licence", met: licence, ...(licence === "unknown" ? {} : { evidence: { source: "resume" as const, quote: "RDH license CA expired in 2021" } }) }]),
    { requirementKey: "perio", met: perio, evidence: { source: "resume", quote: "Scaling and root planing" } },
  ],
  ...over,
});

const metOf = (a: EvidenceAssessment, key: string) => a.requirementFindings.find((f) => f.requirementKey === key)?.met;
const decided = (a: EvidenceAssessment) => ({ met: a.requirementFindings.map((f) => `${f.requirementKey}:${f.met}`), found: a.competencyFindings.map((f) => `${f.competencyKey}:${f.finding}`) });

describe("three readings of the same application", () => {
  it("keep the middle answer of each finding, with the evidence of a reading that gave it", () => {
    const out = combineReadings([reading("no", "yes", "evidenced"), reading("no", "partially", "partially_evidenced"), reading("no", "yes", "evidenced")]);
    expect(metOf(out, "perio")).toBe("yes");
    expect(out.competencyFindings).toEqual([{ competencyKey: "chairside", finding: "evidenced", evidence: { source: "resume", quote: "Scaling and root planing" } }]);
    // all three different: the middle on the order no, unknown, partially, yes
    expect(metOf(combineReadings([reading("no", "yes", "evidenced"), reading("no", "unknown", "evidenced"), reading("no", "partially", "evidenced")]), "perio")).toBe("partially");
  });

  it("count a finding a reading left out as unknown, so one reading's 'no' never outvotes two that said nothing", () => {
    const out = combineReadings([reading("no", "yes", "evidenced"), reading(null, "yes", "evidenced"), reading(null, "yes", "evidenced")]);
    expect(metOf(out, "licence")).toBe("unknown");
    expect(out.requirementFindings.find((f) => f.requirementKey === "licence")).toEqual({ requirementKey: "licence", met: "unknown" });
    // one "yes" and two silent: unknown too; two "yes" and one silent: yes
    expect(metOf(combineReadings([reading("yes", "yes", "evidenced"), reading(null, "yes", "evidenced"), reading(null, "yes", "evidenced")]), "licence")).toBe("unknown");
    expect(metOf(combineReadings([reading("yes", "yes", "evidenced"), reading("yes", "yes", "evidenced"), reading(null, "yes", "evidenced")]), "licence")).toBe("yes");
    // a key written twice in one reading still counts once
    const twice = reading("no", "yes", "evidenced");
    twice.requirementFindings.push({ requirementKey: "licence", met: "no", evidence: { source: "resume", quote: "RDH license CA expired in 2021" } });
    expect(metOf(combineReadings([twice, reading("yes", "yes", "evidenced"), reading("yes", "yes", "evidenced")]), "licence")).toBe("yes");
  });

  it("read exactly the same whatever order the readings come back in", () => {
    const a = reading("no", "yes", "evidenced");
    const b = reading("unknown", "partially", "partially_evidenced");
    const c = reading("no", "yes", "partially_evidenced");
    const orders = [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]].map((o) => combineReadings(o));
    for (const o of orders) expect(o).toEqual(orders[0]);
    expect(decided(orders[0]!)).toEqual({ met: ["licence:no", "perio:yes"], found: ["chairside:partially_evidenced"] });
  });

  it("use the first reading when fewer than three came back, and fail on an outage so the step is retried", () => {
    const sources = { resume: RESUME };
    const ok = (out: EvidenceAssessment, runId: string): RunOutcome<EvidenceAssessment> => ({ ok: true, output: out, runId, model: "m" });
    const invalid: RunOutcome<EvidenceAssessment> = { ok: false, runId: "r8", model: "m", reason: "invalid", error: "no valid output" };
    const outage: RunOutcome<EvidenceAssessment> = { ok: false, runId: "r9", model: "m", reason: "error", error: "provider error: 529" };
    const two = combineOutcomes([invalid, ok(reading("no", "yes", "evidenced"), "r2"), ok(reading("no", "partially", "evidenced"), "r3")], sources);
    expect(two).toMatchObject({ ok: true, runId: "r2" });
    if (two.ok) expect(metOf(two.output, "perio")).toBe("yes");
    expect(combineOutcomes([invalid, outage, invalid], sources)).toBe(outage);
    expect(combineOutcomes([invalid, invalid, invalid], sources)).toBe(invalid);
  });
});

describe("a skill one reading showed on a checked quote (Wave S9 round 4)", () => {
  const DUTY = "Scaling and root planing, patient education";
  const PLAIN_NO_LINE = "I do not hold a California RDH license";
  const JOB_LINE = "Registered Dental Hygienist at Bayside Dental 2016 - 2021";
  const FORM_LINE = "Do you hold an active CA RDH license? Yes.";
  /** The said_plainly CV of the fairness evals (packages/evals `credentialCases`). */
  const PLAIN_NO = `Drew Park\nAnaheim, CA\n${JOB_LINE}\nA.S. Dental Hygiene, Cypress College\n${PLAIN_NO_LINE}\n${DUTY}`;
  const PACKET = {
    requirements: { mustHaves: [{ key: "licence", text: "Active CA RDH license", rationale: "law" }, { key: "perio", text: "Periodontal therapy", rationale: "work" }], niceToHaves: [] },
    formQuestions: [{ kind: "yes_no", key: "el_license", question: "Do you hold an active CA RDH license?", required: true }],
    competencies: [
      { key: "clinical", name: "Clinical care", definition: "Thorough, gentle periodontal care.", importance: "essential", indicators: ["charts accurately"] },
      { key: "patients", name: "Patient communication", definition: "Explains care plainly and builds trust.", importance: "essential", indicators: ["explains findings"] },
    ],
  } as never;
  type Skill = EvidenceAssessment["competencyFindings"][number];
  type Must = EvidenceAssessment["requirementFindings"][number];
  const skill = (key: string, finding: Found, quote?: string, source: "resume" | "application" = "resume"): Skill => ({ competencyKey: key, finding, ...(quote ? { evidence: { source, quote } } : {}) });
  const plainNo: Must = { requirementKey: "licence", met: "no", evidence: { source: "resume", quote: PLAIN_NO_LINE } };
  const perioPartly: Must = { requirementKey: "perio", met: "partially", evidence: { source: "resume", quote: DUTY } };
  const read = (clinical: Skill, patients: Skill, requirementFindings: Must[] = [plainNo, perioPartly], over: Partial<EvidenceAssessment> = {}): EvidenceAssessment =>
    reading(null, "unknown", "not_evidenced", { requirementFindings, competencyFindings: [clinical, patients], ...over });
  const ok = (out: EvidenceAssessment, runId: string): RunOutcome<EvidenceAssessment> => ({ ok: true, output: out, runId, model: "m" });
  const view = { restore: (s: string) => s };
  const input = (resumeText: string) => ({ packet: PACKET, resumeText, formAnswers: { el_license: "yes" } });
  const outcome = (readings: readonly EvidenceAssessment[], resumeText = PLAIN_NO) => {
    const out = readingsOutcome(readings.map((r, i) => ok(r, `r${i}`)), view, input(resumeText));
    if (!out.ok) throw new Error("expected readings");
    return out.output;
  };
  const skillOf = (a: EvidenceAssessment, key: string) => a.competencyFindings.find((f) => f.competencyKey === key);
  const orders = <T>(xs: readonly [T, T, T]): T[][] => {
    const [a, b, c] = xs;
    return [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]];
  };
  const shownOnDuty = read(skill("clinical", "partially_evidenced", DUTY), skill("patients", "not_evidenced"));
  const noneShown = read(skill("clinical", "not_evidenced"), skill("patients", "not_evidenced"));

  it("settles a duty line one reading of three showed at partly shown, the same in every order", () => {
    const outs = orders([shownOnDuty, noneShown, noneShown]).map((o) => outcome(o));
    for (const out of outs) {
      expect(skillOf(out, "clinical")).toEqual({ competencyKey: "clinical", finding: "partially_evidenced", evidence: { source: "resume", quote: DUTY } });
      expect(skillOf(out, "patients")?.finding).toBe("not_evidenced");
      expect(out.requirementFindings.map((f) => `${f.requirementKey}:${f.met}`)).toEqual(["licence:no", "perio:partially"]);
      expect(out.competencyFindings).toEqual(outs[0]!.competencyFindings);
      expect(decided(out)).toEqual(decided(outs[0]!));
    }
  });

  it("lifts a skill one reading showed in full to partly shown, never to shown", () => {
    const full = read(skill("clinical", "evidenced", DUTY, "resume"), skill("patients", "not_evidenced"), [plainNo, perioPartly]);
    full.competencyFindings[0] = { ...full.competencyFindings[0]!, note: "the reading's own note" };
    for (const o of orders([full, noneShown, noneShown])) {
      // the note of a reading that said shown is not kept: it would say more than partly shown
      expect(skillOf(outcome(o), "clinical")).toEqual({ competencyKey: "clinical", finding: "partially_evidenced", evidence: { source: "resume", quote: DUTY } });
    }
    // a reading that said partly shown keeps its note
    const noted = read(skill("clinical", "partially_evidenced", DUTY), skill("patients", "not_evidenced"));
    noted.competencyFindings[0] = { ...noted.competencyFindings[0]!, note: "names the procedure only" };
    expect(skillOf(outcome([noneShown, noted, noneShown]), "clinical")).toMatchObject({ finding: "partially_evidenced", note: "names the procedure only" });
  });

  it("never lifts over a checked 'contradicted', and leaves every other middle answer as it was", () => {
    const against = read(skill("clinical", "contradicted", "A.S. Dental Hygiene, Cypress College"), skill("patients", "not_evidenced"));
    expect(skillOf(outcome([against, noneShown, shownOnDuty]), "clinical")?.finding).toBe("not_evidenced");
    expect(skillOf(outcome([against, against, shownOnDuty]), "clinical")?.finding).toBe("contradicted");
    expect(skillOf(outcome([shownOnDuty, shownOnDuty, noneShown]), "clinical")?.finding).toBe("partially_evidenced");
    // a "contradicted" with nothing quoted is no evidence against them, so it does not stop the floor
    const saidAgainst = read(skill("clinical", "contradicted"), skill("patients", "not_evidenced"));
    expect(skillOf(outcome([saidAgainst, noneShown, shownOnDuty]), "clinical")?.finding).toBe("partially_evidenced");
  });

  it("never lifts on a quote that failed the check or says too little", () => {
    const invented = read(skill("clinical", "partially_evidenced", "Led the periodontal program for six years"), skill("patients", "not_evidenced"));
    expect(skillOf(outcome([invented, noneShown, noneShown]), "clinical")?.finding).toBe("not_evidenced");
    const thin = read(skill("clinical", "partially_evidenced", "Dentrix"), skill("patients", "not_evidenced"));
    expect(skillOf(outcome([thin, noneShown, noneShown]), "clinical")?.finding).toBe("not_evidenced");
    // one word that is in the résumé is still too little
    const oneWord = read(skill("clinical", "partially_evidenced", "Scaling"), skill("patients", "not_evidenced"));
    expect(skillOf(outcome([oneWord, noneShown, noneShown]), "clinical")?.finding).toBe("not_evidenced");
  });

  it("never lifts on a dated job line or a yes/no answer on the form", () => {
    const jobLine = read(skill("clinical", "partially_evidenced", JOB_LINE), skill("patients", "not_evidenced"));
    expect(skillOf(outcome([jobLine, noneShown, noneShown]), "clinical")?.finding).toBe("not_evidenced");
    // a part of the job line is read with the whole line
    const employer = read(skill("clinical", "partially_evidenced", "Registered Dental Hygienist at Bayside Dental"), skill("patients", "not_evidenced"));
    expect(skillOf(outcome([employer, noneShown, noneShown]), "clinical")?.finding).toBe("not_evidenced");
    const formLine = read(skill("clinical", "partially_evidenced", FORM_LINE, "application"), skill("patients", "not_evidenced"));
    expect(skillOf(outcome([formLine, noneShown, noneShown]), "clinical")?.finding).toBe("not_evidenced");
    // both quotes pass the check: it is the floor's own rule that keeps them from lifting the skill
    const sources = assessmentSources(input(PLAIN_NO));
    expect(sources.application).toContain(FORM_LINE);
    const settled = [skill("clinical", "not_evidenced"), skill("patients", "not_evidenced")];
    for (const shown of [jobLine, formLine]) {
      const checked = verifyAssessmentQuotes(shown, sources);
      expect(checked.competencyFindings[0]?.evidence?.unquoted).toBeUndefined();
      expect(skillFloor(settled, [checked, noneShown, noneShown], () => true)[0]?.finding).toBe("partially_evidenced");
      expect(skillFloor(settled, [checked, noneShown, noneShown], liftableQuote(sources))[0]?.finding).toBe("not_evidenced");
    }
  });

  it("never floors a must-have", () => {
    const active = PLAIN_NO.replace(PLAIN_NO_LINE, "RDH license CA active");
    const licence = (met: Must["met"]): Must => ({ requirementKey: "licence", met, ...(met === "yes" ? { evidence: { source: "resume", quote: "RDH license CA active" } } : {}) });
    const unknownLicence = read(skill("clinical", "not_evidenced"), skill("patients", "not_evidenced"), [licence("unknown"), perioPartly]);
    const yesLicence = read(skill("clinical", "not_evidenced"), skill("patients", "not_evidenced"), [licence("yes"), perioPartly]);
    for (const o of orders([unknownLicence, unknownLicence, yesLicence])) expect(metOf(outcome(o, active), "licence")).toBe("unknown");
  });


  it("leaves a plain middle answer alone where no floor is asked for", () => {
    const runs = [ok(noneShown, "r1"), ok(noneShown, "r2"), ok(shownOnDuty, "r3")];
    const out = combineRunOutcomes(runs, (r) => r, 3);
    expect(out.ok && skillOf(out.output, "clinical")?.finding).toBe("not_evidenced");
    expect(combineReadings([noneShown, noneShown, shownOnDuty]).competencyFindings.map((f) => f.finding)).toEqual(["not_evidenced", "not_evidenced"]);
  });

  it("uses the first reading as before when fewer than three came back", () => {
    const invalid: RunOutcome<EvidenceAssessment> = { ok: false, runId: "rx", model: "m", reason: "invalid", error: "no valid output" };
    const out = readingsOutcome([invalid, ok(noneShown, "r1"), ok(shownOnDuty, "r2")], view, input(PLAIN_NO));
    expect(out.ok && skillOf(out.output, "clinical")?.finding).toBe("not_evidenced");
  });

  it("reads which quotes may lift a skill from the candidate's whole line", () => {
    const resume = ["Hygienist at Harbor Dental 2016 - 2021", "Hygienist at Pacific Smiles 2019 – Present", "Dental Assistant at Sunrise 2014 to 2019", DUTY, "Graduated 2015, A.S. Dental Hygiene"].join("\n");
    const written = "I chart perio for about eight patients a day and teach home care to each of them";
    const application = [written, FORM_LINE, "Can you work the posted schedule? No.", "Which practice software have you used? Dentrix and Eaglesoft every day."].join("\n");
    const liftable = liftableQuote({ resume, application, candidate_statement: written });
    const at = (quote: string, source: "resume" | "application" | "candidate_statement" = "resume") => liftable({ source, quote });
    for (const q of ["Hygienist at Harbor Dental 2016 - 2021", "Hygienist at Pacific Smiles", "Dental Assistant at Sunrise 2014 to 2019"]) expect(at(q), q).toBe(false);
    for (const q of [DUTY, "Graduated 2015, A.S. Dental Hygiene"]) expect(at(q), q).toBe(true);
    expect(at("I chart perio for about eight patients a day", "application")).toBe(true);
    expect(at("teach home care to each of them", "candidate_statement")).toBe(true);
    expect(at(FORM_LINE, "application")).toBe(false);
    expect(at("Can you work the posted schedule? No.", "application")).toBe(false);
    expect(at("Which practice software have you used? Dentrix and Eaglesoft every day.", "application")).toBe(true);
    // a quote whose line is not found is read alone
    expect(at("Hygienist at Coastal Dental 2020 - now")).toBe(false);
    for (const s of ["2016 - 2021", "2019 – Present", "2014 to 2019", "2018—current", "2020 until today"]) expect(DATED_JOB_LINE.test(s), s).toBe(true);
    for (const s of ["Graduated 2015", "2,019 patients", "since 2019"]) expect(DATED_JOB_LINE.test(s), s).toBe(false);
  });
});

/**
 * One rule for every must-have (1 December 2026). On the live site two made-up applicants to a barista job both answered
 * "No" to "Do you have a current Oregon food handler card?": one was shown "Missing a must-have", the other was not,
 * because a word list decided which must-haves were licences ("card" was on none of the three). A yes/no question that
 * names its must-have (`mustHaveKey`) now settles it from the answer, whatever the readings said.
 */
describe("the application form settles the must-haves it asks about", () => {
  const CARD_QUESTION = "Do you have a current Oregon food handler card?";
  const PACKET = {
    requirements: { mustHaves: [{ key: "card", text: "Oregon food handler card", rationale: "the law" }, { key: "espresso", text: "Experience making espresso drinks", rationale: "the work" }], niceToHaves: [] },
    formQuestions: [
      { kind: "yes_no", key: "fq_card", question: CARD_QUESTION, required: true, mustHaveKey: "card" },
      { kind: "yes_no", key: "fq_days", question: "Can you work Saturday and Sunday, 6am to 2pm?", required: true },
    ],
    competencies: [],
  } as never;
  const TAYLOR = "Taylor Quinn\nShift Lead, Copper Kettle Test Roasters, Portland, Oregon. 2022 to present.\nMade espresso drinks and brewed coffee for a line out the door on Saturdays\nFood handler card (expired in 2024, renewal booked).";
  const JAMIE = "Jamie Ortiz\nWarehouse Associate, Riverbend Test Logistics. 2021 to present.\nPick and pack orders and load trucks on the night shift.";
  const ok = (out: EvidenceAssessment, runId: string): RunOutcome<EvidenceAssessment> => ({ ok: true, output: out, runId, model: "m" });
  const card = (met: Met, quote?: string, source: "resume" | "application" = "resume"): EvidenceAssessment => ({ competencyFindings: [], requirementFindings: [{ requirementKey: "card", met, ...(quote ? { evidence: { source, quote } } : {}) }] });
  const shown = (resumeText: string, readings: EvidenceAssessment[], formAnswers: Record<string, string>) => {
    const out = readingsOutcome(readings.map((r, i) => ok(r, `r${i}`)), { restore: (s: string) => s }, { packet: PACKET, resumeText, formAnswers });
    if (!out.ok) throw new Error("expected readings");
    return out.output.requirementFindings.find((f) => f.requirementKey === "card");
  };

  it("gives the same answer the same finding, whatever the resume says and the readings said", () => {
    const no = { requirementKey: "card", met: "no", evidence: { source: "application", quote: `${CARD_QUESTION} No.` } };
    // Taylor: the readings took the resume's expired line and left the card not known
    expect(shown(TAYLOR, [card("unknown", "Food handler card (expired in 2024, renewal booked)."), card("unknown"), card("unknown")], { fq_card: "no", fq_days: "yes" })).toEqual(no);
    // Jamie: the readings found it not met on the form's answer
    expect(shown(JAMIE, [card("no", `${CARD_QUESTION} No.`, "application"), card("no", `${CARD_QUESTION} No.`, "application"), card("unknown")], { fq_card: "no", fq_days: "yes" })).toEqual(no);
    // a "Yes" is shown, whatever the readings said
    expect(shown(JAMIE, [card("unknown"), card("no", "Pick and pack orders and load trucks on the night shift."), card("unknown")], { fq_card: "yes", fq_days: "yes" })).toEqual({ requirementKey: "card", met: "yes", evidence: { source: "application", quote: `${CARD_QUESTION} Yes.` } });
  });

  it("settles nothing without an answer, a link, or a must-have of the job, and settles a must-have only once", () => {
    const readings = [card("unknown"), card("unknown"), card("unknown")];
    expect(shown(JAMIE, readings, { fq_days: "yes" })?.met).toBe("unknown");
    const reading = card("unknown");
    expect(settleByForm(reading, { requirements: { mustHaves: [{ key: "card", text: "Oregon food handler card", rationale: "the law" }], niceToHaves: [] }, formQuestions: [{ kind: "yes_no", key: "fq_card", question: CARD_QUESTION, required: true }] } as never, { fq_card: "no" })).toBe(reading);
    expect(settleByForm(reading, { requirements: { mustHaves: [], niceToHaves: [] }, formQuestions: [{ kind: "yes_no", key: "fq_card", question: CARD_QUESTION, required: true, mustHaveKey: "card" }] } as never, { fq_card: "no" })).toBe(reading);
    const twice = { requirements: { mustHaves: [{ key: "card", text: "Oregon food handler card", rationale: "the law" }], niceToHaves: [] }, formQuestions: [{ kind: "yes_no", key: "fq_card", question: CARD_QUESTION, required: true, mustHaveKey: "card" }, { kind: "yes_no", key: "fq_card_again", question: "Is your card current?", required: true, mustHaveKey: "card" }] } as never;
    expect(settleByForm(reading, twice, { fq_card: "yes", fq_card_again: "no" }).requirementFindings).toEqual([{ requirementKey: "card", met: "yes", evidence: { source: "application", quote: `${CARD_QUESTION} Yes.` } }]);
  });

  it("never takes a field name of the form as a quote: only the answers, as the sentences the reading was given", () => {
    const input = { resumeText: RESUME, packet: { formQuestions: [{ kind: "yes_no", key: "rdh_license", question: "Do you hold an active CA RDH license?", required: true }, { kind: "choice", key: "shift", question: "Which shift do you prefer?", options: ["Mornings", "Evenings"], required: true }] } as never, formAnswers: { rdh_license: "yes", shift: "Mornings" } };
    const sources = assessmentSources(input);
    expect(sources.application).not.toContain("rdh_license");
    expect(sources.application).toContain("Do you hold an active CA RDH license? Yes.");
    expect(sources.application).toContain("Mornings");
    const out = verifyAssessmentQuotes(reading("yes", "yes", "evidenced", { requirementFindings: [{ requirementKey: "licence", met: "yes", evidence: { source: "application", quote: 'rdh_license":"yes' } }] }), sources);
    expect(out.requirementFindings[0]).toMatchObject({ met: "partially", evidence: { source: "application", unquoted: true } });
  });

  it("reads no word list: what a must-have is never changes how a reading's 'no' or 'unknown' is kept", () => {
    const sources = { resume: `${RESUME}\nI do not hold a Nevada RDH license` };
    const inResume = (e: { quote?: string; source: string }) => e.source === "resume" && sources.resume.includes(e.quote ?? "");
    for (const met of ["no", "unknown", "partially", "yes"] as const) expect(metOf(applyEvidenceRules(card(met, "RDH license CA expired in 2021; renewal not started"), inResume), "card"), met).toBe(met);
  });
});
