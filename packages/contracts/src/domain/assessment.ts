import { z } from "zod";
import { Evidence } from "./common";

/**
 * The facts of a resume, read by AI once per application. The model reads; code verifies quotes. Every field has a
 * reader: the name is hidden from the two readings that score, the place decides a state's notice in the decision email,
 * and the positions, licences, certifications and skills are what the AI interview may say it saw on the resume; the
 * resume reading is not given them. A stored row of an earlier build also holds an email, a phone, a headline, education,
 * languages, anomalies, a confidence, the years of experience and a licence's number and expiry date; they are dropped
 * when it is parsed.
 */
export const ResumeExtraction = z.object({
  fullName: z.string().optional(),
  locationText: z.string().optional(),
  positions: z.array(z.object({
    title: z.string(),
    employer: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    current: z.boolean().default(false),
    summary: z.string().optional(),
    quote: z.string().optional(),
  })).default([]),
  licenses: z.array(z.object({ name: z.string(), jurisdiction: z.string().optional(), quote: z.string().optional() })).default([]),
  certifications: z.array(z.object({ name: z.string(), quote: z.string().optional() })).default([]),
  skills: z.array(z.string()).default([]),
});
export type ResumeExtraction = z.infer<typeof ResumeExtraction>;

/** One thing a reading says about the candidate, with where it came from. */
export const Finding = z.object({
  claim: z.string().min(1),
  evidence: Evidence,
});
export type Finding = z.infer<typeof Finding>;

/** The words every reading writes: what it found, in plain language. Code never reads a decision out of them. */
const ReadingWords = {
  summary: z.string().min(1),
  strengths: z.array(Finding).default([]),
  concerns: z.array(Finding).default([]),
  /** Open questions: what the reading could not tell, and why it matters. */
  unknowns: z.array(z.object({ question: z.string(), whyItMatters: z.string() })).default([]),
};

/**
 * The CV reading (AI task `triage.assess`): one finding per must-have and per skill of the job, each with the quote it
 * rests on, and nothing else. The model writes no number, no verdict, no recommendation and, since 1 December 2026, no
 * words of its own (a summary, strengths, concerns, open questions): taken from one of the three readings, they had
 * contradicted the findings the score is made of. The CV score is worked out in code from the findings (`cvScoreOf`).
 * A stored reading from before carries more fields, the words among them; they are dropped on parse.
 */
export const EvidenceAssessment = z.object({
  competencyFindings: z.array(z.object({
    competencyKey: z.string(),
    finding: z.enum(["evidenced", "partially_evidenced", "not_evidenced", "contradicted"]),
    evidence: Evidence.optional(),
    note: z.string().optional(),
  })).default([]),
  requirementFindings: z.array(z.object({
    requirementKey: z.string(),
    met: z.enum(["yes", "partially", "no", "unknown"]),
    evidence: Evidence.optional(),
  })).default([]),
});
export type EvidenceAssessment = z.infer<typeof EvidenceAssessment>;

/**
 * The AI interview's scorecard (AI task `screen.assess`): one finding per question the interview asked, and the words.
 * The interview score is worked out in code from `questionFindings` (`interviewScoreOf`). `finding`: one plain sentence
 * on what the answer showed. `meetsModelAnswer`: whether the answer met the job's standard for that question. Whether a
 * question was answered at all is read from the interview's own record, never asked of the model: a scorecard stored
 * before also holds `answered` for each question, which nothing read; it is dropped when parsed.
 */
export const ScreenAssessment = z.object({
  ...ReadingWords,
  questionFindings: z.array(z.object({
    questionKey: z.string(),
    finding: z.string(),
    evidence: Evidence.optional(),
    meetsModelAnswer: z.enum(["yes", "partially", "no", "unknown"]).default("unknown"),
  })).default([]),
});
export type ScreenAssessment = z.infer<typeof ScreenAssessment>;
