// GA-0103e — the truth-discovery resolver (pure, SR-4). Per-field conflict resolution weighted by learned
// source reputation — the canonical value is chosen by accumulated source reliability, NOT majority vote
// (Dong et al. TruthFinder/Accu lineage; research finding 6/7). Replaces the whole-card keep-best default
// for attributes: two cards can each be right about different fields, and a high-completeness card with one
// wrong value must not beat a low-completeness card with the right one.

export interface Candidate {
  value: unknown;
  source_host: string | null;
  confidence: number; // the observation's own confidence [0,1]
}

// GA-0159b (flag PRIM_FUSION_BASIS, default-OFF → byte-identical) — the "documented later refinement"
// delivered: cross-UNIT normalization so "206 g" ≡ "0.206 kg" ≡ bare "0.206" under a *_kg field. Two structural
// lanes (Rec-20 dimensional families, no vocab): (a) a value that self-describes its unit ("206 g", "58 mm")
// converts to the family's canonical base; (b) a BARE number adopts the FIELD's unit suffix ("0.206" under
// net_weight_per_unit_kg = 0.206 kg). Keys are dimension-tagged (`mass:`/`len:`) so a mass never collides with
// a bare number of another field.
const fusionBasisOn = (): boolean => process.env.PRIM_FUSION_BASIS === "1";
const MASS_UNITS: Record<string, number> = { kg: 1, g: 0.001, mg: 1e-6, t: 1000 }; // → kg
const LEN_UNITS: Record<string, number> = { mm: 1, cm: 10, m: 1000 }; // → mm
const round9 = (x: number): number => Number(x.toPrecision(9));
function dimKey(unit: string, n: number): string | null {
  if (MASS_UNITS[unit] != null) return `mass:${round9(n * MASS_UNITS[unit]!)}`;
  if (LEN_UNITS[unit] != null) return `len:${round9(n * LEN_UNITS[unit]!)}`;
  return null;
}

/** Unit-normalized comparison key for grouping "same value" candidates. Numeric-ish values compare by their
 *  number (so "0.206 kg" ≡ "0.206" ≡ 206e-3); text collapses case + whitespace. With PRIM_FUSION_BASIS armed
 *  (GA-0159b), cross-unit values in the same dimensional family also group ("206 g" ≡ "0.206 kg"; a bare number
 *  adopts `fieldName`'s unit suffix). */
export function valueKey(value: unknown, fieldName = ""): string {
  if (fusionBasisOn()) {
    const s0 = String(value ?? "").trim().toLowerCase();
    // lane (a): the value self-describes its unit — a PURE magnitude+unit form only (never prose).
    // The sign lives INSIDE the capture: "-5 kg" must key as mass:-5, never collapse into "5 kg"
    // (and must agree with lane (b), where a bare "-5" under a *_kg field keeps its sign).
    const um = s0.match(/^(-?\d+(?:[.,]\d+)?)\s*(kg|g|mg|t|mm|cm|m)\b\s*$/);
    if (um) {
      const n = Number(um[1]!.replace(",", "."));
      const k = Number.isFinite(n) ? dimKey(um[2]!, n) : null;
      if (k) return k;
    }
    // lane (b): a bare number adopts the field's unit suffix
    const suffix = String(fieldName).toLowerCase().match(/_(kg|g|mg|t|mm|cm|m)$/)?.[1];
    if (suffix && /^-?\d+(?:[.,]\d+)?$/.test(s0)) {
      const n = Number(s0.replace(",", "."));
      const k = Number.isFinite(n) ? dimKey(suffix, n) : null;
      if (k) return k;
    }
  }
  if (typeof value === "number") return String(value);
  const s = String(value ?? "").trim();
  const m = s.match(/-?\d+(?:[.,]\d+)?/);
  if (m) return String(Number(m[0]!.replace(",", ".")));
  return s.toLowerCase().replace(/\s+/g, " ");
}

/** Specificity heuristic: a more-specific value (longer, more digits/among) is preferred on a near-tie —
 *  "58 mm" over "≈60", "Screw terminals" over "Screw". Cheap proxy: string length + digit count. */
function specificity(value: unknown): number {
  const s = String(value ?? "");
  return s.length + (s.match(/\d/g)?.length ?? 0) * 2;
}

/**
 * Resolve one field from N candidate observations. `trustOf(host)` returns the source's learned trust
 * [0,1] (default 0.5 for an unknown host). Score per DISTINCT value = Σ over its supporting candidates of
 * (trust × confidence), so cross-source agreement compounds and a trusted source outweighs several weak
 * ones. Ties broken by specificity, then by the single highest-trust supporter. Returns the winning value +
 * its aggregate score + the supporting hosts (for the reputation update). Null when no candidates.
 */
export function resolveField(
  candidates: Candidate[],
  trustOf: (host: string | null) => number,
  fieldName = "", // GA-0159b — lets cross-unit valueKey give a bare number the field's unit (flag-gated)
): { value: unknown; score: number; supporters: string[]; losers: string[] } | null {
  const list = (candidates || []).filter((c) => c && c.value != null && c.value !== "");
  if (list.length === 0) return null;

  // Group by normalized value.
  const groups = new Map<string, { value: unknown; score: number; spec: number; hosts: Set<string>; maxTrust: number }>();
  for (const c of list) {
    const k = valueKey(c.value, fieldName);
    const trust = clamp01(trustOf(c.source_host));
    const conf = clamp01(Number(c.confidence) || 0.5);
    const g = groups.get(k);
    if (!g) {
      groups.set(k, { value: c.value, score: trust * conf, spec: specificity(c.value), hosts: new Set(c.source_host ? [c.source_host] : []), maxTrust: trust });
    } else {
      g.score += trust * conf;
      g.spec = Math.max(g.spec, specificity(c.value));
      if (c.source_host) g.hosts.add(c.source_host);
      g.maxTrust = Math.max(g.maxTrust, trust);
      // prefer the more-specific surface form as the display value within an agreeing group
      if (specificity(c.value) > specificity(g.value)) g.value = c.value;
    }
  }

  const ranked = [...groups.values()].sort(
    (a, b) => b.score - a.score || b.spec - a.spec || b.maxTrust - a.maxTrust,
  );
  const winner = ranked[0]!;
  const supporters = [...winner.hosts];
  const losers = ranked.slice(1).flatMap((g) => [...g.hosts]).filter((h) => !winner.hosts.has(h));
  return { value: winner.value, score: winner.score, supporters, losers };
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0));
}
