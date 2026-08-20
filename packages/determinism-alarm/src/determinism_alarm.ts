// GA-0161n — prod determinism gate + silent-seam liveness alarms.
//
// WHY: variance was measured only OFFLINE (the GA-0159h benchmark). In prod, nothing recorded a real
// production regression where one organization's completeness score fell 0.88 → 0.69 → 0.62 across three
// runs of ONE product — the dashboard readiness aggregate averages the fleet and hides per-SKU regressions,
// so that incident class recurs invisibly until a customer complains. And the graceful-fallback seams fail
// QUIET: a vision_cents==0 streak means vision is dead and cards ship imageless (the vision-phash-regression
// class), a crawl-svc outage means every run no-datas — today only a complaint surfaces it.
//
// The detection MATH is PURE (SR-4 deterministic-first), unit-testable with zero infra
// (src/__tests__/determinism-alarm.test.ts). A RunsSource supplies the completeness timelines (the thin
// DB-backed edge — in production, one aggregate query over the runs table); runDeterminismAlarms ties them,
// emits the operator metrics, and logs the operator-panel lines. Scheduled nightly in-process (mirrors the
// retention-pruner).
//
// STANDALONE PORT NOTE: in the engine this module imported its pg pool, prom-client gauges, structured
// logger, and env-config helper directly. For publication those seams are decoupled — RunsSource and the
// optional AlarmSinks below are injected; envNumOr is inlined. The detectors are verbatim.

// ── Injected seams (the decoupled edges) ─────────────────────────────────────────────────────────

/** Minimal gauge shape — structurally compatible with a prom-client Gauge. */
export interface Gauge {
  set(value: number): void;
}

/** Minimal structured-logger shape — structurally compatible with pino-style `log.warn(fields, msg)`. */
export interface AlarmLogger {
  info(fields: Record<string, unknown>, msg: string): void;
  warn(fields: Record<string, unknown>, msg: string): void;
}

/** The runs-table edge. The production implementation backs this with one aggregate query:
 *
 *     SELECT org_id, canonical_key, array_agg(completeness_score ORDER BY completed_at) AS scores
 *       FROM runs
 *      WHERE status = 'DONE' AND canonical_key IS NOT NULL AND completeness_score IS NOT NULL
 *        AND completed_at > NOW() - ($1::int * INTERVAL '1 day')
 *      GROUP BY org_id, canonical_key
 *     HAVING COUNT(*) >= 2
 *
 * i.e. per-(org, canonical_key) completeness_score timelines over the recent window for products the org
 * ran ≥2 times (only those can regress), ascending by completed_at.
 *
 * NOTE: pg returns NUMERIC[] as strings — the engine's implementation coerced with
 * `(r.scores ?? []).map(Number)`. The sweep re-applies that coercion at the same edge, so a straight
 * pg-wired implementation needs no extra mapping. */
export interface RunsSource {
  loadScoreHistory(windowDays: number): Promise<ScoreTimeline[]>;
}

/** Optional operator-facing sinks. Every one defaults to a no-op so the detectors and the sweep stay
 *  runnable with zero infra. */
export interface AlarmSinks {
  /** Gauge: current count of per-product completeness regressions (prod: a prom-client Gauge). */
  determinismRegressions?: Gauge;
  /** Gauge: current count of dead graceful-fallback seams, 0..2 (prod: a prom-client Gauge). */
  seamLivenessAlarms?: Gauge;
  /** Structured logger for the operator-panel lines (prod: the service logger). */
  log?: AlarmLogger;
}

const noopLog: AlarmLogger = { info: () => {}, warn: () => {} };

/** Inlined stub of the engine's env-config helper — numeric env var with a deterministic default.
 *  Engine parity: a declared-but-unset var (empty or whitespace-only, the compose `VAR: ${VAR:-}` shape)
 *  behaves as unset — trimmed BEFORE the Number() coercion, because Number("  ") === 0, not NaN. */
function envNumOr(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

// ── Tunables (env, deterministic) ────────────────────────────────────────────────────────────────
/** A per-(org,key) completeness_score drop larger than this across the org's runs of ONE product is flagged. */
export const SCORE_REGRESSION_DROP = envNumOr("PRIM_DETERMINISM_DROP", 0.1);
/** N consecutive images-expected DONE runs with vision_cents==0 → vision is dead (fails quiet). */
export const VISION_DEAD_STREAK = envNumOr("PRIM_VISION_DEAD_STREAK", 3);
/** N consecutive DONE runs that grounded ZERO attrs → the crawl/no-data seam is dead. */
export const NO_DATA_STREAK = envNumOr("PRIM_NO_DATA_STREAK", 4);

// ── Pure detectors (the DONE-gate testable core) ─────────────────────────────────────────────────

/** One product's completeness_score timeline for one org (ascending by time). */
export interface ScoreTimeline {
  org_id: string;
  canonical_key: string;
  scores: number[]; // completeness_score per DONE run, oldest → newest
}
export interface ScoreRegression {
  org_id: string;
  canonical_key: string;
  peak: number;
  latest: number;
  drop: number;
}

/** PURE — flag every product whose LATEST completeness_score fell more than `drop` below its PEAK across the
 *  org's runs of that product. Peak-vs-latest (not adjacent) catches a slow bleed (0.88→0.69→0.62 = 0.26 drop)
 *  as well as a single cliff. Needs ≥2 scores; ignores non-finite entries. */
export function detectScoreRegressions(timelines: ScoreTimeline[], drop = SCORE_REGRESSION_DROP): ScoreRegression[] {
  const out: ScoreRegression[] = [];
  for (const t of timelines) {
    const xs = t.scores.filter((s) => Number.isFinite(s));
    if (xs.length < 2) continue;
    const latest = xs[xs.length - 1]!;
    const peak = Math.max(...xs);
    if (peak - latest > drop) {
      out.push({ org_id: t.org_id, canonical_key: t.canonical_key, peak, latest, drop: peak - latest });
    }
  }
  return out;
}

/** One DONE run's vision-liveness sample (ordered oldest → newest). */
export interface VisionSample {
  vision_cents: number; // metered vision-model spend for the run, in cents
  images_expected: boolean; // the run should have run vision (not a datasheet-only / image-off run)
}

/** PURE — the vision seam is DEAD when the MOST RECENT `streak` images-expected runs ALL metered vision_cents==0
 *  (vision never ran → cards ship imageless, silently). Runs where vision wasn't expected are skipped, not
 *  counted against the streak. Returns the dead-streak length (≥ streak trips) or 0. */
export function detectVisionDeadStreak(samples: VisionSample[], streak = VISION_DEAD_STREAK): number {
  let run = 0;
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i]!;
    if (!s.images_expected) continue; // not a vision run — neither breaks nor extends the streak
    if (s.vision_cents === 0) run += 1;
    else break; // a live vision run (cost > 0) breaks the dead streak
  }
  return run >= streak ? run : 0;
}

/** PURE — the crawl/no-data seam is dead when the most recent `streak` DONE runs ALL grounded zero attributes. */
export function detectNoDataStreak(attrCounts: number[], streak = NO_DATA_STREAK): number {
  let run = 0;
  for (let i = attrCounts.length - 1; i >= 0; i--) {
    if ((attrCounts[i] ?? 0) === 0) run += 1;
    else break;
  }
  return run >= streak ? run : 0;
}

// ── The nightly alarm sweep (SR-4; emits metrics + operator-panel logs, never throws into the caller) ──
export async function runDeterminismAlarms(
  runs: RunsSource,
  windowDays = 30,
  sinks: AlarmSinks = {},
): Promise<{ regressions: ScoreRegression[] }> {
  const log = sinks.log ?? noopLog;
  try {
    const rows = await runs.loadScoreHistory(windowDays);
    // pg returns NUMERIC[] as strings — the engine's loadScoreHistory coerced with (r.scores ?? []).map(Number).
    // The coercion stays at this edge so a straight pg-wired RunsSource still detects regressions instead of
    // silently reporting none (string scores all fail Number.isFinite in the detector).
    const timelines = rows.map((t) => ({ ...t, scores: (t.scores ?? []).map(Number) }));
    const regressions = detectScoreRegressions(timelines);
    sinks.determinismRegressions?.set(regressions.length);
    if (regressions.length) {
      for (const r of regressions) {
        log.warn(
          { org_id: r.org_id, canonical_key: r.canonical_key, peak: r.peak, latest: r.latest, drop: Number(r.drop.toFixed(3)) },
          "GA-0161n determinism alarm — per-product completeness regressed (operator panel)",
        );
      }
    } else {
      log.info({ n_products: timelines.length }, "GA-0161n determinism sweep — no per-product regressions");
    }
    return { regressions };
  } catch (err) {
    // The sweep is a monitor — a query hiccup must never crash the scheduler.
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "runDeterminismAlarms failed (non-fatal)");
    return { regressions: [] };
  }
}

/** Emit the seam-liveness gauge from freshly-detected dead streaks (called by the health sampler / sweep with
 *  the ordered recent samples it already reads). Pure-ish: takes the detector outputs, sets the gauge. */
export function recordSeamLiveness(opts: { visionDead: number; noData: number }, sinks: AlarmSinks = {}): void {
  const log = sinks.log ?? noopLog;
  const alarms = (opts.visionDead > 0 ? 1 : 0) + (opts.noData > 0 ? 1 : 0);
  sinks.seamLivenessAlarms?.set(alarms);
  if (opts.visionDead > 0) log.warn({ vision_dead_streak: opts.visionDead }, "GA-0161n seam-liveness — VISION dead (vision_cents==0 streak)");
  if (opts.noData > 0) log.warn({ no_data_streak: opts.noData }, "GA-0161n seam-liveness — crawl/no-data seam dead (zero-attr streak)");
}

// ── In-process nightly scheduler (mirrors state/retention-pruner) ─────────────────────────────────
export const DETERMINISM_ALARM_INTERVAL_MS = envNumOr("PRIM_DETERMINISM_INTERVAL_MS", 24 * 60 * 60 * 1000);
export const DETERMINISM_ALARM_INITIAL_DELAY_MS = envNumOr("PRIM_DETERMINISM_INITIAL_DELAY_MS", 5 * 60 * 1000);
let timer: ReturnType<typeof setInterval> | null = null;
let firstTimer: ReturnType<typeof setTimeout> | null = null;

/** Start the nightly determinism/seam sweep. Idempotent; the caller gates it behind its own run flag. */
export function startDeterminismAlarm(runs: RunsSource, sinks: AlarmSinks = {}): void {
  if (timer || firstTimer) return;
  const log = sinks.log ?? noopLog;
  const tick = (): void => { void runDeterminismAlarms(runs, undefined, sinks); };
  firstTimer = setTimeout(() => {
    firstTimer = null;
    tick();
    timer = setInterval(tick, DETERMINISM_ALARM_INTERVAL_MS);
  }, DETERMINISM_ALARM_INITIAL_DELAY_MS);
  log.info({ interval_ms: DETERMINISM_ALARM_INTERVAL_MS }, "GA-0161n determinism/seam alarm scheduler started");
}

export function stopDeterminismAlarm(): void {
  if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
  if (timer) { clearInterval(timer); timer = null; }
}
