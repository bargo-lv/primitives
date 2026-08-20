// GA-0103c — deterministic per-attribute confidence (v1). Pure-function coverage.

import { describe, it, expect } from "vitest";
import { baseConfidence, attributeConfidence, CONFIDENCE_FORMULA_VERSION } from "../lib/fusion/confidence.js";

describe("GA-0103c confidence v1", () => {
  it("base — extractor classes rank importer > css-template > datasheet-url > distributor > derived", () => {
    expect(baseConfidence("importer", null)).toBe(0.9);
    expect(baseConfidence("css-template", null)).toBe(0.8);
    expect(baseConfidence("agent", "https://docs.voltano.example/x/A123.pdf")).toBe(0.85); // datasheet PDF
    expect(baseConfidence("agent", "https://distributor.example/product/123")).toBe(0.6); // generic page
    expect(baseConfidence("derived", null)).toBe(0.55);
    expect(baseConfidence("legacy", null)).toBe(0.5);
    expect(baseConfidence("agent", null)).toBe(0.5); // grounded but no citation on hand
  });

  it("datasheet detection — pdf / datasheet / datenblatt / fiche technique all read as authoritative", () => {
    for (const u of [
      "https://x/EN_010343.pdf",
      "https://x/product-datasheet.html",
      "https://x/de/datenblatt-123",
      "https://x/fiche-technique/abc",
    ]) {
      expect(baseConfidence("agent", u)).toBe(0.85);
    }
  });

  it("agreement bumps +0.1 per extra corroborating source, capped at 0.98", () => {
    const d = "https://x/a.pdf"; // base 0.85
    expect(attributeConfidence("agent", d, 0)).toBe(0.85);
    expect(attributeConfidence("agent", d, 1)).toBe(0.95);
    expect(attributeConfidence("agent", d, 2)).toBe(0.98); // 1.05 clamped
    expect(attributeConfidence("importer", null, 5)).toBe(0.98); // clamp
    expect(attributeConfidence("agent", null, -3)).toBe(0.5); // negative agreement ignored
  });

  it("formula version is stamped (calibration audit trail)", () => {
    expect(CONFIDENCE_FORMULA_VERSION).toBe("v1");
  });
});
