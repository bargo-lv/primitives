// PORT STUB — css-template hit/miss feedback (retire-on-miss). In production this is the Tier-1
// per-host structured-extractor memory (lib/css_templates.ts) — a separate subsystem, not part of the
// fusion primitive. record_outcome.ts Loop 3 needs the shape; the test suite mocks it.

export async function applyTemplateFeedback(_result: Record<string, unknown>): Promise<void> {
  // stub — template feedback is a Tier-1 optimization, never a run-finish blocker
}
