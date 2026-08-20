// GA-0149l — bin/fit.mjs evidence loading: malformed labels are DROPPED, never coerced to wrong.
// Regression for the silent y-flip: a row with `correct: "true"` (a STRING) was coerced to false by the
// old `=== true` check, so actually-correct evidence trained the fitter that high scores are WRONG — and
// the resulting corrupted model passed the self-check and was persisted. The fitter must instead drop
// malformed rows (mirroring cleanPairs in src/calibration.mjs) so they neither flip labels nor count
// toward the ≥4 fit gate.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIT = resolve(HERE, '../bin/fit.mjs');
const TMP = resolve(tmpdir(), `calib-fit-cli-test-${process.pid}`);
mkdirSync(TMP, { recursive: true });

function runFit(pairsFile, extraArgs = []) {
  const modelPath = resolve(TMP, 'out-model.json');
  let stdout = '', status = 0;
  try {
    stdout = execFileSync(process.execPath, [FIT, pairsFile, ...extraArgs], {
      encoding: 'utf8',
      env: { ...process.env, PRIM_CALIBRATION_MODEL_PATH: modelPath },
    });
  } catch (e) {
    stdout = String(e.stdout ?? '');
    status = e.status ?? 1;
  }
  return { stdout, status, modelPath };
}

test('fit.mjs DROPS string-typed correct labels instead of flipping them to wrong (no model from degenerate evidence)', () => {
  const pairsFile = resolve(TMP, 'malformed-pairs.json');
  // 4 actually-correct rows mistyped as the STRING "true" + 2 genuinely-wrong rows. The old coercion
  // read this as 6 labelled points (4 of them silently flipped to wrong) and fitted a model mapping
  // high confidences to 0; the fix drops the 4 malformed rows, leaving 2 — below the ≥4 fit gate.
  writeFileSync(pairsFile, JSON.stringify({ pairs: [
    { score: 0.9, correct: 'true' },
    { score: 0.85, correct: 'true' },
    { score: 0.88, correct: 'true' },
    { score: 0.86, correct: 'true' },
    { score: 0.1, correct: false },
    { score: 0.15, correct: false },
  ] }));
  const { stdout, status, modelPath } = runFit(pairsFile);
  assert.match(stdout, /dropped 4 malformed row/, 'the drop is loud');
  assert.match(stdout, /only 2 labelled field-points/, 'malformed rows must not count toward the fit gate');
  assert.equal(status, 0, 'refusal to fit is a clean exit (identity stands)');
  assert.equal(existsSync(modelPath), false, 'no model may be written from degenerate evidence');
});

test('fit.mjs still fits clean boolean/0-1 evidence (drop guard has no false positives)', () => {
  const pairsFile = resolve(TMP, 'clean-pairs.json');
  writeFileSync(pairsFile, JSON.stringify({ pairs: [
    { score: 0.1, correct: false },
    { score: 0.2, correct: 0 },
    { score: 0.8, correct: 1 },
    { score: 0.9, correct: true },
  ] }));
  const { stdout, status } = runFit(pairsFile, ['--dry']);
  assert.match(stdout, /fitted isotonic calibrator on 4 labelled field-points/, 'all 4 clean rows fit');
  assert.doesNotMatch(stdout, /dropped/, 'nothing is dropped from clean evidence');
  assert.equal(status, 0);
});

test.after(() => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
