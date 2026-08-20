// GA-0146e — the unified recordOutcome reflection pass + the ADR-0040 tier-isolation enforcement. Mocks the three
// learning-loop writers and asserts (1) all three fire from ONE call, and (2) the ENFORCEMENT INVARIANT: org_id
// reaches ONLY the per-org brand-sources loop — NEVER the Tier-1 writers (observations, css-templates carry no
// customer-identifying metadata cross-tenant). Non-blocking is covered by the per-loop try/catch in the source.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { recordWinningDomains, recordObservations, applyTemplateFeedback, recordPolicyCandidate } = vi.hoisted(() => ({
  recordWinningDomains: vi.fn(async (..._args: unknown[]) => ({ applied: true, domains: ["brand.example"] })),
  recordObservations: vi.fn(async (..._args: unknown[]) => 2),
  applyTemplateFeedback: vi.fn(async (..._args: unknown[]) => undefined),
  recordPolicyCandidate: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock("../lib/brand_sources.js", () => ({
  recordWinningDomains,
  mandatoryDomainsFromResult: () => ["datasheet.brand.example"],
  fetchedButEmptyDomains: () => ["deadend.example.com"],
  botWalledDomains: () => ["walled.brand.example"], // GA-0337 — per-brand mirror preference
  degradedTierDomainsFromResult: () => [], // GA-0249 item 2
}));
vi.mock("../lib/fusion/observations.js", () => ({ recordObservations }));
vi.mock("../lib/css_templates.js", () => ({ applyTemplateFeedback }));
// PORT NOTE — the production test still mocked the pre-GA-0355 module path (lib/co2/dpp_engine.js); the
// import moved to lib/per-unit-mass.js, so the mock follows it here.
vi.mock("../lib/per-unit-mass.js", () => ({ resolvePerUnitMassKg: () => ({ kg: null }) }));
// GA-0173 — Loop 4. policyMemoryEnabled reads the REAL env var (not mocked) so tests below control it
// directly, matching how unifiedLearningEnabled() is exercised elsewhere in this file — only the DB-touching
// write itself is mocked.
vi.mock("../lib/learning/policy_memory.js", async () => {
  const actual = await vi.importActual<typeof import("../lib/learning/policy_memory.js")>("../lib/learning/policy_memory.js");
  return { ...actual, recordPolicyCandidate };
});

import { recordOutcome, unifiedLearningEnabled } from "../lib/learning/record_outcome.js";

const RESULT = {
  attributes: [{ attr: "material", value: "steel", source_url: "https://brand.example/p" }],
  weight: { kg: 1.2, source_url: "https://datasheet.brand.example/db.pdf" },
  documents: [{ url: "https://deadend.example.com/x", fetched: true }],
};
const RUN = { runId: "run-1", orgId: "org-ABC", brand: "BrandX", canonicalKey: "brandx|123", result: RESULT };

describe("recordOutcome — unified fan-out + ADR-0040 tier isolation", () => {
  beforeEach(() => {
    recordWinningDomains.mockClear(); recordObservations.mockClear(); applyTemplateFeedback.mockClear();
    recordPolicyCandidate.mockClear();
    delete process.env.PRIM_POLICY_MEMORY;
  });

  it("fans ONE outcome out to all three post-DONE learning loops", async () => {
    await recordOutcome(RUN);
    expect(recordObservations).toHaveBeenCalledTimes(1);
    expect(recordWinningDomains).toHaveBeenCalledTimes(1);
    expect(applyTemplateFeedback).toHaveBeenCalledTimes(1);
  });

  it("ENFORCES ADR-0040: org_id reaches ONLY the per-org brand-sources loop, never the Tier-1 writers", async () => {
    await recordOutcome(RUN);
    // Tier-2 (per-org): brand-sources gets the orgId.
    expect(recordWinningDomains.mock.calls[0]![0]).toMatchObject({ orgId: "org-ABC", brand: "BrandX", runId: "run-1" });
    // Tier-1 (cross-tenant): observations is (runId, canonicalKey, attrs, extractor) — NO orgId anywhere.
    const obsArgs = recordObservations.mock.calls[0]!;
    expect(JSON.stringify(obsArgs)).not.toContain("org-ABC");
    // Tier-1: css-template feedback gets ONLY the result — NO orgId.
    const tplArgs = applyTemplateFeedback.mock.calls[0]!;
    expect(JSON.stringify(tplArgs)).not.toContain("org-ABC");
  });

  it("skips the per-org brand-sources loop when there is no brand (EAN-only run), still runs Tier-1", async () => {
    await recordOutcome({ ...RUN, brand: null });
    expect(recordWinningDomains).not.toHaveBeenCalled();
    expect(recordObservations).toHaveBeenCalledTimes(1);
    expect(applyTemplateFeedback).toHaveBeenCalledTimes(1);
  });

  // GA-0159a — same-run second opinions ride result._second_opinions into the observation batch, each with its
  // OWN extractor label; appended AFTER the base attrs (so resolvePerUnitMassKg never sees them).
  it("GA-0159a: _second_opinions rows join the observation batch with per-row extractor labels, after base attrs", async () => {
    const withOps = {
      ...RESULT,
      _second_opinions: [
        { attr: "net_weight_kg", value: 0.48, source_url: "https://dist.example/p", extractor: "held_text", note: "held_text second opinion" },
        { attr: "material", value: "steel", source_url: "https://other.example/p", extractor: "s1", note: "s1 second opinion" },
      ],
    };
    await recordOutcome({ ...RUN, result: withOps });
    const attrs = recordObservations.mock.calls[0]![2] as Array<Record<string, unknown>>;
    const tail = attrs.slice(-2);
    expect(tail[0]).toMatchObject({ attr: "net_weight_kg", extractor: "held_text" });
    expect(tail[1]).toMatchObject({ attr: "material", extractor: "s1" });
    // base attrs precede the opinions (order: model attrs → derived weight → opinions)
    expect(attrs[0]).toMatchObject({ attr: "material", source_url: "https://brand.example/p" });
  });

  // GA-0173 Phase 4 — Loop 4: the learning-memory quarantine shadow-write.
  it("Loop 4 OFF byte-identical: flag off ⇒ recordPolicyCandidate never called, even with capabilities present", async () => {
    delete process.env.PRIM_POLICY_MEMORY;
    await recordOutcome({ ...RUN, capabilities: ["enrichment", "hero_image"], completenessReady: true });
    expect(recordPolicyCandidate).not.toHaveBeenCalled();
  });

  it("Loop 4 ON: writes one quarantined row per delivered capability, NO org_id in the payload", async () => {
    process.env.PRIM_POLICY_MEMORY = "1";
    await recordOutcome({ ...RUN, capabilities: ["enrichment", "hero_image"], completenessReady: true });
    expect(recordPolicyCandidate).toHaveBeenCalledTimes(2);
    const calls = recordPolicyCandidate.mock.calls.map((c) => c[0]);
    expect(calls.map((c) => (c as { capability: string }).capability)).toEqual(["enrichment", "hero_image"]);
    for (const c of calls) {
      expect(JSON.stringify(c)).not.toContain("org-ABC"); // Tier-1 — never org-scoped (ADR-0040)
      expect(c).toMatchObject({ runId: "run-1", canonicalKey: "brandx|123", completenessReady: true });
    }
  });

  it("Loop 4 ON but no delivered capabilities ⇒ nothing to learn from, never writes", async () => {
    process.env.PRIM_POLICY_MEMORY = "1";
    await recordOutcome({ ...RUN, capabilities: [], completenessReady: true });
    expect(recordPolicyCandidate).not.toHaveBeenCalled();
  });

  it("unifiedLearningEnabled — ON by default; PRIM_UNIFIED_LEARNING=0 reverts", () => {
    const prev = process.env.PRIM_UNIFIED_LEARNING;
    try {
      delete process.env.PRIM_UNIFIED_LEARNING;
      expect(unifiedLearningEnabled()).toBe(true);
      process.env.PRIM_UNIFIED_LEARNING = "0";
      expect(unifiedLearningEnabled()).toBe(false);
      process.env.PRIM_UNIFIED_LEARNING = "1";
      expect(unifiedLearningEnabled()).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.PRIM_UNIFIED_LEARNING; else process.env.PRIM_UNIFIED_LEARNING = prev;
    }
  });
});
