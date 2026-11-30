import { describe, expect, it } from "vitest";

import { checkGate1 } from "../../src/draft/gate1.js";
import type { KnownFact, ResearchFinding } from "../../src/research/notes.js";

const NOW = new Date("2026-11-29T12:00:00.000Z");

function finding(overrides: Partial<ResearchFinding> = {}): ResearchFinding {
  return {
    claim: "The local council approved funding for a new community library.",
    date: "2026-11-29T11:00:00.000Z",
    sourceTitle: "Council approves library funding",
    sourceUrl: "https://example.invalid/news/council-library",
    ...overrides,
  };
}

function knownFact(overrides: Partial<KnownFact> = {}): KnownFact {
  return {
    claim: "The local council approved funding for a new community library.",
    normalizedClaim:
      "the local council approved funding for a new community library.",
    recordedAt: "2026-11-28T12:00:00.000Z",
    sourceUrl: "https://example.invalid/news/council-library",
    ...overrides,
  };
}

describe("checkGate1", () => {
  it("passes a fresh finding from an ordinary source", () => {
    const result = checkGate1([finding()], [], NOW);

    expect(result.total).toBe(1);
    expect(result.passing).toBe(1);
    expect(result.verdicts[0]?.passed).toBe(true);
    expect(result.verdicts[0]?.reasons).toEqual([]);
  });

  it("drops a finding older than 24 hours as stale", () => {
    const result = checkGate1(
      [finding({ date: "2026-11-28T10:00:00.000Z" })],
      [],
      NOW,
    );

    expect(result.passing).toBe(0);
    expect(result.verdicts[0]?.passed).toBe(false);
    expect(result.verdicts[0]?.reasons).toContain("stale");
  });

  it("passes a finding 23 hours old and drops one 25 hours old", () => {
    const result = checkGate1(
      [
        finding({ date: "2026-11-28T13:00:00.000Z" }),
        finding({
          claim: "A second fresh claim about the same council meeting.",
          date: "2026-11-28T11:00:00.000Z",
        }),
      ],
      [],
      NOW,
    );

    expect(result.verdicts[0]?.passed).toBe(true);
    expect(result.verdicts[1]?.passed).toBe(false);
    expect(result.verdicts[1]?.reasons).toContain("stale");
  });

  it("drops a finding whose date cannot be parsed: freshness is unverifiable", () => {
    const result = checkGate1([finding({ date: "sometime last week" })], [], NOW);

    expect(result.passing).toBe(0);
    expect(result.verdicts[0]?.reasons).toContain("stale");
  });

  it("drops a finding that exactly duplicates a known fact", () => {
    const result = checkGate1([finding()], [knownFact()], NOW);

    expect(result.passing).toBe(0);
    expect(result.verdicts[0]?.reasons).toContain("duplicate");
  });

  it("drops a paraphrase of a known fact as similar (same claim, different words)", () => {
    const known = knownFact({
      claim: "The finance ministry announced a budget deficit of 2 billion dollars.",
      normalizedClaim:
        "the finance ministry announced a budget deficit of 2 billion dollars.",
      sourceUrl: "https://example.invalid/news/budget",
    });
    const paraphrase = finding({
      claim: "Finance ministry announces budget deficit of 2 billion dollars.",
      date: "2026-11-29T11:00:00.000Z",
      sourceUrl: "https://example.invalid/other/budget-story",
    });

    const result = checkGate1([paraphrase], [known], NOW);

    expect(result.passing).toBe(0);
    expect(result.verdicts[0]?.reasons).toContain("similar");
  });

  it("does not flag two claims as similar when their numbers differ", () => {
    const known = knownFact({
      claim: "Unemployment rose to 6.8 percent in October.",
      normalizedClaim: "unemployment rose to 6.8 percent in october.",
      sourceUrl: "https://example.invalid/news/jobs",
    });
    const differentNumber = finding({
      claim: "Unemployment rose to 7.1 percent in October.",
      date: "2026-11-29T11:00:00.000Z",
      sourceUrl: "https://example.invalid/news/jobs-november",
    });

    const result = checkGate1([differentNumber], [known], NOW);

    expect(result.passing).toBe(1);
    expect(result.verdicts[0]?.reasons).not.toContain("similar");
  });

  it("passes an unrelated claim even when known facts exist", () => {
    const known = knownFact({
      claim: "The finance ministry announced a budget deficit of 2 billion dollars.",
      normalizedClaim:
        "the finance ministry announced a budget deficit of 2 billion dollars.",
      sourceUrl: "https://example.invalid/news/budget",
    });
    const unrelated = finding({
      claim: "The football club signed a new striker for the winter season.",
      date: "2026-11-29T11:00:00.000Z",
      sourceUrl: "https://example.invalid/news/football",
    });

    const result = checkGate1([unrelated], [known], NOW);

    expect(result.passing).toBe(1);
  });

  it("drops a finding from Wikipedia as an official/reference source", () => {
    const result = checkGate1(
      [
        finding({
          sourceUrl: "https://en.wikipedia.org/wiki/Some_election",
          sourceTitle: "Some election - Wikipedia",
        }),
      ],
      [],
      NOW,
    );

    expect(result.passing).toBe(0);
    expect(result.verdicts[0]?.reasons).toContain("official-source");
  });

  it("drops a finding from a government statistics domain", () => {
    const result = checkGate1(
      [
        finding({
          sourceUrl: "https://www150.statcan.gc.ca/n1/daily-quotidien/261106/dq261106a-eng.htm",
        }),
      ],
      [],
      NOW,
    );

    expect(result.passing).toBe(0);
    expect(result.verdicts[0]?.reasons).toContain("official-source");
  });

  it("drops a finding whose claim reports a public poll", () => {
    const result = checkGate1(
      [
        finding({
          claim: "A new poll shows the leading party at 40 percent, up two points.",
        }),
      ],
      [],
      NOW,
    );

    expect(result.passing).toBe(0);
    expect(result.verdicts[0]?.reasons).toContain("poll-or-survey");
  });

  it("drops a finding whose source title names a survey", () => {
    const result = checkGate1(
      [
        finding({
          claim: "Voters say the economy is their top concern this winter.",
          sourceTitle: "National voter survey, November 2026",
        }),
      ],
      [],
      NOW,
    );

    expect(result.passing).toBe(0);
    expect(result.verdicts[0]?.reasons).toContain("poll-or-survey");
  });

  it("counts passing findings across a mixed batch and lists every reason", () => {
    const result = checkGate1(
      [
        finding(),
        finding({
          claim: "A new poll shows the leading party at 40 percent.",
          date: "2026-11-28T10:00:00.000Z",
        }),
      ],
      [],
      NOW,
    );

    expect(result.total).toBe(2);
    expect(result.passing).toBe(1);
    expect(result.verdicts[1]?.passed).toBe(false);
    expect(result.verdicts[1]?.reasons).toContain("stale");
    expect(result.verdicts[1]?.reasons).toContain("poll-or-survey");
  });

  it("passes with zero findings: there is nothing to drop", () => {
    const result = checkGate1([], [], NOW);

    expect(result.total).toBe(0);
    expect(result.passing).toBe(0);
  });
});
