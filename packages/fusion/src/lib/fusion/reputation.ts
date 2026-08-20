// GA-0103e — source reputation: the learned per-host trust the resolver weights conflicts by. Reads +
// online updates of source_reputation. Trust is clamped [0.05, 0.95] (a spam floor/ceiling — no source is
// ever fully trusted or fully ignored). Cold-start 0.5. Best-effort: a DB hiccup falls back to the neutral
// default so resolution never fails. M-11/D-6: engine-internal.

import { getPool } from "../db.js";
import { createLogger } from "../logger.js";

const log = createLogger().child({ mod: "fusion-reputation" });

const TRUST_FLOOR = 0.05;
const TRUST_CEIL = 0.95;
const COLD_START = 0.5;

// GA-0149m — adaptive learning rate. The fixed ±0.02 nudge (below) treats the 100th observation the same as
// the 1st: a well-established host still lurches on a single conflict, and a brand-new host barely moves. A
// Beta-Bernoulli posterior over the SAME (wins, conflicts_lost) counts the table already keeps replaces the
// hand-tuned step with a principled one whose EFFECTIVE step auto-anneals: trust = (wins+α)/(wins+losses+α+β).
// With α=β=1 (Laplace) the 1st win jumps trust 0.50→0.67 but the 100th barely moves it — the diminishing-return
// behaviour a fixed step lacks. Flag PRIM_ADAPTIVE_REPUTATION, default ON; setting it to 0 restores the
// byte-identical ±step UPSERT.
const PRIOR_ALPHA = Number(process.env.PRIM_REPUTATION_PRIOR_ALPHA || 1);
const PRIOR_BETA = Number(process.env.PRIM_REPUTATION_PRIOR_BETA || 1);

/** GA-0149m — the adaptive-reputation flag. Default ON; PRIM_ADAPTIVE_REPUTATION=0 restores the fixed
 *  ±0.02 nudge (byte-identical fallback). */
export const adaptiveReputationEnabled = (): boolean => process.env.PRIM_ADAPTIVE_REPUTATION !== "0";

/**
 * GA-0149m — PURE Beta-Bernoulli posterior-mean trust over the accumulated win/loss counts, clamped to the
 * spam floor/ceiling. This IS the adaptive learning rate: the marginal move from one more observation is
 * ~1/(wins+losses+α+β), so it shrinks automatically as evidence accrues (no fixed step to tune). Deterministic
 * — identical inputs give identical trust, so repeated runs converge instead of drifting on a hand nudge.
 */
export function betaBernoulliTrust(
  wins: number,
  conflictsLost: number,
  { alpha = PRIOR_ALPHA, beta = PRIOR_BETA }: { alpha?: number; beta?: number } = {},
): number {
  const w = Math.max(0, Number(wins) || 0);
  const l = Math.max(0, Number(conflictsLost) || 0);
  const denom = w + l + alpha + beta;
  if (denom <= 0) return COLD_START;
  const mean = (w + alpha) / denom;
  return Math.min(TRUST_CEIL, Math.max(TRUST_FLOOR, mean));
}

// GA-0149o — exploration policy (optimism-under-uncertainty / UCB over the domain arms). The audit's learning
// finding: selection is pure EXPLOITATION of the reputation mean, so a source that fails ONCE early is
// under-sampled forever — its mean never recovers because we stop picking it, though one early failure is weak
// evidence. The fix is an explicit exploration bonus proportional to the arm's UNCERTAINTY: an arm with few
// observations (high posterior variance) gets a bonus that keeps it in contention, so it is re-sampled and
// recovers if it is actually good. We use DETERMINISTIC UCB (mean + β·stdev) rather than stochastic Thompson /
// epsilon-greedy on purpose — the fresh union benchmark must be REPRODUCIBLE, and a random policy would inject
// run-to-run variance into the very measurement meant to judge the union (the 2-3× per-SKU variance that made the
// old small-sample A/Bs inconclusive). UCB is the same bandit family, driven by the SAME GA-0149m Beta posterior.
// β on the stdev. Default 1.0 (a standard UCB coefficient): high enough that a genuinely-uncertain arm
// outranks a heavily-sampled KNOWN-mediocre arm — the whole point of exploration is to re-look at an arm we
// know little about over one we know is average. Env-tunable; the oracle (Phase D) tunes it to the I-1 band.
const EXPLORE_BONUS = Number(process.env.PRIM_EXPLORE_BONUS || 1.0);

/** GA-0149o — the exploration flag. Default ON; PRIM_EXPLORATION=0 restores pure-mean exploitation
 *  (byte-identical fallback). */
export const explorationEnabled = (): boolean => process.env.PRIM_EXPLORATION !== "0";

/**
 * GA-0149o — the Beta(wins+α, losses+β) posterior STANDARD DEVIATION: the arm's uncertainty. Var =
 * αβ / ((α+β)²(α+β+1)); stdev = √Var. Shrinks ~1/√n as evidence accrues (a well-sampled arm has near-zero
 * uncertainty → no exploration bonus; a barely-seen arm has high uncertainty → a large bonus). Pure/deterministic.
 */
export function betaBernoulliStdev(
  wins: number,
  conflictsLost: number,
  { alpha = PRIOR_ALPHA, beta = PRIOR_BETA }: { alpha?: number; beta?: number } = {},
): number {
  const a = Math.max(0, Number(wins) || 0) + alpha;
  const b = Math.max(0, Number(conflictsLost) || 0) + beta;
  const s = a + b;
  const varr = (a * b) / (s * s * (s + 1));
  return Math.sqrt(Math.max(0, varr));
}

/**
 * GA-0149o — the UCB exploration trust: posterior mean + β·stdev, clamped to the spam floor/ceiling. This is the
 * value the selector ranks by WHEN exploration is on. A fail-once-early arm has a depressed mean but HIGH stdev,
 * so its exploration trust stays competitive → it is re-sampled → recovers if genuinely good (the exact bug the
 * audit named). `bonus` (β) tunes the exploration/exploitation trade-off; 0 collapses to pure exploitation.
 */
export function explorationTrust(
  wins: number,
  conflictsLost: number,
  { bonus = EXPLORE_BONUS, alpha = PRIOR_ALPHA, beta = PRIOR_BETA }: { bonus?: number; alpha?: number; beta?: number } = {},
): number {
  const mean = betaBernoulliTrust(wins, conflictsLost, { alpha, beta });
  const stdev = betaBernoulliStdev(wins, conflictsLost, { alpha, beta });
  return Math.min(TRUST_CEIL, Math.max(TRUST_FLOOR, mean + bonus * stdev));
}

/**
 * Bulk-load trust for a set of hosts → Map(host → trust). Unknown hosts are absent (caller defaults 0.5).
 * GA-0149m — `keyDim` selects the reputation dimension via the existing `(host, brand)` compound key: '' is
 * the global row (today's behaviour); a per-category/per-brand key isolates trust for that segment (a host
 * good for electrical spec tables may be noise for food). Default '' → identical query to before.
 */
export async function loadTrust(hosts: string[], keyDim = ""): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const uniq = [...new Set(hosts.filter(Boolean))];
  if (uniq.length === 0) return map;
  try {
    const res = await getPool().query<{ host: string; trust: string }>(
      `SELECT host, trust FROM source_reputation WHERE brand = $2 AND host = ANY($1)`,
      [uniq, keyDim],
    );
    for (const r of res.rows) map.set(r.host, Number(r.trust));
  } catch {
    /* neutral default for every host on failure */
  }
  return map;
}

/**
 * GA-0149o — bulk-load the UCB EXPLORATION trust for a set of hosts. Reads the raw (wins, conflicts_lost)
 * counts the GA-0149m posterior is built from and returns `mean + β·stdev` per host, so an under-sampled /
 * fail-once-early host ranks competitively and gets re-sampled. Drop-in for `loadTrust` (same Map shape) — the
 * caller uses it only when `explorationEnabled()`. Unknown hosts absent → cold-start (which itself carries the
 * max prior uncertainty, so a never-seen host is naturally explorable). Best-effort.
 */
export async function loadTrustExploration(hosts: string[], keyDim = ""): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const uniq = [...new Set(hosts.filter(Boolean))];
  if (uniq.length === 0) return map;
  try {
    const res = await getPool().query<{ host: string; wins: string; conflicts_lost: string }>(
      `SELECT host, wins, conflicts_lost FROM source_reputation WHERE brand = $2 AND host = ANY($1)`,
      [uniq, keyDim],
    );
    for (const r of res.rows) map.set(r.host, explorationTrust(Number(r.wins), Number(r.conflicts_lost)));
  } catch {
    /* neutral default for every host on failure */
  }
  return map;
}

/** A trustOf(host) closure over a preloaded map, defaulting unknown/absent hosts to cold-start. */
export function trustLookup(map: Map<string, number>): (host: string | null) => number {
  return (host) => (host && map.has(host) ? map.get(host)! : COLD_START);
}

/** Online update after a resolution: winners' hosts gain, overruled hosts lose. Trust nudges toward 1/0 by
 *  a small step and re-clamps — OR, when GA-0149m adaptive mode is on, is recomputed as the Beta-Bernoulli
 *  posterior over the updated counts (no fixed step). Append-free UPSERT (mutable learning state, not an audit
 *  record). `keyDim` writes to the same compound dimension loadTrust reads. Best-effort — never throws into a
 *  finish path. */
export async function updateReputation(winners: string[], losers: string[], step = 0.02, keyDim = ""): Promise<void> {
  const rows: Array<{ host: string; win: boolean }> = [...new Set(winners.filter(Boolean))].map((h) => ({ host: h, win: true }));
  for (const h of new Set(losers.filter(Boolean))) if (!winners.includes(h)) rows.push({ host: h, win: false });
  if (rows.length === 0) return;
  const adaptive = adaptiveReputationEnabled();
  try {
    const pool = getPool();
    await Promise.all(
      rows.map((r) => {
        const winInc = r.win ? 1 : 0;
        const lossInc = r.win ? 0 : 1;
        // Cold-start trust for a brand-new row: adaptive → posterior over just this observation; else ±step.
        const seedTrust = adaptive
          ? betaBernoulliTrust(winInc, lossInc)
          : r.win
            ? Math.min(TRUST_CEIL, COLD_START + step)
            : Math.max(TRUST_FLOOR, COLD_START - step);
        // GA-0162c — PARAM SET IS PER-PATH. Every placeholder passed MUST be referenced by the chosen
        // expression: Postgres infers a parameter's type from its USE, so shipping an unreferenced param
        // hard-errors with `could not determine data type of parameter $N`. The old code passed ONE
        // 10-param array for BOTH branches, so in adaptive mode (the DEFAULT) the fixed-step-only $7 was
        // never referenced → EVERY reputation write threw → the bare `catch {}` swallowed it → the table
        // stayed empty forever (and with it: candidateHosts() never fired, so the CSS-template distillation
        // and the zero-LLM extraction path NEVER ran, and loadTrust() always returned an empty map).
        // Adaptive: $1..$6 + $7=PRIOR_ALPHA, $8=PRIOR_BETA, $9=keyDim. Fixed-step: $1..$6 + $7=±step, $8=keyDim.
        const trustExpr = adaptive
          ? `LEAST($5, GREATEST($6, (
               (source_reputation.wins + $2)::numeric + $7
             ) / NULLIF((source_reputation.wins + $2) + (source_reputation.conflicts_lost + $3) + $7 + $8, 0)))`
          : `LEAST($5, GREATEST($6, source_reputation.trust + $7))`;
        const keyDimParam = adaptive ? "$9" : "$8";
        const params = adaptive
          ? [r.host, winInc, lossInc, seedTrust, TRUST_CEIL, TRUST_FLOOR, PRIOR_ALPHA, PRIOR_BETA, keyDim]
          : [r.host, winInc, lossInc, seedTrust, TRUST_CEIL, TRUST_FLOOR, r.win ? step : -step, keyDim];
        return pool.query(
          `INSERT INTO source_reputation (host, brand, wins, conflicts_lost, trust, updated_at)
             VALUES ($1, ${keyDimParam}, $2, $3, $4, NOW())
           ON CONFLICT (host, brand) DO UPDATE SET
             wins = source_reputation.wins + $2,
             conflicts_lost = source_reputation.conflicts_lost + $3,
             trust = ${trustExpr},
             updated_at = NOW()`,
          params,
        );
      }),
    );
  } catch (err) {
    // GA-0162c — NEVER swallow silently. A dead learning seam must be VISIBLE (the vision-phash lesson:
    // a silent graceful fallback kept a feature off for weeks). Best-effort still — we never fail a finish
    // path on learning — but it is now LOUD.
    log.error(
      { err: err instanceof Error ? err.message : String(err), hosts: rows.length, adaptive },
      "source-reputation learning write FAILED — the trust/distillation loop is not learning (GA-0162c)",
    );
  }
}
