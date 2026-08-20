// PORT STUB — brand-source learning-loop collaborators. In production these live in lib/brand_sources.ts
// (the per-org winning-domain memory the enqueue path reads back, D-8 org-scoped) — a separate subsystem,
// not part of the fusion primitive. record_outcome.ts needs their SHAPES so its fan-out seam ports intact;
// the test suite mocks them. Only GTIN_EAN_ATTR_RE below is the real production artifact — the fusion
// identity-conflict rule (resolve-store.ts, GA-0159e scope 4) reads it.

export const GTIN_EAN_ATTR_RE = /^(gtin|ean|gtin13|gtin14|gtin12|gtin8|ean_gtin|gtin_ean|barcode)$/i; // GA-0159e scope 4 — exported for the fusion identity-conflict rule

export interface RecordWinningDomainsInput {
  orgId: string;
  runId: string;
  brand: string;
  attributes: Array<Record<string, unknown>>;
  mandatoryDomains: string[];
  fetchedButEmpty: string[];
  botWalled: string[];
  degradedDomains: string[];
}

export async function recordWinningDomains(
  _input: RecordWinningDomainsInput,
): Promise<{ applied: boolean; domains: string[] }> {
  return { applied: false, domains: [] }; // stub — the per-org domain memory is out of scope here
}

export function mandatoryDomainsFromResult(_result: Record<string, unknown>): string[] {
  return []; // stub
}

export function fetchedButEmptyDomains(_result: Record<string, unknown>): string[] {
  return []; // stub — the GA-0146e demotion signal
}

export function botWalledDomains(_result: Record<string, unknown>): string[] {
  return []; // stub — GA-0337 per-brand mirror preference
}

export function degradedTierDomainsFromResult(_result: Record<string, unknown>): string[] {
  return []; // stub — GA-0249 item 2
}

export async function recordHeroSource(_input: {
  orgId: string;
  brand: string;
  productClass: string | null;
  heroUrl: string;
  verified: boolean;
}): Promise<{ applied: boolean; host: string | null }> {
  return { applied: false, host: null }; // stub — the GA-0163h hero-host projection is out of scope here
}
