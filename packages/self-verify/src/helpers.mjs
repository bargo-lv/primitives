// packages/self-verify/src/helpers.mjs — vendored seams for the standalone package.
//
// Each block below is copied from its production module in the enrichment engine — ONLY the exports
// self-verify.mjs actually imports (plus their private dependencies), so the primitive runs standalone:
//   • weight helpers      — WEIGHT_NAME_RE + GROSS_RE (the shared weight/gross attr-name families)
//   • extraction helpers  — GTIN_ATTR_RE, gs1PrefixCountry, gs1CheckOk, textMentionsSku (+ normCode)
//   • country helpers     — normalizeCountryOfOrigin (the structural Intl lanes; see trim note below)

// ── from weight.mjs ──────────────────────────────────────────────────────────────────────────────────
// Broad weight-attr matchers for the guard's in-place strip (mirror deriveLogistics's net-weight scan so no
// consumer can re-admit a rejected value). GROSS/pack carriers are preserved (a different, valid basis).
// GA-0159c piece 4 — both classes EXPORTED so the self-verify basis-adjacency check reuses them verbatim
// (the design's no-new-vocab rule: compose the in-tree families, never mint new token lists).
export const WEIGHT_NAME_RE = /weight|gewicht|poids|peso|masse|mass\b/i;
export const GROSS_RE = /gross|brutto|pack|carton|box|package|verpackung|shipping|versand/i;

// ── from extraction-fallback.mjs ─────────────────────────────────────────────────────────────────────
// GA-0159e — the runtime's GTIN/EAN attribute-name class (the api-side GTIN_EAN_ATTR_RE lives in
// brand_sources.ts; the runtime needs its own declaration per the design §6 correction). Identity fields take
// the identity gate in self-verify (anchor + check-digit), not just the value-appears check.
export const GTIN_ATTR_RE = /(^|_)(ean|gtin|barcode)(_?1[234]|_?8|_?13)?($|_)/i;

// GA-0159e scope 3 — the GS1 COMPANY-PREFIX → registration-country registry (STD-536; the published GS1
// prefix-allocation list — registry data like the check-digit weights, not vocab). Ranges are the leading THREE
// digits of a GTIN-13 (a GTIN-14's first digit is the indicator — strip it first). Registration country, NOT
// manufacturing country — a mismatch is therefore ONLY ever a downgrade/escalation signal (design §6 caution).
const GS1_PREFIX_RANGES = [
  [0, 139, 'US'], [300, 379, 'FR'], [380, 380, 'BG'], [383, 383, 'SI'], [385, 385, 'HR'], [387, 387, 'BA'],
  [389, 389, 'ME'], [400, 440, 'DE'], [450, 459, 'JP'], [460, 469, 'RU'], [470, 470, 'KG'], [471, 471, 'TW'],
  [474, 474, 'EE'], [475, 475, 'LV'], [476, 476, 'AZ'], [477, 477, 'LT'], [478, 478, 'UZ'], [479, 479, 'LK'],
  [480, 480, 'PH'], [481, 481, 'BY'], [482, 482, 'UA'], [484, 484, 'MD'], [485, 485, 'AM'], [486, 486, 'GE'],
  [487, 487, 'KZ'], [489, 489, 'HK'], [490, 499, 'JP'], [500, 509, 'GB'], [520, 521, 'GR'], [528, 528, 'LB'],
  [529, 529, 'CY'], [530, 530, 'AL'], [531, 531, 'MK'], [535, 535, 'MT'], [539, 539, 'IE'], [540, 549, 'BE'],
  [560, 560, 'PT'], [569, 569, 'IS'], [570, 579, 'DK'], [590, 590, 'PL'], [594, 594, 'RO'], [599, 599, 'HU'],
  [600, 601, 'ZA'], [611, 611, 'MA'], [613, 613, 'DZ'], [619, 619, 'TN'], [622, 622, 'EG'], [625, 625, 'JO'],
  [626, 626, 'IR'], [640, 649, 'FI'], [690, 699, 'CN'], [700, 709, 'NO'], [729, 729, 'IL'], [730, 739, 'SE'],
  [750, 750, 'MX'], [754, 755, 'CA'], [760, 769, 'CH'], [770, 771, 'CO'], [773, 773, 'UY'], [775, 775, 'PE'],
  [778, 779, 'AR'], [780, 780, 'CL'], [784, 784, 'PY'], [786, 786, 'EC'], [789, 790, 'BR'], [800, 839, 'IT'],
  [840, 849, 'ES'], [850, 850, 'CU'], [858, 858, 'SK'], [859, 859, 'CZ'], [860, 860, 'RS'], [865, 865, 'MN'],
  [868, 869, 'TR'], [870, 879, 'NL'], [880, 881, 'KR'], [885, 885, 'TH'], [888, 888, 'SG'], [890, 890, 'IN'],
  [893, 893, 'VN'], [896, 896, 'PK'], [899, 899, 'ID'], [900, 919, 'AT'], [930, 939, 'AU'], [940, 949, 'NZ'],
  [955, 955, 'MY'], [958, 958, 'MO'],
];

/** ISO-3166 alpha-2 of a GTIN's GS1 registration prefix, or null (unknown/special ranges: ISBN, coupons,
 *  restricted-circulation). GTIN-14 → indicator digit stripped; GTIN-8s are excluded (their 2-3-digit prefix
 *  space is too coarse for a country read). Pure (SR-4). */
export function gs1PrefixCountry(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  let body = d;
  if (d.length === 14) body = d.slice(1);
  else if (d.length === 12) body = '0' + d; // UPC-A implicit leading zero → US/CA space
  if (body.length !== 13) return null;
  const p = Number(body.slice(0, 3));
  for (const [lo, hi, cc] of GS1_PREFIX_RANGES) if (p >= lo && p <= hi) return cc;
  return null;
}

/** GS1 mod-10 check-digit validation for an 8/12/13/14-digit GTIN/EAN. Pure. */
export function gs1CheckOk(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (![8, 12, 13, 14].includes(d.length)) return false;
  const digits = d.split('').map(Number);
  const check = digits.pop();
  // Weights alternate 3,1,… from the RIGHTMOST data digit (GS1 General Specs §7.9).
  let sum = 0;
  for (let i = digits.length - 1, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3) sum += digits[i] * w;
  const calc = (10 - (sum % 10)) % 10;
  return calc === check;
}

/** Normalize an identity code for substring matching: lower-case, strip EVERY non-alphanumeric character
 *  so "RLY204-B1" / "RLY 204 B1" match a page's "RLY204B1". Pure.
 *
 * GA-0155g §2 (catalog150 audit) — was `/[\s./_-]+/g` (a fixed allowlist of separator chars), which let
 * import-noise survive INTO the normalized code: BRACKET-16X400HDG* carries a trailing `*` (garbage
 * from the source catalogue import) that the old regex never stripped, so `normCode(sku.mpn)` retained the
 * `*` forever and `textMentionsSku()` then required page text to contain that literal `*` character as part
 * of a contiguous substring match — something no real product page text would ever do — permanently blocking
 * the identity anchor (and therefore ALL text-grounded extraction) for this SKU regardless of source quality.
 * Stripping every non-alphanumeric character (not just today's known separator set) is the general fix: it
 * can never again be defeated by a NEW stray punctuation character surviving into an ingested MPN. */
function normCode(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** True when a page's TEXT is anchored to THIS SKU by its MPN or EAN. Spec values (weight/dims/ratings) are
 *  only grounded from text that MENTIONS the SKU's own code — otherwise an unrelated page the agent fetched
 *  while wandering (a DIFFERENT product, or a multi-product listing) would contaminate the card with the
 *  wrong product's specs cited to the wrong URL (a production defect: net_weight "1.09 kg" grounded to a
 *  laptop-bag page for an MCB). Stricter than plausibleMatch (text is far riskier than a page's own JSON-LD
 *  Product block): a real identity anchor is REQUIRED. No mpn/ean to check against → refuse text grounding
 *  (structured JSON-LD, which carries its own plausibleMatch, still runs). Citation-or-null over completeness. */
export function textMentionsSku(text, sku) {
  const hay = normCode(text);
  if (!hay) return false;
  const mpn = normCode(sku?.mpn);
  const ean = normCode(sku?.ean);
  if (mpn.length >= 3 && hay.includes(mpn)) return true;
  if (ean.length >= 8 && hay.includes(ean)) return true;
  return false;
}

// ── from country.mjs ─────────────────────────────────────────────────────────────────────────────────
// VENDORING TRIM: the production module also carries a curated multilingual country-name table and a
// generated ISO α-3 → α-2 map. self-verify only ever feeds this function free-text address tail segments
// ("…, Vilnius, Lithuania") to read a manufacturer country CODE, which the fully structural Intl lanes
// below (bare α-2 validation + the 5-locale reverse name map) resolve on their own — so only those lanes
// are vendored. Everything kept is verbatim.
const REGION_DISPLAY_EN = new Intl.DisplayNames(['en'], { type: 'region' });
// A handful of CLDR/ISO-3166 SPECIAL codes resolve to a real (non-bare-code) name via Intl.DisplayNames but
// are NOT a country-of-origin: ZZ is ISO 3166-1's own reserved "unknown or invalid region" code ("Unknown
// Region"); XA/XB are CLDR pseudo-locale testing markers ("Pseudo-Accents"/"Pseudo-Bidi"); EU/UN are
// supranational-entity codes (European Union/United Nations), not ISO 3166-1 countries. This is a small,
// closed, well-known exception list for a handful of RESERVED/non-country codes — not a partial country
// enumeration (the actual 249-country resolution above stays fully structural).
// GA-0271 pass 2 (2026-07-30) — WIDENED from 5 to the 13 non-countries a full 676-combo A..Z×A..Z probe
// actually surfaces as resolving to a real (non-bare-code) name. The previous 5 were the ones someone
// happened to think of; these are the ones measured. Beyond the originals: AC (Ascension Island), CP
// (Clipperton), CQ (Sark), DG (Diego Garcia), EA (Ceuta & Melilla), IC (Canary Islands), QO (Outlying
// Oceania), TA (Tristan da Cunha), UM (US Outlying Islands) — CLDR/exceptionally-reserved codes and
// groupings, not countries of origin a manufacturer would state. Still a small CLOSED exception list, not a
// partial country enumeration: the 249-country resolution itself stays fully structural via Intl.
const NOT_A_COUNTRY = new Set([
  'ZZ', 'XA', 'XB', 'EU', 'UN', 'AC', 'CP', 'CQ', 'DG', 'EA', 'IC', 'QO', 'TA', 'UM',
]);

// GA-0271 pass 2 — the REVERSE resolver: free-text country NAME → ISO α-2, built structurally from the same
// full-ICU Intl the forward path uses. This closes a gap pass 1 left wide open: self-verify.mjs's EAN-prefix
// cross-check feeds this module a free-text address SEGMENT ("…, Vilnius, Lithuania"), never a bare code — so
// pass 1's bare-code fix never reached it and that guard stayed effectively vacuous for the 208 countries
// absent from the hand-curated COUNTRY_NAMES table.
//
// Measured, and CORRECTED by independent verification (backend-verification, 2026-07-30 — my first numbers here
// were wrong and are kept honest rather than quietly reworded): 5 locales × 676 combos yields **805 unique**
// names (not ~1400 — identical names across locales dedupe, e.g. "Portugal" collapses en/fr/it/es into one) in
// **~12–13.5 ms** (not ~9 ms), verified inside the production runtime container, node v20.20.2, icu_small=false ⇒ full ICU.
// The cost is paid ONCE AT SERVER BOOT, not per SKU: server.mjs is a long-running process and this is a static
// top-level ESM import, so it is emphatically NOT on the per-enrichment hot path. That is why this needs NO
// vendored table and NO generated file — the same runtime-Intl pattern cldr-format.mjs already cites M-7 for.
// Locales chosen to match the languages the curated table already covered (en/de/fr/it/es), so the additive
// fallback speaks the same set rather than silently widening into untested territory.
const REVERSE_NAME_LOCALES = ['en', 'de', 'fr', 'it', 'es'];
const NAME_TO_ISO2 = (() => {
  const out = new Map();
  const A = 'A'.charCodeAt(0);
  for (const loc of REVERSE_NAME_LOCALES) {
    let dn;
    try {
      dn = new Intl.DisplayNames([loc], { type: 'region' });
    } catch {
      continue; // a locale the host ICU lacks is skipped, never fatal
    }
    for (let i = 0; i < 26; i++) {
      for (let j = 0; j < 26; j++) {
        const code = String.fromCharCode(A + i) + String.fromCharCode(A + j);
        if (NOT_A_COUNTRY.has(code)) continue;
        let name;
        try {
          name = dn.of(code);
        } catch {
          continue;
        }
        // A code with no CLDR name comes back as the bare code itself — that is the "unassigned" signal.
        if (typeof name !== 'string' || name.toUpperCase() === code) continue;
        const folded = fold(name);
        // First locale to claim a name wins, so `en` is authoritative and later locales only ADD.
        if (folded && !out.has(folded)) out.set(folded, code);
      }
    }
  }
  // Longest first: the forward matcher's own comment promises "longest names first" but iterates plain
  // insertion order. Benign across 41 curated entries; a real hazard across the 805 ("Guinea" vs "Equatorial
  // Guinea" vs "Papua New Guinea"; "Niger" vs "Nigeria"). Sorting here makes the promise true.
  return [...out.entries()].sort((a, b) => b[0].length - a[0].length);
})();
function isRealIso2(code) {
  if (!/^[A-Z]{2}$/.test(code) || NOT_A_COUNTRY.has(code)) return false;
  try {
    const name = REGION_DISPLAY_EN.of(code);
    return typeof name === 'string' && name.toUpperCase() !== code;
  } catch {
    return false;
  }
}

// "made in", "country of origin", "herkunftsland", "ursprungsland", "pays d'origine",
// "paese di origine", "país de origen", "origin" — the labels manufacturers prefix the country with.
const ORIGIN_LABEL_RE =
  /^(?:made in|country of origin|origin|herkunftsland|ursprungsland|hergestellt in|produced in|manufactured in|pays d['’ ]?origine|fabrique en|fabriqué en|paese di origine|prodotto in|pais de origen|país de origen|fabricado en|origine)\b[\s:.\-–]*/i;

function fold(s) {
  // lowercase + strip diacritics so "türkei"/"españa" match the ascii table entries.
  return String(s)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * normalizeCountryOfOrigin(phrase) → { code: ISO α-2 | null, country: canonical EN name | null, raw }.
 * Strips an origin label, then matches a 2-letter ISO code or a multilingual country name. The raw
 * input is ALWAYS preserved. Never throws; never guesses (no fuzzy match) — unknown ⇒ code null.
 */
export function normalizeCountryOfOrigin(phrase) {
  const raw = phrase == null ? '' : String(phrase);
  let s = fold(raw).replace(ORIGIN_LABEL_RE, '').trim();
  // Drop a trailing country-code-in-parens or punctuation, e.g. "germany (de)" → "germany".
  s = s.replace(/[().,;]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return { code: null, country: null, raw };

  // GA-0271 — bare ISO α-2 code (e.g. "DE", "SK", or any of the other 208 the old table missed):
  // structurally validated against the FULL standard (isRealIso2), not the 41-entry table.
  const upper = s.toUpperCase();
  if (isRealIso2(upper)) {
    return { code: upper, country: canonicalName(upper), raw };
  }
  // VENDORING TRIM: the production module resolves a bare ISO α-3 code ("DEU", "LVA") here via its generated
  // α-3 → α-2 map, then consults the curated multilingual name table BEFORE the structural fallback. Neither
  // lane is vendored: self-verify only feeds this function free-text address tail segments, which the
  // structural name fallback below resolves on its own (see the module-header trim note).
  // GA-0271 pass 2 — structural FALLBACK over every ISO 3166-1 country name Intl knows (805 unique names
  // across 5 locales — count measured, not estimated), longest-first. In production, reached only when the
  // curated table missed, which is the 208-country recall gap self-verify.mjs's free-text address path was
  // silently losing. Word-boundary-guarded matcher (the folded phrase IS the name, or contains it as a whole
  // token run) — deliberately NOT a naive `includes`, which matches "oman" inside "romania" (verified).
  for (const [n, code] of NAME_TO_ISO2) {
    if (s === n || s.startsWith(n + ' ') || s.endsWith(' ' + n) || s.includes(' ' + n + ' ')) {
      return { code, country: canonicalName(code), raw };
    }
  }
  return { code: null, country: null, raw };
}

function canonicalName(code) {
  // VENDORING TRIM: production prefers the curated table's historical capitalization for the handful of
  // codes it covers; the vendored copy resolves every code the same way —
  // GA-0271 — a real code gets its real English name via the same structural Intl.DisplayNames resolution
  // isRealIso2 already used to validate it, rather than returning null for a code we just confirmed is real.
  try {
    const name = REGION_DISPLAY_EN.of(code);
    return typeof name === 'string' && name.toUpperCase() !== code ? name : null;
  } catch {
    return null;
  }
}
