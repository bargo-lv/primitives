// GA-0149l — the fitted-calibrator STORE + apply seam. calibration.mjs holds the pure math (fit/apply/ECE/
// drift); THIS module is the load-bearing wiring: it loads the persisted fitted model from disk and maps a raw
// confidence through it, so the confidence module emits a CALIBRATED probability instead of the hand-tuned
// constant.
//
// SAFE BY DEFAULT: when no fitted model file is present (or the flag is off) the apply step is an IDENTITY
// pass-through — an un-fitted engine behaves EXACTLY as today (the hand-tuned constants stand). The fitted model
// is a small JSON blob written by `bin/fit.mjs` at calibrationModelPath().

import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { calibrationEnabled, applyCalibration } from './calibration.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
/** The persisted fitted model. Override with PRIM_CALIBRATION_MODEL_PATH (SR-4 dialable). */
export const calibrationModelPath = () =>
  process.env.PRIM_CALIBRATION_MODEL_PATH || resolve(HERE, '../data/calibration-model.json');

let _cache = null; // { path, mtime, model } — cached so the hot path doesn't re-read the file each attribute.

/**
 * GA-0149l — load the fitted calibration model, or null when absent/disabled. Cached by path + file mtime so an
 * out-of-band re-fit (scheduled recalibration) is picked up without a restart, but the hot path pays one stat.
 * The PATH is part of the cache key: an mtime-only key served a STALE model when PRIM_CALIBRATION_MODEL_PATH
 * was re-pointed at a different file whose mtime happened to match the cached one.
 * Model shape: { kind:'isotonic'|'platt', ... , meta:{ baseline_ece, fitted_at, n } }.
 */
export function loadCalibrationModel() {
  if (!calibrationEnabled()) return null;
  const p = calibrationModelPath();
  try {
    if (!existsSync(p)) return null;
    const { mtimeMs } = statSync(p);
    if (_cache && _cache.path === p && _cache.mtime === mtimeMs) return _cache.model;
    const model = JSON.parse(readFileSync(p, 'utf8'));
    _cache = { path: p, mtime: mtimeMs, model };
    return model;
  } catch {
    return null; // a corrupt model file must never break the hot path — identity fallback.
  }
}

/** Clear the model cache (tests / after a re-fit). */
export function _resetCalibrationCache() {
  _cache = null;
}

/**
 * GA-0149l — map a raw confidence through the fitted model. Identity when no model is loaded (default-safe).
 * This is the single seam the confidence module calls so calibration is the default confidence path, not a fork.
 */
export function calibrate(rawScore, model = loadCalibrationModel()) {
  if (!model) return rawScore; // identity — hand-tuned constants stand
  const y = applyCalibration(model, rawScore);
  return Number.isFinite(y) ? y : rawScore;
}
