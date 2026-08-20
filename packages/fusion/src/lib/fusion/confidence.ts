// GA-0103c — deterministic per-attribute confidence (v1). Pure (SR-4), no LLM.
//
// The knowledge-fusion literature (Knowledge Vault / Dong et al., research doc finding 2) stores a
// CALIBRATED per-attribute probability, not a bare value. Full calibration needs volume we do not have
// yet, so v1 is a transparent deterministic prior: a base score by extractor + source class, bumped by
// independent cross-source agreement. The formula VERSION rides each observation row so a later calibrated
// model can be A/B'd against it. M-11/D-6: this number is engine-internal — never surfaced to a customer.

export const CONFIDENCE_FORMULA_VERSION = "v1";

/** Extractor/source classes, most-trusted first. `extractor` is the observation's extractor id; when it is
 *  the generic 'agent'/'rescue', the source_url's shape refines it (a datasheet PDF > a manufacturer page >
 *  a distributor page). Importer-declared is high (the importer attests it); derived is mid (we computed it). */
const BASE_BY_EXTRACTOR: Record<string, number> = {
  importer: 0.9, // the importer supplied + attested it (KYC-gated surface)
  "css-template": 0.8, // a validated per-host structured extractor (GA-0103f) — deterministic, high trust
  derived: 0.55, // we computed it (deriveWeight/logistics) from grounded inputs
  legacy: 0.5, // backfilled from a pre-GA-0103c blob — provenance unknown, neutral
};

const DATASHEET_URL_RE = /\.pdf(\?|$)|datasheet|datenblatt|fiche[-_]?technique|specification/i;

/** Base confidence for one observation before agreement bumps. */
export function baseConfidence(extractor: string, sourceUrl: string | null | undefined): number {
  const ex = String(extractor || "").toLowerCase();
  if (ex in BASE_BY_EXTRACTOR) return BASE_BY_EXTRACTOR[ex]!;
  // 'agent' / 'rescue' / unknown → refine by the source shape.
  const url = String(sourceUrl || "");
  if (!url) return 0.5; // grounded but no citation on hand — neutral
  if (DATASHEET_URL_RE.test(url)) return 0.85; // manufacturer/authoritative datasheet PDF — the gold source
  // a manufacturer's own domain reads slightly higher than a generic distributor; we can't cheaply know the
  // brand's domain here, so treat any real product page as a distributor-class 0.6 (GA-0103e reputation
  // later lifts proven manufacturer hosts).
  return 0.6;
}

/**
 * The confidence for an observation, given how many OTHER independent sources agree on the same value.
 * Each additional agreeing source adds 0.1 (cap 0.98) — cross-source agreement is the strongest cheap
 * signal of truth (the truth-discovery intuition, GA-0103e formalizes the trust-weighting). `agreementCount`
 * is the number of DISTINCT other sources that produced the same normalized value (0 = only this source).
 */
export function attributeConfidence(
  extractor: string,
  sourceUrl: string | null | undefined,
  agreementCount = 0,
): number {
  const base = baseConfidence(extractor, sourceUrl);
  const bumped = base + Math.max(0, agreementCount) * 0.1;
  return Math.min(0.98, Number(bumped.toFixed(3)));
}
