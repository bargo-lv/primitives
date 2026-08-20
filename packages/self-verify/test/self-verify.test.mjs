// GA-0149j — self-verification before submit: unit tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  selfVerifyEnabled,
  significantTokens,
  valueAppearsIn,
  buildEvidenceIndex,
  verifyCitedValues,
  slotProseWeightCheck,
  grossLabeledOnly,
  scrubDroppedFromProse,
  identityAnchoredNearValue,
  verifyCitedValues as _vcv,
} from '../src/self-verify.mjs';

test('selfVerifyEnabled defaults ON (byte-identical guarantee)', () => {
  const prev = process.env.PRIM_SELF_VERIFY;
  delete process.env.PRIM_SELF_VERIFY;
  assert.equal(selfVerifyEnabled(), true);
  process.env.PRIM_SELF_VERIFY = '1';
  assert.equal(selfVerifyEnabled(), true);
  process.env.PRIM_SELF_VERIFY = '0';
  assert.equal(selfVerifyEnabled(), false);
  if (prev === undefined) delete process.env.PRIM_SELF_VERIFY;
  else process.env.PRIM_SELF_VERIFY = prev;
});

test('significantTokens keeps numbers with both decimal variants + words ≥3 chars', () => {
  const t = significantTokens('1.09 kilograms');
  assert.ok(t.includes('1.09'));
  assert.ok(t.includes('1,09')); // comma variant
  assert.ok(t.includes('kilograms')); // ≥3-char word kept; a 2-char unit like "kg" is intentionally not a token
  assert.ok(!significantTokens('1.09 kg').includes('kg')); // 2-char unit excluded (numbers are the strong signal)
  assert.deepEqual(significantTokens(''), []);
  assert.ok(significantTokens('Germany').includes('germany'));
});

test('valueAppearsIn matches a number regardless of EU/US decimal formatting', () => {
  assert.equal(valueAppearsIn('1.09 kg', 'Net weight: 1,09 kg per unit'), true); // comma page, dot value
  assert.equal(valueAppearsIn('1,09', 'weight 1.09 kg'), true); // dot page, comma value
  assert.equal(valueAppearsIn('cotton', 'Material: 100% Cotton'), true);
  assert.equal(valueAppearsIn('5.20', 'the page says net weight 1.09 kg only'), false); // absent number
});

test('valueAppearsIn treats an empty/symbol-only value as non-checkable (never contradicts)', () => {
  assert.equal(valueAppearsIn('', 'anything'), true);
  assert.equal(valueAppearsIn('—', 'anything'), true);
});

test('valueAppearsIn is grouped-thousands agnostic (no false-null on 1500 vs 1,500) — GA-0149j review #3', () => {
  assert.equal(valueAppearsIn('1500', 'rated load 1,500 kg maximum'), true); // value plain, page grouped
  assert.equal(valueAppearsIn('1,500', 'rated load 1500 kg maximum'), true); // value grouped, page plain
  assert.equal(valueAppearsIn('12345', 'part count 12 345 units'), true); // NBSP-ish spacing
  // a genuinely different number is still a contradiction (the guard must still bite)
  assert.equal(valueAppearsIn('9999', 'rated load 1,500 kg maximum'), false);
});

// GA-0159d — unit-anchored scaled matching: a model-CONVERTED value matches the page's original-unit form.
// gt-029: self-verify nulled the CORRECT net_weight_kg=0.01 because the page said "10 g" (verifier false-negative).
test('valueAppearsIn — GA-0159d unit-anchored scaled variants (gt-029 class)', () => {
  // kg attr vs page grams — the fix
  assert.equal(valueAppearsIn(0.01, 'Gewicht: 10 g', 'net_weight_kg'), true);
  assert.equal(valueAppearsIn('0.048', 'Net weight 48 g per piece', 'net_weight_kg'), true);
  assert.equal(valueAppearsIn(0.01, 'Gewicht: 10g', 'net_weight_kg'), true); // no space before unit
  // PRECISION preserved: the scaled number WITHOUT its unit does NOT match (a bare "10" is everywhere)
  assert.equal(valueAppearsIn(0.01, 'current rating 10 A, torque 10 Nm', 'net_weight_kg'), false);
  // wrong number is still refuted even with a unit present
  assert.equal(valueAppearsIn(0.01, 'Gewicht: 25 g', 'net_weight_kg'), false);
  // length family: mm attr vs page cm/m
  assert.equal(valueAppearsIn(2000, 'Länge: 2 m', 'length_mm'), true);
  assert.equal(valueAppearsIn(35, 'width 3.5 cm', 'width_mm'), true);
  // no unit suffix on the attr → behavior unchanged (no scaled variants)
  assert.equal(valueAppearsIn(0.01, 'Gewicht: 10 g', 'some_ratio'), false);
});

// The anchored scaled lanes must see the page's DECIMAL forms intact: the full digit-collapse turns "1,0"
// into "10" / "10.0" into "100", handing the unit/label anchors a numerically DIFFERENT figure to match —
// a page stating 1.0 g would "verify" a 10 g claim. Thousands-grouped page forms (the collapse the lane
// actually needs) must still match.
test('valueAppearsIn — anchored scaled lanes are decimal-safe (thousands-only collapse)', () => {
  assert.equal(valueAppearsIn(0.01, 'Gewicht: 1,0 g', 'net_weight_kg'), false, 'a 1.0 g page cannot verify a 10 g claim');
  assert.equal(valueAppearsIn(0.1, 'Weight: 10.0', 'net_weight_kg'), false, 'a 10.0 label cannot verify a 100 g claim');
  assert.equal(valueAppearsIn(0.15, 'Gewicht 1,50 g', 'net_weight_kg'), false, 'a 1.50 g page cannot verify a 150 g claim');
  // grouped-thousands page forms still match through the scaled anchor
  assert.equal(valueAppearsIn(1.5, 'Gewicht 1.500 g', 'net_weight_kg'), true, 'EU-grouped 1.500 g is 1500 g');
  assert.equal(valueAppearsIn(1.5, 'net weight 1 500 g', 'net_weight_kg'), true, 'space-grouped 1 500 g is 1500 g');
});

test('buildEvidenceIndex keys concatenated text + JSON by source_url', () => {
  const idx = buildEvidenceIndex({
    textEvidence: [{ text: 'weighs 1.09 kg', source_url: 'https://a.example/x' }],
    structuredEvidence: [{ data: { weight: '1.09 kg' }, source_url: 'https://a.example/x' }],
  });
  assert.match(idx.get('https://a.example/x'), /1\.09 kg/);
  assert.match(idx.get('https://a.example/x'), /"weight"/);
});

test('NULLS a hallucinated value: cited page held, value absent (the ~18% cited-but-wrong class)', () => {
  const attrs = [{ attr: 'net_weight_kg', value: '5.2', source_url: 'https://a.example/x' }];
  const evidence = { textEvidence: [{ text: 'Datasheet: net weight 1.09 kg, IP66 rated enclosure', source_url: 'https://a.example/x' }] };
  const r = verifyCitedValues(attrs, evidence);
  assert.equal(r.nulled.length, 1);
  assert.equal(attrs[0].value, null);
  assert.match(attrs[0].note, /self-verify/);
});

test('KEEPS a value that genuinely appears at its cited source', () => {
  const attrs = [{ attr: 'net_weight_kg', value: '1.09', source_url: 'https://a.example/x' }];
  const evidence = { textEvidence: [{ text: 'Product datasheet — net weight 1.09 kg per unit, IP66 enclosure.', source_url: 'https://a.example/x' }] };
  const r = verifyCitedValues(attrs, evidence);
  assert.equal(r.nulled.length, 0);
  assert.equal(attrs[0].value, '1.09'); // untouched
  assert.equal(r.checked, 1);
});

test('KEEPS a cited value when the URL was not retained (unverifiable ≠ wrong)', () => {
  const attrs = [{ attr: 'net_weight_kg', value: '5.2', source_url: 'https://never-fetched.example/y' }];
  const evidence = { textEvidence: [{ text: 'unrelated page about 1.09 kg', source_url: 'https://a.example/x' }] };
  const r = verifyCitedValues(attrs, evidence);
  assert.equal(r.nulled.length, 0);
  assert.equal(attrs[0].value, '5.2'); // untouched — no evidence for its URL
  assert.equal(r.unverifiable, 1);
});

test('KEEPS a value against a too-thin cited page (below MIN_EVIDENCE_CHARS)', () => {
  const attrs = [{ attr: 'net_weight_kg', value: '5.2', source_url: 'https://a.example/x' }];
  const evidence = { textEvidence: [{ text: '403', source_url: 'https://a.example/x' }] };
  const r = verifyCitedValues(attrs, evidence);
  assert.equal(r.nulled.length, 0);
  assert.equal(attrs[0].value, '5.2');
  assert.equal(r.unverifiable, 1);
});

test('skips object/array/empty values + uncited attrs (owned by other guards)', () => {
  const attrs = [
    { attr: 'primary_image', value: { url: 'x' }, source_url: 'https://a.example/x' }, // object → skip
    { attr: 'variants', value: ['red', 'blue'], source_url: 'https://a.example/x' }, // array → skip
    { attr: 'note', value: '', source_url: 'https://a.example/x' }, // empty → skip
    { attr: 'ean', value: '4001234567890' }, // no source_url → skip (uncited path owns it)
  ];
  const evidence = { textEvidence: [{ text: 'a real page with lots of words but none of these', source_url: 'https://a.example/x' }] };
  const r = verifyCitedValues(attrs, evidence);
  assert.equal(r.nulled.length, 0);
  assert.equal(r.checked, 0);
});

test('isMandatory restricts nulling to mandatory fields only', () => {
  const attrs = [
    { attr: 'net_weight_kg', value: '5.2', source_url: 'https://a.example/x' }, // mandatory, contradicted → null
    { attr: 'marketing_blurb', value: 'zzz9999', source_url: 'https://a.example/x' }, // not mandatory → keep
  ];
  const evidence = { textEvidence: [{ text: 'Datasheet: net weight 1.09 kg only, nothing else here at all', source_url: 'https://a.example/x' }] };
  const r = verifyCitedValues(attrs, evidence, { isMandatory: (a) => a === 'net_weight_kg' });
  assert.equal(r.nulled.length, 1);
  assert.equal(attrs[0].value, null);
  assert.equal(attrs[1].value, 'zzz9999'); // untouched — not mandatory
});

test('empty / non-array inputs return a zeroed summary without throwing', () => {
  assert.deepEqual(verifyCitedValues([], {}), { checked: 0, nulled: [], downgraded: [], unverifiable: 0 });
  assert.deepEqual(verifyCitedValues(null, {}), { checked: 0, nulled: [], downgraded: [], unverifiable: 0 });
});


// GA-0159d — slot-vs-prose weight consistency (the gt-020 class). Unit-anchored kg extraction; lane (a) only
// when a fetched page states the prose value; prose alone is model output → flag-only (citedUrl null).
test('slotProseWeightCheck — conflict detected; lane (a) cites the evidence page that states the prose value', () => {
  const evidenceIndex = new Map([
    ['https://mfr.example/ds', 'Technische Daten ... Gewicht 71,00 kg/100 m ... 1.42 kg for the 2 m rail'],
    ['https://other.example/p', 'unrelated page'],
  ]);
  const r = slotProseWeightCheck({
    slotKg: 3.5342,
    proseTexts: ['Computed: 71 kg/100 m -> 0.71 kg/m x 2 m = 1.42 kg', 'A rail weighing 1.42 kg'],
    evidenceIndex,
  });
  assert.equal(r.verdict, 'conflict');
  assert.equal(r.proseKg, 1.42);
  assert.equal(r.citedUrl, 'https://mfr.example/ds'); // evidence-verified -> emittable (lane a)
});

test('GA-0164e — the reconciliation may only REDUCE a weight, never inflate it (the gt-031 81 kg bug)', () => {
  // gt-031 (a fixed-installation cable, 2x1.5 mm²): the engine correctly derived 8.1 kg (0.081 kg/m x 100 m). The datasheet states
  // "81 kg/km"; the prose echoed "81 kg"; `81` matched as a bare number on the cited page; and reconciliation
  // PROMOTED 81 over 8.1 at status=direct (truth 10.6). An INFLATING prose value must NOT get a citedUrl, so
  // enrich.mjs cannot promote it — the good 8.1 stays and the conflict is recorded flag-only.
  const evidenceIndex = new Map([['https://mfr.example/ds', 'installation cable 2x1,5 ... 81 kg/km ... 106 kg/km for 2x1,5']]);
  const r = slotProseWeightCheck({
    slotKg: 8.1,
    proseTexts: ['the run computes 81 kg', '81 kg per km stated'],
    evidenceIndex,
  });
  assert.equal(r.verdict, 'conflict');
  assert.equal(r.proseKg, 81);
  assert.equal(r.inflates, true);
  assert.equal(r.citedUrl, null, 'an inflating prose value must NOT be promotable (no citedUrl)');
});

test('GA-0164e — the REDUCING win case is preserved (slot 3.53 -> prose 1.42 still cites)', () => {
  // The gt-020 case the feature was built for: prose 1.42 < slot 3.53 is a REDUCTION, so it still promotes.
  const evidenceIndex = new Map([['https://mfr.example/ds', 'Gewicht 71,00 kg/100 m ... 1.42 kg for the 2 m rail']]);
  const r = slotProseWeightCheck({ slotKg: 3.5342, proseTexts: ['0.71 kg/m x 2 m = 1.42 kg', 'a rail weighing 1.42 kg'], evidenceIndex });
  assert.equal(r.verdict, 'conflict');
  assert.equal(r.proseKg, 1.42);
  assert.equal(r.inflates, false);
  assert.equal(r.citedUrl, 'https://mfr.example/ds', 'a reducing correction is still emittable');
});

test('GA-0164e — kill-switch PRIM_SLOT_PROSE_REDUCE_ONLY=0 restores the old (inflating) behavior', () => {
  const prev = process.env.PRIM_SLOT_PROSE_REDUCE_ONLY;
  const evidenceIndex = new Map([['https://mfr.example/ds', '81 kg/km']]);
  try {
    process.env.PRIM_SLOT_PROSE_REDUCE_ONLY = '0';
    const r = slotProseWeightCheck({ slotKg: 8.1, proseTexts: ['81 kg'], evidenceIndex });
    assert.equal(r.citedUrl, 'https://mfr.example/ds', 'OFF => the old inflating promotion is back');
  } finally {
    if (prev === undefined) delete process.env.PRIM_SLOT_PROSE_REDUCE_ONLY;
    else process.env.PRIM_SLOT_PROSE_REDUCE_ONLY = prev;
  }
});

test('slotProseWeightCheck — flag-only when NO fetched page states the prose value (prose is model output)', () => {
  const r = slotProseWeightCheck({
    slotKg: 3.5342,
    proseTexts: ['weighs 1.42 kg'],
    evidenceIndex: new Map([['https://x.example', 'page without that figure 9.99 kg']]),
  });
  assert.equal(r.verdict, 'conflict');
  assert.equal(r.citedUrl, null);
});

test('slotProseWeightCheck — consistent when prose agrees (±5%) or states no kg at all', () => {
  assert.equal(slotProseWeightCheck({ slotKg: 1.42, proseTexts: ['about 1.4 kg'] }).verdict, 'consistent');
  assert.equal(slotProseWeightCheck({ slotKg: 1.42, proseTexts: ['no weight talk here'] }).verdict, 'consistent');
  assert.equal(slotProseWeightCheck({ slotKg: 0, proseTexts: ['1.42 kg'] }).verdict, 'consistent'); // no slot -> nothing to contradict
});


// GA-0159c piece 4 — net-vs-gross label adjacency (gt-003: a package figure cited as net).
test('grossLabeledOnly — a value appearing ONLY in gross/package contexts contradicts a net claim', () => {
  // scaled form: 0.1886 kg -> "188.6" (g); page labels it "Package 1 Weight"
  assert.equal(grossLabeledOnly(0.1886, 'net_weight_kg', 'Specs ... Package 1 Weight 188.6 g ... other rows'), true);
  // the SAME number also appears net-labeled elsewhere -> neutral occurrence -> NOT gross-only
  assert.equal(grossLabeledOnly(0.1886, 'net_weight_kg', 'Net weight 188.6 g; Package 1 Weight 188.6 g'), false);
  // a plainly-stated figure with no gross context -> false
  assert.equal(grossLabeledOnly(0.5, 'net_weight_kg', 'Gewicht: 0.5 kg'), false);
});

test('verifyCitedValues — GA-0159c basis-adjacency nulls gross-labeled-as-net ONLY when the flag is armed', () => {
  const mk = () => [{ attr: 'net_weight_kg', value: 0.1886, source_url: 'https://x.example/ds' }];
  const evidence = { textEvidence: [{ source_url: 'https://x.example/ds', text: 'long spec sheet '.repeat(20) + ' Package 1 Weight 188.6 g end' }] };
  // flag OFF -> value survives (byte-identical)
  delete process.env.PRIM_WEIGHT_BASIS_V2;
  const off = mk();
  _vcv(off, evidence);
  assert.equal(off[0].value, 0.1886, 'flag off: kept');
  // flag ON -> nulled with the basis audit note
  process.env.PRIM_WEIGHT_BASIS_V2 = '1';
  try {
    const on = mk();
    const res = _vcv(on, evidence);
    assert.equal(on[0].value, null, 'flag on: gross-labeled-as-net nulled');
    assert.match(on[0].note, /basis-adjacency/);
    assert.equal(res.nulled.length, 1);
  } finally { delete process.env.PRIM_WEIGHT_BASIS_V2; }
});


// GA-0159e — the EAN identity gate (flag PRIM_EAN_IDENTITY_GATE): a printed barcode is not enough; the cited
// page must be anchored to THIS SKU. Anchor = the INPUT mpn/ean, never the candidate barcode (anti-circularity).
test('verifyCitedValues — GA-0159e identity gate lanes (check-digit / mismatch / unanchored / anchored / flag-off)', () => {
  const PAD = 'long spec sheet filler text '.repeat(10);
  const sku = { brand: 'THERMOWELL', mpn: 'TWX-18' };
  const url = 'https://dist.example/p';
  const mk = (val) => [{ attr: 'ean', value: val, source_url: url }];
  const ev = (text, ld) => ({
    textEvidence: [{ source_url: url, text: PAD + text }],
    structuredEvidence: ld ? [{ source_url: url, data: ld }] : [],
  });
  process.env.PRIM_EAN_IDENTITY_GATE = '1';
  try {
    // (1) check-digit fail -> null even when the page is ANCHORED to this SKU (an anchor cannot save an
    // invalid GTIN; anchoring the text pins the null on THIS lane, not the unanchored lane). 1234567890123's
    // mod-10 digit computes to 8, not 3 — a genuinely failing check digit. (The previous fixture
    // 1234567890128 was a VALID GTIN: the observed null came from the unanchored lane, and lane (1) was
    // never exercised.)
    const bad = mk('1234567890123');
    verifyCitedValues(bad, ev('TWX-18 product page, barcode 1234567890123 listed here'), { sku });
    assert.equal(bad[0].value, null);
    assert.match(bad[0].note, /check-digit/);
    // (2) affirmative JSON-LD mpn mismatch + no text anchor -> null (the wrong-product class)
    const wrong = mk('8590001234563');
    verifyCitedValues(wrong, ev('barcode 8590001234563 great product', { mpn: 'OTHER-99' }), { sku });
    assert.equal(wrong[0].value, null);
    assert.match(wrong[0].note, /DIFFERENT product/);
    // (3) no anchor at all -> null (identity needs an anchor)
    const unanch = mk('8590001234563');
    verifyCitedValues(unanch, ev('barcode 8590001234563 some listing'), { sku });
    assert.equal(unanch[0].value, null);
    assert.match(unanch[0].note, /no identity anchor/);
    // (4) text-anchored (input mpn on the page) -> KEPT even with a foreign barcode (downgrade is 0159g's job)
    const anch = mk('8590001234563');
    verifyCitedValues(anch, ev('TWX-18 8m heating cable, barcode 8590001234563'), { sku });
    assert.equal(anch[0].value, '8590001234563');
    // (4b) JSON-LD mpn agreement anchors too
    const ldAnch = mk('4770001234563');
    verifyCitedValues(ldAnch, ev('barcode 4770001234563 in listing', { mpn: 'TWX-18' }), { sku });
    assert.equal(ldAnch[0].value, '4770001234563');
  } finally { delete process.env.PRIM_EAN_IDENTITY_GATE; }
  // (5) flag OFF -> byte-identical (kept)
  const off = mk('8590001234563');
  verifyCitedValues(off, ev('barcode 8590001234563 some listing'), { sku });
  assert.equal(off[0].value, '8590001234563');
});


// GA-0159e scope 3 — GS1 prefix-plausibility: DOWNGRADE-only note on a kept, anchored barcode whose prefix
// country contradicts the run's own manufacturer entity (gt-009: 859/CZ vs 'Thermowell UAB, Vilnius, Lithuania').
test('verifyCitedValues — GA-0159e prefix-inconsistency flags (never nulls) an anchored foreign barcode', () => {
  const PAD = 'long spec sheet filler text '.repeat(10);
  const sku = { brand: 'THERMOWELL', mpn: 'TWX-18' };
  const url = 'https://dist.example/p';
  const attrs = [
    { attr: 'ean', value: '8590001234563', source_url: url },
    { attr: 'manufacturer', value: 'Thermowell UAB, Vilnius, Lithuania', source_url: url },
  ];
  process.env.PRIM_EAN_IDENTITY_GATE = '1';
  try {
    verifyCitedValues(attrs, { textEvidence: [{ source_url: url, text: PAD + 'TWX-18 8 m cable Thermowell UAB Vilnius Lithuania barcode 8590001234563' }], structuredEvidence: [] }, { sku });
    assert.equal(attrs[0].value, '8590001234563', 'kept — downgrade-only, never a null');
    assert.match(String(attrs[0].note), /ean-prefix-inconsistency \(GS1 prefix CZ vs manufacturer LT/);
    // a MATCHING prefix (477=LT) gets NO flag
    const ok = [
      { attr: 'ean', value: '4770001234563', source_url: url },
      { attr: 'manufacturer', value: 'Thermowell UAB, Vilnius, Lithuania', source_url: url },
    ];
    verifyCitedValues(ok, { textEvidence: [{ source_url: url, text: PAD + 'TWX-18 barcode 4770001234563' }], structuredEvidence: [] }, { sku });
    assert.equal(ok[0].value, '4770001234563');
    assert.ok(!/prefix-inconsistency/.test(String(ok[0].note || '')), 'matching prefix unflagged');
  } finally { delete process.env.PRIM_EAN_IDENTITY_GATE; }
});

// 2026-07-13 (a lampholder run) — the UNIT-SILENT datasheet class: the distributor-hosted lampholder
// datasheet PDF states literally `Weight: 10` (no unit anywhere). The model's converted net_weight_kg 0.01 must MATCH via the
// weight-LABEL anchor; and the lane must stay label-anchored (a bare scaled number elsewhere still refutes).
test('valueAppearsIn — unit-silent weight row matches via the label anchor (the `Weight: 10` class)', () => {
  const page = 'Mounting method: Snap in fixing Material: Housing: PET Weight: 10 Pkg.: 250';
  assert.equal(valueAppearsIn('0.01', page, 'net_weight_kg'), true, 'label-anchored scaled match (0.01 kg → 10)');
  // refutation power preserved: a DIFFERENT weight on the page still contradicts…
  assert.equal(valueAppearsIn('0.025', page, 'net_weight_kg'), false, 'wrong value still refuted');
  // …and the scaled number WITHOUT a weight label nearby does NOT match (anchor is load-bearing)
  assert.equal(valueAppearsIn('0.25', page, 'net_weight_kg'), false, 'Pkg.: 250 is not a weight anchor');
  // non-weight attrs get no label lane (unit anchor still required)
  assert.equal(valueAppearsIn('0.01', 'Depth: 10', 'depth_kg'), false, 'label lane is weight-class only');
});

// 2026-07-13 (a production run on a fastener SKU) — PROSE ECHO SCRUB: self-verify dropped ean_gtin
// 4750001234565, but the base pass's feature_bullets still asserted "EAN 4750001234565" and translation
// carried it into the Latvian card while the attribute read "not found".
test('scrubDroppedFromProse — a dropped identity value is scrubbed from bullets + description', () => {
  const parsed = {
    description: 'ACMEFIX MSA b41mx-8 brass anchor. EAN 4750001234565 is the retail barcode. Sold in packs of 100.',
    feature_bullets: ['M8 metric thread brass anchor', 'EAN 4750001234565', 'Bulk pack quantity: 100 pcs'],
  };
  const touched = scrubDroppedFromProse(parsed, [{ attr: 'ean_gtin', value: '4750001234565' }]);
  assert.ok(touched >= 2);
  assert.deepEqual(parsed.feature_bullets, ['M8 metric thread brass anchor', 'Bulk pack quantity: 100 pcs']);
  assert.equal(parsed.description, 'ACMEFIX MSA b41mx-8 brass anchor. Sold in packs of 100.');
});

// GA-0160b — the ITEM-IDENTITY WINDOW (flag PRIM_SV_IDENTITY, default-OFF): a catalogue page's junk row
// passes citation FIDELITY by construction (the junk value really is on the page — audit §4.1); the window
// around the matched value must also carry the run's identity anchor, else DOWNGRADE (marked, never nulled).
const FILLER = 'lorem ipsum dolor sit amet consectetur '.repeat(10); // ~400 identity-free chars > the ±300 window

test('verifyCitedValues — GA-0160b keeps (unmarked) a value whose window carries the mpn anchor', () => {
  const sku = { brand: 'THERMOWELL', mpn: 'TWX-18' };
  const attrs = [{ attr: 'net_weight_kg', value: '1.09', source_url: 'https://a.example/x' }];
  const evidence = { textEvidence: [{ source_url: 'https://a.example/x', text: 'TWX-18 self-regulating heating cable — net weight 1.09 kg per unit, IP66 enclosure.' }] };
  process.env.PRIM_SV_IDENTITY = '1';
  try {
    const r = verifyCitedValues(attrs, evidence, { sku });
    assert.equal(attrs[0].value, '1.09', 'anchored value untouched');
    assert.equal(attrs[0].note, undefined, 'no downgrade marker');
    assert.equal(r.downgraded.length, 0);
    assert.equal(r.nulled.length, 0);
  } finally { delete process.env.PRIM_SV_IDENTITY; }
});

test('verifyCitedValues — GA-0160b downgrades (value PRESERVED) verbatim junk from a catalogue page', () => {
  const sku = { brand: 'THERMOWELL', mpn: 'TWX-18' };
  const mk = () => [{ attr: 'net_weight_kg', value: '5.2', source_url: 'https://cat.example/list' }];
  // the run's item heads the page; the junk value sits in ANOTHER product's row >300 chars away
  const evidence = { textEvidence: [{ source_url: 'https://cat.example/list', text: 'TWX-18 heating cable overview page. ' + FILLER + 'CAT6 S/FTP patch cable, net weight 5.2 kg per drum.' }] };
  process.env.PRIM_SV_IDENTITY = '1';
  try {
    const attrs = mk();
    const r = verifyCitedValues(attrs, evidence, { sku });
    assert.equal(attrs[0].value, '5.2', 'DOWNGRADE, not null — the value is preserved (absence ≠ wrong)');
    assert.match(String(attrs[0].note), /sv-identity-unanchored/);
    assert.match(String(attrs[0].note), /GA-0160b/);
    assert.equal(r.downgraded.length, 1);
    assert.deepEqual(r.downgraded[0], { attr: 'net_weight_kg', value: '5.2', source_url: 'https://cat.example/list', reason: 'identity-unanchored-window' });
    assert.equal(r.nulled.length, 0, 'fidelity lane untouched — the value IS on the page');
  } finally { delete process.env.PRIM_SV_IDENTITY; }
  // flag UNSET → byte-identical result (backward compat): same junk, no marker, no downgrade entry
  const off = mk();
  const rOff = verifyCitedValues(off, evidence, { sku });
  assert.equal(off[0].value, '5.2');
  assert.equal(off[0].note, undefined, 'flag off: no note appended');
  assert.equal(rOff.downgraded.length, 0);
});

test('verifyCitedValues — GA-0160b anchors via brand+model tokens when no mpn/ean exists', () => {
  const sku = { brand: 'ACMEFIX', product_name: 'MSA b41mx-8 brass anchor' }; // no mpn/ean → code lanes off
  process.env.PRIM_SV_IDENTITY = '1';
  try {
    // brand word + model token inside the window → anchored, untouched
    const ok = [{ attr: 'net_weight_kg', value: '0.5', source_url: 'https://t.example/p' }];
    verifyCitedValues(ok, { textEvidence: [{ source_url: 'https://t.example/p', text: 'ACMEFIX MSA b41mx-8 brass anchor M8 metric thread, net weight 0.5 kg per box of 100.' }] }, { sku });
    assert.equal(ok[0].value, '0.5');
    assert.equal(ok[0].note, undefined, 'brand+model anchored: no marker');
    // the same value in a DIFFERENT product's distant row (no brand/model tokens in window) → downgraded
    const junk = [{ attr: 'net_weight_kg', value: '0.5', source_url: 'https://t.example/list' }];
    const r = verifyCitedValues(junk, { textEvidence: [{ source_url: 'https://t.example/list', text: 'ACMEFIX MSA b41mx-8 brass anchor overview. ' + FILLER + 'Steel washer DIN 125, net weight 0.5 kg per box.' }] }, { sku });
    assert.equal(junk[0].value, '0.5', 'preserved');
    assert.match(String(junk[0].note), /sv-identity-unanchored/);
    assert.equal(r.downgraded.length, 1);
  } finally { delete process.env.PRIM_SV_IDENTITY; }
});

test('verifyCitedValues — GA-0160b: a short/ambiguous value is kept when ANY occurrence window carries the identity', () => {
  const sku = { brand: 'VOLTREX', mpn: 'VX225' };
  // "10" occurs twice: once far from any identity (torque row), once right next to VX225 (the poles spec).
  const text = 'Torque spec 10 Nm for terminal screws mounting. ' + FILLER + 'VOLTREX VX225 miniature circuit breaker, number of poles 10, DIN rail mount.';
  const attrs = [{ attr: 'poles', value: '10', source_url: 'https://h.example/p' }];
  process.env.PRIM_SV_IDENTITY = '1';
  try {
    const r = verifyCitedValues(attrs, { textEvidence: [{ source_url: 'https://h.example/p', text }] }, { sku });
    assert.equal(attrs[0].value, '10');
    assert.equal(attrs[0].note, undefined, 'any-occurrence-anchored: no false-positive downgrade');
    assert.equal(r.downgraded.length, 0);
  } finally { delete process.env.PRIM_SV_IDENTITY; }
});

test('identityAnchoredNearValue — normId strips import-noise chars (the GA-0155g class)', () => {
  const sku = { brand: 'ACMEFIX', product_name: 'B41MX8' }; // single model token, no mpn/ean
  // the page window's own model string carries a stray noise char — the anchor must still land (a fixed
  // separator allowlist would keep the `*` and permanently block the brand+model match: false downgrade)
  assert.equal(
    identityAnchoredNearValue('0.5', 'net_weight_kg', 'ACMEFIX B41MX*8 brass anchor, net weight 0.5 kg per box', sku),
    'anchored',
  );
  // an all-noise placeholder mpn is NOT a usable identity — must read as unchecked, never a blind downgrade
  assert.equal(
    identityAnchoredNearValue('0.5', 'net_weight_kg', 'some page, net weight 0.5 kg', { mpn: '???' }),
    'unchecked',
  );
});

test('identityAnchoredNearValue — verdict lanes (unchecked / anchored / unanchored)', () => {
  const sku = { brand: 'THERMOWELL', mpn: 'TWX-18' };
  // no input identity at all → unchecked (never downgrade blind — mirrors plausibleMatch)
  assert.equal(identityAnchoredNearValue('5.2', 'net_weight_kg', 'net weight 5.2 kg listed here somewhere', {}), 'unchecked');
  // brand alone (no model tokens, no mpn) is NOT checkable identity — brand repeats page-wide
  assert.equal(identityAnchoredNearValue('5.2', 'net_weight_kg', 'THERMOWELL net weight 5.2 kg', { brand: 'THERMOWELL' }), 'unchecked');
  // anchored: mpn within the window (despaced/dehyphenated, textMentionsSku semantics)
  assert.equal(identityAnchoredNearValue('1.09', 'net_weight_kg', 'TWX 18 cable net weight 1.09 kg', sku), 'anchored');
  // unanchored: occurrence located, identity nowhere within ±300 chars
  assert.equal(identityAnchoredNearValue('5.2', 'net_weight_kg', 'TWX-18 header. ' + FILLER + 'other item net weight 5.2 kg', sku), 'unanchored');
  // GA-0159d composition: a model-CONVERTED value is windowed at its page-unit match site ("0.01 kg" ↔ "10 g")
  assert.equal(identityAnchoredNearValue('0.01', 'net_weight_kg', 'TWX-18 cable Gewicht: 10 g per unit here', sku), 'anchored');
  assert.equal(identityAnchoredNearValue('0.01', 'net_weight_kg', 'TWX-18 header. ' + FILLER + 'other row Gewicht: 10 g', sku), 'unanchored');
});

test('scrubDroppedFromProse — dropped TEXT values (badly-cited, not false) are deliberately kept', () => {
  const parsed = {
    description: 'A brass anchor with corrosion resistance.',
    feature_bullets: ['Brass construction offers natural corrosion resistance'],
  };
  const touched = scrubDroppedFromProse(parsed, [{ attr: 'material', value: 'Brass' }, { attr: 'category', value: 'Anchors' }]);
  assert.equal(touched, 0);
  assert.equal(parsed.feature_bullets.length, 1, 'text-value nulls never delete prose');
});
