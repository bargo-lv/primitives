import { describe, it, expect, vi } from "vitest";
import {
  detectScoreRegressions,
  detectVisionDeadStreak,
  detectNoDataStreak,
  runDeterminismAlarms,
  recordSeamLiveness,
  type ScoreTimeline,
} from "../determinism_alarm.js";

// GA-0161n — the prod determinism gate + silent-seam liveness detectors are PURE (SR-4), so the DONE gate
// ("a seeded score-regression pair trips the determinism alarm; a seeded vision-dead streak trips the liveness
// alarm") is provable with zero infra.

describe("GA-0161n detectScoreRegressions — per-product completeness variance", () => {
  it("trips on the production-incident shape (a slow bleed peak→latest > threshold)", () => {
    // a real production regression: one org's completeness score fell 0.88 → 0.69 → 0.62 across three runs
    const out = detectScoreRegressions([
      { org_id: "o1", canonical_key: "acme|sku-001", scores: [0.88, 0.69, 0.62] }, // 0.26 drop
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ canonical_key: "acme|sku-001", peak: 0.88, latest: 0.62 });
    expect(out[0]!.drop).toBeCloseTo(0.26, 5);
  });

  it("trips on a single cliff and respects the threshold", () => {
    expect(detectScoreRegressions([{ org_id: "o", canonical_key: "k", scores: [0.9, 0.75] }])).toHaveLength(1); // 0.15 > 0.1
    expect(detectScoreRegressions([{ org_id: "o", canonical_key: "k", scores: [0.9, 0.85] }])).toHaveLength(0); // 0.05 < 0.1
  });

  it("does NOT trip when the latest recovers to (near) the peak", () => {
    // dipped then recovered — peak 0.9, latest 0.88 → 0.02 drop, no alarm
    expect(detectScoreRegressions([{ org_id: "o", canonical_key: "k", scores: [0.9, 0.6, 0.88] }])).toHaveLength(0);
  });

  it("ignores products with < 2 scores or non-finite entries", () => {
    expect(detectScoreRegressions([{ org_id: "o", canonical_key: "k", scores: [0.9] }])).toHaveLength(0);
    expect(detectScoreRegressions([{ org_id: "o", canonical_key: "k", scores: [NaN, 0.5] }])).toHaveLength(0);
  });

  it("honors a custom drop threshold", () => {
    expect(detectScoreRegressions([{ org_id: "o", canonical_key: "k", scores: [0.9, 0.75] }], 0.2)).toHaveLength(0);
  });
});

describe("GA-0161n detectVisionDeadStreak — vision fails quiet", () => {
  it("trips on N consecutive images-expected runs with vision_cents==0", () => {
    const dead = detectVisionDeadStreak([
      { vision_cents: 0.06, images_expected: true },
      { vision_cents: 0, images_expected: true },
      { vision_cents: 0, images_expected: true },
      { vision_cents: 0, images_expected: true },
    ]);
    expect(dead).toBe(3); // the trailing 3 zero-cost vision runs
  });

  it("a live vision run (cost > 0) breaks the dead streak", () => {
    expect(
      detectVisionDeadStreak([
        { vision_cents: 0, images_expected: true },
        { vision_cents: 0.05, images_expected: true }, // vision alive here
        { vision_cents: 0, images_expected: true },
        { vision_cents: 0, images_expected: true },
      ]),
    ).toBe(0); // only 2 trailing zeros < streak 3
  });

  it("skips runs where vision was not expected (datasheet-only / image-off)", () => {
    const dead = detectVisionDeadStreak([
      { vision_cents: 0, images_expected: true },
      { vision_cents: 0, images_expected: false }, // skipped — not counted, not a break
      { vision_cents: 0, images_expected: true },
      { vision_cents: 0, images_expected: true },
    ]);
    expect(dead).toBe(3);
  });

  it("does not trip below the streak", () => {
    expect(detectVisionDeadStreak([{ vision_cents: 0, images_expected: true }])).toBe(0);
  });
});

describe("GA-0161n detectNoDataStreak — the crawl/no-data seam", () => {
  it("trips on N consecutive zero-attr DONE runs", () => {
    expect(detectNoDataStreak([5, 0, 0, 0, 0])).toBe(4);
  });
  it("a run that grounded attrs breaks the streak", () => {
    expect(detectNoDataStreak([0, 0, 3, 0, 0])).toBe(0);
  });
});

// Standalone-port additions: the decoupled edges (RunsSource + AlarmSinks) are exercised with in-memory
// fakes — proving the sweep runs with zero infra, exactly as the engine's scheduler drives it.

describe("GA-0161n runDeterminismAlarms — injected RunsSource + sinks", () => {
  it("sweeps the injected source, sets the regression gauge, and logs one operator line per regression", async () => {
    const gaugeSets: number[] = [];
    const warns: string[] = [];
    const out = await runDeterminismAlarms(
      {
        loadScoreHistory: async () => [
          { org_id: "o1", canonical_key: "acme|sku-001", scores: [0.88, 0.69, 0.62] }, // regresses
          { org_id: "o1", canonical_key: "acme|sku-002", scores: [0.9, 0.9] }, // stable
        ],
      },
      30,
      {
        determinismRegressions: { set: (v) => gaugeSets.push(v) },
        log: { info: () => {}, warn: (_fields, msg) => warns.push(msg) },
      },
    );
    expect(out.regressions).toHaveLength(1);
    expect(out.regressions[0]).toMatchObject({ canonical_key: "acme|sku-001" });
    expect(gaugeSets).toEqual([1]);
    expect(warns).toHaveLength(1);
  });

  it("a source failure is non-fatal — the sweep is a monitor, never a crasher", async () => {
    const out = await runDeterminismAlarms({
      loadScoreHistory: async () => {
        throw new Error("db down");
      },
    });
    expect(out.regressions).toEqual([]);
  });

  it("coerces pg-wired string scores (NUMERIC[] arrives as text) instead of silently detecting nothing", async () => {
    // pg returns NUMERIC[] as string[] — the engine's loadScoreHistory coerced with (r.scores ?? []).map(Number).
    // A straight pg-wired RunsSource in plain JS hands the sweep string scores; without the coercion every
    // entry fails Number.isFinite, the timeline empties, and the monitor silently reports zero regressions.
    const gaugeSets: number[] = [];
    const out = await runDeterminismAlarms(
      {
        loadScoreHistory: async () =>
          [{ org_id: "o1", canonical_key: "acme|sku-001", scores: ["0.88", "0.69", "0.62"] }] as unknown as ScoreTimeline[],
      },
      30,
      { determinismRegressions: { set: (v) => gaugeSets.push(v) } },
    );
    expect(out.regressions).toHaveLength(1);
    expect(out.regressions[0]!.drop).toBeCloseTo(0.26, 5);
    expect(gaugeSets).toEqual([1]);
  });

  it("recordSeamLiveness counts dead seams into the gauge (0..2)", () => {
    const gaugeSets: number[] = [];
    const sinks = { seamLivenessAlarms: { set: (v: number) => gaugeSets.push(v) } };
    recordSeamLiveness({ visionDead: 3, noData: 4 }, sinks);
    recordSeamLiveness({ visionDead: 3, noData: 0 }, sinks);
    recordSeamLiveness({ visionDead: 0, noData: 0 }, sinks);
    expect(gaugeSets).toEqual([2, 1, 0]);
  });
});

describe("GA-0161n env tunables — engine env-config parity", () => {
  it("treats a whitespace-only env value as unset and keeps the deterministic default", async () => {
    // A declared-but-unset var (compose `VAR: ${VAR:-}` shape) can surface as empty OR whitespace-only.
    // Number("  ") === 0 and is finite, so without trimming the drop threshold silently becomes 0
    // (every 0.01 dip alarms) and the vision streak becomes 0 (one zero-cost run trips). The engine's
    // env-config helper trims first; the inlined stub must match it.
    vi.stubEnv("PRIM_DETERMINISM_DROP", "  ");
    vi.stubEnv("PRIM_VISION_DEAD_STREAK", " ");
    vi.resetModules();
    try {
      const fresh = await import("../determinism_alarm.js");
      expect(fresh.SCORE_REGRESSION_DROP).toBe(0.1);
      expect(fresh.VISION_DEAD_STREAK).toBe(3);
      // downstream: with the defaults intact, a 0.01 dip must NOT alarm
      expect(fresh.detectScoreRegressions([{ org_id: "o", canonical_key: "k", scores: [0.9, 0.89] }])).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
