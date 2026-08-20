// active-inference.mjs — GA-0146c: the anterior control law (active inference).
// Extracted from the runtime of the production enrichment engine behind unbin.io.
//
// Active inference / predictive processing (Friston 2010; Clark 2013): an agent acts to MINIMIZE the
// uncertainty of the beliefs it cares about. The GA-0145 max-turns wandering root cause was that the next-fetch
// was REACTIVE ("try another retailer") with no per-field uncertainty driving WHICH source to fetch. This module
// turns wandering into directed foraging: given candidate sources, pick the one with the highest EXPECTED
// UNCERTAINTY REDUCTION (a datasheet for a missing mandatory field ≫ a redundant retailer page), and STOP when
// the marginal fetch's expected reduction isn't worth its cost (the Weitzman break-even, STD-618, made
// uncertainty-explicit — the same shape the GA-0112b plateau gate approximates).
//
// It reads the CALIBRATED confidence (the engine's confidence module, benchmarked in GA-0146c) so "high
// uncertainty" is a real signal, not noise. Pure (SR-4). HIGHEST-RISK control-law change → wired behind an
// EXPLICIT opt-in (PRIM_ACTIVE_INFERENCE=1, default OFF) until a live corpus gate validates the fetch-behavior
// change; the pure functions are unit-tested and safe to ship inert.
//
// ⚠ FULL-BENCHMARK RESULT (2026-07-08, 91 SKUs): the ORIGINAL policy (uncertainty stop on ANY step) REGRESSED
// grounding −40% (49/91 zero escalations) — the break-even only values KNOWN candidates (usually empty at the
// decision point) so it stopped BEFORE the cheap escalations that DISCOVER sources. REWORK (this module + the
// self-heal escalation loop): the stop is now gated to the EXPENSIVE PRO rung ONLY (self-heal `isPro &&` guard) —
// the cheap discovery escalations always run; only the ~12× pro rung is uncertainty-refused (mirrors how plateau
// structurally only skips pro, keyed on calibrated uncertainty). The directed-foraging fetch REORDERING
// (rankFetches) — active-inference's real contribution — is unchanged. Flag stays default-OFF until the FULL
// 91-SKU A/B re-clears (acceptance: cost same-or-lower, grounded attrs within ~5%, no systematic loss). The
// 8-SKU pilot MISLED (variance-favorable); ONLY the full benchmark is the gate.
//
// ── PUBLICATION SEAM (this package only; the control law itself is unchanged) ─────────────────────────────
// In the engine this module imports two neighbors:
//   • expectationSchema(sku, …) → { fields } — the per-domain expectation schema: which fields a product of
//     this domain is EXPECTED to carry, each with a priorWeight (mandatory ≫ optional). The per-domain field
//     sets are proprietary, so here the caller passes an `expectations` map instead: a fields array (or
//     { fields }) of { name, priorWeight } entries. Any such map works — see the tests for a tiny example.
//   • fieldConfidence(result, fieldName) → [0,1] — the CALIBRATED per-field confidence (a 0.8 means ~80%
//     correct on the labeled benchmark set). Injected here via opts so the calibration internals stay private.

/** Resolve the expectations parameter (a fields array or a { fields } map) to the field list. */
function expectationFields(expectations) {
  if (Array.isArray(expectations)) return expectations;
  if (expectations && Array.isArray(expectations.fields)) return expectations.fields;
  throw new TypeError(
    'active-inference: pass `expectations` as [{ name, priorWeight }, …] or { fields: […] } ' +
    '(the engine derives this per-domain; any generic map works standalone)');
}

/** Resolve the injected per-field confidence function (the engine wires its calibrated confidence module here). */
function requireFieldConfidence(fieldConfidence) {
  if (typeof fieldConfidence !== 'function') {
    throw new TypeError(
      'active-inference: inject `fieldConfidence(result, fieldName) → [0,1]` via opts ' +
      '(the engine wires its calibrated confidence module here)');
  }
  return fieldConfidence;
}

/** Fetch-BEHAVIOR opt-in. Default OFF (the reactive GA-0145c binary gate stays in charge) until the live
 *  corpus gate validates it; set PRIM_ACTIVE_INFERENCE=1 to arm the uncertainty-driven fetch policy. */
export function activeInferenceFetchEnabled() {
  return process.env.PRIM_ACTIVE_INFERENCE === '1';
}

/** Follow-up rework — the pro-rung uncertainty refusal only fires when the card is ALREADY this well-grounded
 *  (its grounded-attr count ≥ this). Below it, a THIN card always gets its pro escalation (the fresh search
 *  DISCOVERS sources the myopic break-even can't see) — the guard that shrinks the 91-SKU A/B loser tail.
 *  Dialable (SR-4); 20 = the coverage RICH_ATTRS threshold (a ≥20-attr card is rich enough that pro is
 *  genuinely marginal). */
export function uncertaintyProMinGroundedAttrs() {
  return Number(process.env.PRIM_UNCERTAINTY_PRO_MIN_ATTRS || 20);
}

/**
 * candidateAffinity(url) → [0,1]: how likely a source of this SHAPE carries the mandatory spec fields (weight,
 * dimensions, EAN). A manufacturer datasheet PDF is the richest; a manufacturer product page next; a
 * retailer/marketplace page weakest. URL-shape only (we can't fetch to know) — the perception prior. Pure.
 */
export function candidateAffinity(url) {
  const u = String(url || '').toLowerCase();
  if (!u) return 0;
  // A datasheet / spec-doc is the only URL SHAPE we can reliably distinguish — it carries the mandatory spec
  // table (weight/dims/EAN). Manufacturer-vs-retailer is NOT reliably inferable from a URL (retailers use
  // /p/, /product/, /artikel/ paths too), so we do not pretend to: datasheet (strong) vs everything else.
  if (/datasheet|datenblatt|\/db_|_db_|\.pdf(\?|$)|technical|fiche|spec(ification)?s?\b/.test(u)) return 1.0;
  return 0.5; // any other fetchable source
}

/**
 * expectedUncertaintyReduction(candidate, result, expectations) → the expected drop in total weighted
 * uncertainty U if we fetch `candidate` next. Heuristic (F4 — the closed-form reservation value is
 * unavailable): sum over the expectation fields still UNCERTAIN of priorWeight × (1 − confidence_f) ×
 * candidateAffinity — i.e. a source shaped to carry a still-missing mandatory field yields more than a
 * redundant page for already-grounded ones. `candidate` is a URL string or {url}. Pure (SR-4).
 */
export function expectedUncertaintyReduction(candidate, result, expectations, { fieldConfidence } = {}) {
  const url = typeof candidate === 'string' ? candidate : candidate?.url;
  const affinity = candidateAffinity(url);
  if (affinity <= 0) return 0;
  const fields = expectationFields(expectations); // engine: per-domain field set from the expectation schema
  const conf = requireFieldConfidence(fieldConfidence);
  let er = 0;
  for (const f of fields) {
    if (f.name === 'specifications' || f.name === 'primary_image') continue; // spec-doc fields only (not the image)
    er += f.priorWeight * (1 - conf(result, f.name)) * affinity;
  }
  return Number(er.toFixed(4));
}

/**
 * rankFetches(candidates, result, expectations) → the candidates ordered by expected uncertainty reduction
 * (desc) — the "fetch THIS next" list the agent is steered with. Ties keep input order (stable). Drops
 * candidates with zero expected reduction — zero-affinity URLs, and ANY candidate once the result is fully
 * grounded (nothing left to reduce ⇒ nothing worth fetching). Pure (SR-4).
 */
export function rankFetches(candidates, result, expectations, opts = {}) {
  const scored = (Array.isArray(candidates) ? candidates : [])
    .map((c, i) => ({ url: typeof c === 'string' ? c : c?.url, er: expectedUncertaintyReduction(c, result, expectations, opts), i }))
    .filter((s) => s.url && s.er > 0);
  scored.sort((a, b) => (b.er - a.er) || (a.i - b.i));
  return scored.map((s) => s.url);
}

/**
 * uncertaintyBreakEvenStop({ result, expectations, candidates, projectedCostCents, attrValue, fieldConfidence })
 * → true when the BEST next fetch isn't worth its cost: expected_ΔU(best) × attrValue < projectedCostCents.
 * This is the principled termination (STD-618) — the Weitzman break-even the GA-0112b plateau gate
 * approximates, made uncertainty-explicit. When it fires, the loop stops with the grounded set it has. If
 * there are NO candidates left, ΔU=0 ⇒ stop. Pure (SR-4). `attrValue` = the cents value of resolving one unit
 * of weighted uncertainty (reuse PRIM_ATTR_VALUE_CENTS via the caller).
 */
export function uncertaintyBreakEvenStop({ result, expectations, candidates = [], projectedCostCents, attrValue, fieldConfidence }) {
  // The documented invariant, enforced unconditionally: no candidates ⇒ nothing to reduce ⇒ stop. Without
  // this guard a zero/omitted projectedCostCents made the strict inequality read "keep fetching" with an
  // EMPTY candidate list — the exact wandering shape this stop exists to kill.
  if (!Array.isArray(candidates) || candidates.length === 0) return true;
  const best = candidates.reduce(
    (m, c) => Math.max(m, expectedUncertaintyReduction(c, result, expectations, { fieldConfidence })), 0);
  return best * attrValue < projectedCostCents;
}

/** The current total weighted uncertainty (convenience re-export shape for the caller/telemetry). In the
 *  engine this delegates to the confidence module's totalUncertainty; here the same formula is inlined over
 *  the injected confidence so the module stands alone: U = Σ priorWeight_f × (1 − confidence_f), skipping the
 *  `specifications` steering bucket (not a single scorable field). */
export function currentUncertainty(result, expectations, { fieldConfidence } = {}) {
  const fields = expectationFields(expectations);
  const conf = requireFieldConfidence(fieldConfidence);
  let U = 0;
  for (const f of fields) {
    if (f.name === 'specifications') continue;
    U += f.priorWeight * (1 - conf(result, f.name));
  }
  return Number(U.toFixed(4));
}
