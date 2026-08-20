// GA-0149m — adaptive Beta-Bernoulli reputation: the pure trust posterior + the flag gate.
import { describe, it, expect, afterEach } from "vitest";
import { betaBernoulliTrust, adaptiveReputationEnabled } from "../lib/fusion/reputation.js";

const FLOOR = 0.05;
const CEIL = 0.95;
const COLD = 0.5;

describe("GA-0149m betaBernoulliTrust", () => {
  it("cold start (no evidence) sits at the neutral prior mean 0.5 with α=β=1", () => {
    expect(betaBernoulliTrust(0, 0)).toBeCloseTo(COLD, 10);
  });

  it("the FIRST win moves trust much more than the hundredth (adaptive step)", () => {
    const firstWin = betaBernoulliTrust(1, 0); // (1+1)/(1+0+2) = 0.667
    expect(firstWin).toBeCloseTo(2 / 3, 6);
    const move1 = firstWin - COLD; // ~0.167

    // from 99 wins / 0 losses (trust ~0.99→clamped) adding one more win barely moves the RAW mean
    const at99 = (99 + 1) / (99 + 0 + 2); // 0.9901 raw
    const at100 = (100 + 1) / (100 + 0 + 2); // 0.9902 raw
    const move100 = at100 - at99;
    expect(move100).toBeLessThan(move1 / 100); // the marginal step shrank by >100×
  });

  it("clamps to the spam floor and ceiling", () => {
    expect(betaBernoulliTrust(1000, 0)).toBe(CEIL); // raw ~0.998 → clamped 0.95
    expect(betaBernoulliTrust(0, 1000)).toBe(FLOOR); // raw ~0.001 → clamped 0.05
  });

  it("is symmetric and monotone: more losses lower trust, more wins raise it", () => {
    expect(betaBernoulliTrust(5, 5)).toBeCloseTo(COLD, 10); // balanced → 0.5
    expect(betaBernoulliTrust(8, 2)).toBeGreaterThan(betaBernoulliTrust(5, 5));
    expect(betaBernoulliTrust(2, 8)).toBeLessThan(betaBernoulliTrust(5, 5));
  });

  it("is deterministic — identical counts give identical trust (no drift on repeated runs)", () => {
    expect(betaBernoulliTrust(7, 3)).toBe(betaBernoulliTrust(7, 3));
  });

  it("honours a custom prior (stronger prior → slower to move)", () => {
    const weakPrior = betaBernoulliTrust(1, 0, { alpha: 1, beta: 1 }); // 0.667
    const strongPrior = betaBernoulliTrust(1, 0, { alpha: 10, beta: 10 }); // (11)/(21)=0.524
    expect(strongPrior).toBeLessThan(weakPrior);
    expect(strongPrior).toBeCloseTo(11 / 21, 6);
  });

  it("guards against negative / NaN counts (best-effort, never throws)", () => {
    expect(betaBernoulliTrust(-5, 0)).toBeCloseTo(COLD, 10); // negatives floored to 0 → prior mean
    expect(betaBernoulliTrust(NaN, NaN)).toBeCloseTo(COLD, 10);
  });
});

describe("GA-0149m adaptiveReputationEnabled flag (default ON; 0 restores the byte-identical fixed step)", () => {
  const prev = process.env.PRIM_ADAPTIVE_REPUTATION;
  afterEach(() => {
    if (prev === undefined) delete process.env.PRIM_ADAPTIVE_REPUTATION;
    else process.env.PRIM_ADAPTIVE_REPUTATION = prev;
  });

  it("is ON unless explicitly disabled with 0", () => {
    delete process.env.PRIM_ADAPTIVE_REPUTATION;
    expect(adaptiveReputationEnabled()).toBe(true);
    process.env.PRIM_ADAPTIVE_REPUTATION = "0";
    expect(adaptiveReputationEnabled()).toBe(false);
    process.env.PRIM_ADAPTIVE_REPUTATION = "1";
    expect(adaptiveReputationEnabled()).toBe(true);
  });
});
