// GA-0149l — fitted confidence calibrator (isotonic / Platt) + ECE drift monitor + scheduled recalibration.
//
// THE GAP (2026-07-09 SOTA audit): the confidence module emits a `confidence` float whose constants are
// HAND-TUNED on the GA-0146a set (ECE ~0.018 at authoring). Hand-tuned constants DRIFT as the engine,
// the corpus, and the source mix change — and there is no monitor to catch it, nor a mechanism to RE-FIT the
// mapping from fresh (score → was-correct) evidence. This module supplies the missing machinery:
//
//   1. FIT — learn a monotonic score→probability map from labelled (rawScore, correct) pairs, two ways:
//        · isotonic regression (Pool-Adjacent-Violators) — non-parametric, monotone, no shape assumption.
//        · Platt scaling — a logistic sigmoid P = 1/(1+exp(A·s+B)); robust on small samples.
//   2. APPLY — map a raw confidence through the fitted model to a calibrated probability.
//   3. MEASURE — Expected Calibration Error (ECE) over M equal-width bins (the reliability-curve gap).
//   4. MONITOR — compare live ECE to the fitted baseline; flag `recalibrate` when it drifts past a threshold.
//
// Pure + deterministic (SR-4): no I/O, no LLM, no clock. The FITTING is an offline/scheduled step fed the
// benchmark's (confidence, correct) evidence; the fitted model is a small JSON blob the hot path applies.
// Flag-gated default-ON (PRIM_CALIBRATION; disable-able with =0) — when a fitted model is absent the apply
// step is an identity pass-through, so an un-fitted engine behaves exactly as today.

/** Read a numeric env dial safely (inlined from the engine's env-config seam — the only piece this
 *  module needed). Unset/empty ⇒ fallback; a non-numeric value ALSO falls back — resilient at READ,
 *  a typo must not poison a comparison or crash a request. */
function envNumOr(name, fallback, env = process.env) {
  const raw = env[name];
  if (raw == null) return fallback;
  const s = String(raw).trim();
  if (s === '') return fallback;
  const n = Number(s);
  if (!Number.isFinite(n)) return fallback;
  return n;
}

/** GA-0149l — the calibration flag. Default ON; disable-able with PRIM_CALIBRATION=0. */
export const calibrationEnabled = () => process.env.PRIM_CALIBRATION !== '0';

/** ECE-drift threshold: recalibrate when live ECE exceeds the baseline by more than this. Dialable (SR-4). */
export const eceDriftThreshold = () => envNumOr('PRIM_ECE_DRIFT_THRESHOLD', 0.05);

/** Coerce a value into a clean [0,1] probability; non-finite → null (dropped by the fitters). */
function prob01(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return null;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

/** Normalise labelled pairs to [{s, y}] with s∈[0,1] and y∈{0,1}; drop malformed rows. */
function cleanPairs(pairs) {
  const out = [];
  for (const p of Array.isArray(pairs) ? pairs : []) {
    const s = prob01(p?.score);
    const yRaw = p?.correct;
    const y = yRaw === true || yRaw === 1 ? 1 : yRaw === false || yRaw === 0 ? 0 : null;
    if (s == null || y == null) continue;
    out.push({ s, y });
  }
  return out;
}

/**
 * GA-0149l — ISOTONIC regression via Pool-Adjacent-Violators (PAV). Returns a piecewise-constant, non-
 * decreasing map as sorted breakpoints [{x, y}] (x = raw score threshold, y = calibrated probability). Fewer
 * than 2 clean pairs ⇒ null (nothing to fit → identity apply).
 */
export function fitIsotonic(pairs) {
  const pts = cleanPairs(pairs).sort((a, b) => a.s - b.s);
  if (pts.length < 2) return null;
  // Each block: sum of y, count, and the max raw score it covers.
  const blocks = pts.map((p) => ({ sum: p.y, n: 1, x: p.s }));
  let i = 0;
  while (i < blocks.length - 1) {
    // mean of block i vs i+1; if decreasing (a violation), merge and back up.
    if (blocks[i].sum / blocks[i].n > blocks[i + 1].sum / blocks[i + 1].n) {
      blocks[i].sum += blocks[i + 1].sum;
      blocks[i].n += blocks[i + 1].n;
      blocks[i].x = blocks[i + 1].x;
      blocks.splice(i + 1, 1);
      if (i > 0) i -= 1;
    } else {
      i += 1;
    }
  }
  return { kind: 'isotonic', points: blocks.map((b) => ({ x: b.x, y: b.sum / b.n })) };
}

/**
 * GA-0149l — PLATT scaling: fit P = 1/(1+exp(A·s+B)) by gradient descent on log-loss. Deterministic (fixed
 * init A=0,B=0, fixed lr + iters). Returns {kind:'platt', A, B} or null on <2 clean pairs.
 */
export function fitPlatt(pairs, { iters = 400, lr = 0.3 } = {}) {
  const pts = cleanPairs(pairs);
  if (pts.length < 2) return null;
  let A = 0, B = 0;
  const N = pts.length;
  for (let it = 0; it < iters; it++) {
    let gA = 0, gB = 0;
    for (const { s, y } of pts) {
      const p = 1 / (1 + Math.exp(A * s + B)); // P(correct); note the −(A·s+B) sign is folded into the exp
      gA += (p - y) * s;
      gB += (p - y);
    }
    // Gradient DESCENT on log-loss for this parameterisation is A += lr·Σ(p−y)·s (the −(A·s+B) sign makes the
    // descent direction ADD the gradient, not subtract) — so a higher score maps to a higher P on separable data.
    A += (lr * gA) / N;
    B += (lr * gB) / N;
  }
  return { kind: 'platt', A, B };
}

/** GA-0149l — apply a fitted model to a raw score → calibrated probability. Null model ⇒ identity (pass-through). */
export function applyCalibration(model, rawScore) {
  const s = prob01(rawScore);
  if (s == null) return null;
  if (!model || !calibrationEnabled()) return s; // no model / disabled ⇒ pass-through (byte-identical)
  if (model.kind === 'platt') return 1 / (1 + Math.exp(model.A * s + model.B));
  if (model.kind === 'isotonic' && Array.isArray(model.points) && model.points.length) {
    // piecewise-constant, right-continuous: the y of the first breakpoint whose x ≥ s (clamp to ends).
    const pts = model.points;
    if (s <= pts[0].x) return pts[0].y;
    if (s >= pts[pts.length - 1].x) return pts[pts.length - 1].y;
    for (let i = 0; i < pts.length; i++) if (s <= pts[i].x) return pts[i].y;
    return pts[pts.length - 1].y;
  }
  return s;
}

/**
 * GA-0149l — Expected Calibration Error over `bins` equal-width confidence bins. ECE = Σ (|b|/N)·|acc−conf|.
 * 0 = perfectly calibrated. Returns { ece, bins:[{lo,hi,n,acc,conf}] }. Empty input ⇒ ece 0.
 */
export function computeECE(pairs, { bins = 10 } = {}) {
  const pts = cleanPairs(pairs);
  const N = pts.length;
  const buckets = Array.from({ length: bins }, (_, i) => ({ lo: i / bins, hi: (i + 1) / bins, sy: 0, ss: 0, n: 0 }));
  for (const { s, y } of pts) {
    let idx = Math.floor(s * bins);
    if (idx >= bins) idx = bins - 1; // s === 1 lands in the last bin
    buckets[idx].n += 1; buckets[idx].sy += y; buckets[idx].ss += s;
  }
  let ece = 0;
  const detail = buckets.map((b) => {
    const acc = b.n ? b.sy / b.n : 0;
    const conf = b.n ? b.ss / b.n : 0;
    if (b.n && N) ece += (b.n / N) * Math.abs(acc - conf);
    return { lo: b.lo, hi: b.hi, n: b.n, acc, conf };
  });
  return { ece: N ? ece : 0, bins: detail, n: N };
}

/**
 * GA-0149l — the drift monitor. Given the ECE the model was fitted at (baseline) and the ECE on recent live
 * evidence, decide whether to recalibrate. `recalibrate` when live − baseline > threshold (the map has drifted).
 */
export function eceDriftVerdict(baselineEce, liveEce, { threshold = eceDriftThreshold() } = {}) {
  const base = Number(baselineEce), live = Number(liveEce);
  if (!Number.isFinite(base) || !Number.isFinite(live)) return { recalibrate: false, drift: null };
  const drift = live - base;
  return { recalibrate: drift > threshold, drift, baselineEce: base, liveEce: live, threshold };
}
