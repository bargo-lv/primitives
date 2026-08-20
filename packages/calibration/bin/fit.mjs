#!/usr/bin/env node
// GA-0149l — FIT + MONITOR the confidence calibrator. This script FITS a monotone score→probability map
// (isotonic / Platt) on labelled (rawScore, correct) evidence, writes it as the persisted model the apply
// seam (src/calibration-store.mjs) loads, and monitors ECE drift.
//
//   node bin/fit.mjs pairs.json            # fit isotonic on the evidence → write the model
//   node bin/fit.mjs pairs.json --platt    # fit Platt scaling instead
//   node bin/fit.mjs pairs.json --drift    # compare current model's baseline ECE to live ECE, alarm
//   node bin/fit.mjs pairs.json --dry      # fit + report ECE before/after, do NOT write the model
//
// EVIDENCE FILE (the decoupled seam): a JSON array of { score, correct } rows — score is the RAW
// (pre-calibration) confidence in [0,1], correct is the benchmark verdict. In production the pairs are built
// from an agent-verified ground-truth set × the engine's oracle outputs; the builder lives with the benchmark
// (engine-side), so this port takes the pairs file as input instead. FIT ON RAW SCORES ONLY — training on
// already-calibrated scores is circular (the production builder reads raw confidences with PRIM_CALIBRATION=0).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fitIsotonic, fitPlatt, applyCalibration, computeECE, eceDriftVerdict } from '../src/calibration.mjs';
import { calibrationModelPath } from '../src/calibration-store.mjs';

const MODEL_PATH = calibrationModelPath();

const argv = process.argv.slice(2);
const args = new Set(argv.filter((a) => a.startsWith('--')));
const pairsPath = argv.find((a) => !a.startsWith('--')) || process.env.PRIM_CALIBRATION_EVIDENCE_PATH;

/** Load the labelled (rawScore, correct) pairs from the evidence file. Mirrors cleanPairs
 *  (src/calibration.mjs): a row whose `correct` is not a real boolean/0-1 label (e.g. the string
 *  "true") or whose `score` is non-numeric is DROPPED, never coerced — the old `=== true` coercion
 *  silently flipped actually-correct malformed rows to WRONG and fitted (and persisted) a
 *  corrupted model from them. Dropped rows also must not count toward the ≥4 fit gate. */
function loadPairs() {
  if (!pairsPath) return null;
  const raw = JSON.parse(readFileSync(pairsPath, 'utf8'));
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.pairs) ? raw.pairs : [];
  const out = [];
  let dropped = 0;
  for (const p of rows) {
    const y = p?.correct === true || p?.correct === 1 ? true : p?.correct === false || p?.correct === 0 ? false : null;
    if (y == null || !Number.isFinite(Number(p?.score))) { dropped += 1; continue; }
    out.push({ score: p.score, correct: y });
  }
  if (dropped) console.log(`GA-0149l fit: dropped ${dropped} malformed row(s) (correct must be true/false/1/0, score numeric).`);
  return out;
}

function main() {
  if (!pairsPath) {
    console.log('GA-0149l fit: no evidence file. Usage: node bin/fit.mjs <pairs.json> [--platt|--drift|--dry]');
    process.exit(2);
  }
  const pairs = loadPairs();
  if (pairs.length < 4) {
    console.log(`GA-0149l fit: only ${pairs.length} labelled field-points — need ≥4 to fit.`);
    console.log('  Grow the benchmark evidence first. Model NOT written (identity stands).');
    process.exit(0);
  }
  // GA-0253 bugfix (preserved from the production script): the evidence must be RAW (pre-calibration)
  // scores — but calibration.mjs::applyCalibration ALSO reads PRIM_CALIBRATION (via calibrationEnabled())
  // to decide whether to apply a model at all, or pass through as identity. In the original, the raw-read
  // override was left at '0' past the fit — every evaluation call below silently no-oped, so calEce was
  // computed as identity for every pair and was ALWAYS bit-identical to rawEce regardless of the fitted
  // model's actual quality. That made the "improved"/"REGRESSED" self-check (and the persisted
  // meta.fitted_ece) meaningless — it could never detect an overfit or degenerate fit. Force the flag ON
  // here so the self-check below actually applies the model.
  process.env.PRIM_CALIBRATION = '1';

  const kind = args.has('--platt') ? 'platt' : 'isotonic';
  const model = kind === 'platt' ? fitPlatt(pairs) : fitIsotonic(pairs);
  if (!model) { console.log('GA-0149l fit: fitter returned null (degenerate pairs). Model NOT written.'); process.exit(1); }

  const rawEce = computeECE(pairs).ece;
  const calPairs = pairs.map((p) => ({ score: applyCalibration(model, p.score), correct: p.correct }));
  const calEce = computeECE(calPairs).ece;

  console.log(`\nGA-0149l — fitted ${kind} calibrator on ${pairs.length} labelled field-points`);
  console.log(`  ECE raw (hand-tuned) = ${rawEce.toFixed(4)}   →   ECE fitted = ${calEce.toFixed(4)}   (${calEce <= rawEce ? 'improved' : 'REGRESSED'})`);

  if (args.has('--drift')) {
    // Compare the persisted model's baseline ECE to the just-measured live ECE (rolling window = current evidence).
    let baseline = rawEce;
    try { baseline = JSON.parse(readFileSync(MODEL_PATH, 'utf8'))?.meta?.baseline_ece ?? rawEce; } catch {}
    const v = eceDriftVerdict(baseline, rawEce);
    console.log(`\n  DRIFT MONITOR — baseline ECE ${Number(baseline).toFixed(4)} vs live ECE ${rawEce.toFixed(4)} → ${v.recalibrate ? '⚠ RECALIBRATE (drift exceeds threshold)' : 'OK (within band)'}`);
    process.exit(v.recalibrate ? 3 : 0);
  }

  const out = {
    ...model,
    meta: {
      kind, n: pairs.length,
      baseline_ece: Number(rawEce.toFixed(4)),
      fitted_ece: Number(calEce.toFixed(4)),
      fitted_at: new Date().toISOString(),
    },
  };
  if (args.has('--dry')) { console.log('\n  --dry: model NOT written.'); process.exit(0); }
  if (calEce > rawEce + 1e-6) {
    console.log('\n  fitted ECE is WORSE than the hand-tuned constants on this sample — refusing to write (retire-with-evidence). Identity stands.');
    process.exit(0);
  }
  mkdirSync(dirname(MODEL_PATH), { recursive: true });
  writeFileSync(MODEL_PATH, JSON.stringify(out, null, 2));
  console.log(`\n  ✓ wrote fitted model → ${MODEL_PATH}  (the apply seam now emits calibrated probabilities when PRIM_CALIBRATION≠0)`);
}

main();
