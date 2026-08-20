// GA-0149l — fitted calibrator (isotonic/Platt) + ECE drift monitor: unit tests (deterministic, no I/O).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  calibrationEnabled,
  eceDriftThreshold,
  fitIsotonic,
  fitPlatt,
  applyCalibration,
  computeECE,
  eceDriftVerdict,
} from '../src/calibration.mjs';

test('calibrationEnabled defaults ON; disable-able with =0', () => {
  const prev = process.env.PRIM_CALIBRATION;
  delete process.env.PRIM_CALIBRATION;
  assert.equal(calibrationEnabled(), true);
  process.env.PRIM_CALIBRATION = '0';
  assert.equal(calibrationEnabled(), false);
  process.env.PRIM_CALIBRATION = '1';
  assert.equal(calibrationEnabled(), true);
  if (prev === undefined) delete process.env.PRIM_CALIBRATION; else process.env.PRIM_CALIBRATION = prev;
});

test('eceDriftThreshold defaults 0.05, env-overridable', () => {
  const prev = process.env.PRIM_ECE_DRIFT_THRESHOLD;
  delete process.env.PRIM_ECE_DRIFT_THRESHOLD;
  assert.equal(eceDriftThreshold(), 0.05);
  process.env.PRIM_ECE_DRIFT_THRESHOLD = '0.1';
  assert.equal(eceDriftThreshold(), 0.1);
  if (prev === undefined) delete process.env.PRIM_ECE_DRIFT_THRESHOLD; else process.env.PRIM_ECE_DRIFT_THRESHOLD = prev;
});

// ── isotonic (PAV) ──────────────────────────────────────────────────────────────────────────────────────
test('fitIsotonic produces a NON-DECREASING map + merges violations', () => {
  // raw scores 0.1..0.9 with a violation (0.4 correct, 0.5 wrong) → PAV pools them.
  const pairs = [
    { score: 0.1, correct: 0 }, { score: 0.2, correct: 0 }, { score: 0.4, correct: 1 },
    { score: 0.5, correct: 0 }, { score: 0.8, correct: 1 }, { score: 0.9, correct: 1 },
  ];
  const m = fitIsotonic(pairs);
  assert.equal(m.kind, 'isotonic');
  const ys = m.points.map((p) => p.y);
  for (let i = 1; i < ys.length; i++) assert.ok(ys[i] >= ys[i - 1] - 1e-9, `monotone at ${i}: ${ys}`);
  // the 0.4-correct / 0.5-wrong violation is pooled to a shared 0.5 probability
  assert.ok(m.points.some((p) => Math.abs(p.y - 0.5) < 1e-9));
});

test('fitIsotonic on a perfectly ordered set is monotone + near the labels', () => {
  const pairs = [{ score: 0.1, correct: 0 }, { score: 0.5, correct: 0 }, { score: 0.9, correct: 1 }];
  const m = fitIsotonic(pairs);
  assert.equal(applyCalibration(m, 0.9), 1);
  assert.equal(applyCalibration(m, 0.05), 0); // below first breakpoint → clamps to first y
});

test('fitIsotonic returns null on <2 clean pairs (identity apply)', () => {
  assert.equal(fitIsotonic([]), null);
  assert.equal(fitIsotonic([{ score: 0.5, correct: 1 }]), null);
  assert.equal(applyCalibration(null, 0.7), 0.7); // identity
});

// ── Platt ───────────────────────────────────────────────────────────────────────────────────────────────
test('fitPlatt recovers a monotone increasing sigmoid on separable data', () => {
  // low scores wrong, high scores right → calibrated(low) < calibrated(high)
  const pairs = [];
  for (let i = 0; i < 20; i++) pairs.push({ score: 0.1, correct: 0 });
  for (let i = 0; i < 20; i++) pairs.push({ score: 0.9, correct: 1 });
  const m = fitPlatt(pairs);
  assert.equal(m.kind, 'platt');
  const lo = applyCalibration(m, 0.1), hi = applyCalibration(m, 0.9);
  assert.ok(hi > lo, `hi ${hi} should exceed lo ${lo}`);
  assert.ok(lo < 0.5 && hi > 0.5, `separation around 0.5: lo=${lo} hi=${hi}`);
});

test('fitPlatt returns null on <2 clean pairs', () => {
  assert.equal(fitPlatt([{ score: 0.5, correct: 1 }]), null);
});

// ── ECE ─────────────────────────────────────────────────────────────────────────────────────────────────
test('computeECE is ~0 for perfectly-calibrated predictions', () => {
  // in the [0.9,1.0] bin: 90% of items correct at conf ~0.95 → small gap; make it exact-ish
  const pairs = [];
  for (let i = 0; i < 100; i++) pairs.push({ score: 0.95, correct: i < 95 ? 1 : 0 }); // 95% acc, 0.95 conf
  const { ece } = computeECE(pairs, { bins: 10 });
  assert.ok(ece < 0.02, `near-calibrated ECE small: ${ece}`);
});

test('computeECE is LARGE for over-confident wrong predictions', () => {
  const pairs = [];
  for (let i = 0; i < 100; i++) pairs.push({ score: 0.95, correct: 0 }); // claims 0.95, always wrong
  const { ece } = computeECE(pairs, { bins: 10 });
  assert.ok(ece > 0.9, `over-confident ECE large: ${ece}`);
});

test('computeECE empty input ⇒ 0, no throw', () => {
  assert.deepEqual(computeECE([]).ece, 0);
  assert.deepEqual(computeECE(null).ece, 0);
});

// ── apply gating ────────────────────────────────────────────────────────────────────────────────────────
test('applyCalibration is identity when disabled (=0), even with a fitted model', () => {
  const prev = process.env.PRIM_CALIBRATION;
  const m = fitPlatt([{ score: 0.1, correct: 0 }, { score: 0.1, correct: 0 }, { score: 0.9, correct: 1 }, { score: 0.9, correct: 1 }]);
  process.env.PRIM_CALIBRATION = '0';
  assert.equal(applyCalibration(m, 0.9), 0.9); // disabled → pass-through
  process.env.PRIM_CALIBRATION = '1';
  assert.notEqual(applyCalibration(m, 0.9), 0.9); // enabled → mapped
  if (prev === undefined) delete process.env.PRIM_CALIBRATION; else process.env.PRIM_CALIBRATION = prev;
});

test('applyCalibration handles bad input (null score)', () => {
  assert.equal(applyCalibration({ kind: 'platt', A: -1, B: 0 }, 'nope'), null);
});

// ── drift monitor ───────────────────────────────────────────────────────────────────────────────────────
test('eceDriftVerdict fires recalibrate only past the threshold', () => {
  assert.equal(eceDriftVerdict(0.02, 0.03).recalibrate, false); // +0.01 < 0.05
  assert.equal(eceDriftVerdict(0.02, 0.10).recalibrate, true);  // +0.08 > 0.05
  assert.equal(eceDriftVerdict(0.02, 0.10, { threshold: 0.2 }).recalibrate, false); // wider tolerance
  assert.equal(eceDriftVerdict('x', 0.1).recalibrate, false); // malformed → no-op
});
