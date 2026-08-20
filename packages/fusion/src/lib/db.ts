// PORT SEAM — in production this module wraps a pg Pool over the engine database (getPool() → pg.Pool).
// For the standalone package the pool is a small injected interface: setPool() installs any implementation;
// the default is an in-memory pool that returns zero rows and accepts every write, which makes the fusion
// modules' best-effort branches behave exactly like the production "DB hiccup → neutral default" paths.

export interface QueryResultLike<R = Record<string, unknown>> {
  rows: R[];
  rowCount: number;
}

export interface PoolLike {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResultLike<R>>;
}

/** An in-memory PoolLike that records every statement (inspectable in tests) and returns no rows. */
export function createMemoryPool(): PoolLike & { calls: Array<{ sql: string; params: unknown[] }> } {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResultLike<R>> {
      calls.push({ sql, params });
      return { rows: [] as R[], rowCount: 0 };
    },
  };
}

let pool: PoolLike = createMemoryPool();

/** Inject a pool implementation (a real client, or a test double). */
export function setPool(p: PoolLike): void {
  pool = p;
}

export function getPool(): PoolLike {
  return pool;
}
