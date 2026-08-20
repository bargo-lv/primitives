// GA-0103d — gap computation for the gap-hunt dispatch.
//
// Founder directive (2026-07-03): "that run should specifically target unenriched fields but leave
// everything that already has been verified." From a partially-solved cached card, produce three things the
// runtime needs to hunt ONLY the missing fields (research finding 4/5/8 — anchor-lock-plus-escalate; a
// known-state prior even CORRECTS extraction, a 0.14-confidence fact pulled to 0.61 by related knowns):
//   known — the already-grounded attributes (anchors the model must NOT re-derive or contradict)
//   gaps  — the required/expected fields still missing (the ONLY hunt objective)
//   seeds — the source URLs proven to carry THIS product (the pages to start from, not a blind search)
//
// Deterministic (SR-4). Reads the cache blob (the serving projection) + the completeness contract. A later
// revision can fold GA-0103c confidence in (a low-confidence present field becomes a gap); v1 works off the
// blob so it ships without depending on observation volume.
//
// PORT SEAM — in production the missing-field sets come from the engine's completeness scorer
// (completenessForEnrichmentData over the per-category spec matrix). That scorer is a separate subsystem, so
// here its OUTPUT is a plain data input: the caller supplies `opts.completeness`. Everything downstream of
// the report — the frontier, the known anchors, the seeds, the contract-column projection — is unchanged.

/** Mirror of the production completeness override levels (completeness.ts). */
export type CompletenessLevel = "required" | "expected" | "nice";

/** The completeness scorer's verdict for a card, supplied as plain data (see PORT SEAM above). */
export interface CompletenessReport {
  /** No missing REQUIRED field. */
  ready: boolean;
  missing_required: string[];
  missing_expected: string[];
}

export interface GapBundle {
  known: Array<{ attr: string; value: unknown; source_url: string | null }>;
  gaps: string[];
  seeds: string[];
  // GA-0259 — the customer's OWN locked target-contract column names, a SUBSET of `gaps` (or absent from it
  // entirely, once grounded). Distinct from `gaps` on purpose: `gaps` mixes contract columns with the
  // DEFAULT-matrix missing fields (weight/dimensions/brand/…) on every ordinary gap-hunt dispatch, contract
  // or not — the runtime needs to tell "this name is one of the customer's own columns" apart from "this name
  // is a plain universal-contract field" so it only widens the canonical-emission vocabulary for the former.
  contractColumns?: string[];
}

type Attr = { attr?: unknown; value?: unknown; source_url?: unknown };

/** The distinct source hosts already proven for this product, most-cited first (seed priority). */
function seedUrlsFromBlob(attrs: Attr[], extraSeeds: string[]): string[] {
  const seen = new Set<string>();
  const seeds: string[] = [];
  // Attribute source URLs first (proven to carry a grounded field for THIS product), deduped by URL.
  for (const a of attrs) {
    const u = typeof a?.source_url === "string" ? a.source_url : null;
    if (u && /^https?:\/\//.test(u) && !seen.has(u)) {
      seen.add(u);
      seeds.push(u);
    }
  }
  // Then the brand's learned winning domains (bare hosts) not already represented.
  for (const d of extraSeeds) {
    const dom = String(d || "").trim();
    if (dom && !seeds.some((s) => s.includes(dom))) seeds.push(dom.startsWith("http") ? dom : `https://${dom}`);
  }
  return seeds.slice(0, 8);
}

/**
 * Compute the gap bundle for a partially-solved product. `blob` is the cached enrichment result (the
 * serving projection); `learnedDomains` are the brand's winning hosts (GA-0027). `opts.completeness` is the
 * scorer's report for this card (PORT SEAM — absent ⇒ treated as fully complete, so the caller owns the
 * scorer). Returns null when the card is genuinely complete (nothing to hunt) so the caller can skip
 * gap-hunt dispatch entirely.
 */
export function computeGapBundle(
  blob: Record<string, unknown>,
  learnedDomains: string[] = [],
  opts: {
    completeness?: CompletenessReport | undefined;
    minConfidence?: number | undefined;
    overrides?: Record<string, CompletenessLevel> | undefined;
  } = {},
): GapBundle | null {
  const attrs = (Array.isArray(blob.attributes) ? blob.attributes : []) as Attr[];
  const report: CompletenessReport = opts.completeness ?? { ready: true, missing_required: [], missing_expected: [] };
  const hasImage = typeof blob.primary_image_url === "string" && /^https?:\/\//i.test(blob.primary_image_url);

  // GA-0156b — the progressive frontier. The GA-0103d incomplete-card path (below, minConfidence unset) hunts
  // only genuinely-missing fields. A PROGRESSIVE re-run of a COMPLETE card (156a) must instead re-verify the
  // shaky fields: any present attribute whose calibrated confidence (GA-0146c annotateConfidence, persisted on
  // the served blob as `attributes[].confidence`) is below the floor becomes a frontier gap AND is excluded
  // from `known` (never anchor-lock a value you want re-hunted). Unset ⇒ empty set ⇒ byte-identical to GA-0103d.
  const floor = typeof opts.minConfidence === "number" ? opts.minConfidence : null;
  const lowConf = new Set<string>();
  if (floor != null) {
    for (const a of attrs) {
      const name = typeof a?.attr === "string" ? a.attr : null;
      const conf = typeof (a as { confidence?: unknown })?.confidence === "number" ? (a as { confidence: number }).confidence : null;
      const present = a?.value != null && a.value !== "";
      if (name && present && conf != null && conf < floor) lowConf.add(name);
    }
  }

  // A `ready` card (no missing REQUIRED field) with an image is complete enough — its remaining
  // `missing_expected` are nice-to-haves not worth a targeted re-hunt — UNLESS a low-confidence field crosses
  // the frontier (then the progressive pass re-verifies it). Return null so the caller runs a normal pass.
  // (The queue already gates on !cacheEntryComplete for the non-progressive path; the ready check keeps
  // computeGapBundle self-consistent for any other caller.)
  if (report.ready && hasImage && lowConf.size === 0) return null;
  // The gap vocabulary IS the completeness scorer's missing sets (required gates first, then expected).
  const gaps = [...report.missing_required, ...report.missing_expected];
  // Image is a first-class gap when absent (be explicit for the anchor-locked prompt).
  if (!hasImage && !gaps.includes("primary_image")) gaps.push("primary_image");
  // Fold the low-confidence present fields in as re-verify targets (deduped against the missing sets).
  for (const f of lowConf) if (!gaps.includes(f)) gaps.push(f);
  if (gaps.length === 0) return null; // complete — nothing to hunt

  const known = attrs
    .filter((a) => a?.attr && a.value != null && a.value !== "" && !lowConf.has(String(a.attr)))
    .map((a) => ({ attr: String(a.attr), value: a.value, source_url: typeof a?.source_url === "string" ? a.source_url : null }));

  // GA-0259 — only the NAMES the customer's own locked contract actually contributed, intersected with the
  // real gap list (a contract column already grounded isn't a gap and has no business being "protected" —
  // the runtime-side allowlist/guard only need to fire for names the run is actually being asked to hunt).
  const contractColumns = opts.overrides
    ? Object.keys(opts.overrides).filter((k) => gaps.includes(k))
    : undefined;

  return { known, gaps, seeds: seedUrlsFromBlob(attrs, learnedDomains), ...(contractColumns?.length ? { contractColumns } : {}) };
}
