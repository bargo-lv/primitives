// GA-0162c — the reputation-write PARAM-COHERENCE regression pin (the postmortem in the README's receipts).
// The bug class this guards: Postgres infers a parameter's type from its USE, so a param array that ships an
// UNREFERENCED placeholder hard-errors with `could not determine data type of parameter $N` — and because the
// learning write is best-effort, that error is caught, so the only visible symptom is a reputation table that
// never fills. The invariant pinned here: for EVERY updateReputation statement, in BOTH branches, the SQL
// references exactly $1..$N contiguously where N = params.length — no unreferenced trailing param (the
// original bug), no referenced-but-missing param either.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createMemoryPool, setPool, type PoolLike } from "../lib/db.js";
import { updateReputation } from "../lib/fusion/reputation.js";

type MemoryPool = PoolLike & { calls: Array<{ sql: string; params: unknown[] }> };

/** Distinct $N placeholders referenced by a statement, ascending. */
function referencedPlaceholders(sql: string): number[] {
  return [...new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
}

function expectCoherent(pool: MemoryPool): void {
  expect(pool.calls.length).toBeGreaterThan(0);
  for (const q of pool.calls) {
    const refs = referencedPlaceholders(q.sql);
    // contiguous $1..$N, N = params.length — nothing unreferenced, nothing missing
    expect(refs).toEqual(Array.from({ length: q.params.length }, (_, i) => i + 1));
  }
}

describe("GA-0162c updateReputation param coherence (per-path param sets)", () => {
  let pool: MemoryPool;
  const prev = process.env.PRIM_ADAPTIVE_REPUTATION;

  beforeEach(() => {
    pool = createMemoryPool();
    setPool(pool);
  });
  afterEach(() => {
    setPool(createMemoryPool()); // restore the default seam for other tests
    if (prev === undefined) delete process.env.PRIM_ADAPTIVE_REPUTATION;
    else process.env.PRIM_ADAPTIVE_REPUTATION = prev;
  });

  it("ADAPTIVE (the default path): every statement references exactly its own params, $1..$N contiguous", async () => {
    delete process.env.PRIM_ADAPTIVE_REPUTATION;
    await updateReputation(["winner.example"], ["loser.example"]);
    expect(pool.calls.length).toBe(2); // one UPSERT per host
    expectCoherent(pool);
  });

  it("FIXED-STEP path: same coherence (its ±step param is referenced, and only its own params ship)", async () => {
    process.env.PRIM_ADAPTIVE_REPUTATION = "0";
    await updateReputation(["winner.example"], ["loser.example"]);
    expect(pool.calls.length).toBe(2);
    expectCoherent(pool);
  });

  it("win/loss increments land per row and keyDim threads into both branches", async () => {
    delete process.env.PRIM_ADAPTIVE_REPUTATION;
    await updateReputation(["winner.example"], ["loser.example"], 0.02, "cat:electrical");
    // params: [$1 host, $2 winInc, $3 lossInc, ...] per the statement's own comment
    const byHost = new Map(pool.calls.map((q) => [q.params[0], q.params]));
    expect(byHost.get("winner.example")!.slice(1, 3)).toEqual([1, 0]);
    expect(byHost.get("loser.example")!.slice(1, 3)).toEqual([0, 1]);
    for (const q of pool.calls) expect(q.params).toContain("cat:electrical");
    expectCoherent(pool); // keyDim variant stays coherent too
  });

  it("a host that both won and lost writes ONCE, as a winner", async () => {
    delete process.env.PRIM_ADAPTIVE_REPUTATION;
    await updateReputation(["both.example"], ["both.example"]);
    expect(pool.calls.length).toBe(1);
    expect(pool.calls[0]!.params.slice(0, 3)).toEqual(["both.example", 1, 0]);
  });
});
