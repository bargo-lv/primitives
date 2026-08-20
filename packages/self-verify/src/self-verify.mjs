// GA-0149j — self-verification before submit: generalize the weight-guard's citation check to EVERY cited
// scalar attribute.
//
// THE GAP (2026-07-09 SOTA audit): the only self-verification the engine does is the weight-guard, and even
// that only checks the weight attribute HAS a `source_url` (citation-or-null) — it never confirms the cited
// VALUE actually appears at that URL. The audit measured a ~18% "cited-but-wrong" class: the model writes a
// plausible value, attaches a real product URL, but the value is not on that page (a transposed spec, a
// sibling SKU's number, a hallucinated figure with a real-looking citation).
//
// THIS MODULE joins each grounded attribute back to the evidence the run actually read (textEvidence /
// structuredEvidence, both keyed by source_url) and NULLS a value only on a POSITIVE CONTRADICTION — we hold
// the cited page's text AND none of the value's significant tokens appear in it. It never nulls on absence of
// evidence (a cited-but-uncached URL stays as-is — unverifiable ≠ wrong), so it cannot regress a legitimately
// grounded value whose source the run didn't retain. Conservative by construction, mirroring the citation-or-
// null D-11 gate + the weight-guard's null-in-place pattern (weight.mjs).
//
// Flag-gated **default ON** (set PRIM_SELF_VERIFY=0 to skip) — flipped default-ON 2026-07-10.
// SCOPE NOTE (2026-07-13 audit): the BASE check verifies CITATION FIDELITY only (the value appears on the
// cited page), NOT item relevance — a value scraped verbatim from the wrong page passes by construction.
// GA-0160b adds the flag-gated ITEM-IDENTITY WINDOW lane (PRIM_SV_IDENTITY, default-OFF) closing exactly
// that hole: the evidence window around the matched value must also carry the run's SKU/brand anchor, else
// the attribute is DOWNGRADED (marked, never nulled — absence of the anchor ≠ proof of wrongness).

/** GA-0149j — the self-verify flag. Default ON → set to '0' to skip the check. */
export const selfVerifyEnabled = () => process.env.PRIM_SELF_VERIFY !== '0';

// Minimum cached-evidence length before a contradiction counts — never null against a near-empty / error page.
const MIN_EVIDENCE_CHARS = Number(process.env.PRIM_SELF_VERIFY_MIN_EVIDENCE || 40);

/** Lower-cased, punctuation-collapsed haystack for token search. */
function normalizeHaystack(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Digit-run normalization: collapse a single separator BETWEEN two digits so grouped-thousands / locale
 * formatting never triggers a false contradiction — "1,500"→"1500", "1.09"→"109", "12 345"→"12345". Applied
 * to BOTH the value token and (a copy of) the haystack, so the comparison is separator-agnostic. This only
 * ADDS match opportunities (never removes the raw-form match, which is still checked), so it can only REDUCE
 * false-nulls — the safe direction for a guard that nulls on contradiction. Repeated to collapse "1 234 567".
 */
function collapseDigitSeparators(s) {
  let out = String(s || '');
  for (let i = 0; i < 4; i++) out = out.replace(/(\d)[.,    ](\d)/g, '$1$2');
  return out;
}

/**
 * Thousands-ONLY collapse for the ANCHORED scaled lanes (GA-0159d): a separator is eaten only when a full
 * 3-digit group follows ("1.500"→"1500", "12 345"→"12345", repeated for "1 234 567"), so DECIMAL forms stay
 * intact. The full collapse above eats decimals too ("10.0"→"100", "1,50"→"150") — harmless in the base token
 * lane, where value tokens are collapsed symmetrically, but fatal under a unit/label anchor: it hands the
 * anchored regex a numerically DIFFERENT figure, so a page stating "Gewicht: 1,0 g" would "verify"
 * net_weight_kg=0.01 (scaled form 10 matching the mangled "10 g") — exactly the refutation power the anchors
 * exist to preserve. Same separator set as the full collapse (dot, comma, space, NBSP, narrow NBSP, thin space).
 */
function collapseThousandsSeparators(s) {
  let out = String(s || '');
  for (let i = 0; i < 4; i++) out = out.replace(/(\d)[.,    ](\d{3})(?!\d)/g, '$1$2');
  return out;
}

/**
 * The significant tokens of a value that we require to appear at the source. NUMBERS are the strong signal
 * (a spec value is a number); words ≥3 chars back up pure-string fields (country, material, colour). Numbers
 * keep BOTH the dot and comma decimal forms so EU/US formatting never triggers a false contradiction.
 */
export function significantTokens(value) {
  const raw = String(value ?? '').toLowerCase();
  const tokens = new Set();
  // numeric magnitudes: 1.09, 1,09, 1090, 230 …
  for (const m of raw.matchAll(/\d+(?:[.,]\d+)?/g)) {
    const n = m[0];
    tokens.add(n);
    tokens.add(n.replace('.', ',')); // dot → comma variant
    tokens.add(n.replace(',', '.')); // comma → dot variant
  }
  // word tokens ≥3 alpha chars (units + string values); skip pure stop-noise
  for (const m of raw.matchAll(/[a-zà-ÿ]{3,}/g)) tokens.add(m[0]);
  return [...tokens];
}

// GA-0159d — dimensional unit families keyed on the attr-name SUFFIX (structural Rec-20 analysis, not vocab):
// a model-CONVERTED value ("0.01" in net_weight_kg) must also match the page's original-unit form ("10 g").
// Each entry: the scale factor from the attr's unit to the page unit + the page-unit token the scaled number
// must be ADJACENT to. The unit anchor is load-bearing for precision: a bare scaled "10" would match any page
// containing "10 A"/"10 mm" and collapse self-verify's refutation power — anchored `10 g` does not.
const UNIT_VARIANTS = {
  kg: [{ factor: 1000, unit: 'g' }, { factor: 0.001, unit: 't' }],
  g: [{ factor: 0.001, unit: 'kg' }, { factor: 1000, unit: 'mg' }],
  mm: [{ factor: 0.1, unit: 'cm' }, { factor: 0.001, unit: 'm' }],
  cm: [{ factor: 10, unit: 'mm' }, { factor: 0.01, unit: 'm' }],
  m: [{ factor: 1000, unit: 'mm' }, { factor: 100, unit: 'cm' }],
  kw: [{ factor: 1000, unit: 'w' }],
  w: [{ factor: 0.001, unit: 'kw' }],
  l: [{ factor: 1000, unit: 'ml' }],
  ml: [{ factor: 0.001, unit: 'l' }],
};
const round9 = (x) => Number(x.toPrecision(9)); // kill FP noise (0.01*1000 → exactly 10)

/** The attr-name's unit suffix ('net_weight_kg' → 'kg'), or null. Structural: the trailing `_<unit>` token. */
function attrUnitSuffix(attrName) {
  const m = String(attrName || '').toLowerCase().match(/_([a-z]{1,2})$/);
  return m && UNIT_VARIANTS[m[1]] ? m[1] : null;
}

// 2026-07-13 (a lampholder run): datasheets state weight UNIT-SILENT — a lampholder manufacturer's
// datasheet PDF hosted by a distributor says literally `Weight: 10` (grams implied, no unit token anywhere).
// The unit-anchored lane below can never
// fire on such a page, so a model-converted `net_weight_kg: 0.01` was falsely refuted — while the WRONG
// reading (`10` as kg) would have passed the bare-token match. This LABEL-anchored lane removes that
// asymmetry: for weight-class attrs, a scaled form counts when it sits right AFTER a weight LABEL (the label
// is the precision anchor instead of the unit). Mass-plausibility of the chosen unit stays deriveWeight's job.
const WEIGHT_LABEL_TOKENS = 'net\\s*weight|weight|gewicht|poids|masse|svars|peso';

/** True when a SCALED numeric variant of `value` appears in the haystack ADJACENT to its page unit
 *  ("0.01" in a *_kg attr matches "10 g" / "10g" / "10,0 g"), or — for weight-class attrs — right after a
 *  weight LABEL on a unit-silent page ("Weight: 10"). Anchored either way — never a bare-number match.
 *  `hayThousands` is the THOUSANDS-ONLY collapse (collapseThousandsSeparators), NEVER the full decimal-eating
 *  collapse — the anchors must see the page's decimal forms intact or a numerically different figure matches. */
function unitScaledMatch(value, attrName, hay, hayThousands) {
  const suffix = attrUnitSuffix(attrName);
  if (!suffix) return false;
  const n = Number(String(value).replace(',', '.').replace(/[^0-9.\-]/g, ''));
  if (!Number.isFinite(n) || n === 0) return false;
  const weightClass = WEIGHT_NAME_RE.test(String(attrName || ''));
  for (const { factor, unit } of UNIT_VARIANTS[suffix]) {
    const scaled = round9(n * factor);
    if (!Number.isFinite(scaled) || scaled <= 0) continue;
    const forms = new Set([String(scaled), String(scaled).replace('.', ',')]);
    for (const f of forms) {
      const fEsc = f.replace('.', '\\.');
      const re = new RegExp(`(^|[^0-9.,])${fEsc}\\s*${unit}\\b`);
      if (re.test(hay) || re.test(hayThousands)) return true;
      if (weightClass) {
        // label-anchored, unit-silent: "weight: 10" / "gewicht 10" — the trailing boundary keeps "10" from
        // matching inside "100"; the ≤20-char gap covers ":", padding, and table separators post-normalize.
        const lre = new RegExp(`(?:${WEIGHT_LABEL_TOKENS})[^0-9\\n]{0,20}${fEsc}(?:[^0-9.,]|$)`, 'i');
        if (lre.test(hay) || lre.test(hayThousands)) return true;
      }
    }
  }
  return false;
}

/**
 * Does ANY significant token of `value` appear in `haystack`? A single strong token (the number, or the
 * material/country word) is enough — we are refuting hallucination, not enforcing verbatim string equality.
 * GA-0159d: `attrName` (optional) arms the unit-anchored SCALED variant match — a model-converted "0.01 kg"
 * no longer contradicts a page stating "10 g" (the gt-029 verifier-false-negative class). Anchored variants
 * only ADD match opportunities (reduce false-nulls, the safe direction) and only WITH their unit token.
 */
export function valueAppearsIn(value, haystack, attrName = '') {
  const hay = normalizeHaystack(haystack);
  if (!hay) return false;
  const hayCollapsed = collapseDigitSeparators(hay); // separator-agnostic copy — matches "1500" against "1,500"
  const toks = significantTokens(value);
  if (toks.length === 0) return true; // nothing checkable (empty / symbol-only value) → don't contradict
  if (toks.some((t) => {
    if (hay.includes(t) || hayCollapsed.includes(t)) return true;
    const collapsed = collapseDigitSeparators(t); // "1,500"→"1500", "1.09"→"109"
    return collapsed !== t && (hay.includes(collapsed) || hayCollapsed.includes(collapsed));
  })) return true;
  // the anchored scaled lanes get the thousands-only collapse — decimals intact (see collapseThousandsSeparators)
  return unitScaledMatch(value, attrName, hay, collapseThousandsSeparators(hay));
}

// GA-0159c piece 4 — NET-vs-GROSS label ADJACENCY (flag PRIM_WEIGHT_BASIS_V2, default-OFF). gt-003: the model
// cited a package figure as net_weight_kg; the page's OWN label for that number was "Package 1 Weight 188.6 g".
// This seam (cited weight + cited page text coexist) can check the label CONTEXT around every occurrence of the
// value's number (raw + unit-scaled forms): if EVERY occurrence sits in a GROSS-family context (in-tree GROSS_RE
// window before the number) and NONE is neutral/net-labeled, the "net" claim contradicts the page's own labeling.
// Composes the in-tree families only (GROSS_RE from weight.mjs; the scaled forms from UNIT_VARIANTS) — no vocab.
// (vendored for the standalone package: these three imports resolve from ./helpers.mjs, which carries the
// verbatim weight / extraction-fallback / country seams — see that file's per-block provenance notes)
import { GROSS_RE, WEIGHT_NAME_RE } from './helpers.mjs';
import { GTIN_ATTR_RE, gs1CheckOk, textMentionsSku, gs1PrefixCountry } from './helpers.mjs'; // GA-0159e identity gate + GA-0160b window anchor
import { normalizeCountryOfOrigin } from './helpers.mjs'; // GA-0159e scope 3 — manufacturer-entity country read

/** Normalize an identity code for substring matching (mirrors extraction-fallback's normCode): lower-case,
 *  strip EVERY non-alphanumeric character so "RLY204-B1" matches a page's "RLY 204 B1" — and a stray
 *  import-noise character ("RLY204*B1") can never block the match (the GA-0155g §2 lesson normCode already
 *  carries: a fixed separator allowlist is defeated by the next new noise char). Pure (SR-4). */
const normId = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

export function grossLabeledOnly(value, attrName, evText) {
  const hay = normalizeHaystack(evText);
  if (!hay) return false;
  const candidates = new Set();
  for (const t of significantTokens(value)) if (/\d/.test(t)) candidates.add(t);
  const suffix = attrUnitSuffix(attrName);
  if (suffix) {
    const n = Number(String(value).replace(',', '.').replace(/[^0-9.\-]/g, ''));
    if (Number.isFinite(n) && n > 0) {
      for (const { factor } of UNIT_VARIANTS[suffix]) {
        const scaled = round9(n * factor);
        if (Number.isFinite(scaled) && scaled > 0) {
          candidates.add(String(scaled));
          candidates.add(String(scaled).replace('.', ','));
        }
      }
    }
  }
  let gross = 0;
  let neutral = 0;
  for (const c of candidates) {
    let i = -1;
    while ((i = hay.indexOf(c, i + 1)) !== -1) {
      const prev = hay[i - 1];
      if (prev && /[0-9.,]/.test(prev)) continue; // inside a longer number — not this value
      const win = hay.slice(Math.max(0, i - 48), i);
      if (GROSS_RE.test(win)) gross += 1; else neutral += 1;
    }
  }
  return gross > 0 && neutral === 0; // gross-labeled EVERYWHERE it appears → the basis claim is contradicted
}

// GA-0160b — ITEM-IDENTITY WINDOW (flag PRIM_SV_IDENTITY, default-OFF). Audit §4.1: "self-verify cannot
// catch it — verbatim-scraped rows pass by construction". A catalogue page really DOES state another product's
// weight, so citation fidelity holds while the value belongs to the wrong item. This lane checks that the
// evidence WINDOW around each matched value occurrence also carries the run's item identity (input mpn/ean via
// textMentionsSku — the same anchor the union/fallback seams use — or brand+model tokens when no code exists);
// no anchored occurrence → the attribute is DOWNGRADED, never nulled (absence of the anchor near the value is
// suspicion, not proof of wrongness — the D-11 asymmetry). Zero LLM spend, pure string work (SR-4).
//
// Window size: the label lanes above use tight 20/48-char label-adjacency windows, but an identity anchor
// lives at PRODUCT-BLOCK scale (title/spec-table header vs a spec row further down the same block), so this
// lane's window is a product-block-sized ±300 chars — one catalogue table row of ANOTHER product sits well
// outside it while this product's own header sits inside. Deterministic constant, env-tunable like
// MIN_EVIDENCE_CHARS.
const IDENTITY_WINDOW_CHARS = Number(process.env.PRIM_SV_IDENTITY_WINDOW || 300);

/** Brand words (≥3 chars, mirrors extraction-fallback's skuTokens) + model tokens (alphanumeric runs ≥3 chars
 *  from product_name / model_hint / model that are not brand words). Brand ALONE never anchors — a brand
 *  catalogue page repeats the brand everywhere; the model token is the discriminator. */
function identityAnchorTokens(sku) {
  const brandWords = [];
  for (const w of String(sku?.brand || '').toLowerCase().split(/\s+/)) if (w.length >= 3) brandWords.push(w);
  const modelToks = [];
  for (const k of ['product_name', 'model_hint', 'model']) {
    for (const w of String(sku?.[k] || '').toLowerCase().split(/[^a-z0-9à-ÿ]+/)) {
      if (w.length >= 3 && !brandWords.includes(w)) modelToks.push(w);
    }
  }
  return { brandWords, modelToks };
}

/** Every locatable occurrence of the value's checkable forms (significant tokens + digit-collapsed + the
 *  GA-0159d unit-scaled variants, so a model-converted "0.01 kg" is windowed at the page's "10 g" site).
 *  Mirrors grossLabeledOnly's occurrence scan incl. the inside-a-longer-number guard. */
function valueTokenPositions(value, attrName, hay, hayCollapsed) {
  const candidates = new Set();
  for (const t of significantTokens(value)) {
    candidates.add(t);
    const c = collapseDigitSeparators(t);
    if (c !== t) candidates.add(c);
  }
  const suffix = attrUnitSuffix(attrName);
  if (suffix) {
    const n = Number(String(value).replace(',', '.').replace(/[^0-9.\-]/g, ''));
    if (Number.isFinite(n) && n > 0) {
      for (const { factor } of UNIT_VARIANTS[suffix]) {
        const scaled = round9(n * factor);
        if (Number.isFinite(scaled) && scaled > 0) {
          candidates.add(String(scaled));
          candidates.add(String(scaled).replace('.', ','));
        }
      }
    }
  }
  const hits = [];
  for (const hs of [hay, hayCollapsed]) {
    for (const c of candidates) {
      if (!c) continue;
      let i = -1;
      while ((i = hs.indexOf(c, i + 1)) !== -1) {
        const prev = hs[i - 1];
        if (/\d/.test(c[0]) && prev && /[0-9.,]/.test(prev)) continue; // inside a longer number — not this value
        hits.push({ hs, index: i, len: c.length });
      }
    }
  }
  return hits;
}

/**
 * GA-0160b — is the run's item identity present WITHIN the evidence window around any occurrence of this
 * cited value? Returns:
 *   'anchored'   — ≥1 occurrence window carries the input mpn/ean (textMentionsSku) or a brand+model pair
 *   'unanchored' — occurrences located, NONE anchored → the junk-row signature (downgrade in the caller)
 *   'unchecked'  — nothing to check (no input identity / empty page / no locatable occurrence) → NEVER
 *                  downgrade blind (mirrors plausibleMatch's "nothing to check against → include")
 * Any-occurrence-anchored semantics keep short/ambiguous values safe: a "10" repeated across the page is kept
 * as long as ONE occurrence sits near the identity. Pure (SR-4).
 */
export function identityAnchoredNearValue(value, attrName, evText, sku, windowChars = IDENTITY_WINDOW_CHARS) {
  const { brandWords, modelToks } = identityAnchorTokens(sku);
  const hasCode = normId(sku?.mpn).length >= 3 || normId(sku?.ean).length >= 8; // textMentionsSku's own thresholds
  const hasBrandModel = brandWords.length > 0 && modelToks.length > 0;
  if (!hasCode && !hasBrandModel) return 'unchecked';
  const hay = normalizeHaystack(evText);
  if (!hay) return 'unchecked';
  const hayCollapsed = collapseDigitSeparators(hay);
  const hits = valueTokenPositions(value, attrName, hay, hayCollapsed);
  if (hits.length === 0) return 'unchecked'; // match site not locatable (e.g. label-lane-only) — keep
  for (const { hs, index, len } of hits) {
    const win = hs.slice(Math.max(0, index - windowChars), index + len + windowChars);
    if (hasCode && textMentionsSku(win, sku)) return 'anchored';
    if (hasBrandModel) {
      const w = normId(win); // despaced, so "b41mx" matches the page's "b41mx-8"
      if (brandWords.some((b) => w.includes(normId(b))) && modelToks.some((m) => w.includes(normId(m)))) {
        return 'anchored';
      }
    }
  }
  return 'unanchored';
}

/**
 * GA-0159d — slot-vs-prose WEIGHT consistency (the gt-020 class: the structured slot said 3.5342 kg while the
 * run's OWN completeness_note computed "0.71 kg/m × 2 m = 1.42 kg" — internally inconsistent output shipped).
 * Pure (SR-4), unit-anchored (kg-adjacent magnitudes only — structural, no vocab). Returns:
 *   {verdict:'consistent'}                       — no prose kg statements, or one agrees with the slot (±5%)
 *   {verdict:'conflict', proseKg, citedUrl}      — prose disagrees; citedUrl set iff the prose value is
 *                                                  evidence-verified on a fetched page (lane (a) — emittable),
 *                                                  else null (flag-only lane; prose is MODEL OUTPUT, not evidence).
 */
export function slotProseWeightCheck({ slotKg, proseTexts = [], evidenceIndex = null } = {}) {
  if (!(slotKg > 0)) return { verdict: 'consistent' };
  const prose = proseTexts.filter((t) => typeof t === 'string' && t).join('\n');
  if (!prose) return { verdict: 'consistent' };
  const kgs = [];
  for (const m of prose.toLowerCase().matchAll(/(\d+(?:[.,]\d+)?)\s*kg\b/g)) {
    const n = Number(m[1].replace(',', '.'));
    if (Number.isFinite(n) && n > 0) kgs.push(n);
  }
  if (kgs.length === 0) return { verdict: 'consistent' };
  const agrees = (a, b) => Math.abs(a - b) <= Math.max(0.001, 0.05 * Math.max(a, b));
  if (kgs.some((k) => agrees(k, slotKg))) return { verdict: 'consistent' };
  // Conflict. Prefer the prose value stated MOST often (a computed result repeats across note/description).
  const counts = new Map();
  for (const k of kgs) counts.set(k, (counts.get(k) || 0) + 1);
  const proseKg = [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0])[0][0];
  // GA-0164e — DIRECTIONAL GUARD: the reconciliation may only ever REDUCE a weight, never inflate it.
  // Weight errors are OVER-scale errors — a gross/packaged/pack/reel-drum/per-km figure read as the net unit —
  // so between two candidate weights the SMALLER is almost always the net figure. Replacing a smaller slot with
  // a LARGER prose value can only make an over-scale worse. That is exactly how gt-031 shipped 81 kg: the engine
  // derived a correct 8.1 kg (0.081 kg/m x 100 m), the datasheet stated "81 kg/km", the prose echoed "81 kg",
  // `81` matched as a bare number on the cited page, and reconciliation PROMOTED 81 over 8.1 at status=direct
  // (truth 10.6). The win this feature was built for (gt-020: slot 3.53 -> prose 1.42) is a REDUCTION and is
  // preserved. So the lane-(a) REPLACEMENT is offered only when prose < slot; an inflating prose value stays
  // flag-only (no citedUrl -> enrich.mjs cannot promote it), which merely records the conflict for review.
  // Default ON (a repair, not an experiment — shipping a wrong-but-cited weight is the worst class of defect:
  // it bills full price and poisons the CO2 footprint). Kill-switch PRIM_SLOT_PROSE_REDUCE_ONLY=0.
  const reduceOnly = process.env.PRIM_SLOT_PROSE_REDUCE_ONLY !== '0';
  // Lane (a): the recomputed value is emittable ONLY if a fetched page states it (prose alone is model output)
  // AND it does not inflate the slot (the directional guard above).
  let citedUrl = null;
  if (evidenceIndex && typeof evidenceIndex.entries === 'function' && !(reduceOnly && proseKg >= slotKg)) {
    for (const [url, text] of evidenceIndex.entries()) {
      if (valueAppearsIn(proseKg, text, 'net_weight_kg')) { citedUrl = url; break; }
    }
  }
  return { verdict: 'conflict', proseKg, citedUrl, inflates: proseKg >= slotKg };
}

/** Build a source_url → concatenated-evidence-text map from the run's read evidence bundles. */
export function buildEvidenceIndex({ textEvidence = [], structuredEvidence = [] } = {}) {
  const idx = new Map();
  const append = (url, text) => {
    if (!url || !text) return;
    idx.set(url, (idx.get(url) ? idx.get(url) + ' ' : '') + text);
  };
  for (const e of textEvidence) append(e?.source_url, e?.text);
  for (const e of structuredEvidence) {
    try { append(e?.source_url, JSON.stringify(e?.data ?? '')); } catch { /* skip unstringifiable */ }
  }
  return idx;
}

/**
 * 2026-07-13 (a production run on a fastener SKU) — PROSE ECHO SCRUB. Self-verify nulls an attribute, but the
 * same value can survive in the base pass's PROSE (description / feature_bullets), where content-translation
 * then faithfully carries it into every language — the card says "EAN: not found" while its own bullet asserts
 * "EAN 4750001234565". A card must never assert in prose what its attributes honestly dropped.
 *
 * NARROW by design: only IDENTITY-SHAPED dropped values are scrubbed — the attr matches the GTIN family OR the
 * value carries a ≥6-digit run (barcodes, article codes). A dropped text value ("Brass", a colour) is NOT
 * scrubbed: those nulls mean "badly cited", not "false", and deleting true prose over a citation slip degrades
 * the card. Bullets containing a scrubbed value are removed whole; description sentences containing it are
 * dropped sentence-wise. Pure on its inputs' shape (mutates `parsed` in place, mirroring verifyCitedValues).
 *
 * @param {{description?:string|null, feature_bullets?:string[]}} parsed — the base-pass result (mutated)
 * @param {Array<{attr:string,value:unknown}>} nulled — verifyCitedValues' `out.nulled`
 * @returns {number} how many prose surfaces were touched (for the audit trace)
 */
export function scrubDroppedFromProse(parsed, nulled) {
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(nulled) || nulled.length === 0) return 0;
  const targets = [];
  for (const n of nulled) {
    const v = String(n?.value ?? '').trim();
    if (!v) continue;
    const identityAttr = GTIN_ATTR_RE.test(String(n?.attr || ''));
    const longDigitRun = /\d{6,}/.test(v);
    if (identityAttr || longDigitRun) targets.push(v);
  }
  if (!targets.length) return 0;
  let touched = 0;
  if (Array.isArray(parsed.feature_bullets)) {
    const before = parsed.feature_bullets.length;
    parsed.feature_bullets = parsed.feature_bullets.filter(
      (b) => !targets.some((t) => String(b ?? '').includes(t)),
    );
    if (parsed.feature_bullets.length !== before) touched += 1;
  }
  if (typeof parsed.description === 'string' && parsed.description) {
    let desc = parsed.description;
    for (const t of targets) {
      if (!desc.includes(t)) continue;
      desc = desc.split(/(?<=[.!?])\s+/).filter((s) => !s.includes(t)).join(' ').trim();
      touched += 1;
    }
    parsed.description = desc || null;
  }
  return touched;
}

/**
 * Verify every cited scalar attribute against the evidence for its source_url. Mutates `attributes` in place:
 * a mandatory-or-scalar value that is CONTRADICTED (we hold ≥MIN_EVIDENCE_CHARS of the cited page and none of
 * the value's tokens appear) is nulled with an audit note. Returns a summary for the cognitive trace.
 *
 * @param {Array<{attr:string,value:unknown,source_url?:string,note?:string}>} attributes
 * @param {{textEvidence?:Array,structuredEvidence?:Array}} evidence
 * @param {{isMandatory?:(attr:string)=>boolean, sku?:object}} [opts] — isMandatory restricts nulling to
 *   mandatory fields (default: all scalars); sku is the run's INPUT identity (GA-0159e EAN gate +
 *   GA-0160b identity window).
 */
export function verifyCitedValues(attributes, evidence, opts = {}) {
  const out = { checked: 0, nulled: [], downgraded: [], unverifiable: 0 };
  if (!Array.isArray(attributes) || attributes.length === 0) return out;
  const idx = buildEvidenceIndex(evidence);
  const isMandatory = typeof opts.isMandatory === 'function' ? opts.isMandatory : () => true;
  // GA-0160b — ITEM-IDENTITY WINDOW (flag PRIM_SV_IDENTITY, default-OFF → byte-identical emitted output;
  // same idiom as PRIM_SELF_CONSISTENCY per the flag-governance rule; A/B via the paired oracle before any
  // default-ON). Needs the run's input identity in opts.sku (the anchor is ALWAYS the input — anti-circularity).
  const svIdentityOn = process.env.PRIM_SV_IDENTITY === '1' && opts.sku;
  // GA-0159e — EAN IDENTITY GATE (flag PRIM_EAN_IDENTITY_GATE, default-OFF). A GTIN is an IDENTITY field:
  // "the barcode is printed on the cited page" is NOT enough — the wrong product's page prints its barcode too
  // (the lesson of an earlier, reverted fix). The gate needs `opts.sku` (the run's input identity — the anchor is the INPUT
  // mpn/ean, NEVER the candidate barcode: anti-circularity per design §6) and the per-URL JSON-LD map from
  // `evidence.structuredEvidence`. Lanes: check-digit fail → null; affirmative JSON-LD mpn MISMATCH with no text
  // anchor → null (Fellegi-Sunter non-match); NO anchor at all → null (identity needs an anchor); anchored → keep.
  const eanGateOn = process.env.PRIM_EAN_IDENTITY_GATE === '1' && opts.sku;
  const structuredByUrl = new Map();
  if (eanGateOn) {
    for (const e of (evidence?.structuredEvidence || [])) {
      if (e?.source_url && e?.data && !structuredByUrl.has(e.source_url)) structuredByUrl.set(e.source_url, e.data);
    }
  }
  for (const a of attributes) {
    if (!a || typeof a.attr !== 'string') continue;
    const v = a.value;
    // Only scalar, non-empty values are citation-checkable (objects/arrays like images/variants are out of scope).
    if (v == null || typeof v === 'object') continue;
    if (String(v).trim() === '') continue;
    if (!a.source_url || typeof a.source_url !== 'string') continue; // no citation → the weight-guard/uncited path owns it
    if (!isMandatory(a.attr)) continue;

    const evText = idx.get(a.source_url);
    if (!evText || evText.length < MIN_EVIDENCE_CHARS) {
      out.unverifiable += 1; // cited URL not retained (or too thin) — unverifiable, NEVER a contradiction
      continue;
    }
    out.checked += 1;
    // GA-0159d — pass the attr name so a model-converted value matches its page-unit form ("0.01" in a *_kg
    // attr matches "10 g"; unit-ANCHORED, so refutation power is preserved). Fixes the gt-029 class where
    // self-verify nulled a CORRECT extracted weight because the page stated it in grams.
    if (!valueAppearsIn(v, evText, a.attr)) {
      out.nulled.push({ attr: a.attr, value: v, source_url: a.source_url });
      a.value = null;
      a.note = 'dropped by self-verify (cited value absent at source_url)';
      continue;
    }
    // GA-0160b — the value IS on the cited page (fidelity holds), but is it near THIS item? A catalogue page's
    // junk row passes fidelity by construction (audit §4.1); when no occurrence window carries the input
    // mpn/ean/brand+model anchor, DOWNGRADE-only (marker on the audit note, value PRESERVED — absence of the
    // anchor is suspicion, not proof; the ean-prefix-inconsistency pattern). Machine-readable downstream via
    // the `sv-identity-unanchored` note marker + out.downgraded. No `continue` — later lanes still apply.
    if (svIdentityOn && identityAnchoredNearValue(v, a.attr, evText, opts.sku) === 'unanchored') {
      out.downgraded.push({ attr: a.attr, value: v, source_url: a.source_url, reason: 'identity-unanchored-window' });
      a.note = `${a.note ? a.note + '; ' : ''}sv-identity-unanchored (cited value's evidence window carries no SKU/brand anchor — downgrade-only, GA-0160b)`;
    }
    // GA-0159c piece 4 (flag PRIM_WEIGHT_BASIS_V2) — the value IS on the page, but is it labeled GROSS? A
    // net-shaped weight attr whose number appears ONLY in gross/package-labeled contexts contradicts the page's
    // own basis (gt-003: "Package 1 Weight 188.6 g" cited as net_weight_kg) → null with the basis audit note.
    if (process.env.PRIM_WEIGHT_BASIS_V2 === '1'
        && WEIGHT_NAME_RE.test(a.attr) && !GROSS_RE.test(a.attr)
        && grossLabeledOnly(v, a.attr, evText)) {
      out.nulled.push({ attr: a.attr, value: v, source_url: a.source_url, reason: 'gross-labeled-as-net' });
      a.value = null;
      a.note = 'dropped by basis-adjacency (the page labels this figure gross/package, not net — GA-0159c)';
      continue;
    }
    // GA-0159e — EAN IDENTITY GATE: a GTIN attr passed the appears-check (the page prints the barcode), but is
    // the page THIS product's? Lanes (design §M-D + §6): (1) check-digit fail → null (never a valid GTIN);
    // (2) the page's OWN JSON-LD mpn affirmatively DISAGREES with the input mpn AND the page text carries no
    // input-identity anchor → null (Fellegi-Sunter non-match — the gt-009/wrong-product class); (3) NO anchor at
    // all (no text mention of the input mpn/ean, no JSON-LD identity agreement) → null (an identity field needs
    // an identity anchor); anchored → keep. The anchor is ALWAYS the run's INPUT identity, never the candidate.
    if (eanGateOn && GTIN_ATTR_RE.test(a.attr)) {
      if (!gs1CheckOk(v)) {
        out.nulled.push({ attr: a.attr, value: v, source_url: a.source_url, reason: 'gtin-check-digit' });
        a.value = null;
        a.note = 'dropped by ean-identity-gate (GS1 check-digit failed — GA-0159e)';
        continue;
      }
      const ld = structuredByUrl.get(a.source_url);
      const ldMpn = normId(ld?.mpn ?? ld?.sku);
      const inMpn = normId(opts.sku?.mpn);
      const textAnchored = textMentionsSku(evText, opts.sku);
      const ldAgrees = Boolean(inMpn && ldMpn && (ldMpn.includes(inMpn) || inMpn.includes(ldMpn)));
      const ldDisagrees = Boolean(inMpn && ldMpn && !ldAgrees);
      if ((ldDisagrees && !textAnchored) || (!textAnchored && !ldAgrees)) {
        out.nulled.push({ attr: a.attr, value: v, source_url: a.source_url,
          reason: ldDisagrees ? 'identity-mismatch' : 'identity-unanchored' });
        a.value = null;
        a.note = `dropped by ean-identity-gate (${ldDisagrees ? 'the cited page identifies a DIFFERENT product' : 'the cited page carries no identity anchor for this SKU'} — GA-0159e)`;
        continue;
      }
      // GA-0159e scope 3 — a KEPT barcode gets the GS1 prefix-plausibility read (DOWNGRADE-only, never a null:
      // the prefix encodes the brand owner's REGISTRATION country, which legitimately differs from manufacturing
      // country for multinationals — design §6 caution). When the run's own MANUFACTURER-entity attrs name a
      // country and the prefix country differs, the barcode is flagged (audit note) and annotateConfidence
      // downgrades it — the gt-009 right-product/foreign-barcode signal (859/CZ vs "Thermowell UAB, Vilnius").
      const prefixCc = gs1PrefixCountry(v);
      if (prefixCc) {
        let mfrCc = null;
        for (const m of attributes) {
          if (!m || typeof m.attr !== 'string' || m.value == null) continue;
          if (!/(^|_)(manufacturer|producer|brand_owner)/.test(m.attr.toLowerCase())) continue;
          // the country name usually trails the entity string ("…, Vilnius, Lithuania") — try the tail segments
          const parts = String(m.value).split(/[,;]/).map((x) => x.trim()).filter(Boolean);
          for (let i = parts.length - 1; i >= 0 && !mfrCc; i--) {
            const cc = normalizeCountryOfOrigin(parts[i])?.code; // → ISO α-2 | null
            if (cc) mfrCc = cc;
          }
          if (mfrCc) break;
        }
        if (mfrCc && mfrCc !== prefixCc) {
          a.note = `${a.note ? a.note + '; ' : ''}ean-prefix-inconsistency (GS1 prefix ${prefixCc} vs manufacturer ${mfrCc} — downgrade-only, GA-0159e)`;
        }
      }
    }
  }
  return out;
}
