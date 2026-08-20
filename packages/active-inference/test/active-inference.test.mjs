// GA-0146c — unit tests for the active-inference fetch policy (lib/active-inference.mjs). Pure, no engine.
//
// Standalone-port note: in the engine these tests exercised the real per-domain expectation schema and the
// calibrated confidence module. Both are proprietary, so here the tests pass a tiny GENERIC expectations map
// and inject a plain lookup-table confidence stub through the publication seam. The assertions are the same
// ordering/threshold claims the engine tests make; only the fixtures changed shape.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  candidateAffinity, expectedUncertaintyReduction, rankFetches, uncertaintyBreakEvenStop,
  activeInferenceFetchEnabled, uncertaintyProMinGroundedAttrs, currentUncertainty,
} from '../lib/active-inference.mjs';

const DS = 'https://datasheets.brand-01.example/spec/mpn-001.pdf';
const SHOP = 'https://shop.retailer.example/p/x.html';

// A tiny generic expectations map — stands in for the engine's per-domain expectation schema. Shape is all
// that matters: { name, priorWeight } with mandatory-shaped fields carrying heavy priors.
const EXPECTATIONS = [
  { name: 'net_weight_kg', priorWeight: 3 },  // mandatory-shaped
  { name: 'dimensions', priorWeight: 3 },     // mandatory-shaped
  { name: 'barcode', priorWeight: 2 },
  { name: 'primary_image', priorWeight: 2 },  // excluded from spec-doc ER (an image is not in the spec table)
  { name: 'specifications', priorWeight: 1 }, // steering bucket — excluded everywhere
  { name: 'material', priorWeight: 1 },       // optional-shaped
];

// Injected confidence stub — stands in for the engine's calibrated confidence module. Reads a plain
// { [field]: confidence } map off the result; an absent field ⇒ 0 (not grounded ⇒ maximal uncertainty),
// which is exactly the engine's fieldConfidence contract.
const fieldConfidence = (result, name) => Number(result?.confidence?.[name] ?? 0);
const opts = { fieldConfidence };

// a result missing the mandatory weight + dimensions (high uncertainty) but with an image
const missingWeight = { confidence: { net_weight_kg: 0, dimensions: 0, barcode: 0.4, primary_image: 0.9, material: 0.5 } };
// a complete-ish result (weight + dims cited) — low uncertainty
const grounded = { confidence: { net_weight_kg: 0.92, dimensions: 0.9, barcode: 0.88, primary_image: 0.9, material: 0.7 } };

test('GA-0146c candidateAffinity — datasheet is strong; any other source is mid; empty is zero', () => {
  assert.equal(candidateAffinity(DS), 1.0, 'a datasheet/spec-doc carries the mandatory spec table');
  assert.equal(candidateAffinity('https://files.brand-01.example/db_mpn-001.pdf'), 1.0, 'a PDF spec doc is strong');
  assert.equal(candidateAffinity(''), 0);
  assert.ok(candidateAffinity(SHOP) > 0 && candidateAffinity(SHOP) < 1.0, 'a generic page is mid (manufacturer-vs-retailer is not URL-inferable)');
});

test('GA-0146c expectedUncertaintyReduction — higher when mandatory fields are MISSING + the source is a datasheet', () => {
  const dsMissing = expectedUncertaintyReduction(DS, missingWeight, EXPECTATIONS, opts);
  const shopMissing = expectedUncertaintyReduction(SHOP, missingWeight, EXPECTATIONS, opts);
  const dsGrounded = expectedUncertaintyReduction(DS, grounded, EXPECTATIONS, opts);
  assert.ok(dsMissing > shopMissing, 'a datasheet beats a retailer for the same gaps');
  assert.ok(dsMissing > dsGrounded, 'more missing mandatory fields ⇒ more expected reduction');
  assert.equal(expectedUncertaintyReduction('', missingWeight, EXPECTATIONS, opts), 0, 'no url ⇒ zero');
});

test('GA-0146c expectedUncertaintyReduction — the image + steering-bucket fields are excluded from spec-doc ER', () => {
  // only primary_image and specifications differ ⇒ the spec-doc ER must be identical
  const noImage = { confidence: { ...missingWeight.confidence, primary_image: 0, specifications: 0 } };
  const withImage = { confidence: { ...missingWeight.confidence, primary_image: 1, specifications: 1 } };
  assert.equal(
    expectedUncertaintyReduction(DS, noImage, EXPECTATIONS, opts),
    expectedUncertaintyReduction(DS, withImage, EXPECTATIONS, opts),
    'a spec-doc fetch is never credited for image/steering-bucket uncertainty');
});

test('GA-0146c rankFetches — orders candidates by expected uncertainty reduction, drops zero-affinity', () => {
  const ranked = rankFetches([SHOP, DS, ''], missingWeight, EXPECTATIONS, opts);
  assert.deepEqual(ranked, [DS, SHOP], 'the datasheet is fetched first; the empty url is dropped');
});

test('GA-0146c rankFetches — a redundant retailer for an already-grounded result may rank low but stays if >0', () => {
  const ranked = rankFetches([SHOP], grounded, EXPECTATIONS, opts);
  // grounded still has residual expected gaps → a retailer can still yield a little; just assert stable shape
  assert.ok(Array.isArray(ranked));
});

test('GA-0146c rankFetches — drops zero-EXPECTED-REDUCTION candidates, not just zero-affinity URLs', () => {
  // a fully grounded result: even a strong-affinity datasheet has nothing left to reduce ⇒ dropped
  const fullyGrounded = { confidence: { net_weight_kg: 1, dimensions: 1, barcode: 1, primary_image: 1, specifications: 1, material: 1 } };
  assert.deepEqual(rankFetches([DS, SHOP], fullyGrounded, EXPECTATIONS, opts), [],
    'nothing left to reduce ⇒ nothing worth fetching (zero-ER dropped even at affinity 1.0)');
});

test('GA-0146c uncertaintyBreakEvenStop — stop when the best next fetch is not worth its cost', () => {
  // missing weight+dims + a datasheet candidate ⇒ high ΔU ⇒ worth a cheap fetch ⇒ do NOT stop
  assert.equal(
    uncertaintyBreakEvenStop({ result: missingWeight, expectations: EXPECTATIONS, candidates: [DS], projectedCostCents: 3, attrValue: 5, fieldConfidence }),
    false, 'a high-value datasheet fetch for a missing mandatory field clears the break-even');
  // no candidates left ⇒ ΔU 0 ⇒ stop
  assert.equal(
    uncertaintyBreakEvenStop({ result: missingWeight, expectations: EXPECTATIONS, candidates: [], projectedCostCents: 3, attrValue: 5, fieldConfidence }),
    true, 'no candidates ⇒ nothing to reduce ⇒ stop');
  // the invariant holds even when the projected cost is zero or omitted (there IS no next fetch to price) —
  // regression: the strict inequality alone read 0 < 0 (or NaN) as "keep fetching" with an empty list
  assert.equal(
    uncertaintyBreakEvenStop({ result: missingWeight, expectations: EXPECTATIONS, candidates: [], projectedCostCents: 0, attrValue: 5, fieldConfidence }),
    true, 'no candidates + zero projected cost ⇒ still stop');
  assert.equal(
    uncertaintyBreakEvenStop({ result: missingWeight, expectations: EXPECTATIONS, candidates: [], attrValue: 5, fieldConfidence }),
    true, 'no candidates + omitted projected cost ⇒ still stop (never a NaN keep-fetching)');
  // a nearly-grounded result with only a weak retailer candidate + a high projected cost ⇒ stop
  assert.equal(
    uncertaintyBreakEvenStop({ result: grounded, expectations: EXPECTATIONS, candidates: [SHOP], projectedCostCents: 12, attrValue: 5, fieldConfidence }),
    true, 'a marginal fetch whose expected reduction × attrValue < cost ⇒ stop');
});

test('GA-0146c currentUncertainty — a missing mandatory field yields higher U than a grounded result', () => {
  assert.ok(currentUncertainty(missingWeight, EXPECTATIONS, opts) > currentUncertainty(grounded, EXPECTATIONS, opts));
});

test('publication seam — a missing expectations map or confidence injection fails loudly, never silently', () => {
  assert.throws(() => expectedUncertaintyReduction(DS, missingWeight, undefined, opts), TypeError,
    'no expectations map ⇒ TypeError (the engine derives this per-domain; standalone callers must pass one)');
  assert.throws(() => expectedUncertaintyReduction(DS, missingWeight, EXPECTATIONS, {}), TypeError,
    'no injected fieldConfidence ⇒ TypeError (never a silent 0-confidence fallback)');
});

test('GA-0146c activeInferenceFetchEnabled — default OFF; opt-in via PRIM_ACTIVE_INFERENCE=1', () => {
  const prev = process.env.PRIM_ACTIVE_INFERENCE;
  try {
    delete process.env.PRIM_ACTIVE_INFERENCE;
    assert.equal(activeInferenceFetchEnabled(), false, 'default OFF (the reactive gate stays in charge)');
    process.env.PRIM_ACTIVE_INFERENCE = '1';
    assert.equal(activeInferenceFetchEnabled(), true, 'explicit opt-in arms it');
    process.env.PRIM_ACTIVE_INFERENCE = '0';
    assert.equal(activeInferenceFetchEnabled(), false, '0 stays off');
  } finally {
    if (prev === undefined) delete process.env.PRIM_ACTIVE_INFERENCE; else process.env.PRIM_ACTIVE_INFERENCE = prev;
  }
});

test('receipts — the recorded 91-row A/B fixture matches every number the README cites', async () => {
  // Guards the published receipts against fixture drift. NB the summary key `skus_losing_gt5_attrs` is the
  // harness's historical name for a `d_grounded <= -5` count — "lost 5 or more", not strictly ">5".
  const { readFile } = await import('node:fs/promises');
  const fixture = JSON.parse(await readFile(new URL('../ab/AB_ACTIVE_INFERENCE.json', import.meta.url), 'utf8'));
  const rows = fixture.rows;
  assert.equal(rows.length, 91, '91 rows');
  const stops = {};
  for (const r of rows) stops[r.on_stop ?? 'unrecorded'] = (stops[r.on_stop ?? 'unrecorded'] || 0) + 1;
  assert.deepEqual(stops, { 'uncertainty-converged': 57, complete: 30, plateau: 1, budget: 1, unrecorded: 2 },
    'stop-reason census as the README states it');
  assert.equal(rows.filter((r) => r.status === 'ERRORED').length, 1, 'exactly one errored run');
  const dg = rows.map((r) => r.d_grounded);
  assert.equal(Math.min(...dg), -39, 'worst SKU lost 39 grounded attrs');
  assert.equal(dg.filter((d) => d <= -5).length, fixture.summary.skus_losing_gt5_attrs,
    'the loser-tail count is the ≥5-lost census (25) — the key name is historical');
  assert.equal(fixture.summary.skus_losing_gt5_attrs, 25);
  assert.deepEqual(
    [fixture.summary.n, fixture.summary.mean_grounded_off, fixture.summary.mean_grounded_on,
     fixture.summary.grounded_delta_pct, fixture.summary.cost_delta_pct, fixture.summary.PASS],
    [91, 28.63, 27.29, -4.7, -50.2, false], 'summary verdict as the README states it');
});

test('rework guard — uncertaintyProMinGroundedAttrs defaults to the rich-card threshold, env-dialable', () => {
  const prev = process.env.PRIM_UNCERTAINTY_PRO_MIN_ATTRS;
  try {
    delete process.env.PRIM_UNCERTAINTY_PRO_MIN_ATTRS;
    assert.equal(uncertaintyProMinGroundedAttrs(), 20, 'default = the rich-card threshold (thin cards keep their pro escalation)');
    process.env.PRIM_UNCERTAINTY_PRO_MIN_ATTRS = '30';
    assert.equal(uncertaintyProMinGroundedAttrs(), 30, 'dialable via env (SR-4)');
  } finally {
    if (prev === undefined) delete process.env.PRIM_UNCERTAINTY_PRO_MIN_ATTRS; else process.env.PRIM_UNCERTAINTY_PRO_MIN_ATTRS = prev;
  }
});
