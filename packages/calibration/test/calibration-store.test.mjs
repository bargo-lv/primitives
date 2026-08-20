// GA-0149l — calibration-store apply seam: identity when no fitted model (default-safe), calibrated when one
// is loaded. The FIT itself is exercised by bin/fit.mjs against benchmark evidence.

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fitIsotonic } from '../src/calibration.mjs';

const TMP = resolve(tmpdir(), `calib-store-test-${process.pid}`);
mkdirSync(TMP, { recursive: true });
const MODEL = resolve(TMP, 'model.json');

test('identity pass-through when no fitted model present (byte-identical default)', async () => {
  process.env.PRIM_CALIBRATION_MODEL_PATH = resolve(TMP, 'does-not-exist.json');
  const { calibrate, _resetCalibrationCache } = await import('../src/calibration-store.mjs');
  _resetCalibrationCache();
  for (const s of [0, 0.3, 0.55, 0.9, 1]) assert.equal(calibrate(s), s);
});

test('flag PRIM_CALIBRATION=0 forces identity even with a model on disk', async () => {
  const model = fitIsotonic([
    { score: 0.2, correct: false }, { score: 0.4, correct: false },
    { score: 0.6, correct: true }, { score: 0.9, correct: true },
  ]);
  writeFileSync(MODEL, JSON.stringify({ ...model, meta: { kind: 'isotonic' } }));
  process.env.PRIM_CALIBRATION_MODEL_PATH = MODEL;
  const { calibrate, _resetCalibrationCache } = await import('../src/calibration-store.mjs');
  const prev = process.env.PRIM_CALIBRATION;
  process.env.PRIM_CALIBRATION = '0';
  _resetCalibrationCache();
  assert.equal(calibrate(0.6), 0.6, 'disabled ⇒ identity');
  if (prev === undefined) delete process.env.PRIM_CALIBRATION; else process.env.PRIM_CALIBRATION = prev;
});

test('applies the fitted map when a model is present and calibration enabled', async () => {
  const model = fitIsotonic([
    { score: 0.1, correct: false }, { score: 0.2, correct: false }, { score: 0.3, correct: false },
    { score: 0.7, correct: true }, { score: 0.8, correct: true }, { score: 0.9, correct: true },
  ]);
  writeFileSync(MODEL, JSON.stringify({ ...model, meta: { kind: 'isotonic' } }));
  process.env.PRIM_CALIBRATION_MODEL_PATH = MODEL;
  delete process.env.PRIM_CALIBRATION; // default ON
  const { calibrate, _resetCalibrationCache } = await import('../src/calibration-store.mjs');
  _resetCalibrationCache();
  const lo = calibrate(0.2);
  const hi = calibrate(0.8);
  assert.ok(lo <= 0.5, `low raw score maps low (got ${lo})`);
  assert.ok(hi >= 0.5, `high raw score maps high (got ${hi})`);
  assert.ok(hi >= lo, 'monotone');
});

test.after(() => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
