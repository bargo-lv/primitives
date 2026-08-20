# @bargo/determinism-alarm

Production determinism gate + silent-seam liveness alarms from the production enrichment
engine behind [unbin.io](https://unbin.io). An enrichment run is supposed to be
reproducible: the same product, run again, should not silently get *worse*. And the
engine's graceful-fallback seams (vision off, crawl empty) are designed to degrade
quietly — which means when they die outright, nothing screams. This module makes both
failure classes loud.

Companion note: [bargo.lv/notes/primitive-determinism-alarm/](https://bargo.lv/notes/primitive-determinism-alarm/)

## The mechanism

Three pure detectors over per-run telemetry, swept nightly by an in-process scheduler:

1. **Peak-vs-latest score regression** (`detectScoreRegressions`) — for every
   `(org, canonical_key)` pair with ≥2 completed runs in the window, flag it when the
   *latest* completeness score sits more than a threshold (default **0.10**) below the
   *peak* score that pair ever reached in the window. Peak-vs-latest — deliberately not
   adjacent-pair delta — catches a slow bleed (0.88 → 0.69 → 0.62 is a 0.26 drop, but no
   single step exceeds 0.19) as well as a single cliff.
2. **Vision-dead streak** (`detectVisionDeadStreak`) — the vision seam is dead when the
   most recent N (default **3**) *images-expected* runs all metered zero vision-model
   spend. Zero spend on a run that should have run vision means vision never executed and
   the product card shipped imageless — silently. Runs where vision wasn't expected
   (datasheet-only, image-off) are skipped, not counted against the streak.
3. **No-data streak** (`detectNoDataStreak`) — the crawl/no-data seam is dead when the
   most recent N (default **4**) completed runs all grounded zero attributes.

The sweep (`runDeterminismAlarms`) reads timelines from an injected `RunsSource`, sets an
operator gauge, and logs one operator-panel line per regression. It never throws into the
scheduler — a query hiccup degrades to an empty result, because a monitor that can crash
its host is worse than no monitor.

## Why it exists

The engine's variance was measured only *offline*, in a benchmark. In production, a real
regression went unrecorded: one organization's completeness score for a single product
fell **0.88 → 0.69 → 0.62 across three runs** — a 0.26 drop — and no alarm fired, because
the dashboard's readiness aggregate averages the whole fleet and a per-SKU regression
disappears into the mean. Only a customer complaint surfaced it. The same shape held for
the quiet seams: a dead vision path or a crawl outage produced plausible-looking runs with
missing substance, and again the first detector was a human.

## Design decisions

- **Pure detector core, thin injected edges.** The detection math takes plain arrays and
  returns plain values — provable with zero infrastructure. The database, metrics, and
  logging are edges, not dependencies of the math.
- **Peak-vs-latest, not adjacent-pair.** A regression that arrives in small steps is still
  a regression. Comparing latest against the window peak makes step size irrelevant.
- **Recovery clears the alarm.** A dip that recovers (0.9 → 0.6 → 0.88) does not trip —
  the alarm tracks *current* state, not history of turbulence.
- **Cost telemetry as a liveness signal.** Metered vision spend is already recorded per
  run; `spend == 0` on an images-expected run is a free, unambiguous "vision never ran"
  probe — no new instrumentation needed.
- **The monitor never throws.** All failure inside the sweep is contained and logged as
  non-fatal.
- **Tunables are env-driven with deterministic defaults** (`PRIM_DETERMINISM_DROP`,
  `PRIM_VISION_DEAD_STREAK`, `PRIM_NO_DATA_STREAK`, plus scheduler interval/delay).

## Standalone port notes

In the engine this module imported its pg pool, prom-client gauges, structured logger, and
env-config helper directly. For this work sample those seams are decoupled, structure
otherwise intact:

- The runs-table query became an injected `RunsSource` interface; the production SQL
  aggregate is preserved verbatim in its docblock. pg returns `NUMERIC[]` as strings, so
  the sweep coerces `scores` with `.map(Number)` exactly as the engine's implementation
  did — a straight pg-wired source needs no extra mapping.
- The two prom-client gauges and the logger became optional injected `AlarmSinks`
  (structurally compatible with prom-client and pino), defaulting to no-ops.
- `envNumOr` is inlined as a small stub of the engine's env-config helper — engine
  parity included: a declared-but-unset var (empty or whitespace-only) behaves as unset.
- The three detectors are verbatim.

## Receipts

- **16 tests, all passing** (`pnpm --filter @bargo/determinism-alarm test`): 11 ported
  detector tests including the exact production-incident shape (0.88 → 0.69 → 0.62 trips
  at drop ≈ 0.26), plus 5 added tests proving the decoupled edges — the sweep against
  in-memory fakes (gauge set, one operator line per regression, source failure
  non-fatal), pg string-score coercion, and env-tunable engine parity (whitespace-only =
  unset).
- 211 LOC source, 175 LOC tests; no runtime dependencies.
- In production the sweep runs nightly (24 h interval, 5 min initial delay) alongside the
  retention pruner, feeding two operator-panel gauges.

---

Part of [primitives](../../README.md) — published source, all rights reserved; see [NOTICE](../../NOTICE).
