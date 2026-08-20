// GA-0146e — the UNIFIED learning-outcome reflection pass (Generative-Agents observation→reflection, Park et al.
// 2023) AND the ADR-0040 sharing-boundary ENFORCEMENT SEAM (one auditable place the Tier-1/Tier-2 split is
// applied). Before this, the three post-DONE learning loops were written from three scattered call sites in
// the worker queue; each re-derived its own inputs and there was no single place the sharing rule was enforced.
// This module folds them into ONE `recordOutcome(run)` call.
//
// ADR-0040 tiering, applied per artifact HERE (the single enforcement seam):
//   - attribute_observations (source-reputation / truth-discovery substrate)  → TIER-1 (world knowledge):
//       canonical-key + host keyed; carries NO org_id. Shareable cross-tenant by construction.
//   - css-template hit/miss feedback                                          → TIER-1: host-keyed; NO org_id.
//   - brand_sources winning-domains (+ the GA-0146e demotion signal)          → per-org (org_id-scoped, D-8).
//       Brand-source maps ARE Tier-1 world-knowledge, but their Tier-1 promotion is DEFERRED behind a
//       k-anonymity floor (ADR-0040 "GA-0027 caveat") — so they stay PER-ORG here, the safe default.
// => NO customer-identifying metadata (org_id / which-brands-an-org-enriches) ever reaches a Tier-1 store. The
//    Tier-1 writers (observations, css-templates) take no orgId argument — enforced by construction + a test.
//
// NON-BLOCKING by contract: each loop is independently try/caught — a learning-cache write NEVER fails an
// already-DONE run (the run is durably DONE before this runs). Behavior-identical to the legacy scattered calls
// (same functions, same args); the flag PRIM_UNIFIED_LEARNING only relocates them to this one seam.

import { recordWinningDomains, mandatoryDomainsFromResult, fetchedButEmptyDomains, botWalledDomains, degradedTierDomainsFromResult, recordHeroSource } from "../brand_sources.js";
import { recordObservations } from "../fusion/observations.js";
import { applyTemplateFeedback } from "../css_templates.js";
import { resolvePerUnitMassKg } from "../per-unit-mass.js"; // GA-0355 — relocated out of the CO2 tree
import { policyMemoryEnabled, recordPolicyCandidate, policyCategoryKey } from "./policy_memory.js"; // GA-0173 — Phase 4 learning-memory quarantine; GA-0210 — the shared category-key rollup

/** Unified path is ON by default; PRIM_UNIFIED_LEARNING=0 reverts the queue to the three legacy write paths. */
export function unifiedLearningEnabled(): boolean {
  return process.env.PRIM_UNIFIED_LEARNING !== "0";
}

export interface OutcomeLog {
  info: (o: Record<string, unknown>, m: string) => void;
  warn: (o: Record<string, unknown>, m: string) => void;
}

/**
 * recordOutcome — ONE reflection pass per DONE run: fan the same attributed outcome out to the three post-DONE
 * learning loops (Tier-1 observations + Tier-1 css-templates + per-org brand-sources), each non-blocking. The
 * ADR-0040 tier of each write is fixed here (see module header). Idempotent where the loop supports it
 * (brand_sources' brand_source_runs guard; observations carry run_id). `result` is the grounded enrichment result.
 */
export async function recordOutcome(
  input: {
    runId: string;
    orgId: string;
    brand?: string | null;
    canonicalKey: string | null;
    result: Record<string, unknown>;
    /** GA-0173 — the capabilities actually DELIVERED on this run (the queue's deliveredCaps). Drives Loop 4:
     *  one quarantined policy_candidates row per delivered capability. Undefined/empty ⇒ nothing to learn
     *  from (mirrors the billing-waiver invariant: deliveredCaps=[] ⇒ nothing was priced either). */
    capabilities?: string[];
    /** GA-0173 — the queue's own completenessReady (computed pre-billing, GA-0161q) — rides into Loop 4 as a
     *  non-rewarded GUIDE column only (charter §3 UNPROVEN #3: never itself a reward input). */
    completenessReady?: boolean | null;
  },
  log?: OutcomeLog,
): Promise<void> {
  const { runId, orgId, brand, canonicalKey, result, capabilities, completenessReady } = input;

  // ── Loop 1 — TIER-1: attribute observations (the source-reputation/fusion substrate). Canonical-key keyed;
  //    NO org_id. Augment with the per-unit net weight (the ONE high-stakes numeric the whole-card fusion misses).
  try {
    if (canonicalKey) {
      const attrsForObs = [...((result.attributes ?? []) as Array<Record<string, unknown>>)];
      const ownWeight = resolvePerUnitMassKg(result, attrsForObs as Array<{ attr?: unknown; value?: unknown }>);
      if (ownWeight.kg != null && ownWeight.kg > 0) {
        const wb = (result as { weight?: { source_url?: unknown } }).weight;
        attrsForObs.push({
          attr: "net_weight_per_unit_kg",
          value: ownWeight.kg,
          source_url: typeof wb?.source_url === "string" ? wb.source_url : null,
        });
      }
      // GA-0159a — same-run SECOND OPINIONS (agreeing/conflicting reads the runtime merge paths dropped; each
      // row carries its own extractor label 's1'/'held_text' honored by recordObservations). Engine-internal
      // carrier — consumed here into the observation store and SCRUBBED from every persisted/served projection
      // by the queue (M-11). Appended AFTER resolvePerUnitMassKg so an opinion row can never influence the
      // derived per-unit mass observation — opinions feed the agreement count + fusion ONLY.
      const secondOpinions = (result as { _second_opinions?: unknown })._second_opinions;
      if (Array.isArray(secondOpinions) && secondOpinions.length) {
        attrsForObs.push(...(secondOpinions as Array<Record<string, unknown>>));
      }
      const n = await recordObservations(runId, canonicalKey, attrsForObs, "agent");
      if (n > 0) log?.info({ runId, canonical_key: canonicalKey, observations: n }, "attribute observations recorded");
    }
  } catch (err) {
    log?.warn({ runId, err: err instanceof Error ? err.message : String(err) }, "recordObservations failed (non-fatal — fusion substrate only)");
  }

  // ── Loop 2 — PER-ORG (D-8): brand-source winning-domains + the GA-0146e fetched-but-empty demotion signal.
  //    org_id-scoped. An EAN-only run has no brand → nothing to learn (skip).
  try {
    if (brand) {
      const rec = await recordWinningDomains({
        orgId,
        runId,
        brand,
        attributes: (result.attributes ?? []) as Array<Record<string, unknown>>,
        mandatoryDomains: mandatoryDomainsFromResult(result),
        fetchedButEmpty: fetchedButEmptyDomains(result),
        botWalled: botWalledDomains(result), // GA-0337 — per-brand mirror preference
        degradedDomains: degradedTierDomainsFromResult(result), // GA-0249 item 2
      });
      log?.info({ runId, orgId, brand, applied: rec.applied, domains: rec.domains }, "brand source intelligence recorded");

      // GA-0163h — the HERO projection. recordWinningDomains above learns TEXT hosts from
      // attributes[].source_url; a hero image CDN never appears there, so which host serves this brand a
      // clean product photo was unrecordable by construction ("you found the same brand's image 20 times
      // already but did not learn from it" — literally true).
      //
      // Wired HERE, in recordOutcome, and deliberately NOT in the legacy scattered block in the queue: that
      // branch only runs when PRIM_UNIFIED_LEARNING is REVERTED to 0, and the live value is 1. Writing it
      // there would have produced a learner that unit-tests green and never records a row on the real path —
      // the exact dead-mechanism class this wave keeps finding.
      //
      // A verified hero is a WIN; anything else is a LOSS, so a host that keeps serving watermarked or
      // wrong-brand images is remembered as a loser instead of being re-visited forever.
      // MEASURED THE HARD WAY 2026-07-20: reading `primary_image_url` here learns NOTHING. GA-0165 rehosts the
      // verified hero to our content-addressed store BEFORE the result leaves the runtime, so by the time it
      // reaches this learner the field is `/api/v1/media/<sha>` and the originating host — the entire fact
      // worth remembering — has been overwritten. A first live run wrote ZERO rows for exactly this reason.
      // The pre-rehost URL survives on the engine-internal `_hero_bytes.origin_url`, which is still present
      // here (stripEngineInternal is applied to the ARTEFACT copy at the saveArtefact call, not to `result`).
      // Prefer it; fall back to the field for runs where rehost was off or its byte-fetch failed.
      const heroBytes = result._hero_bytes as { origin_url?: unknown } | null | undefined;
      const originUrl = typeof heroBytes?.origin_url === "string" ? heroBytes.origin_url : null;
      const heroUrl = originUrl ?? (typeof result.primary_image_url === "string" ? result.primary_image_url : null);
      if (heroUrl) {
        const src = typeof result.primary_image_source === "string" ? result.primary_image_source : "";
        // Sources that mean "a VLM confirmed this is the product". An un-QA'd pick (raw 'm2', 'agent') is
        // NOT a win: learning from an unverified hero would teach the memory to trust exactly the hosts the
        // GA-0163g rails exist to withhold.
        const verified = src.startsWith("vision") || src.startsWith("brain-vision") || src === "rescue";
        const hero = await recordHeroSource({
          orgId,
          brand,
          // `etim_class` is an OBJECT ({code, name}), not a string — the first live run learned every host
          // under class '' because this guard silently yielded null. Key on the CODE: it is stable, whereas
          // the display name is not. The class dimension is the entire reason this table is separate from
          // brand_sources, so learning everything under '' would have quietly rebuilt the flat learner.
          productClass: (result.etim_class as { code?: unknown } | null | undefined)?.code as string | undefined ?? null,
          heroUrl,
          verified,
        });
        if (hero.host) log?.info({ runId, orgId, brand, host: hero.host, verified, applied: hero.applied }, "hero source recorded");
      }
    }
  } catch (err) {
    log?.warn({ runId, orgId, err: err instanceof Error ? err.message : String(err) }, "brand-source recording failed post-DONE — run stays DONE, learning cache unaffected");
  }

  // ── Loop 3 — TIER-1: css-template hit/miss feedback (retire-on-miss). Host-keyed; NO org_id.
  try {
    await applyTemplateFeedback(result);
  } catch {
    /* non-fatal — template feedback is a Tier-1 optimization, never a run-finish blocker */
  }

  // ── Loop 4 — TIER-1: GA-0173 Phase 4 learning-memory QUARANTINE. Coarse capability×category; NO org_id
  //    (world-knowledge, not customer signal — unlike Loop 2's per-org brand-sources). UNCONDITIONAL shadow
  //    write per delivered capability — NOT gated on completeness (completenessReady rides along as a
  //    non-rewarded GUIDE column only). `reward` is always NULL here (backfilled offline, see
  //    policy_memory.ts header) — a per-run write has no baseline arm for reward-pairing to accept against.
  //    No-op when PRIM_POLICY_MEMORY is off (recordPolicyCandidate's own contract), so the
  //    capability×category derivation below never runs its query for the overwhelming majority of deploys.
  if (policyMemoryEnabled() && capabilities && capabilities.length) {
    try {
      // GA-0210 (item 1) — rolled up through policyCategoryKey (the class-group rollup), the SAME function
      // the queue's warmStartPolicy read side uses, so write and read can never drift into incompatible
      // category vocabularies. See policy_memory.ts's policyCategoryKey.
      const rawClassCode = (result.etim_class as { code?: unknown } | null | undefined)?.code as string | undefined;
      const category = policyCategoryKey(rawClassCode);
      const costCents = Number((result as { cost_breakdown?: { total_cents?: unknown } }).cost_breakdown?.total_cents ?? NaN);
      const stoppedOn = (result as { self_heal?: { stopped_on?: unknown } }).self_heal?.stopped_on;
      for (const capability of capabilities) {
        await recordPolicyCandidate({
          runId,
          capability,
          category,
          canonicalKey,
          costCents: Number.isFinite(costCents) ? costCents : null,
          stoppedOn: typeof stoppedOn === "string" ? stoppedOn : null,
          completenessReady: completenessReady ?? null,
        });
      }
    } catch (err) {
      log?.warn({ runId, err: err instanceof Error ? err.message : String(err) }, "policy_candidates write failed — non-fatal, quarantine only");
    }
  }
}
