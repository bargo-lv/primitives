// PORT EXTRACT — in production this function lives in state/queue.ts (the enrichment worker, >1,000 lines).
// Only the M-11 engine-internal scrub belongs to the fusion primitive: it is the counterpart of the
// `_second_opinions` carrier recordOutcome consumes (observations.ts persists them into the observation
// store; the queue's persist seams write THIS scrubbed copy so the carrier never reaches a serving surface).

/**
 * GA-0159a — M-11 scrub for ENGINE-INTERNAL result fields. `_second_opinions` (same-run agreeing/conflicting
 * reads for the fusion observation store) rides the runtime→api result payload so recordOutcome can persist
 * observations — but it must NEVER reach a persisted/served projection (the enrichment_result artefact and the
 * cross-tenant cache blob ARE serving surfaces). Both persist seams write this scrubbed copy; the in-memory
 * `result` keeps the field until recordOutcome (which runs after both) consumes it. Exported for the scrub test.
 */
export function stripEngineInternal<T extends Record<string, unknown>>(result: T): T {
  if (!result || typeof result !== "object") return result;
  // GA-0159a `_second_opinions` (fusion observations) + GA-0165 `_hero_bytes` + GA-0196 `_document_bytes`
  // (the rehost base64 the api PUTs to the CAS then scrubs) are engine-internal — none may reach the
  // persisted artefact or the cross-tenant cache blob (both are serving surfaces). M-11/D-6.
  if (!("_second_opinions" in result) && !("_hero_bytes" in result) && !("_document_bytes" in result)) return result;
  const { _second_opinions: _drop1, _hero_bytes: _drop2, _document_bytes: _drop3, ...clean } = result as Record<string, unknown>;
  return clean as T;
}
