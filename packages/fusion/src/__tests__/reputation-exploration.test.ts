// GA-0149o — UCB exploration policy over the domain arms (deterministic optimism-under-uncertainty).
import { describe, it, expect, afterEach } from "vitest";
import {
  betaBernoulliStdev,
  explorationTrust,
  betaBernoulliTrust,
  explorationEnabled,
} from "../lib/fusion/reputation.js";

describe("GA-0149o betaBernoulliStdev (arm uncertainty)", () => {
  it("is highest at cold start and shrinks ~1/sqrt(n) as evidence accrues", () => {
    const cold = betaBernoulliStdev(0, 0); // α=β=1 → Beta(1,1) uniform, stdev = 1/sqrt(12) ≈ 0.2887
    expect(cold).toBeCloseTo(Math.sqrt(1 / 12), 4);
    const some = betaBernoulliStdev(5, 5);
    const many = betaBernoulliStdev(50, 50);
    expect(some).toBeLessThan(cold); // more evidence → less uncertainty
    expect(many).toBeLessThan(some);
    expect(many).toBeLessThan(0.05); // a well-sampled arm is nearly certain
  });

  it("never returns NaN/negative for degenerate counts", () => {
    expect(betaBernoulliStdev(-3, -3)).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(betaBernoulliStdev(0, 0))).toBe(true);
  });
});

describe("GA-0149o explorationTrust = mean + β·stdev (UCB)", () => {
  it("adds an uncertainty bonus above the pure-exploitation mean", () => {
    const mean = betaBernoulliTrust(2, 1);
    const ucb = explorationTrust(2, 1); // default bonus 1.0
    expect(ucb).toBeGreaterThan(mean); // optimism bonus present
  });

  it("bonus=0 collapses to pure exploitation (== mean)", () => {
    expect(explorationTrust(4, 2, { bonus: 0 })).toBeCloseTo(betaBernoulliTrust(4, 2), 10);
  });

  it("THE ACCEPTANCE CASE: a fail-once-early host stays competitive vs a well-sampled mediocre host", () => {
    // Arm A: one early failure, otherwise unknown → low mean BUT high uncertainty (worth re-looking).
    const failedOnceEarly = explorationTrust(0, 1); // wins 0, losses 1 (default bonus 1.0)
    // Arm B: extensively sampled, genuinely mediocre → mean ~0.5, near-zero uncertainty (no re-look needed).
    const wellSampledMediocre = explorationTrust(40, 40); // wins 40, losses 40 → mean ≈ 0.5, tiny stdev
    // Pure exploitation ranks B (0.5) above A (~0.33) and NEVER re-samples A. With the UCB bonus, A's high
    // uncertainty makes it OUTRANK the known-mediocre B → A is re-sampled instead of abandoned forever (fixed).
    const meanA = betaBernoulliTrust(0, 1);
    const meanB = betaBernoulliTrust(40, 40);
    expect(meanA).toBeLessThan(meanB); // exploitation alone abandons A
    expect(failedOnceEarly).toBeGreaterThan(meanA); // exploration lifts A via its uncertainty
    expect(failedOnceEarly).toBeGreaterThan(wellSampledMediocre); // A now OUTRANKS known-mediocre B → re-sampled
  });

  it("is deterministic — identical counts give identical trust (reproducible benchmark, no RNG)", () => {
    expect(explorationTrust(3, 2)).toBe(explorationTrust(3, 2));
  });

  it("clamps to the spam floor/ceiling", () => {
    expect(explorationTrust(1000, 0, { bonus: 5 })).toBeLessThanOrEqual(0.95);
    expect(explorationTrust(0, 1000, { bonus: 0 })).toBeGreaterThanOrEqual(0.05);
  });
});

describe("GA-0149o explorationEnabled flag (default ON; 0 restores byte-identical pure exploitation)", () => {
  const prev = process.env.PRIM_EXPLORATION;
  afterEach(() => {
    if (prev === undefined) delete process.env.PRIM_EXPLORATION;
    else process.env.PRIM_EXPLORATION = prev;
  });
  it("is ON unless explicitly disabled with 0", () => {
    delete process.env.PRIM_EXPLORATION;
    expect(explorationEnabled()).toBe(true);
    process.env.PRIM_EXPLORATION = "1";
    expect(explorationEnabled()).toBe(true);
    process.env.PRIM_EXPLORATION = "0";
    expect(explorationEnabled()).toBe(false);
  });
});
