/**
 * Draft module: the evidence drafter, the strict draft validator, the
 * self-review judge, and the draft pipeline (research plus drafting
 * plus self-review, with a dry-run mode that never submits).
 */

export {
  DEFAULT_REVIEW_PASS_THRESHOLD,
  DraftValidationError,
  ELITE_AUTO_SUBMIT_MIN_CONFIDENCE,
  MAX_DRAFT_FILES,
  MAX_DRAFT_LINKS,
  MAX_DRAFT_NOTE_CHARS,
  MIN_DRAFT_LINKS,
  type DimensionScore,
  type DraftLink,
  type DraftModel,
  type DraftStatus,
  type EvidenceDraft,
  type ReviewScore,
  type RubricDimension,
  type SelfCritique,
  type SelfCritiqueDecision,
} from "./types.js";
export {
  allowsEliteAutoSubmit,
  deriveSelfCritiqueDecision,
  runSelfCritique,
  type RunSelfCritiqueOptions,
  type SelfCritiqueInputs,
} from "./self-critique.js";
export { draftEvidence, type DraftEvidenceOptions } from "./drafter.js";
export {
  runDraftPipeline,
  type DraftPipelineDeps,
  type DraftPipelineResult,
  type DraftSubmitter,
  type Gate3Outcome,
} from "./pipeline.js";
export {
  GATE1_MAX_SOURCE_AGE_MS,
  GATE1_SIMILARITY_THRESHOLD,
  checkGate1,
  describeGate1Reasons,
  type Gate1FindingVerdict,
  type Gate1Reason,
  type Gate1Result,
} from "./gate1.js";
export { reviewDraft, type ReviewDraftOptions } from "./review.js";
export { validateDraft } from "./validate.js";
