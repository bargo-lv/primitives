// GA-0103c — the append-only write path for the per-attribute provenance store.
//
// One row per GROUNDED attribute of a fresh result (source × extractor observation). Dual-write: the
// enrichment_cache.result blob remains the serving projection; this is the truth it derives from. The write
// is a NON-BLOCKING tail — a run is durably DONE regardless of whether observations persisted (they are an
// analytics/fusion substrate, not the serving path). Deterministic (SR-4). M-11: never customer-surfaced.

import { getPool } from "../db.js";
import { attributeConfidence, CONFIDENCE_FORMULA_VERSION } from "./confidence.js";

type Attr = { attr?: unknown; value?: unknown; source_url?: unknown; note?: unknown; extractor?: unknown };

// GA-0159a — provenance completion: the per-attr `note` (weight-basis phrases: "per-metre × length",
// "Gewichtbezugsmenge 1", "net weight per item") is persisted (truncated) instead of dropped, and a row may
// carry its OWN extractor label ('s1' | 'held_text' | 'deterministic' — second-opinion rows) overriding the
// batch label — the Knowledge-Vault extractor dimension the batch-level "agent" flatten erased.
const NOTE_MAX = 500;
function noteOf(a: Attr): string | null {
  const n = typeof a?.note === "string" ? a.note.trim() : "";
  return n ? n.slice(0, NOTE_MAX) : null;
}

/** The host of a URL, or null (denormalized for the GA-0103e reputation join). */
function hostOf(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Normalized value key for cross-source AGREEMENT counting within THIS result set (string form, trimmed,
 *  lowercased, whitespace-collapsed). Numeric-ish values compare by their numeric value so "0.206" == "0.206". */
function agreementKey(attr: string, value: unknown): string {
  const n = typeof value === "number" ? value : Number(String(value).replace(/[^0-9.-]/g, ""));
  const norm = Number.isFinite(n) && String(value).trim() !== "" ? String(n) : String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  return `${attr}::${norm}`;
}

/**
 * Record one observation per grounded attribute. `extractor` labels the batch's origin ('agent' for a normal
 * run, 'rescue' for a document rescue, 'importer' for importer-submitted, 'legacy' for backfill). Confidence
 * is the deterministic v1 prior, bumped by intra-result agreement (how many OTHER attributes in THIS result
 * carry the same value from a DIFFERENT host — a cheap same-run corroboration signal). Best-effort; swallows
 * errors so a finish path never fails on it.
 */
export async function recordObservations(
  runId: string | null,
  canonicalKey: string,
  attributes: Attr[],
  extractor = "agent",
): Promise<number> {
  if (!canonicalKey || !Array.isArray(attributes) || attributes.length === 0) return 0;

  // Count DISTINCT hosts per (attr, normalized value) so a value corroborated by 2+ hosts gets an agreement
  // bump. Only cross-HOST agreement counts (the same host twice is not independent corroboration).
  const hostsByValue = new Map<string, Set<string>>();
  for (const a of attributes) {
    const attr = String(a?.attr ?? "");
    if (!attr || a?.value == null || a.value === "") continue;
    const host = hostOf(a?.source_url) ?? "(none)";
    const k = agreementKey(attr, a.value);
    if (!hostsByValue.has(k)) hostsByValue.set(k, new Set());
    hostsByValue.get(k)!.add(host);
  }

  const rows: Array<[string, string, string, string | null, string | null, string, string | null, number, string, string | null]> = [];
  for (const a of attributes) {
    const attr = String(a?.attr ?? "");
    if (!attr || a?.value == null || a.value === "") continue;
    const sourceUrl = typeof a?.source_url === "string" ? a.source_url : null;
    const host = hostOf(sourceUrl);
    const distinctHosts = hostsByValue.get(agreementKey(attr, a.value))?.size ?? 1;
    const agreement = Math.max(0, distinctHosts - 1); // 0 when only one host carried it
    // GA-0159a — a second-opinion row carries its OWN extractor label; plain rows inherit the batch label.
    const rowExtractor = typeof a?.extractor === "string" && a.extractor ? a.extractor : extractor;
    const confidence = attributeConfidence(rowExtractor, sourceUrl, agreement);
    rows.push([canonicalKey, attr, JSON.stringify(a.value), sourceUrl, host, rowExtractor, runId, confidence, CONFIDENCE_FORMULA_VERSION, noteOf(a)]);
  }
  if (rows.length === 0) return 0;

  try {
    // One multi-row INSERT (append-only; the immutability trigger guards UPDATE/DELETE, never INSERT).
    const values: string[] = [];
    const params: unknown[] = [];
    rows.forEach((r, i) => {
      const b = i * 10;
      values.push(`($${b + 1},$${b + 2},$${b + 3}::jsonb,$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10})`);
      params.push(...r);
    });
    await getPool().query(
      `INSERT INTO attribute_observations
         (canonical_key, attr, value, source_url, source_host, extractor, run_id, confidence, formula_ver, note)
       VALUES ${values.join(",")}`,
      params,
    );
    return rows.length;
  } catch {
    return 0; // best-effort — never fail a finish path on the fusion substrate
  }
}
