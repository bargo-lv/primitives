// GA-0159a — observation provenance completion: (1) recordObservations persists the per-attr `note`
// (weight-basis provenance) and honors a PER-ROW extractor label (second-opinion rows: 's1'/'held_text')
// over the batch label; (2) the M-11 scrub (queue.ts::stripEngineInternal) removes the engine-internal
// `_second_opinions` carrier from every persisted/served projection while leaving other fields intact.
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ pool: { query: vi.fn(async (..._args: unknown[]) => ({ rows: [], rowCount: 0 })) } }));
vi.mock("../lib/db.js", () => ({ getPool: () => h.pool }));

import { recordObservations } from "../lib/fusion/observations.js";
import { stripEngineInternal } from "../state/queue.js";

describe("GA-0159a recordObservations — note + per-row extractor", () => {
  beforeEach(() => h.pool.query.mockClear());

  it("persists note (truncated to 500) and honors a per-row extractor over the batch label", async () => {
    const attrs = [
      { attr: "material", value: "steel", source_url: "https://a.example/p", note: "From spec table" },
      { attr: "net_weight_kg", value: 0.48, source_url: "https://b.example/p", extractor: "held_text", note: "x".repeat(600) },
      { attr: "colour", value: "black", source_url: "https://a.example/p" }, // no note → NULL
    ];
    const n = await recordObservations("run-1", "brandx|123", attrs, "agent");
    expect(n).toBe(3);
    const [sql, params] = h.pool.query.mock.calls[0]! as unknown as [string, unknown[]];
    expect(sql).toContain("note"); // the column is in the INSERT
    expect(params.length).toBe(30); // 3 rows × 10 params
    // row 1: batch extractor + note
    expect(params[5]).toBe("agent");
    expect(params[9]).toBe("From spec table");
    // row 2: per-row extractor override + truncated note
    expect(params[15]).toBe("held_text");
    expect((params[19] as string).length).toBe(500);
    // row 3: no note → null
    expect(params[29]).toBeNull();
  });

  it("cross-host agreement still counts second-opinion hosts (the corroboration point)", async () => {
    const attrs = [
      { attr: "net_weight_kg", value: 0.48, source_url: "https://a.example/p" },
      { attr: "net_weight_kg", value: 0.48, source_url: "https://b.example/p", extractor: "held_text" },
    ];
    await recordObservations("run-1", "brandx|123", attrs, "agent");
    const params = h.pool.query.mock.calls[0]![1] as unknown[];
    // both rows exist (2 × 10 params) — same value from two DISTINCT hosts = agreement 1 feeding confidence
    expect(params.length).toBe(20);
  });
});

describe("GA-0159a stripEngineInternal — the M-11 scrub", () => {
  it("removes _second_opinions, keeps everything else, and is identity when absent", () => {
    const result = {
      attributes: [{ attr: "material", value: "steel" }],
      weight: { kg: 1.2 },
      _second_opinions: [{ attr: "net_weight_kg", value: 0.48, extractor: "held_text" }],
    };
    const clean = stripEngineInternal(result);
    expect("_second_opinions" in clean).toBe(false);
    expect(clean.attributes).toEqual(result.attributes);
    expect(clean.weight).toEqual(result.weight);
    // the ORIGINAL is untouched (recordOutcome still consumes it after the persist seams)
    expect(Array.isArray(result._second_opinions)).toBe(true);
    // identity when the field is absent (zero-cost hot path)
    const plain = { attributes: [] as unknown[] };
    expect(stripEngineInternal(plain)).toBe(plain);
  });

  it("GA-0165 — also removes _hero_bytes (the rehost base64 never reaches a serving surface)", () => {
    const result = {
      primary_image_url: "/api/v1/media/" + "a".repeat(64),
      _hero_bytes: { sha256: "a".repeat(64), mime: "image/png", data: "Zm9v", origin_url: "https://x/s.png", our_url: "/api/v1/media/" + "a".repeat(64) },
      _second_opinions: [{ attr: "x", value: 1 }],
    };
    const clean = stripEngineInternal(result);
    expect("_hero_bytes" in clean).toBe(false);
    expect("_second_opinions" in clean).toBe(false);
    expect(clean.primary_image_url).toBe(result.primary_image_url);
    // still identity when NEITHER engine-internal field is present
    const plain2 = { media: {} };
    expect(stripEngineInternal(plain2)).toBe(plain2);
  });
});
