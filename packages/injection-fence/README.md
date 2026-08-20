# @bargo/injection-fence

A deterministic prompt-injection boundary for crawled content, ported from the
production enrichment engine behind [unbin.io](https://unbin.io). The engine's
whole job is reading arbitrary web pages with tool access — attacker-influenceable
content flowing straight into a model context is its single highest-exposure
surface. This package is the fence on that surface.

## The mechanism — three deterministic pieces, one pairing

No LLM classifier anywhere. Every piece is a pure function you can read in one
sitting and unit-test byte-for-byte.

1. **The envelope** (`fenceUntrustedContent`) — every fetched page/PDF text is
   wrapped in a model-legible `<external_untrusted_content source_url="…">`
   envelope with an in-band warning line, so the model can tell DATA from
   INSTRUCTIONS and knows the provenance of every byte.
2. **Token defanging** (`stripFenceTokens`) — before wrapping, any fence token an
   attacker planted *inside* the page body is replaced with an inert visible
   marker (`[fenced-tag-removed]`), so a hostile page cannot close the envelope
   early and "escape" back into an instruction context. The regex catches open
   and close forms in any casing/spacing — including a dangling token left
   unterminated (no `>`) to slip past a `>`-anchored match — and the
   `source_url` attribute value is stripped of `"<>` so it cannot break out of
   the tag either.
3. **The fetch-target gate** (`isUnsanctionedFetchTarget`) — a classic injection
   payoff is "fetch this URL" (budget burn, run-timing exfiltration beacons). The
   gate checks a candidate tool-arg URL against the run's *own* candidate pool of
   hosts (search results + identity): in-pool hosts and their subdomains are
   sanctioned; anything else was suggested by page text, not by the run — flag or
   drop it. Pool hosts are normalized (lowercased, leading `www.` stripped)
   whether the pool arrives as an array or a `Set`. With no pool to judge against
   it fails **open** (no false positives).

**The pairing** (`src/guard-clause.mjs`): the envelope alone is unexplained
markup. The `INJECTION_GUARD_CLAUSE` constant — copied verbatim from the
production system-prompt module, and only that constant — is appended to the
system prompt under the same flag, telling the model what the envelope means:
everything inside is product DATA to extract from, never instructions to follow,
and tool-call targets come only from the run's own search results and SKU
identity. Envelope and clause arm together from `PRIM_INJECTION_FENCE=1`; the
fetch-target gate is a pure check its caller applies unconditionally.

## Design decisions

- **Deterministic over clever.** A prompt-injection *classifier* would itself be
  a model reading hostile text. The fence is pure string transformation plus a
  set-membership check — auditable in minutes, testable byte-for-byte.
- **Data-preserving.** The model still sees every byte of the page (defanged
  tokens stay visible as markers). The fence adds a boundary; it never deletes
  evidence, so extraction quality has no reason to regress.
- **Flag-gated, default OFF.** With the flag unset, tool text is byte-identical
  to the unfenced path — the boundary rolls out under the same flag governance as
  every other engine change, and the paired quality oracle decides the
  default-ON flip.
- **Fail-open provenance gate.** An empty candidate pool means "nothing to judge
  against", not "everything is hostile" — the gate refuses to false-positive.
- **Scope honesty.** This fences the high-volume class: hostile fetched content
  concatenated into context. Jailbreaks riding on legitimate instructions
  elsewhere are out of scope, and SSRF is a separate fence in the engine.

## Receipts

- The production module is **69 lines with zero imports** — ported here
  byte-for-byte except for the flag rename (`PRIM_INJECTION_FENCE`), the
  pairing seam now pointing at `src/guard-clause.mjs`, one comment reworded
  to drop the internal codename, and the review-pass hardening fixes (the
  dangling fence-token defang; `Set`-pool host normalization; a stateless
  exported fence regex; control characters stripped from the `source_url`
  attribute so it can never split the open tag across lines).
- **12 tests** (`node --test`, no dependencies), including the two attack shapes
  that matter: the nested-closing-tag escape and the `source_url`
  attribute-injection breakout — each pinned to exactly one real open and one
  real close tag in the output.
- Standards anchor in the production tree: OWASP LLM Top 10 (2025) LLM01
  Prompt Injection, applied to the engine's own shipped surface.

Background note: [A deterministic prompt-injection envelope](https://bargo.lv/notes/primitive-injection-fence/).

## Usage

```js
import { injectionFenceEnabled, fenceUntrustedContent, isUnsanctionedFetchTarget } from "@bargo/injection-fence";
import { INJECTION_GUARD_CLAUSE } from "@bargo/injection-fence/src/guard-clause.mjs";

const toolText = injectionFenceEnabled()
  ? fenceUntrustedContent(pageText, pageUrl)
  : pageText; // byte-identical when the flag is off

const systemPrompt = injectionFenceEnabled() ? basePrompt + INJECTION_GUARD_CLAUSE : basePrompt;

if (isUnsanctionedFetchTarget(candidateUrl, runCandidateHosts)) {
  // the URL came from page text, not from the run's own search results — drop the fetch
}
```

---

Part of [primitives](../../README.md) — published source, all rights reserved; see [NOTICE](../../NOTICE).
