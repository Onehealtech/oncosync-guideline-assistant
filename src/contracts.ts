import { z } from 'zod';

// #region context
export type FactStatus = 'confirmed' | 'unverified' | 'conflicting' | 'stale' | 'missing';

export interface FactProvenance {
  recordId: string;
  origin: 'manual' | 'interface' | 'ai_extracted';
  reportId: string | null;
  specimenId: string | null;
  bodySite: string | null;
  observedAt: string | null;   // ISO date the finding was true, not the date it was typed in
  recordedAt: string;
  verified: boolean;
}

export interface FactValue { value: string | number | boolean; unit: string | null; provenance: FactProvenance }

export interface Fact {
  key: string;
  status: FactStatus;
  current: FactValue | null;   // set only when one value can be stated without a clinical judgement
  all: FactValue[];            // every live record, newest first, so a conflict can be shown
  reason: string;              // plain-language cause of the status, shown in the UI
}

export interface PatientContext {
  snapshotId: string;
  asOf: string;
  focus: Focus;
  ageYears: number | null;     // derived server-side; date of birth never leaves Postgres
  facts: Record<string, Fact>;
  blocking: string[];          // fact keys that prevent a patient-specific answer for this focus
}
// #endregion context

// #region tools
export const Focus = z.enum(['treatment_pathways', 'workup', 'follow_up', 'missing_information']);
export type Focus = z.infer<typeof Focus>;

// Tool inputs. None contains a patient, tenant or clinician identifier, and .strict()
// rejects a call that tries to add one.
export const AskGuidelineInput = z.object({
  question: z.string().trim().min(5).max(500),
  focus: Focus,
}).strict();
export const CaseReadinessInput = z.object({ focus: Focus }).strict();
export const ExplainEvidenceInput = z.object({ item_number: z.number().int().min(1).max(20) }).strict();
export const EmptyInput = z.object({}).strict();

// One response shape for every tool, small enough that the agent has little to paraphrase.
export interface ToolReply {
  status: 'ready' | 'needs_clarification' | 'abstained' | 'pending' | 'unavailable';
  spoken_text: string;         // the only text the agent may say about this result
  on_screen: boolean;
}
// #endregion tools

// #region answer
// What the synthesis model must return. Anything else is rejected.
export const ModelClaim = z.object({
  text: z.string().min(1).max(600),
  chunk_ids: z.array(z.string()).min(1).max(6),
  fact_keys: z.array(z.string()).max(12),
}).strict();
export const ModelAnswer = z.object({
  can_answer: z.boolean(),
  headline: ModelClaim.nullable(),
  claims: z.array(ModelClaim).max(12),
  cannot_determine: z.array(z.string().max(300)).max(10),
}).strict();
export type ModelClaim = z.infer<typeof ModelClaim>;
export type ModelAnswer = z.infer<typeof ModelAnswer>;

export interface EvidenceChunk {
  chunkId: string; versionId: string; sectionId: string; headingPath: string[]; sourceLabel: string | null;
  contentType: string; content: string; pageStart: number; pageEnd: number;
  clinicalTags: Record<string, string[]>;   // empty unless a clinician reviewed them
}
// #endregion answer
