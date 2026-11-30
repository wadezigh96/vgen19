/**
 * Gate 1 — deterministic triage, no LLM, no external API.
 *
 * A finding passes Gate 1 only when it is fresh (under 24 hours old),
 * is not an exact or near duplicate of a fact already submitted, and
 * comes from a source class the duplicate analysis proved is
 * forecaster-visible (official/reference pages, public polls and
 * surveys). The rules come from `analisis-duplikat-21.md` (27 Nov
 * 2026): 21 of 25 submissions were judged duplicate even though the
 * facts were true — the forecaster had already swallowed them.
 *
 * Calibration — read this before tightening the gate: Gate 1 feeds
 * the review's `novel` dimension, it is NOT a hard gate. Three of the
 * eight accepted submissions (Canada, BLS, UK GDP) rest on official
 * statistics weeks old at submission time, so a hard "drop every
 * stale or official finding" rule would have rejected proven winners:
 * a duplicate costs nothing (it earns $0), but a blocked winner
 * loses up to $15 of settlement. A draft with no passing finding
 * scores novel 0, and the 0.7 mean threshold plus Gate 3 still filter
 * it — the gate biases against duplicates without unilaterally
 * killing syntheses of older data.
 *
 * What Gate 1 cannot check: "computations from public numbers"
 * (checklist item 4) is not detectable from source metadata — a
 * claim's arithmetic is a semantic property. That stays with Gate 2's
 * LLM judge (`noInventedFacts`, `relevant`) and the human approval
 * gate. Likewise the official-source list is deliberately narrow
 * (reference works and government domains): it cannot know that a
 * niche domain is somebody's official page, so false negatives
 * remain possible and the judge stays in the loop.
 */

import {
  knownFactKey,
  normalizeClaim,
  type KnownFact,
  type ResearchFinding,
} from "../research/notes.js";

/** A finding is fresh only while it is under 24 hours old. */
export const GATE1_MAX_SOURCE_AGE_MS = 24 * 60 * 60 * 1000;

/** Token-overlap bar for "same claim, different words". */
export const GATE1_SIMILARITY_THRESHOLD = 0.6;

/** Why one finding fails Gate 1. */
export type Gate1Reason =
  /** The finding is 24 hours old or more, or its date is unverifiable. */
  | "stale"
  /** The exact claim + source was already submitted. */
  | "duplicate"
  /** The claim restates a submitted fact in different words. */
  | "similar"
  /** The source is a reference work or a government/official domain. */
  | "official-source"
  /** The claim reports a public poll or survey. */
  | "poll-or-survey";

/** Gate 1's verdict for one finding. */
export interface Gate1FindingVerdict {
  finding: ResearchFinding;
  passed: boolean;
  reasons: Gate1Reason[];
}

/** Gate 1's verdict for a whole set of findings. */
export interface Gate1Result {
  /** Findings that passed every Gate 1 rule. */
  passing: number;
  /** Findings checked. */
  total: number;
  verdicts: Gate1FindingVerdict[];
}

/**
 * Host patterns that are certainly official or reference sources:
 * Wikipedia, and government domains. Deliberately narrow — see the
 * header note. A host that merely looks governmental is not listed.
 */
function isOfficialHost(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === "wikipedia.org" ||
    lower.endsWith(".wikipedia.org") ||
    lower === "gov" ||
    lower.endsWith(".gov") ||
    lower.includes(".gov.") ||
    lower.endsWith(".go.jp") ||
    lower.endsWith(".gouv.fr") ||
    lower.endsWith(".gc.ca") ||
    lower === "europa.eu" ||
    lower.endsWith(".europa.eu") ||
    lower.endsWith(".admin.ch")
  );
}

function isOfficialSource(sourceUrl: string): boolean {
  let host = "";
  try {
    host = new URL(sourceUrl).hostname;
  } catch {
    return false;
  }
  return isOfficialHost(host);
}

/** Word-boundary poll/survey terms, matched against claim, title, and URL. */
const POLL_PATTERN =
  /\b(poll|polls|polling|survey|surveys|survei|mrp)\b|opinion poll|jajak pendapat/i;

function isPollOrSurvey(finding: ResearchFinding): boolean {
  return (
    POLL_PATTERN.test(finding.claim) ||
    POLL_PATTERN.test(finding.sourceTitle ?? "") ||
    POLL_PATTERN.test(finding.sourceUrl)
  );
}

/** Age of a finding in milliseconds. Unparseable dates count as infinitely old. */
function findingAgeMs(finding: ResearchFinding, now: Date): number {
  if (finding.date.trim() === "") {
    return Number.POSITIVE_INFINITY;
  }
  const parsed = Date.parse(finding.date);
  if (Number.isNaN(parsed)) {
    return Number.POSITIVE_INFINITY;
  }
  return now.getTime() - parsed;
}

const STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "by", "for", "from",
  "has", "have", "had", "in", "into", "is", "it", "its", "not", "of", "on",
  "or", "per", "so", "than", "that", "the", "these", "this", "those", "to",
  "was", "were", "will", "with", "would",
]);

/** Content words of a claim: lowercased, split, stopwords dropped. */
function claimTokens(claim: string): Set<string> {
  const tokens = new Set<string>();
  for (const token of normalizeClaim(claim).split(/[^a-z0-9]+/)) {
    if (token.length < 2 || STOPWORDS.has(token)) {
      continue;
    }
    tokens.add(token);
  }
  return tokens;
}

/** Number literals in a claim ("6.8", "60", "2026"). */
function claimNumbers(claim: string): Set<string> {
  return new Set(normalizeClaim(claim).match(/\d+(?:[.,]\d+)?/g) ?? []);
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const value of a) {
    if (!b.has(value)) {
      return false;
    }
  }
  return true;
}

/**
 * Overlap coefficient between two claims: shared content words over
 * the smaller claim. Two claims with different numbers are never
 * similar — the numbers are the fact's payload, so "6.8%" and "7.1%"
 * are different facts even when every other word matches. Claims too
 * short to judge (under 4 content words) never count as similar.
 */
function claimsSimilar(a: string, b: string): boolean {
  const numbersA = claimNumbers(a);
  const numbersB = claimNumbers(b);
  if (numbersA.size > 0 && numbersB.size > 0 && !sameStringSet(numbersA, numbersB)) {
    return false;
  }
  const tokensA = claimTokens(a);
  const tokensB = claimTokens(b);
  const smaller = Math.min(tokensA.size, tokensB.size);
  if (smaller < 4) {
    return false;
  }
  let shared = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) {
      shared += 1;
    }
  }
  return shared / smaller >= GATE1_SIMILARITY_THRESHOLD;
}

function isSimilarToKnownFact(
  finding: ResearchFinding,
  knownFacts: readonly KnownFact[],
): boolean {
  return knownFacts.some((fact) => claimsSimilar(finding.claim, fact.claim));
}

/**
 * One-line summary of why findings were dropped, for the review
 * rationale: "1 stale, 2 overlap known facts". Empty when nothing
 * was dropped.
 */
export function describeGate1Reasons(reasons: readonly Gate1Reason[]): string {
  const labels: Record<Gate1Reason, string> = {
    stale: "stale",
    duplicate: "overlap known facts",
    similar: "similar to known facts",
    "official-source": "official source",
    "poll-or-survey": "public poll/survey",
  };
  const counts = new Map<string, number>();
  for (const reason of reasons) {
    const label = labels[reason];
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([label, count]) => `${count} ${label}`)
    .join(", ");
}

/**
 * Check every finding against Gate 1's deterministic rules. Pure:
 * no I/O, no model call, no clock besides the `now` passed in.
 */
export function checkGate1(
  findings: readonly ResearchFinding[],
  knownFacts: readonly KnownFact[],
  now: Date,
): Gate1Result {
  const knownKeys = new Set(
    knownFacts.map((fact) => knownFactKey(fact.claim, fact.sourceUrl)),
  );
  const verdicts: Gate1FindingVerdict[] = findings.map((finding) => {
    const reasons: Gate1Reason[] = [];
    if (findingAgeMs(finding, now) >= GATE1_MAX_SOURCE_AGE_MS) {
      reasons.push("stale");
    }
    if (knownKeys.has(knownFactKey(finding.claim, finding.sourceUrl))) {
      reasons.push("duplicate");
    } else if (isSimilarToKnownFact(finding, knownFacts)) {
      reasons.push("similar");
    }
    if (isOfficialSource(finding.sourceUrl)) {
      reasons.push("official-source");
    }
    if (isPollOrSurvey(finding)) {
      reasons.push("poll-or-survey");
    }
    return { finding, passed: reasons.length === 0, reasons };
  });
  return {
    passing: verdicts.filter((verdict) => verdict.passed).length,
    total: findings.length,
    verdicts,
  };
}
