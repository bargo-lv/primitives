// GA-0103e — the async orchestrator that applies the pure truth-discovery resolver to the store: load a
// SKU's observations, resolve every CONFLICTED attribute by learned source trust, override the merged
// blob's value with the winner, and update source reputation (winners gain, overruled hosts lose). Called
// at cache-write time, AFTER the whole-card union (mergeEnrichmentResults). Best-effort + non-blocking —
// a run is durably DONE regardless; on any failure the merged blob passes through unchanged. M-11 internal.

import { getPool } from "../db.js";
import { resolveField, valueKey, type Candidate } from "./resolve.js";
import { loadTrust, loadTrustExploration, explorationEnabled, trustLookup, updateReputation } from "./reputation.js";
import { GTIN_EAN_ATTR_RE } from "../brand_sources.js"; // GA-0159e scope 4 — identity-conflict detection

// GA-0149o — the trust the selector ranks by: pure-mean exploitation (default) OR the UCB exploration trust
// (mean + β·stdev) when PRIM_EXPLORATION is on, so a fail-once-early host is re-sampled instead of abandoned.
const loadSelectionTrust = (hosts: string[]) => (explorationEnabled() ? loadTrustExploration(hosts) : loadTrust(hosts));

type ObsRow = { attr: string; value: unknown; source_host: string | null; confidence: string | null; note?: string | null };

/**
 * Resolve conflicts in `merged` for `canonicalKey` from the observation history. Only attributes with 2+
 * DISTINCT values across sources are touched (a genuine conflict) — an uncontested attribute keeps the
 * merged value untouched (citation-or-null: resolution picks among grounded values, never invents or drops).
 * Returns the (possibly value-corrected) result. Never throws.
 */
export async function resolveAndLearn(
  canonicalKey: string,
  merged: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!canonicalKey) return merged;
  try {
    const obs = await getPool().query<ObsRow>(
      `SELECT attr, value, source_host, confidence FROM attribute_observations
        WHERE canonical_key = $1 ORDER BY observed_at DESC LIMIT 2000`,
      [canonicalKey],
    );
    if (obs.rowCount === 0) return merged;

    // Group observations by attribute.
    const byAttr = new Map<string, Candidate[]>();
    const hosts = new Set<string>();
    for (const r of obs.rows) {
      if (!byAttr.has(r.attr)) byAttr.set(r.attr, []);
      byAttr.get(r.attr)!.push({ value: r.value, source_host: r.source_host, confidence: r.confidence == null ? 0.5 : Number(r.confidence) });
      if (r.source_host) hosts.add(r.source_host);
    }

    const trust = trustLookup(await loadSelectionTrust([...hosts]));
    const attrs = Array.isArray(merged.attributes) ? (merged.attributes as Array<Record<string, unknown>>) : [];
    const allWinners: string[] = [];
    const allLosers: string[] = [];
    let corrected = 0;

    for (const [attr, cands] of byAttr) {
      // Only resolve genuine conflicts (2+ distinct normalized values). GA-0159b: the field name rides into
      // valueKey so cross-unit forms of the SAME value ("206 g" vs bare "0.206" under a *_kg attr) group as
      // agreement instead of masquerading as a conflict (flag-gated, byte-identical off).
      const distinct = new Set(cands.map((c) => valueKey(c.value, attr)));
      if (distinct.size < 2) continue;
      const r = resolveField(cands, trust, attr);
      if (!r) continue;
      allWinners.push(...r.supporters);
      allLosers.push(...r.losers);
      // Override the merged blob's attribute value with the trust-weighted winner (keep its source_url from
      // a supporting observation when the current merged one disagrees).
      const entry = attrs.find((a) => String(a?.attr ?? "") === attr);
      if (entry && valueKey(entry.value, attr) !== valueKey(r.value, attr)) {
        entry.value = r.value;
        corrected += 1;
      }
      // GA-0159e scope 4 (flag PRIM_EAN_IDENTITY_GATE) — an IDENTITY field with a genuine cross-source
      // conflict is never anchor-locked on the resolver's pick: ground-truth case gt-023 proved the naive
      // "manufacturer wins" rule WRONG (the manufacturer's official doc carried a different variant's EAN;
      // the distributor was right). We do not pretend to know which variant code is correct — cap the
      // winner's persisted confidence so the ADR-0042 re-verify frontier (gaps.ts reads
      // attributes[].confidence) keeps re-verifying it as cross-run observations accumulate, and stamp the
      // audit note. Detection + escalation, not an out-vote.
      if (process.env.PRIM_EAN_IDENTITY_GATE === "1" && entry && GTIN_EAN_ATTR_RE.test(attr)) {
        const prevConf = Number(entry.confidence);
        entry.confidence = Math.min(Number.isFinite(prevConf) ? prevConf : 1, 0.5);
        entry.note = `${typeof entry.note === "string" && entry.note ? entry.note + "; " : ""}gtin-conflict-across-sources (${distinct.size} distinct values — re-verify, GA-0159e)`;
        corrected += 1;
      }
    }

    if (allWinners.length || allLosers.length) void updateReputation(allWinners, allLosers);
    if (corrected > 0) merged.attributes = attrs;
    return merged;
  } catch {
    return merged; // best-effort — never fail a write on conflict resolution
  }
}

// GA-0105a — the one high-stakes numeric field the whole-card/attribute fusion above never touched: net
// weight lives in the run blob's `weight` block, not `attributes[]`, so the CO₂ footprint read whichever
// value happened to win THIS run's card (a completeness pick, not a weight-agreement pick) — the same SKU
// could ground 0.32 kg on one run and 0.206 kg on another. The finish path (the worker queue) now also
// observes the run's own resolved per-unit mass under this synthetic attribute name so it can be reconciled
// with the SAME trust-weighted resolver used for every other attribute — no new resolution algorithm.
const NET_WEIGHT_PER_UNIT_ATTR = "net_weight_per_unit_kg";

/** GA-0176 — the instant the pack-divide was retired from resolvePerUnitMassKg. Every
 *  `net_weight_per_unit_kg` observation recorded BEFORE this was produced by the divide and is therefore
 *  untrustworthy (81 are provably 10x-12,100x understated). The rows are immutable audit records, so the reader
 *  quarantines them by time rather than deleting or re-tagging them. Do NOT move this backwards. */
const PACK_DIVIDE_RETIRED_AT = "2026-07-17T00:00:00Z";

/**
 * Resolve the cross-run net-weight-per-unit conflict (if any) for `canonicalKey` from the observation
 * history. Returns null when fewer than 2 DISTINCT values have ever been observed (nothing to reconcile —
 * every run already agrees, so the run's own value stands unchanged). On a genuine conflict, applies the
 * SAME trust × confidence resolver as `resolveAndLearn` (cross-host agreement compounds, then specificity,
 * then max trust) so the tie-break is deterministic and stable across repeated runs. Best-effort: any
 * failure returns null (the caller falls back to the run's own resolved value) — this must never fail a
 * finish path.
 */
export async function resolveFusedNetWeightPerUnitKg(
  canonicalKey: string | null | undefined,
): Promise<{ kg: number; supporters: string[]; losers: string[] } | null> {
  if (!canonicalKey) return null;
  try {
    // GA-0176 — QUARANTINE THE PRE-FIX OBSERVATIONS. Every `net_weight_per_unit_kg` observation recorded before
    // the pack-divide was retired came through resolvePerUnitMassKg while it still divided by a
    // shipping-carton count. 81 of them hold a value understated by 10x-12,100x — verbatim from the live table
    // (canonical keys renamed for publication):
    //     brand-a|300       0.0329                  (the item is 0.329 kg)
    //     brand-b|90        0.00014                 (the item is 0.002 kg)
    //     brand-c|k6450     0.00022727272727272727  (the item is 2.75 kg)
    //
    // They CANNOT be deleted: attribute_observations is an append-only AUDIT record and trg_attr_obs_immutable
    // rejects DELETE *and* UPDATE (Rule P-3 layer 3 — it rejected this author's purge attempt, correctly). Nor
    // may we re-tag them via `formula_ver`: that column carries CONFIDENCE_FORMULA_VERSION, whose stated purpose
    // is A/B-ing a future calibrated confidence model — bumping it would assert a change to the confidence maths
    // that did not happen, on every attribute. So we cut on WHEN, which is the one fact that is actually true:
    // these rows predate the fix.
    //
    // THIS IS LOAD-BEARING, not hygiene. Fusion only fires on >=2 DISTINCT values, so pre-fix the poison mostly
    // slept. Post-fix a CORRECT observation (0.329) would land beside the poisoned 0.0329, CREATE the
    // 2-distinct-value conflict that ACTIVATES fusion, and fusion could then pick the poison on host trust and
    // launder it as basis "per_unit" — which resolvePerUnitMassKg returns verbatim, ahead of every other branch.
    // Fixing the divide WITHOUT this would have made the bug worse than leaving it alone.
    //
    // Cost, stated: correct pre-cutoff observations are quarantined too. They are derived data, re-written by
    // record_outcome on the next run of that SKU, so the only loss is a little relearning. Cheap versus laundering
    // a 12,100x-wrong mass into a carbon number.
    const obs = await getPool().query<ObsRow>(
      `SELECT attr, value, source_host, confidence, note FROM attribute_observations
        WHERE canonical_key = $1 AND attr = $2 AND observed_at >= $3 ORDER BY observed_at DESC LIMIT 500`,
      [canonicalKey, NET_WEIGHT_PER_UNIT_ATTR, PACK_DIVIDE_RETIRED_AT],
    );
    if (obs.rowCount === 0 || obs.rowCount === 1) return null; // can't have 2 distinct values from <2 observations
    // GA-0159b — BASIS dimension (flag PRIM_FUSION_BASIS): a gross/pack-basis observation never fuses as a
    // peer of a net-basis one. Basis is classified from the persisted note (GA-0159a): gross iff the note hits
    // the GROSS family AND carries no net-family token (a derivation note like "SKU-as-sold net = pack weight ÷
    // pack_quantity" says 'net' → neutral; a bare "from carton label" → gross). Mirror of the canonical
    // runtime class weight.mjs::GROSS_RE — keep in sync.
    const GROSS_BASIS_RE = /gross|brutto|pack|carton|box|package|verpackung|shipping|versand/i;
    const grossBasis = (note: unknown): boolean =>
      typeof note === "string" && GROSS_BASIS_RE.test(note) && !/net|netto/i.test(note);
    let rows = obs.rows;
    if (process.env.PRIM_FUSION_BASIS === "1") {
      const neutral = rows.filter((r) => !grossBasis(r.note));
      if (neutral.length >= 1 && neutral.length < rows.length) rows = neutral; // net/neutral outranks gross-basis
    }
    const cands: Candidate[] = rows.map((r) => ({
      value: r.value,
      source_host: r.source_host,
      confidence: r.confidence == null ? 0.5 : Number(r.confidence),
    }));
    const distinct = new Set(cands.map((c) => valueKey(c.value, NET_WEIGHT_PER_UNIT_ATTR)));
    if (distinct.size < 2) return null; // no genuine conflict — nothing to reconcile
    const hosts = [...new Set(cands.map((c) => c.source_host).filter((h): h is string => Boolean(h)))];
    const trust = trustLookup(await loadSelectionTrust(hosts));
    const r = resolveField(cands, trust, NET_WEIGHT_PER_UNIT_ATTR);
    if (!r) return null;
    const kg = typeof r.value === "number" ? r.value : Number(r.value);
    if (!Number.isFinite(kg) || kg <= 0) return null;
    if (r.supporters.length || r.losers.length) void updateReputation(r.supporters, r.losers);
    return { kg, supporters: r.supporters, losers: r.losers };
  } catch {
    return null; // best-effort — the caller falls back to the run's own resolved weight
  }
}
