// GA-0173 — Phase 4 learning-memory QUARANTINE (write side). PORTED SUBSET: record_outcome.ts Loop 4 needs
// policyMemoryEnabled + policyCategoryKey + recordPolicyCandidate; the promoted-store read side
// (warmStartPolicy) and the offline promotion pipeline are out of scope for the fusion primitive.

import { getPool } from "../db.js";

/**
 * policyCategoryKey(etimClassCode) — the ONE category-key definition shared by the write side
 * (record_outcome.ts Loop 4) and the enqueue-time warm-start read side. In production this rolls a raw EC
 * class code up to its ETIM GROUP via the class-resolver's mapping table (159 group values, GA-0210 item 1);
 * that table is engine data and out of scope here, so the port keys on the raw class code directly. '' (never
 * null) when the code is absent — keeps the segment key total, matching recordPolicyCandidate's own ''
 * convention for an EAN-only/unclassified SKU. Pure, deterministic (SR-4); never fabricates a group.
 */
export function policyCategoryKey(etimClassCode: string | null | undefined): string {
  return etimClassCode ? String(etimClassCode) : "";
}

/** Default OFF (`=== '1'`) — an absent/unset env var must default OFF, never ON-by-absence (the exact
 *  violation GA-0173 fixed in the findability prior). */
export function policyMemoryEnabled(): boolean {
  return process.env.PRIM_POLICY_MEMORY === "1";
}

export interface PolicyCandidateInput {
  runId: string;
  capability: string;
  /** Class CODE, or '' when unclassified/EAN-only (never null — keeps the segment key total). */
  category: string;
  canonicalKey: string | null;
  costCents: number | null;
  /** Verbatim self_heal.stopped_on — stored raw; the offline promotion pass owns the classification. */
  stoppedOn: string | null;
  completenessReady: boolean | null;
}

/**
 * recordPolicyCandidate — the quarantined shadow write. No-op (resolves immediately, never throws) when the
 * flag is off. Best-effort: a write failure is swallowed by the caller's existing non-blocking try/catch
 * (record_outcome.ts Loop 4) — this function itself still surfaces errors to that caller rather than
 * double-swallowing, so the caller's own log line stays the single place a failure is reported.
 */
export async function recordPolicyCandidate(input: PolicyCandidateInput): Promise<void> {
  if (!policyMemoryEnabled()) return;
  await getPool().query(
    `INSERT INTO policy_candidates
       (run_id, capability, category, canonical_key, cost_cents, stopped_on, completeness_ready, reward)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NULL)
     ON CONFLICT (run_id, capability) DO NOTHING`,
    [
      input.runId,
      input.capability,
      input.category || "",
      input.canonicalKey,
      input.costCents,
      input.stoppedOn,
      input.completenessReady,
    ],
  );
}
