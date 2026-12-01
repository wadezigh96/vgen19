import { describe, expect, it } from "vitest";

import {
  allowsEliteAutoSubmit,
  deriveSelfCritiqueDecision,
  runSelfCritique,
} from "../../src/draft/self-critique.js";
import type {
  EvidenceDraft,
  SelfCritique,
} from "../../src/draft/types.js";
import { RoutedModelClient } from "../../src/llm/client.js";
import { FakeModelProvider } from "../../src/llm/fake.js";
import { BudgetExhaustedError } from "../../src/llm/types.js";
import { MemoryStore } from "../../src/memory/store.js";
import type { ResearchNotes } from "../../src/research/notes.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function critique(
  overrides: Partial<SelfCritique> = {},
): SelfCritique {
  return {
    critiquedAt: "2026-12-01T10:00:00.000Z",
    decision: "auto-submit",
    edgeClear: true,
    edgeConfidence: 90,
    fatalWeakness: false,
    primarySource: true,
    reason: "Local primary data the forecaster has not seen.",
    strengths: ["Primary local source."],
    weaknesses: [],
    ...overrides,
  };
}

describe("deriveSelfCritiqueDecision", () => {
  it("authorizes auto-submit only when all four conditions hold", () => {
    expect(
      deriveSelfCritiqueDecision({
        edgeClear: true,
        edgeConfidence: 80,
        fatalWeakness: false,
        primarySource: true,
      }),
    ).toBe("auto-submit");
    expect(
      deriveSelfCritiqueDecision({
        edgeClear: true,
        edgeConfidence: 100,
        fatalWeakness: false,
        primarySource: true,
      }),
    ).toBe("auto-submit");
  });

  it("waits when confidence is below 80, even by one point", () => {
    expect(
      deriveSelfCritiqueDecision({
        edgeClear: true,
        edgeConfidence: 79,
        fatalWeakness: false,
        primarySource: true,
      }),
    ).toBe("wait-for-review");
  });

  it("waits when the edge is not clear, however confident", () => {
    expect(
      deriveSelfCritiqueDecision({
        edgeClear: false,
        edgeConfidence: 95,
        fatalWeakness: false,
        primarySource: true,
      }),
    ).toBe("wait-for-review");
  });

  it("waits when the source is not primary, however confident", () => {
    expect(
      deriveSelfCritiqueDecision({
        edgeClear: true,
        edgeConfidence: 95,
        fatalWeakness: false,
        primarySource: false,
      }),
    ).toBe("wait-for-review");
  });

  it("waits when a fatal weakness exists, however confident", () => {
    expect(
      deriveSelfCritiqueDecision({
        edgeClear: true,
        edgeConfidence: 95,
        fatalWeakness: true,
        primarySource: true,
      }),
    ).toBe("wait-for-review");
  });

  it("waits on an invalid confidence instead of clamping it into a pass", () => {
    for (const edgeConfidence of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -5,
      101,
    ]) {
      expect(
        deriveSelfCritiqueDecision({
          edgeClear: true,
          edgeConfidence,
          fatalWeakness: false,
          primarySource: true,
        }),
      ).toBe("wait-for-review");
    }
  });
});

describe("allowsEliteAutoSubmit", () => {
  it("allows a stored auto-submit decision whose inputs still satisfy the bar", () => {
    expect(allowsEliteAutoSubmit(critique())).toBe(true);
  });

  it("never allows a missing self-critique (legacy drafts fail closed)", () => {
    expect(allowsEliteAutoSubmit(undefined)).toBe(false);
  });

  it("never allows a wait decision, even when the inputs would pass", () => {
    expect(
      allowsEliteAutoSubmit(critique({ decision: "wait-for-review" })),
    ).toBe(false);
  });

  it("never allows a tampered record: auto-submit decision with confidence below 80", () => {
    expect(
      allowsEliteAutoSubmit(critique({ edgeConfidence: 50 })),
    ).toBe(false);
  });

  it("never allows a tampered record: auto-submit decision with an unclear edge", () => {
    expect(allowsEliteAutoSubmit(critique({ edgeClear: false }))).toBe(
      false,
    );
  });

  it("never allows a tampered record: auto-submit decision with a fatal weakness", () => {
    expect(
      allowsEliteAutoSubmit(critique({ fatalWeakness: true })),
    ).toBe(false);
  });
});

const DRAFT: EvidenceDraft = {
  createdAt: "2026-12-01T10:00:00.000Z",
  files: [],
  id: "draft-1",
  links: [{ url: "https://example.invalid/news/local-council" }],
  marketId: "0x0000000000000000000000000000000000000001",
  note: "The local council published the count on 2026-12-01.",
  status: "approved",
};

const NOTES: ResearchNotes = {
  compacted: false,
  failedSources: [],
  fetchedAt: "2026-12-01T09:00:00.000Z",
  findings: [
    {
      claim: "The local council published the count on 2026-12-01.",
      date: "2026-12-01T09:00:00.000Z",
      sourceTitle: "Council count",
      sourceUrl: "https://example.invalid/news/local-council",
    },
  ],
  marketId: DRAFT.marketId,
  question: "Will the count exceed 100?",
};

function critiqueReply(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    edgeClear: true,
    edgeConfidence: 90,
    fatalWeakness: false,
    primarySource: true,
    reason: "Primary local data the forecaster has not seen.",
    strengths: ["Primary local source."],
    weaknesses: ["One source only."],
    ...overrides,
  });
}

async function tempStore(): Promise<MemoryStore> {
  const dir = await mkdtemp(join(tmpdir(), "vgen19-self-critique-test-"));
  return new MemoryStore(dir);
}

/** Wrap a fake provider as the routed client the pipeline uses. */
function modelFor(fake: FakeModelProvider): RoutedModelClient {
  return new RoutedModelClient({
    models: { primary: { fast: "fake-fast", strong: "fake-strong" } },
    primary: fake,
  });
}

describe("runSelfCritique", () => {
  it("returns an auto-submit critique when all four inputs pass", async () => {
    const store = await tempStore();
    const fake = new FakeModelProvider({
      script: [{ text: critiqueReply() }],
    });

    const result = await runSelfCritique(DRAFT, NOTES, modelFor(fake), store, {
      now: () => new Date("2026-12-01T10:00:00.000Z"),
    });

    expect(result.decision).toBe("auto-submit");
    expect(result.edgeConfidence).toBe(90);
    expect(result.edgeClear).toBe(true);
    expect(result.primarySource).toBe(true);
    expect(result.fatalWeakness).toBe(false);
    expect(result.critiquedAt).toBe("2026-12-01T10:00:00.000Z");
    expect(result.reason).toContain("Primary local data");
    expect(fake.calls).toHaveLength(1);
  });

  it("derives wait-for-review from the model's inputs, not from a claimed decision", async () => {
    const store = await tempStore();
    const fake = new FakeModelProvider({
      script: [{ text: critiqueReply({ edgeConfidence: 60 }) }],
    });

    const result = await runSelfCritique(DRAFT, NOTES, modelFor(fake), store);

    expect(result.decision).toBe("wait-for-review");
    expect(result.edgeConfidence).toBe(60);
  });

  it("fails closed on a model error: a wait record, never a throw", async () => {
    const store = await tempStore();
    const fake = new FakeModelProvider({
      script: [{ error: new Error("provider down") }],
    });

    const result = await runSelfCritique(DRAFT, NOTES, modelFor(fake), store);

    expect(result.decision).toBe("wait-for-review");
    expect(result.edgeConfidence).toBe(0);
    expect(result.fatalWeakness).toBe(true);
    expect(result.reason).toContain("provider down");
  });

  it("fails closed on an invalid reply: a wait record, never a throw", async () => {
    const store = await tempStore();
    const fake = new FakeModelProvider({
      script: [{ text: JSON.stringify({ edgeConfidence: "high" }) }],
    });

    const result = await runSelfCritique(DRAFT, NOTES, modelFor(fake), store);

    expect(result.decision).toBe("wait-for-review");
    expect(result.edgeConfidence).toBe(0);
  });

  it("fails closed on an out-of-range confidence in an otherwise valid reply", async () => {
    const store = await tempStore();
    const fake = new FakeModelProvider({
      script: [{ text: critiqueReply({ edgeConfidence: 150 }) }],
    });

    const result = await runSelfCritique(DRAFT, NOTES, modelFor(fake), store);

    expect(result.decision).toBe("wait-for-review");
  });

  it("never rounds a sub-bar confidence up across the bar: 79.6 floors to 79 and waits", async () => {
    const store = await tempStore();
    const fake = new FakeModelProvider({
      script: [{ text: critiqueReply({ edgeConfidence: 79.6 }) }],
    });

    const result = await runSelfCritique(DRAFT, NOTES, modelFor(fake), store);

    expect(result.decision).toBe("wait-for-review");
    expect(result.edgeConfidence).toBe(79);
  });

  it("fails a raw confidence just above 100 instead of rounding it into range: 100.4 waits", async () => {
    const store = await tempStore();
    const fake = new FakeModelProvider({
      script: [{ text: critiqueReply({ edgeConfidence: 100.4 }) }],
    });

    const result = await runSelfCritique(DRAFT, NOTES, modelFor(fake), store);

    expect(result.decision).toBe("wait-for-review");
    expect(result.edgeConfidence).toBe(0);
  });

  it("floors an above-bar fractional confidence down to the bar: 80.2 becomes 80 and auto-submits", async () => {
    const store = await tempStore();
    const fake = new FakeModelProvider({
      script: [{ text: critiqueReply({ edgeConfidence: 80.2 }) }],
    });

    const result = await runSelfCritique(DRAFT, NOTES, modelFor(fake), store);

    expect(result.decision).toBe("auto-submit");
    expect(result.edgeConfidence).toBe(80);
  });

  it("lets budget exhaustion propagate so the cycle budget guardrail still works", async () => {
    const store = await tempStore();
    const fake = new FakeModelProvider({
      script: [{ error: new BudgetExhaustedError(50, 50) }],
    });

    await expect(runSelfCritique(DRAFT, NOTES, modelFor(fake), store)).rejects.toBeInstanceOf(
      BudgetExhaustedError,
    );
  });
});
