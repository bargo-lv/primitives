# @bargo/self-verify

Citation self-verification before submit, ported from the production enrichment
engine behind [unbin.io](https://unbin.io). The engine's output contract is
citation-or-null: every scalar attribute either carries a `source_url` or is
honestly absent. A 2026-07-09 audit found the contract's blind spot — roughly
**18% of cited values were cited-but-wrong**: the model writes a plausible
number, attaches a *real* product URL, and the number is not on that page (a
transposed spec, a sibling SKU's figure, a hallucination wearing a real-looking
citation). This module closes that gap deterministically, with zero extra LLM
spend.

## The mechanism

`verifyCitedValues(attributes, evidence)` joins every cited scalar attribute
back to the evidence text the run *actually read* (text + structured evidence,
keyed by `source_url`) and applies a strict asymmetry:

- **Null only on positive contradiction.** We hold ≥40 chars of the cited
  page's text AND none of the value's significant tokens appear in it → null
  the value in place with an audit note. Absence of evidence is never a
  contradiction: a cited-but-uncached URL counts as `unverifiable` and the
  value survives untouched.
- **Token matching is format-agnostic, refutation-preserving.** Numbers match
  in dot and comma decimal forms and across grouped-thousands separators
  ("1,500" ↔ "1500" ↔ "12 345"); words ≥3 chars back up string values. A
  genuinely different number still refutes.
- **Unit-anchored scaled variants.** A model-converted value ("0.01" in a
  `*_kg` attribute) also matches the page's original-unit form — but only
  ADJACENT to its unit token ("10 g"), never as a bare number, so the scaled
  lane adds match opportunities without collapsing refutation power. A
  weight-LABEL lane handles unit-silent datasheets that state literally
  `Weight: 10`. The anchored lanes see the page through a thousands-ONLY
  separator collapse ("1.500 g" → "1500 g") that leaves decimal forms intact,
  so a page stating "1,0 g" can never verify a 10 g claim.

On top of the fidelity check sit three flag-gated identity/basis lanes:

1. **Net-vs-gross basis adjacency** (`PRIM_WEIGHT_BASIS_V2`) — a "net" weight
   whose number appears on the page *only* inside gross/package-labeled
   contexts (48-char label window) contradicts the page's own labeling → null.
2. **EAN identity gate** (`PRIM_EAN_IDENTITY_GATE`) — a barcode is an IDENTITY
   field; "printed on the cited page" is not enough (the wrong product's page
   prints *its* barcode too). Lanes: GS1 check-digit fail → null; the page's
   own JSON-LD MPN affirmatively disagrees with the input MPN and no text
   anchor → null; no identity anchor at all → null; anchored → keep. The
   anchor is always the run's INPUT identity, never the candidate barcode
   (anti-circularity). A kept barcode additionally gets a GS1 prefix-country
   vs. manufacturer-country plausibility read — downgrade-only, never a null,
   because the prefix encodes the *registration* country.
3. **Item-identity window** (`PRIM_SV_IDENTITY`) — a catalogue page's junk row
   passes citation fidelity *by construction* (another product's weight really
   is on the page). This lane requires the ±300-char window around a matched
   value occurrence to also carry the run's SKU/brand anchor; an unanchored
   value is DOWNGRADED (marked for the confidence layer), never nulled —
   absence of the anchor is suspicion, not proof of wrongness.

Two companions round out the surface: `slotProseWeightCheck` catches a
structured weight slot that contradicts the run's *own prose* computation (and
— after a production incident where a "81 kg/km" figure was promoted over a
correct 8.1 kg — may only ever offer a *reduction* for promotion), and
`scrubDroppedFromProse` removes an honestly-dropped identity value from
description/bullets so a card never asserts in prose what its attributes
declined to claim.

## Design decisions

- **Conservative by construction.** Every lane is one-directional: fidelity
  nulls only on positive contradiction; scaled/collapsed variants only ADD
  match opportunities (they can only reduce false nulls); identity-window and
  prefix findings only downgrade. The guard cannot regress a legitimately
  grounded value whose source the run didn't retain.
- **Deterministic, pure string work.** No verifier model verifying the model.
  Every check is a pure function over strings the run already holds —
  auditable line by line, unit-testable byte-for-byte, zero marginal cost.
- **Anchors are load-bearing.** A bare scaled "10" would match any page
  containing "10 A" or "10 mm"; the unit/label/identity anchors are what let
  the guard *keep* recall on correct conversions without giving up its power
  to refute wrong ones.
- **Flag governance.** The base check is default-ON with a kill switch
  (`PRIM_SELF_VERIFY=0`); each newer lane ships default-OFF behind its own
  flag so the emitted output stays byte-identical until an A/B says otherwise.
- **Structural over vocab.** Unit families key off the attribute-name suffix
  (`_kg`, `_mm`); the gross/weight word families are reused from the engine's
  existing single source; country names resolve through `Intl.DisplayNames`
  (805 unique names across 5 locales, built once at boot) rather than a
  hand-typed table.

## Receipts

- **34 tests, 485 test LOC** (`node --test`), against a 557-line module +
  248-line vendored-helpers seam. Run: `pnpm --filter @bargo/self-verify test`.
- The fixture classes are real production incidents, scrubbed: the correct
  0.01 kg falsely refuted against a "10 g" page (verifier false-negative);
  "Package 1 Weight 188.6 g" cited as net; a slot of 3.5342 kg vs the run's
  own prose computation of 1.42 kg; the 81-vs-8.1 kg inflation bug (ground
  truth 10.6) that motivated the reduce-only guard; a unit-silent datasheet
  stating `Weight: 10`; a dropped EAN surviving in a translated bullet; a
  Czech-prefix barcode on a product whose manufacturer entity reads Lithuania.
- Prior art: the evidence-containment idea from claim-verification /
  chain-of-verification work, reduced to deterministic token matching;
  Fellegi–Sunter (1969) record-linkage decision reasoning for the identity
  lanes; GS1 General Specifications for the check-digit and company-prefix
  registry.

The matching note: [bargo.lv/notes/primitive-self-verify](https://bargo.lv/notes/primitive-self-verify/).

## Shape

```
src/self-verify.mjs   the primitive, ported from production (env flags renamed PRIM_*; two
                      review fixes applied: decimal-safe scaled anchors, generalized
                      identity-code strip — each pinned by a regression test)
src/helpers.mjs       vendored seams: weight/gross regexes, GS1 helpers, country normalizer
test/                 34 tests, node --test, standalone
```

---

Part of [primitives](../../README.md) — published source, all rights reserved; see [NOTICE](../../NOTICE).
