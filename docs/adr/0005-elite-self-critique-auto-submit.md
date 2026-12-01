# ADR-0005: Elite self-critique gate for autonomous submission

Status: Accepted (1 December 2026)

## Context

ADR 0004 gated the first submissions behind human approval, then let
the agent run autonomously within its guardrails once quality was
calibrated. Calibration never arrived: 44 submissions, 9 accepted,
35 duplicate, $0 judgment. Every accepted submission pointed the
right way and still earned $0, because acceptance without moving the
forecaster pays nothing. The bottleneck is not review scores (drafts
pass at 0.7+) but edge: the evidence is usually public fact the
forecaster already has.

On 1 December 2026 Kames set the Elite Standard (Standar Agen
Elite): autonomous submission is allowed ONLY when the evidence has
a clear edge, a primary or highly credible source, at least 80%
confidence it can MOVE the forecaster (not merely point the right
way), and no fatal weakness. Anything short of that waits for human
review. The rule applies identically in the automatic cycles and in
manual research.

## Decision

Add Gate 4, a structured self-critique, after Gates 1-3 in the draft
pipeline and before any submission decision:

- A draft that passes review gets one structured self-critique call
  (strong model, task kind `judging`). It judges four inputs:
  edge clear, source primary, fatal weakness, and edge confidence
  0-100.
- The submit decision is DERIVED by code from those four inputs,
  never copied from the model's own verdict: auto-submit only when
  edge is clear AND the source is primary AND there is no fatal
  weakness AND confidence is at least 80. A fractional confidence
  is floored to the integer below (never rounded up across the bar:
  79.6 becomes 79 and waits); a raw confidence outside 0-100 fails
  the judgment instead of rounding into range.
- The submitter (`submitDraft`, the last gate before anything
  leaves the agent) authorizes a send when a human approval record
  exists OR the draft's stored self-critique authorizes auto-submit.
  It re-checks the four conditions from the stored record, so a
  hand-edited record cannot smuggle a pass.
- Fail closed everywhere: a critique error, an invalid confidence,
  or a missing critique holds the draft for human review. The one
  exception is model-budget exhaustion, which still propagates so
  the cycle's budget guardrail works.
- Every auto-submit is auditable: market, decision, confidence, and
  reason appear in the cycle report and the trace.

## Consequences

- Autonomous submission gets strictly narrower: drafts that pass
  the rubric but carry no edge stay approved and wait for a human,
  instead of going out on the old approval-gate-off path. The
  approval-gate flag no longer bypasses the edge bar; it only
  controls the gate-off warning.
- Human approval remains a full authorization: an approved draft
  with a wait-decision critique can still be sent after
  `vgen19 approve`.
- Legacy drafts (created before this gate, with no self-critique)
  fail closed: they need human approval.
- One extra strong-model call per passed draft, counted toward the
  per-cycle model-call budget. Rejected drafts never spend it.
