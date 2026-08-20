// GA-0355 — per-unit mass resolution, relocated out of the CO₂ tree.
//
// This lived in the CO₂ engine module but has ZERO CO₂ dependency and runs on EVERY enrichment run:
// `learning/record_outcome.ts` and the worker queue both call it to write the `net_weight_per_unit_kg`
// observation that feeds cross-run weight fusion (GA-0105a). Deleting the CO₂ tree without moving it first
// would have silently killed weight observations for every SKU — the highest-blast-radius trap in the
// CO₂ rip-out map.

/** How the per-unit mass was arrived at. Retained verbatim from the CO₂-era type so persisted
 *  `weight_basis` values keep their meaning (GA-0084b). `pack_normalized` is legacy: the pack-divide was
 *  retired by GA-0176, so nothing produces it any more, but historical rows carry it. */
export type WeightBasis = "per_unit" | "pack_normalized" | "as_sold";

/**
 * The per-ITEM mass, and how we got it.
 *
 * `attrs` is retained in the signature for callers and the plausibility pass; the pack count is
 * deliberately NOT read any more (GA-0176 — `weight.kg` IS the per-item mass, so there is no divisor).
 */
export function resolvePerUnitMassKg(
  rec: Record<string, unknown>,
  _attrs: Array<{ attr?: unknown; value?: unknown }>,
): { kg: number | null; basis: WeightBasis | undefined } {
  const wb = rec.weight as { kg?: unknown; net_weight_per_unit_kg?: unknown } | null | undefined;
  const perUnit = wb && typeof wb.net_weight_per_unit_kg === "number" ? wb.net_weight_per_unit_kg : null;
  if (perUnit != null && perUnit > 0) return { kg: perUnit, basis: "per_unit" };
  const kg = wb && typeof wb.kg === "number" ? wb.kg : null;
  if (kg == null) return { kg: null, basis: undefined };
  return { kg, basis: "as_sold" };
}
