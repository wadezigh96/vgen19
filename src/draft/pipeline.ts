/**
 * The draft pipeline: research plus drafting plus self-review for one
 * market, end to end (spec story 19).
 *
 * The pipeline takes an injected `submit` function in its deps. The
 * real submitter arrives in ticket 06; ticket 07 wires it into the
 * mining cycle. Until then the seam exists so the dry-run guarantee
 * is testable: when dry-run mode is on, the pipeline MUST NOT call
 * `submit` under any circumstances, and a rejected draft is never
 * submitted even outside dry-run mode. Only an approved draft in a
 * non-dry-run run is submitted, and its status is then recorded as
 * `submitted`.
 *
 * Notes may be provided (the `draft` command reuses stored notes);
 * otherwise the research loop runs first and its notes are saved.
 * The known-facts snapshot for the novelty check is taken before any
 * research in this run: known facts are only the facts of drafts
 * already submitted, so this run's own findings are never in it and
 * no exclusion workaround is needed.
 */

import type { Market } from "../delphi/types.js";
import type { MemoryStore } from "../memory/store.js";
import type { ResearchNotes } from "../research/notes.js";
import { researchMarket, type ResearcherLimits } from "../research/index.js";
import type { ReadPageFn } from "../research/index.js";
import type { SearchProvider } from "../search/types.js";
import { draftEvidence } from "./drafter.js";
import { reviewDraft } from "./review.js";
import {
  allowsEliteAutoSubmit,
  runSelfCritique,
} from "./self-critique.js";
import type {
  DraftModel,
  EvidenceDraft,
  SelfCritique,
} from "./types.js";
import { errorMessage } from "../util.js";

/** Sends one approved draft to Delphi. Ticket 06 provides the real one. */
export type DraftSubmitter = (draft: EvidenceDraft) => Promise<void>;

/**
 * Gate 3's outcome for one draft: `passed` when the second provider
 * agreed the draft is send-worthy, `failed` when it disagreed,
 * `skipped` when Gate 3 never ran (no second reviewer configured,
 * the first review already failed, or the second review errored —
 * an error is a skip, never a block, so the draft proceeds on
 * Gates 1+2).
 */
export type Gate3Outcome =
  | { outcome: "passed" }
  | { outcome: "failed" }
  | { outcome: "skipped"; reason: string };

export interface DraftPipelineDeps {
  /** The market to draft evidence for. */
  market: Market;
  /** Memory store: notes, known facts, and drafts live here. */
  store: MemoryStore;
  /** Routed model client, used for extraction, drafting, and judging. */
  model: DraftModel;
  /**
   * Gate 3's second reviewer: a DIFFERENT provider's client (Groq
   * reviews Gemini drafts), used to re-review a draft the first
   * reviewer passed. Omit it to run Gates 1+2 only — the draft
   * proceeds, Gate 3 is recorded as skipped, and nothing errors.
   */
  secondReviewModel?: DraftModel;
  /** Search provider, required when no notes are provided. */
  search?: SearchProvider;
  /** Page reader, required when no notes are provided. */
  readPage?: ReadPageFn;
  /** Bounds for the research loop, when it runs. */
  researcherLimits?: ResearcherLimits;
  /**
   * Pre-loaded research notes. When provided, the research loop is
   * skipped and drafting starts from these notes.
   */
  notes?: ResearchNotes;
  /**
   * Submitter to call for an approved draft outside dry-run mode.
   * Never called in dry-run mode, and never called for a rejected
   * draft. Omit it to draft and review without submitting.
   */
  submit?: DraftSubmitter;
  /** When true, draft and review without ever submitting. Default false. */
  dryRun?: boolean;
  /** Self-review pass threshold. Defaults to 0.7. */
  passThreshold?: number;
  /** Clock seam for timestamps. */
  now?: () => Date;
  /** Id generator seam for the draft id. */
  createId?: () => string;
}

export type DraftPipelineResult =
  | {
      outcome: "drafted";
      /** The reviewed draft, saved in memory. */
      draft: EvidenceDraft;
      /** The notes the draft was built from. */
      notes: ResearchNotes;
      /** Gate 3's outcome for this draft. */
      gate3: Gate3Outcome;
      /** True only when `submit` was called for this draft. */
      submitted: boolean;
    }
  | {
      outcome: "no-draft";
      /** Why no draft was produced, e.g. "no draft: no findings". */
      reason: string;
      /** The notes that held no findings. */
      notes: ResearchNotes;
    };

/**
 * Run research (unless notes are provided), drafting, and self-review
 * for one market. The draft is always saved with its score and
 * status; submission happens only for an approved draft outside
 * dry-run mode, when a submitter was injected.
 */
export async function runDraftPipeline(
  deps: DraftPipelineDeps,
): Promise<DraftPipelineResult> {
  const dryRun = deps.dryRun ?? false;

  // Novelty baseline: the facts known before this run. Taken before
  // any research, so this run's own findings never count as known.
  // Known facts are only ever the facts of drafts already submitted,
  // so the notes' own findings need no exclusion: a draft built from
  // already-submitted notes scores novel 0, as it should.
  const knownBefore = await deps.store.loadKnownFacts(deps.market.id);

  let notes: ResearchNotes;
  if (deps.notes !== undefined) {
    notes = deps.notes;
  } else {
    if (deps.search === undefined || deps.readPage === undefined) {
      throw new Error(
        `Cannot draft for market ${deps.market.id} without research notes: ` +
          "provide notes, or a search provider and a page reader so the " +
          "research loop can run.",
      );
    }
    notes = await researchMarket(deps.market, {
      limits: deps.researcherLimits,
      model: deps.model,
      now: deps.now,
      readPage: deps.readPage,
      search: deps.search,
      store: deps.store,
    });
    await deps.store.saveResearchNotes(notes);
  }

  const draft = await draftEvidence(notes, deps.model, {
    createId: deps.createId,
    now: deps.now,
  });
  if (draft === undefined) {
    return { notes, outcome: "no-draft", reason: "no draft: no findings" };
  }

  const score = await reviewDraft(draft, notes, deps.model, deps.store, {
    knownFacts: knownBefore,
    now: deps.now,
    passThreshold: deps.passThreshold,
  });
  draft.score = score;

  // Gate 3 (second-provider review): a draft the first reviewer
  // passed gets re-reviewed by a DIFFERENT provider, and is
  // send-worthy only when both agree. A second-review ERROR is a
  // skip, never a block: an unreachable reviewer must not kill a
  // good draft — only a completed fail verdict blocks sending.
  let gate3: Gate3Outcome;
  let finalPassed = score.passed;
  if (deps.secondReviewModel === undefined) {
    gate3 = {
      outcome: "skipped",
      reason:
        "No second reviewer was configured; the draft proceeds on Gates 1+2.",
    };
  } else if (!score.passed) {
    gate3 = {
      outcome: "skipped",
      reason: "The first review failed, so Gate 3 never ran.",
    };
  } else {
    try {
      const secondScore = await reviewDraft(
        draft,
        notes,
        deps.secondReviewModel,
        deps.store,
        {
          knownFacts: knownBefore,
          now: deps.now,
          passThreshold: deps.passThreshold,
        },
      );
      draft.secondScore = secondScore;
      gate3 = { outcome: secondScore.passed ? "passed" : "failed" };
      finalPassed = secondScore.passed;
    } catch (error) {
      gate3 = {
        outcome: "skipped",
        reason: `The second review failed (${errorMessage(error)}); proceeding on Gates 1+2.`,
      };
    }
  }

  draft.status = finalPassed ? "approved" : "rejected";

  // Gate 4 (Elite self-critique, ADR 0005): only drafts that passed
  // Gates 1-3 get critiqued — a rejected draft never spends the
  // call. The critique attaches to the draft and is saved with it,
  // so the cycle report and the submitter can both audit the
  // decision. A critique failure holds the draft for human review
  // (the critique module returns a wait record instead of throwing,
  // except for budget exhaustion, which still propagates).
  let selfCritique: SelfCritique | undefined;
  if (finalPassed) {
    selfCritique = await runSelfCritique(draft, notes, deps.model, deps.store, {
      knownFacts: knownBefore,
      now: deps.now,
    });
    draft.selfCritique = selfCritique;
  }

  await deps.store.saveDraft(draft);

  // The submit gate: only an approved draft whose Elite self-critique
  // authorizes an auto-submit, only outside dry-run mode, only when
  // a submitter was injected. A wait decision never reaches the
  // submitter at all; the submitter itself re-checks the decision
  // as the last gate before anything leaves the agent, so the resume
  // path and the manual submit command enforce the same rule. The
  // check uses the same predicate as the submitter, so the two
  // spellings of the authorization cannot drift.
  if (
    !dryRun &&
    deps.submit !== undefined &&
    finalPassed &&
    allowsEliteAutoSubmit(selfCritique)
  ) {
    await deps.submit(draft);
    draft.status = "submitted";
    await deps.store.saveDraft(draft);
    return { draft, gate3, notes, outcome: "drafted", submitted: true };
  }

  return { draft, gate3, notes, outcome: "drafted", submitted: false };
}
