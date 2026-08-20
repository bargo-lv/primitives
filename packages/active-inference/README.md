# @bargo/active-inference

Uncertainty-driven fetch policy from the production enrichment engine behind
[unbin.io](https://unbin.io) — the primitive that got **refuted by its own benchmark and
reworked in public view**. The enrichment agent used to wander: when a product card was
incomplete, the next fetch was reactive ("try another retailer") with nothing driving
*which* source to fetch or *when to stop*. This module replaces wandering with directed
foraging: rank candidate sources by expected uncertainty reduction, and refuse a fetch
whose expected reduction isn't worth its cost.

Companion note: [bargo.lv/notes/primitive-active-inference/](https://bargo.lv/notes/primitive-active-inference/)

## The mechanism

Five pure functions (SR-4 — no I/O, no engine state):

1. **`candidateAffinity(url)`** — the perception prior: how likely a source of this URL
   *shape* carries the mandatory spec fields (weight, dimensions, barcode). A
   datasheet/spec-doc URL scores **1.0**; everything else **0.5**. Deliberately binary-ish:
   manufacturer-vs-retailer is *not* reliably inferable from a URL (retailers use `/p/`,
   `/product/`, `/artikel/` paths too), so the module refuses to pretend otherwise.
2. **`expectedUncertaintyReduction(candidate, result, expectations)`** — the expected drop
   in total weighted uncertainty if this candidate is fetched next:
   Σ over still-uncertain expectation fields of `priorWeight × (1 − confidence_f) × affinity`
   (the image + steering-bucket fields are excluded — a spec-doc fetch is never credited for
   them). A datasheet for a missing mandatory field ≫ a redundant page for grounded ones.
3. **`rankFetches(candidates, result, expectations)`** — candidates ordered by expected
   reduction (stable ties; zero-expected-reduction candidates dropped — zero-affinity URLs,
   and any candidate once the result is fully grounded) — the "fetch THIS next" list the
   agent is steered with. This directed-foraging reordering is the module's real contribution.
4. **`uncertaintyBreakEvenStop({...})`** — the principled termination: stop when
   `expected_ΔU(best) × attrValue < projectedCostCents` — the Weitzman (Pandora's box)
   break-even made uncertainty-explicit. *This is the part the benchmark refuted in its
   original form — see below.*
5. **`currentUncertainty(result, expectations)`** — the scalar the policy minimizes,
   `U = Σ priorWeight_f × (1 − confidence_f)` (the steering bucket excluded), for caller
   telemetry.

The confidence feeding all of this is the engine's *calibrated* confidence (see
`@bargo/calibration`), so "high uncertainty" is a real signal, not noise.

## The refutation — and what survived it

This primitive is published *because* the benchmark said no, not despite it.

- **Original policy** (uncertainty stop allowed on ANY escalation step): the full paired
  91-SKU A/B **refuted it — grounding regressed −40%, with 49/91 runs ending in zero
  escalations**. Root cause: the break-even only values *known* candidates, and at the
  decision point the candidate list is usually empty — so it read ΔU ≈ 0 and stopped
  *before* the cheap escalations that **discover** sources. A myopic index policy can't see
  the value of search itself. Verdict: **do not ship**.
- **Rework** (this module + the self-heal escalation loop): the stop is gated to the
  **expensive pro rung only** — cheap discovery escalations (more-sources / more-turns)
  always run; only the ~12× pro rung can be uncertainty-refused. The `rankFetches`
  reordering is unchanged.
- **Reworked policy, full paired A/B re-run** (the fixture in `ab/`): mean grounded attrs
  28.63 → 27.29 (**−4.7%**) at **−50.2% cost** — but **25/91 SKUs lost ≥5 grounded attrs
  (worst −39)** against the gate's allowance of ≤5 such SKUs. Mean fine, tail unacceptable:
  **still FAIL**.
- **Follow-up guard** (`uncertaintyProMinGroundedAttrs`, default 20): the loser tail was
  thin cards being starved of their pro escalation, so the pro-rung refusal now only fires
  when the card is already rich (≥20 grounded attrs); a thin card is never denied its
  discovery escalation.
- **Ship state**: the module is wired into the escalation loop and shipped — **not
  deleted** — behind an explicit opt-in (`PRIM_ACTIVE_INFERENCE=1`, **default OFF**) until
  the full 91-SKU A/B re-clears. An earlier 8-SKU pilot had looked favorable and **misled**
  (variance-favorable); only the full benchmark is the gate.

## Design decisions

- **Pure functions behind a flag.** The highest-risk control-law change in the engine ships
  inert: unit-tested pure math, armed only by explicit env opt-in, judged only by a live
  paired A/B.
- **Affinity refuses false precision.** Only the datasheet shape is URL-distinguishable, so
  the prior has exactly two levels.
- **Paired A/B with a resume loop.** Every SKU's fresh flag-ON run is compared to its own
  flag-OFF oracle; the harness checkpoints each wave and resumes, so a crashed run never
  re-spends completed SKUs.
- **The gate scores the tail, not just the mean.** `PASS` requires cost same-or-lower AND
  mean grounding within ~5% AND ≤5 SKUs losing ≥5 attrs — which is exactly the criterion
  that caught the −4.7%-mean/27%-loser-tail rework.

## Prior art

Active inference / predictive processing (Friston 2010, "The free-energy principle: a
unified brain theory?"; Clark 2013, "Whatever next? Predictive brains, situated agents");
optimal sequential search with costly inspection (Weitzman 1979, "Optimal Search for the
Best Alternative" — the Pandora's box reservation-value rule). The stop rule here is the
Weitzman break-even with a heuristic expected-reduction in place of the closed-form
reservation value; the refutation above is a textbook demonstration of why a myopic index
policy fails when inspection itself *discovers* new boxes.

## Standalone port notes

In the engine this module imports two neighbors; both seams are decoupled here, structure
otherwise intact:

- `expectationSchema(sku, …)` (the proprietary per-domain field set) became an
  **`expectations` parameter** — any `[{ name, priorWeight }]` array (or `{ fields }`) map
  works; the tests use a tiny generic example, never the real schema.
- `fieldConfidence(result, fieldName)` (the calibrated confidence internals) became an
  **injected function**; a missing injection throws — never a silent 0-confidence fallback.
- `currentUncertainty` inlines the engine's `totalUncertainty` formula over the injected
  confidence so the module stands alone.
- The engine's env vars are renamed `PRIM_*`; the A/B harness's operator identity, cache-purge
  commands, and production rate-limit values are replaced with neutral placeholders, and its
  fixture is pseudonymized (Brand-NN / MPN-NNN) with per-run cost columns removed.

`ab/ab_active_inference.py` is reference material (it drives the live engine through
plumbing not included here); `ab/AB_ACTIVE_INFERENCE.json` is its recorded 91-row output.

## Receipts

- **12 tests, all passing** (`pnpm --filter @bargo/active-inference test`): the engine's
  ported affinity/ranking/break-even/uncertainty assertions plus the publication-side
  additions — two seam tests (spec-doc ER excludes image/steering fields; missing injection
  fails loudly), a zero-expected-reduction drop pin, an empty-candidates stop-invariant
  regression, and a fixture-receipts consistency check.
- 151 LOC source, 165 LOC tests; no runtime dependencies.
- The full paired A/B fixture: **91 rows**, per-SKU grounded-attr deltas, turns, and stop
  reasons (57 × `uncertainty-converged`, 30 × `complete`, 1 × `plateau`, 1 × `budget`,
  2 unrecorded — one of them the single errored run); summary `PASS: false` —
  grounding −4.7%, cost −50.2%, 25 SKUs losing ≥5 attrs, worst −39.
- In production: `rankFetches` steering + the pro-rung-only stop are wired into the
  self-heal escalation loop behind `PRIM_ACTIVE_INFERENCE` (default OFF).

---

Part of [primitives](../../README.md) — published source, all rights reserved; see [NOTICE](../../NOTICE).
