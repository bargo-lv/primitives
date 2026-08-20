// GA-0103e — the pure truth-discovery resolver: trust-weighted per-field conflict resolution.
import { describe, it, expect } from "vitest";
import { resolveField, valueKey, type Candidate } from "../lib/fusion/resolve.js";

const trust = (m: Record<string, number>) => (h: string | null) => (h && h in m ? m[h]! : 0.5);

describe("GA-0103e resolveField", () => {
  it("a HIGH-trust source beats several low-trust ones (not majority vote)", () => {
    const cands: Candidate[] = [
      { value: "58", source_host: "docs.voltano.example", confidence: 0.85 }, // trusted datasheet
      { value: "60", source_host: "spam1.example", confidence: 0.6 },
      { value: "60", source_host: "spam2.example", confidence: 0.6 },
    ];
    const r = resolveField(cands, trust({ "docs.voltano.example": 0.95, "spam1.example": 0.1, "spam2.example": 0.1 }));
    expect(r!.value).toBe("58"); // trust×conf wins over two weak agreeing sources
    expect(r!.supporters).toContain("docs.voltano.example");
  });

  it("cross-source AGREEMENT compounds: two independent mid-trust sources beat one", () => {
    const cands: Candidate[] = [
      { value: "0.206", source_host: "a.example", confidence: 0.6 },
      { value: "0.206", source_host: "b.example", confidence: 0.6 },
      { value: "0.21", source_host: "c.example", confidence: 0.6 },
    ];
    const r = resolveField(cands, trust({}));
    expect(valueKey(r!.value)).toBe("0.206"); // 2×(0.5×0.6) > 1×(0.5×0.6)
    expect(r!.losers).toContain("c.example");
  });

  it("specific-over-general on a near-tie (Screw terminals > Screw)", () => {
    const cands: Candidate[] = [
      { value: "Screw", source_host: "a.example", confidence: 0.6 },
      { value: "Screw terminals", source_host: "b.example", confidence: 0.6 },
    ];
    // different normalized text values → no agreement; equal trust×conf → specificity breaks the tie
    const r = resolveField(cands, trust({}));
    expect(r!.value).toBe("Screw terminals");
  });

  it("valueKey normalizes magnitudes + case/space (0.206 kg ≡ 0.206; Screw ≡ screw)", () => {
    expect(valueKey("0.206 kg")).toBe(valueKey("0.206"));
    expect(valueKey("24 V DC")).toBe(valueKey("24"));
    expect(valueKey("Screw Terminals")).toBe(valueKey("screw terminals"));
  });

  it("empty candidates → null; single candidate → itself", () => {
    expect(resolveField([], trust({}))).toBeNull();
    expect(resolveField([{ value: "x", source_host: "a.example", confidence: 0.5 }], trust({}))!.value).toBe("x");
  });
});


// GA-0159b — cross-unit valueKey + field-suffix adoption (flag PRIM_FUSION_BASIS, default-OFF byte-identical).
describe("GA-0159b cross-unit valueKey", () => {
  const arm = () => { process.env.PRIM_FUSION_BASIS = "1"; };
  const disarm = () => { delete process.env.PRIM_FUSION_BASIS; };

  it("flag OFF: '206 g' and '0.206' do NOT group (legacy leading-magnitude, byte-identical)", () => {
    disarm();
    expect(valueKey("206 g")).toBe("206");
    expect(valueKey("0.206", "net_weight_per_unit_kg")).toBe("0.206");
    expect(valueKey("206 g")).not.toBe(valueKey("0.206", "net_weight_per_unit_kg"));
  });

  it("flag ON: '206 g' ≡ '0.206 kg' ≡ bare '0.206' under a *_kg field (mass-canonical key)", () => {
    arm();
    try {
      expect(valueKey("206 g")).toBe("mass:0.206");
      expect(valueKey("0.206 kg")).toBe("mass:0.206");
      expect(valueKey("0.206", "net_weight_per_unit_kg")).toBe("mass:0.206");
      expect(valueKey(0.206, "net_weight_per_unit_kg")).toBe("mass:0.206");
      // lengths: '58 mm' ≡ '5.8 cm'; a bare number adopts the field suffix
      expect(valueKey("58 mm")).toBe(valueKey("5.8 cm"));
      expect(valueKey("58", "width_mm")).toBe("len:58");
      // dimension tags never collide across families
      expect(valueKey("58 mm")).not.toBe(valueKey("58 g"));
      // prose with a trailing unit-ish token is NOT unit-normalized (pure magnitude+unit form only)
      expect(valueKey("approx 3 m cable")).toBe("3");
    } finally { disarm(); }
  });

  it("flag ON: a signed magnitude keeps its sign — '-5 kg' never groups with '5 kg'", () => {
    arm();
    try {
      // lane (a): the sign is part of the magnitude, not a discarded prefix
      expect(valueKey("-5 kg")).toBe("mass:-5");
      expect(valueKey("-5 kg")).not.toBe(valueKey("5 kg"));
      // lanes agree: a bare "-5" under a *_kg field keys identically to a self-described "-5 kg"
      expect(valueKey("-5", "net_weight_per_unit_kg")).toBe(valueKey("-5 kg"));
      // and sub-unit conversion carries the sign through ("-5 g" → -0.005 kg)
      expect(valueKey("-5 g")).toBe("mass:-0.005");
    } finally { disarm(); }
    // flag OFF keeps the legacy signed leading-magnitude key
    expect(valueKey("-5 kg")).toBe("-5");
  });

  it("flag ON: resolveField groups cross-unit agreement instead of splitting it (field name threaded)", () => {
    arm();
    try {
      const cands: Candidate[] = [
        { value: "206 g", source_host: "a.example", confidence: 0.6 },
        { value: "0.206", source_host: "b.example", confidence: 0.6 },
        { value: "0.32", source_host: "c.example", confidence: 0.9 },
      ];
      const r = resolveField(cands, trust({}), "net_weight_per_unit_kg");
      // two agreeing cross-unit sources (2×0.3) beat one 0.45 — agreement now compounds across units
      expect(valueKey(r!.value, "net_weight_per_unit_kg")).toBe("mass:0.206");
      expect(r!.supporters.sort()).toEqual(["a.example", "b.example"]);
    } finally { disarm(); }
  });
});
