# @bargo/fusion

Trust-weighted truth discovery from the production enrichment engine behind
[unbin.io](https://unbin.io). When four sources disagree about one product field, the
engine does not take a majority vote and it does not trust "the official site" by fiat —
it resolves the conflict by *learned per-source reputation*, then updates that reputation
from the outcome, run after run. This package is that whole loop: the pure resolver, the
confidence prior, the Beta-Bernoulli/UCB reputation math, the append-only observation
store, the cross-run resolution orchestrator, and the gap/frontier computation that tells
a re-run exactly which fields still need hunting.

Companion note: [bargo.lv/notes/primitive-fusion/](https://bargo.lv/notes/primitive-fusion/)

## The mechanism

Six modules, one loop (`src/lib/fusion/`, plus the learning fan-out in `src/lib/learning/`):

1. **`resolve.ts` — the pure resolver.** Candidates for one field are grouped by a
   unit-normalized `valueKey` ("0.206 kg" ≡ "0.206"; behind a flag, "206 g" ≡ "0.206 kg"
   ≡ bare "0.206" under a `*_kg` field). Each distinct value scores
   Σ (source trust × observation confidence) over its supporters — so cross-source
   agreement compounds, and one trusted datasheet outweighs several weak agreeing pages.
   Ties break by specificity ("Screw terminals" > "Screw"), then by max supporter trust.
   Dong et al.'s TruthFinder/Accu lineage, kept deliberately simple and deterministic.
2. **`confidence.ts` — the deterministic confidence prior (v1).** A base score by
   extractor/source class (importer-attested 0.9, validated per-host structured extractor
   0.8, datasheet-PDF URL 0.85, generic product page 0.6, derived 0.55, unknown legacy
   0.5), +0.1 per additional independently-agreeing source, capped at 0.98. The formula
   version rides every stored row so a future calibrated model can be A/B'd against it.
3. **`reputation.ts` — learned source trust.** Per-host win/loss counts, clamped to a
   spam floor/ceiling [0.05, 0.95] so no source is ever fully trusted or fully ignored.
   Two upgrade stages over the original fixed ±0.02 nudge, both flag-gated and
   byte-identical when off: a **Beta-Bernoulli posterior mean** `(wins+α)/(wins+losses+α+β)`
   whose effective step auto-anneals (first win moves trust 0.50 → 0.67; the hundredth
   barely moves it), and a **deterministic UCB exploration trust** `mean + β·stdev` so a
   host that failed once early keeps a competitive rank and gets re-sampled instead of
   being abandoned forever. Deterministic UCB, not Thompson sampling, on purpose: the
   benchmark that judges the policy must be reproducible.
4. **`observations.ts` — the append-only provenance store.** One row per grounded
   attribute per run (value, source URL + host, extractor label, per-row note, computed
   confidence, formula version). Same-run cross-host agreement feeds the confidence bump.
   Append-only by DB trigger — observations are audit records.
5. **`resolve-store.ts` — the orchestrator.** At cache-write time it loads a SKU's
   observation history, touches ONLY genuinely conflicted attributes (≥2 distinct
   normalized values), overrides the merged card with each trust-weighted winner, and
   updates reputation (winners gain, overruled hosts lose). A dedicated path fuses the
   one high-stakes numeric outside `attributes[]` — net weight per unit — including a
   time-based quarantine of poisoned pre-fix rows (see receipts). An identity-field gate
   refuses to anchor-lock a cross-source EAN/GTIN conflict: it caps the winner's
   confidence at 0.5 so the re-verify frontier keeps re-checking it.
6. **`gaps.ts` — the gap/frontier bundle.** From a partially-solved card: `known`
   (grounded anchors a re-run must not contradict), `gaps` (the only hunt objective),
   `seeds` (URLs proven to carry this product, capped at 8), and `contractColumns` (the
   customer's own locked schema columns, kept distinct from default-matrix gaps). With a
   `minConfidence` floor, a *complete* card still yields a frontier: present-but-shaky
   fields become re-verify targets and are excluded from the anchors.

`learning/record_outcome.ts` is the single fan-out seam: one call per DONE run feeds the
observation store, the per-org domain memory, template feedback, and the policy-memory
quarantine — with the cross-tenant/per-org sharing boundary enforced by construction
(the Tier-1 writers cannot even receive an org id; a test pins it).

## Why it exists

- **Majority vote is wrong in this domain.** Distributor pages copy each other; three
  agreeing copies are one source. The resolver weights by accumulated reliability so a
  proven datasheet host beats an echo chamber.
- **Whole-card "keep best" is wrong too.** Two cards can each be right about different
  fields. A high-completeness card with one wrong value must not beat a low-completeness
  card carrying the right one — hence per-field resolution.
- **"Manufacturer wins" is also wrong, sometimes.** A ground-truth case proved it: the
  manufacturer's official document carried a *different variant's* EAN and the distributor
  was right. The identity gate therefore escalates instead of out-voting.

## Receipts (real numbers, from production)

- **The quarantine that had to exist:** retiring a pack-divide bug left **81** historical
  `net_weight_per_unit_kg` observations understated by **10× to 12,100×** (e.g. 0.0329
  recorded for a 0.329 kg item; 0.000227 for a 2.75 kg item). The rows are immutable audit
  records — the DB trigger rejected the author's own purge attempt, correctly — so the
  reader quarantines them by timestamp. Load-bearing, not hygiene: fusion only fires on
  ≥2 distinct values, so the first *correct* post-fix observation would have *activated*
  the conflict and let host trust launder a 12,100×-wrong mass into a carbon number.
- **The silent-death postmortem preserved in the code:** one unreferenced SQL parameter
  made *every* reputation write throw; a bare `catch {}` swallowed it; the trust table
  stayed empty — which silently kept the downstream template-distillation and zero-LLM
  extraction paths from ever running. The fix (per-path parameter sets + a loud error
  log) ships here with its full comment, plus a regression test that pins the
  placeholder/param coherence of both write paths.
- **Hand-tuned trust constants ship unchanged** (founder decision): floor/ceiling
  0.05/0.95, cold start 0.5, legacy step ±0.02, Laplace prior α=β=1, UCB bonus 1.0,
  agreement bump +0.1 capped at 0.98.
- **Tests: 59 tests across 8 files, 825 test LOC** (`pnpm --filter @bargo/fusion test`),
  including the UCB acceptance case (a fail-once-early host must outrank a well-sampled
  mediocre one) and the tier-isolation invariant (org id never reaches a cross-tenant
  writer).

## Design decisions

- **Pure math first (deterministic-first rule).** Resolver, confidence, posterior, UCB —
  all pure functions; the DB and logger are thin seams behind them.
- **Every behaviour change is flag-gated and byte-identical when off** (cross-unit
  grouping, adaptive reputation, exploration, the EAN identity gate, unified learning) —
  each landed as an A/B-able step over a running production system.
- **Best-effort by contract at every write seam.** A run is durably DONE before any
  learning write fires; no learning failure may fail a finish path — but failures must be
  loud, never `catch {}`-silent.
- **Append-only observations, mutable reputation.** Provenance is an audit record;
  learned trust is state. The two stores have opposite mutability rules on purpose.

## Port notes

Structure and naming mirror the production tree (`src/lib/fusion/*`,
`src/lib/learning/*`, `src/state/queue.ts` for the engine-internal scrub, tests under
`src/__tests__/`). Decoupled seams: the pg pool and structured logger are minimal
injected interfaces (`src/lib/db.ts`, `src/lib/logger.ts`) with in-memory defaults;
`gaps.ts` takes the completeness scorer's report as plain data instead of importing the
scorer; the brand-source/css-template/policy collaborators of `record_outcome.ts` are
shape-preserving stubs (`PORT STUB` headers) that the tests mock. Env flags are
`PRIM_*`-prefixed. Hostnames and brand identifiers in fixtures and comments are
fictional (`*.example`).

---

Part of [primitives](../../README.md) — published source, all rights reserved; see [NOTICE](../../NOTICE).
