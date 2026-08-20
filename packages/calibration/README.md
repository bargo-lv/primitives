# @bargo/calibration

A fitted confidence calibrator — isotonic (Pool-Adjacent-Violators) and Platt scaling — plus
an Expected Calibration Error (ECE) measure and a drift monitor, extracted from the
production enrichment engine behind [unbin.io](https://unbin.io). It exists so a
"confidence: 0.86" attached to an extracted product attribute is a *probability*, not a
vibe: on labelled evidence, values the engine scored 0.86 should be correct ~86% of the
time — and when that stops being true, something should notice.

Companion note: [bargo.lv/notes/primitive-calibration](https://bargo.lv/notes/primitive-calibration/)

## The mechanism

Three layers, deliberately separated:

1. **`src/calibration.mjs` — the pure math.** No I/O, no LLM, no clock.
   - `fitIsotonic(pairs)` — isotonic regression via Pool-Adjacent-Violators over labelled
     `{score, correct}` pairs. Non-parametric, monotone, no shape assumption; returns a
     piecewise-constant breakpoint map.
   - `fitPlatt(pairs)` — a logistic sigmoid `P = 1/(1+exp(A·s+B))` fitted by deterministic
     gradient descent on log-loss (fixed init, lr, iteration count). Robust on small samples.
   - `computeECE(pairs)` — Expected Calibration Error over M equal-width bins:
     `Σ (|bin|/N)·|accuracy − confidence|`, the reliability-curve gap.
   - `eceDriftVerdict(baseline, live)` — flags `recalibrate` when live ECE exceeds the
     fitted baseline by more than a threshold (default 0.05, `PRIM_ECE_DRIFT_THRESHOLD`).
2. **`src/calibration-store.mjs` — the apply seam.** Loads the persisted fitted model
   (a small JSON blob) and maps a raw confidence through it. This is the *single* seam the
   engine's confidence module calls, so calibration is the default confidence path, not a fork.
3. **`bin/fit.mjs` — the offline fitter.** Fits on a labelled evidence file (malformed rows —
   a non-boolean `correct` label or a non-numeric score — are dropped loudly, never coerced,
   and don't count toward the ≥4-pair fit gate), self-checks fitted-vs-raw ECE, writes the
   model with its baseline ECE in `meta`, and doubles as the drift monitor (`--drift`, exit 3
   when recalibration is due).

## Design decisions

- **Identity by default.** No model file on disk (or `PRIM_CALIBRATION=0`) means the apply
  seam is a byte-identical pass-through — an un-fitted engine behaves exactly as before.
  Shipping calibration is opt-in-by-data: the model file's existence *is* the switch.
- **A corrupt model can never break the hot path.** Any parse/read failure falls back to
  identity silently; the fitter is the place to be loud, not the request path.
- **(path + mtime)-cached model load.** A scheduled out-of-band re-fit is picked up without a
  process restart, while the hot path pays one `stat` per load instead of a full read+parse.
  The path is part of the cache key: re-pointing `PRIM_CALIBRATION_MODEL_PATH` at a different
  file always loads that file, even when the two files' mtimes collide.
- **Refuse-to-write on regression.** If the fitted model's ECE is *worse* than the raw
  hand-tuned constants on the evidence, `bin/fit.mjs` refuses to persist it
  (retire-with-evidence) — identity stands.
- **Non-circularity is enforced, and its absence was a real bug.** Evidence must carry RAW
  (pre-calibration) scores; in production the pairs builder reads confidences with the flag
  forced off. The preserved GA-0253 comment in `bin/fit.mjs` records the failure mode: the
  raw-read override left in place made the fitted-vs-raw self-check silently compare
  identity to identity — always "improved", never able to detect a degenerate fit.
- **Deterministic-first.** The fitters are plain deterministic procedures (SR-4 in the
  engine's rule system): same pairs in, same model out — testable without mocks.

## Receipts — the benchmark this was built against

Real numbers from the engine's non-circular calibration benchmark (brand names replaced with
Brand A–D for publication; magnitudes and counts unchanged).

**The evidence base.** A 15-SKU pilot's truth set was originally bootstrapped *from the
engine* — circular, so it was rebuilt: research agents independently fact-checked SKUs
against manufacturer datasheets, then scaled to a **94-SKU benchmark** (19 research agents,
51 verified net weights, 73 verified EANs).

**Engine accuracy (non-circular): 82% — 89/109 grounded verified fields.** The ~18%
cited-but-wrong class is the whole reason calibration matters: these errors *come from
authoritative sources*, so source authority alone cannot separate them from correct values.
The error taxonomy at scale:

- 10× g→kg mis-scale (Brand A: a plug insert read as 3.29 kg, verified 0.329 kg)
- 50× mis-scale (Brand B: 0.175 → 0.0035)
- gross-for-net and per-metre-vs-reel confusion (Brand C, cable reels)
- a hallucinated *uncited* weight (Brand D — no manufacturer source publishes one; the
  citation-or-null violation class)
- EAN errors the pilot's 15/15 had missed: two brands' cards grounded a reseller barcode
  that was not the manufacturer GTIN

**Calibration of the confidence score feeding this module (ECE 0.018):**

```
conf bin      n    mean_conf  empirical_correct
[0.0,0.2)    13     0.022         0%     ← engine grounded nothing — correctly ~0 confidence
[0.4,0.6)     4     0.473        25%     ← class/density-flagged errors
[0.8,1.0)   101     0.865        86%     ← high confidence now MEANS ~86–89% correct
ECE = 0.018
```

**Why the raw score is worth calibrating at all** — the v1 score was *degenerate*: every
verified point (including all five wrong weights) landed in the 0.8–1.0 bin, with a
deceptively low ECE hiding zero discrimination. Two priors fixed that (density plausibility,
then a per-product-class weight band): the three egregious mis-scales were pulled from the
high-confidence bin down to 0.36–0.74, high-bin correctness rose **80% → 91%**, and — the
key safety property — **zero** of the ~20 correct weights were penalized. The raw ECE
*rose* when the score stopped being flat; that spread is what an isotonic/Platt re-fit then
maps back onto honest probabilities — the reason FIT is machinery, not a one-off constant.

**This package's own receipts:** 19 tests, all passing
(`pnpm --filter @bargo/calibration test`) — the fit/apply/drift lanes ported verbatim from
the engine's suite (PAV violation-pooling, Platt separation, ECE extremes, flag gating,
identity-by-default, corrupt/absent model fallback, drift-threshold verdicts), plus
regression lanes for the model-path cache key and the fitter's malformed-label drop guard.
215 LOC source + 108 LOC fitter, 264 LOC tests; no runtime dependencies.

## Usage

```js
import { calibrate } from './src/calibration-store.mjs';
const p = calibrate(rawConfidence);   // identity until a fitted model exists

// offline, on labelled benchmark evidence [{score, correct}, ...]:
//   node bin/fit.mjs pairs.json --dry     # fit + report ECE before/after
//   node bin/fit.mjs pairs.json           # persist the model (refuses on regression)
//   node bin/fit.mjs pairs.json --drift   # exit 3 when live ECE drifted past baseline
```

`data/calibration-pairs.json` ships as SYNTHETIC sample evidence shaped like the production
reliability curve (try `node bin/fit.mjs data/calibration-pairs.json --dry`); real evidence
comes from a benchmark harness over agent-verified ground truth.

Dials: `PRIM_CALIBRATION` (default on; `0` disables), `PRIM_CALIBRATION_MODEL_PATH`,
`PRIM_ECE_DRIFT_THRESHOLD` (default 0.05).

## Porting notes

The math and store modules are verbatim from the production engine (env vars renamed to
`PRIM_*`; the `envNumOr` env-dial helper inlined from the engine's env-config seam). The
fitter kept its CLI shape, self-check, refuse-on-regression, and drift-monitor logic; its
pairs *builder* — which walked the engine's ground-truth and oracle corpora through the
confidence module — is engine-coupled and was replaced by a labelled-pairs JSON input.

Prior art: isotonic regression via Pool-Adjacent-Violators (Zadrozny & Elkan, 2002),
Platt scaling (Platt, 1999), Expected Calibration Error (Naeini, Cooper & Hauskrecht, 2015).

---

Part of [primitives](../../README.md) — published source, all rights reserved; see [NOTICE](../../NOTICE).
