// GA-0103d — gap computation: known anchors + gap list + proven seed URLs from a partial cached card.
//
// PORT SEAM — in production the missing-field sets come from the engine's completeness scorer
// (completenessForEnrichmentData over the per-category spec matrix); that subsystem is out of scope for this
// package, so each fixture below supplies the report the scorer produced for its card as plain data
// (gaps.ts's `opts.completeness`). The scorer-internal behaviours these tests used to pin transitively —
// e.g. the demotion guard that keeps a contract column named `brand` from masking a genuinely-missing
// required `brand` — stay pinned in the production suite; only the gaps-side logic is under test here.
import { describe, it, expect } from "vitest";
import { computeGapBundle, type CompletenessLevel, type CompletenessReport } from "../lib/fusion/gaps.js";

// PORT STUB — the export-side target-contract projection (contractToOverrides, GA-0258): a locked contract
// column becomes a completeness override at its inferred level. gaps.ts only reads the KEYS (the customer's
// own column names); the level drives the production scorer.
type TargetContract = { standard_id: string | null; columns: Array<{ name: string; required_inferred: boolean }> };
function contractToOverrides(contract: TargetContract): Record<string, CompletenessLevel> {
  const out: Record<string, CompletenessLevel> = {};
  for (const col of contract.columns) out[col.name] = col.required_inferred ? "required" : "expected";
  return out;
}

// A partial contactor-shaped card: attributes + weight, but NO dimensions, NO image, NO EAN.
function partialBlob(): Record<string, unknown> {
  return {
    attributes: [
      { attr: "brand", value: "Voltra", source_url: "https://docs.voltano.example/x/A700.pdf" },
      { attr: "mpn", value: "010343", source_url: "https://docs.voltano.example/x/A700.pdf" },
      { attr: "product_name", value: "VMC-01-G", source_url: "https://int.partsdrop.example/p/1" },
      { attr: "coil_voltage", value: "24 V DC", source_url: "https://docs.voltano.example/x/A700.pdf" },
      { attr: "net_weight_kg", value: 0.206, source_url: "https://docs.voltano.example/x/A700.pdf" },
    ],
    primary_image_url: null,
    logistics: { weight: { value: 0.206 }, dimensions: null },
    description: "A compact 3-pole mini contactor.",
  };
}

// What the production scorer reports for partialBlob(): required identity/logistics fields missing, the
// content block missing at 'expected' level; not ready. (primary_image is deliberately NOT in the sets —
// computeGapBundle adds it as an explicit first-class gap itself.)
function partialReport(): CompletenessReport {
  return { ready: false, missing_required: ["ean", "category", "dimensions"], missing_expected: ["content"] };
}

const COMPLETE_REPORT: CompletenessReport = { ready: true, missing_required: [], missing_expected: [] };

describe("GA-0103d computeGapBundle", () => {
  it("returns known anchors, a gap list, and proven seed URLs for a partial card", () => {
    const b = computeGapBundle(partialBlob(), ["int.partsdrop.example"], { completeness: partialReport() });
    expect(b).not.toBeNull();
    // known anchors: the grounded attributes with their sources
    expect(b!.known.map((k) => k.attr)).toContain("net_weight_kg");
    expect(b!.known.find((k) => k.attr === "coil_voltage")?.source_url).toContain("voltano");
    // gaps: the missing fields incl. the explicit image gap
    expect(b!.gaps).toContain("primary_image");
    // seeds: the proven source URLs, deduped, capped
    expect(b!.seeds.some((s) => s.includes("voltano"))).toBe(true);
    expect(b!.seeds.length).toBeLessThanOrEqual(8);
  });

  it("a genuinely complete card ⇒ null (nothing to hunt, skip gap-hunt)", () => {
    const complete = {
      attributes: [
        { attr: "brand", value: "Voltra" }, { attr: "mpn", value: "010343" },
        { attr: "product_name", value: "VMC" }, { attr: "category", value: "Mini Contactors" },
        { attr: "degree_of_protection", value: "IP20" }, { attr: "coil_voltage", value: "24 V DC" },
        { attr: "rated_operational_current_ac3_400v", value: 9 }, { attr: "ean", value: "5901234123457" },
        ...Array.from({ length: 20 }, (_, i) => ({ attr: `spec_${i}`, value: i })),
      ],
      primary_image_url: "https://img.example/hero.jpg",
      description: "A compact 3-pole mini contactor with 24 V DC coil for motor starting.",
      content: { seo_keywords: { primary: ["x"] }, descriptions: { meta_description: "m", short_description: "s", full_description: "f" } },
      weight: { status: "direct", kg: 0.206 },
      logistics: { weight: { value: 0.206 }, dimensions: { height: 58, width: 45, length: 54 } },
    };
    expect(computeGapBundle(complete as never, [], { completeness: COMPLETE_REPORT })).toBeNull();
  });

  it("seeds prefer attribute source URLs, then learned domains, deduped", () => {
    const b = computeGapBundle(partialBlob(), ["int.partsdrop.example", "docs.voltano.example"], { completeness: partialReport() });
    // voltano already present as an attr source → the learned bare domain must not double it
    const docsCount = b!.seeds.filter((s) => s.includes("docs.voltano.example")).length;
    expect(docsCount).toBe(1);
  });
});

// GA-0156b — progressive warm-start frontier: a COMPLETE card still yields a targeted bundle when a present
// field is low-confidence, so the paid progressive re-run re-verifies ONLY the shaky field(s), never blind.
describe("GA-0156b computeGapBundle — confidence frontier (progressive warm-start)", () => {
  // A complete, ready+image card whose `coil_voltage` was grounded but only weakly (conf 0.42).
  function completeButShaky(): Record<string, unknown> {
    return {
      attributes: [
        { attr: "brand", value: "Voltra", confidence: 0.9 }, { attr: "mpn", value: "010343", confidence: 0.95 },
        { attr: "product_name", value: "VMC", confidence: 0.9 }, { attr: "category", value: "Mini Contactors", confidence: 0.85 },
        { attr: "degree_of_protection", value: "IP20", confidence: 0.8 },
        { attr: "coil_voltage", value: "24 V DC", confidence: 0.42, source_url: "https://weak.example/p" }, // SHAKY
        { attr: "rated_operational_current_ac3_400v", value: 9, confidence: 0.8 }, { attr: "ean", value: "5901234123457", confidence: 0.88 },
        ...Array.from({ length: 20 }, (_, i) => ({ attr: `spec_${i}`, value: i, confidence: 0.8 })),
      ],
      primary_image_url: "https://img.example/hero.jpg",
      description: "A compact 3-pole mini contactor with 24 V DC coil for motor starting.",
      content: { seo_keywords: { primary: ["x"] }, descriptions: { meta_description: "m", short_description: "s", full_description: "f" } },
      weight: { status: "direct", kg: 0.206 },
      logistics: { weight: { value: 0.206 }, dimensions: { height: 58, width: 45, length: 54 } },
    };
  }

  it("minConfidence UNSET ⇒ a complete card is still null (byte-identical to the GA-0103d path)", () => {
    expect(computeGapBundle(completeButShaky() as never, [], { completeness: COMPLETE_REPORT })).toBeNull();
  });

  it("minConfidence:0.7 ⇒ the shaky field becomes a frontier gap AND is excluded from `known`", () => {
    const b = computeGapBundle(completeButShaky() as never, [], { completeness: COMPLETE_REPORT, minConfidence: 0.7 });
    expect(b).not.toBeNull();
    expect(b!.gaps).toContain("coil_voltage"); // re-verify target
    expect(b!.known.map((k) => k.attr)).not.toContain("coil_voltage"); // never anchor-lock a shaky field
    expect(b!.known.map((k) => k.attr)).toContain("mpn"); // a high-confidence field stays a locked anchor
  });

  it("minConfidence:0.7 with every field confident ⇒ null (nothing shaky, nothing missing)", () => {
    const solid = completeButShaky() as Record<string, unknown>;
    (solid.attributes as Array<{ attr: string; confidence: number }>).forEach((a) => { if (a.attr === "coil_voltage") a.confidence = 0.9; });
    expect(computeGapBundle(solid as never, [], { completeness: COMPLETE_REPORT, minConfidence: 0.7 })).toBeNull();
  });
});

// GA-0258 — the customer's target-profile columns, projected via contractToOverrides, widen the gap-hunt
// vocabulary. In production the scorer folds the overrides into its missing sets; here that fold is
// represented by the fixture report carrying the contract's column (see PORT SEAM header).
describe("GA-0258 computeGapBundle — target-profile contract overrides widen the gap vocabulary", () => {
  const contract: TargetContract = {
    standard_id: null,
    columns: [{ name: "Cord Length", required_inferred: true }],
  };
  // partialReport() + the contract's own required column, as the production scorer reports it under overrides.
  const partialReportWithContract = (): CompletenessReport => {
    const r = partialReport();
    return { ...r, missing_required: [...r.missing_required, "Cord Length"] };
  };

  it("a locked profile's named column that the card never grounded becomes a gap-hunt target", () => {
    const b = computeGapBundle(partialBlob(), ["int.partsdrop.example"], {
      completeness: partialReportWithContract(),
      overrides: contractToOverrides(contract),
    });
    expect(b).not.toBeNull();
    expect(b!.gaps).toContain("Cord Length"); // the customer's own column name, verbatim
  });

  it("a card that already has an otherwise-complete profile still hunts the customer's un-grounded column (required override flips ready→false)", () => {
    // The "genuinely complete" card from the first describe block, but the customer's target schema names a
    // column ("Cord Length") this card never grounds — the override-widened report must still surface it.
    const complete: Record<string, unknown> = {
      attributes: [
        { attr: "brand", value: "Voltra" }, { attr: "mpn", value: "010343" },
        { attr: "product_name", value: "VMC" }, { attr: "category", value: "Mini Contactors" },
        { attr: "degree_of_protection", value: "IP20" }, { attr: "coil_voltage", value: "24 V DC" },
        { attr: "rated_operational_current_ac3_400v", value: 9 }, { attr: "ean", value: "5901234123457" },
        ...Array.from({ length: 20 }, (_, i) => ({ attr: `spec_${i}`, value: i })),
      ],
      primary_image_url: "https://img.example/hero.jpg",
      description: "A compact 3-pole mini contactor with 24 V DC coil for motor starting.",
      content: { seo_keywords: { primary: ["x"] }, descriptions: { meta_description: "m", short_description: "s", full_description: "f" } },
      weight: { status: "direct", kg: 0.206 },
      logistics: { weight: { value: 0.206 }, dimensions: { height: 58, width: 45, length: 54 } },
    };
    // Without the contract this card is complete (null, nothing to hunt) — pinned by the existing test above.
    expect(computeGapBundle(complete, [], { completeness: COMPLETE_REPORT })).toBeNull();
    const b = computeGapBundle(complete, [], {
      completeness: { ready: false, missing_required: ["Cord Length"], missing_expected: [] },
      overrides: contractToOverrides(contract),
    });
    expect(b).not.toBeNull();
    expect(b!.gaps).toContain("Cord Length");
  });

  it("no overrides (undefined) ⇒ byte-identical to pre-GA-0258 behaviour (Acceptance item 4)", () => {
    const withoutOverrides = computeGapBundle(partialBlob(), ["int.partsdrop.example"], { completeness: partialReport() });
    const withUndefinedOverrides = computeGapBundle(partialBlob(), ["int.partsdrop.example"], { completeness: partialReport(), overrides: undefined });
    expect(withUndefinedOverrides).toEqual(withoutOverrides);
  });

  it("empty overrides object ⇒ also byte-identical (a resolved-but-contract-less lookup)", () => {
    const withoutOverrides = computeGapBundle(partialBlob(), ["int.partsdrop.example"], { completeness: partialReport() });
    const withEmptyOverrides = computeGapBundle(partialBlob(), ["int.partsdrop.example"], { completeness: partialReport(), overrides: {} });
    expect(withEmptyOverrides).toEqual(withoutOverrides);
  });
});

// GA-0259 — `contractColumns` is a DELIBERATE subset of `gaps`: only the names the customer's own locked
// contract contributed, never the default-matrix's own missing fields. This is what lets the runtime tell
// "one of the customer's own columns" apart from "an ordinary universal-contract field" on ANY gap-hunt
// dispatch — critical because gap-hunt fires on every incomplete/progressive re-run, contract or not.
describe("GA-0259 computeGapBundle — contractColumns is a subset of gaps, never all of it", () => {
  const contract: TargetContract = {
    standard_id: null,
    columns: [{ name: "Cord Length", required_inferred: true }],
  };
  const partialReportWithContract = (): CompletenessReport => {
    const r = partialReport();
    return { ...r, missing_required: [...r.missing_required, "Cord Length"] };
  };

  it("with a contract in force, contractColumns names ONLY the contract's own column, not the other gaps", () => {
    const b = computeGapBundle(partialBlob(), ["int.partsdrop.example"], {
      completeness: partialReportWithContract(),
      overrides: contractToOverrides(contract),
    });
    expect(b).not.toBeNull();
    expect(b!.gaps).toContain("primary_image"); // an ordinary default-matrix gap, also present
    expect(b!.gaps).toContain("Cord Length"); // the contract's own column
    expect(b!.contractColumns).toEqual(["Cord Length"]);
    expect(b!.contractColumns).not.toContain("primary_image"); // the default-matrix gap must NOT leak in
  });

  it("no overrides at all ⇒ contractColumns is absent (undefined) — the ordinary gap-hunt case", () => {
    const b = computeGapBundle(partialBlob(), ["int.partsdrop.example"], { completeness: partialReport() });
    expect(b).not.toBeNull();
    expect(b!.gaps).toContain("primary_image"); // this run genuinely has gaps (gap-hunt fires)
    expect(b!.contractColumns).toBeUndefined(); // but NONE of them are a customer contract column
  });

  it("empty overrides object ⇒ contractColumns is also absent", () => {
    const b = computeGapBundle(partialBlob(), ["int.partsdrop.example"], { completeness: partialReport(), overrides: {} });
    expect(b).not.toBeNull();
    expect(b!.contractColumns).toBeUndefined();
  });

  it("a contract column already grounded (not a gap) is excluded from contractColumns too", () => {
    // "brand" is grounded in partialBlob(); naming it in the contract must not add it to contractColumns
    // (it's not in `gaps` either — nothing to protect for a field that's already satisfied).
    const brandContract: TargetContract = { standard_id: null, columns: [{ name: "brand", required_inferred: false }] };
    const b = computeGapBundle(partialBlob(), ["int.partsdrop.example"], {
      completeness: partialReport(), // the scorer keeps a grounded `brand` out of its missing sets
      overrides: contractToOverrides(brandContract),
    });
    expect(b).not.toBeNull();
    expect(b!.gaps).not.toContain("brand"); // already grounded — the scorer's demotion guard keeps it satisfied
    expect(b!.contractColumns ?? []).not.toContain("brand");
  });
});
