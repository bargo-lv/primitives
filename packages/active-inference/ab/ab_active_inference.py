#!/usr/bin/env python3
"""GA-0146c — the CONCLUSIVE A/B for the REWORKED active-inference fetch policy.

Context: the ORIGINAL active-inference policy was refuted by the full 91-SKU A/B — it stopped BEFORE escalating
(the uncertainty break-even only valued KNOWN candidates → ΔU≈0 → stop, ignoring escalation-driven DISCOVERY),
costing −40% grounded attrs. The REWORK (the pro-rung rework) gates the uncertainty stop to the EXPENSIVE PRO
rung ONLY: the cheap discovery escalations (more-sources / more-turns) ALWAYS run; only the ~12× pro rung is
uncertainty-refused. The directed-foraging fetch REORDERING (rankFetches) is unchanged.

This script runs ALL 91 proven-findable agent-verified SKUs (the same set the coverage / calibration scorers
score) through the LIVE org path and compares each fresh run to the on-disk flag-OFF oracle. The runtime's flag
state (PRIM_ACTIVE_INFERENCE) is managed OUTSIDE this script by the caller (restart runtime =1, run, restart =0);
this script just runs + records + compares. Acceptance (the gate to default the flag ON):
  cost same-or-lower AND grounded attrs within ~5% of the flag-OFF oracle (no systematic loss).

  # arm the reworked policy, purge the enrichment cache so runs are FRESH, run, then revert
  PRIM_ACTIVE_INFERENCE=1 <restart the runtime>          # deployment-specific
  <purge the enrichment cache>                           # deployment-specific
  python3 ab/ab_active_inference.py --wave 8 --out ab/AB_ACTIVE_INFERENCE.json
  <restart the runtime>                                  # reverts PRIM_ACTIVE_INFERENCE to default OFF

Org-only (the operator account). Reuses the bootstrap-truth plumbing (mint/enqueue/poll/canonical-key/cache-read).

PORT NOTE (publication): reference material, not runnable standalone — it drives the LIVE engine through
engine-side plumbing (`bootstrap_truth.py`) and ground-truth/oracle corpora that are not part of this package.
The recorded output it produced is ../ab/AB_ACTIVE_INFERENCE.json (pseudonymized; per-run cost columns removed).
"""
from __future__ import annotations

import argparse
import json
import time
import urllib.request
import urllib.error
from pathlib import Path

import bootstrap_truth as bt  # engine-side: mint_key, enqueue, status, result_of, canonical_key, sh, CAPS, POLL_*

# Placeholder — set to your deployment's per-key rate-limit window; the production value is not published.
RETRY_FALLBACK_S = 60


def enqueue_retry(key: str, sku: dict, tries: int = 6) -> str | None:
    """enqueue that HONORS the per-key enrich rate limit: on 429, sleep Retry-After and retry."""
    body = json.dumps({"sku": sku, "capabilities": bt.CAPS}).encode()
    for _ in range(tries):
        req = urllib.request.Request(
            f"{bt.API}/api/v1/enrich", data=body, method="POST",
            headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.loads(resp.read()).get("run_id")
        except urllib.error.HTTPError as e:
            if e.code == 429:
                ra = e.headers.get("Retry-After")
                wait = int(ra) if (ra and ra.isdigit()) else RETRY_FALLBACK_S
                time.sleep(min(wait, RETRY_FALLBACK_S + 5))
                continue
            print(f"    enqueue HTTP {e.code}: {e.read().decode()[:160]}", flush=True)
            return None
        except Exception as e:
            print(f"    enqueue error: {e}", flush=True)
            return None
    return None

# Engine-repo layout (not part of this package): the labeled ground-truth corpus + the flag-OFF oracle runs.
REPO = Path(__file__).resolve().parents[2]
TRUTH_DIR = REPO / "tests/golden/ground-truth"
ORACLE_DIR = REPO / "tests/golden/oracle"


def grounded_attrs(res: dict) -> int:
    """Attrs with a real value AND a source_url — the same 'grounded' definition the run-quality scorer uses."""
    return sum(
        1
        for a in (res.get("attributes") or [])
        if a.get("value") not in (None, "") and str(a.get("source_url") or "").strip()
    )


def ab_skus() -> list[dict]:
    """The 91 proven-findable agent-verified SKUs WITH an oracle file (the coverage scorer's exact predicate)."""
    out = []
    for f in sorted(TRUTH_DIR.glob("gt-*.truth.json")):
        d = json.loads(f.read_text())
        if not d.get("findable"):
            continue
        if "agent-verified" not in (d.get("_provenance", {}).get("labeled_by") or ""):
            continue
        oracle_path = ORACLE_DIR / f"{d['sku_id']}.runtime.json"
        if not oracle_path.exists():
            continue
        out.append({"sku_id": d["sku_id"], "input": d["input"], "oracle": json.loads(oracle_path.read_text())})
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--wave", type=int, default=8, help="concurrency per wave (match WORKER_CONCURRENCY)")
    ap.add_argument("--n", type=int, default=0, help="cap SKUs (0 = all 91)")
    ap.add_argument("--out", default=str(Path(__file__).resolve().parent / "AB_ACTIVE_INFERENCE.json"))
    args = ap.parse_args()

    skus = ab_skus()
    if args.n:
        skus = skus[: args.n]
    # RESUME — keep rows already recorded in --out; only run the SKUs not yet done (saves wallet + real spend).
    rows = []
    done_ids = set()
    outp = Path(args.out)
    if outp.exists():
        try:
            rows = json.loads(outp.read_text()).get("rows", [])
            done_ids = {r["sku_id"] for r in rows}
        except Exception:
            rows = []
    todo = [s for s in skus if s["sku_id"] not in done_ids]
    print(f"A/B — {len(skus)} SKUs total, {len(done_ids)} already done, {len(todo)} to run; "
          f"wave={args.wave}, caps={bt.CAPS} (flag set by caller, org-only)")
    skus = todo
    key = bt.mint_key()

    for i in range(0, len(skus), args.wave):
        wave = skus[i : i + args.wave]
        runs = []  # (sku, run_id)
        for s in wave:
            rid = enqueue_retry(key, s["input"])
            if rid:
                runs.append((s, rid))
                print(f"  → {s['sku_id']} {s['input']['brand']} {s['input']['mpn']} run={rid[:8]}")
        deadline = time.time() + bt.POLL_TIMEOUT_S
        remaining = {rid for _, rid in runs}
        while remaining and time.time() < deadline:
            time.sleep(bt.POLL_EVERY_S)
            for _, rid in runs:
                if rid in remaining and bt.status(rid) in ("DONE", "ERRORED", "NEEDS_REVIEW"):
                    remaining.discard(rid)
        for s, rid in runs:
            res = bt.result_of(rid) or {}
            on_g = grounded_attrs(res)
            on_cost = float(res.get("cost_cents") or 0)
            oracle = s["oracle"]
            off_g = grounded_attrs(oracle)
            off_cost = float(oracle.get("cost_cents") or 0)
            sh_obj = res.get("self_heal") or {}
            rows.append(
                {
                    "sku_id": s["sku_id"],
                    "brand": s["input"]["brand"],
                    "mpn": s["input"]["mpn"],
                    "status": bt.status(rid),
                    "on_grounded": on_g,
                    "off_grounded": off_g,
                    "d_grounded": on_g - off_g,
                    "on_cost_cents": round(on_cost, 3),
                    "off_cost_cents": round(off_cost, 3),
                    "on_turns": res.get("num_turns"),
                    "off_turns": oracle.get("num_turns"),
                    "on_stop": sh_obj.get("stopped_on") or sh_obj.get("stop_reason"),
                    "escalations": sh_obj.get("escalations") if isinstance(sh_obj, dict) else None,
                }
            )
            print(
                f"    {s['sku_id']}: grounded {off_g}→{on_g} ({on_g-off_g:+d}) | "
                f"cost {off_cost:.2f}→{on_cost:.2f}¢ | stop={rows[-1]['on_stop']}"
            )
        Path(args.out).write_text(json.dumps({"rows": rows}, indent=2) + "\n")  # checkpoint each wave

    # ---- summary ----
    done = [r for r in rows if r["on_grounded"] is not None]
    n = len(done) or 1
    on_g = sum(r["on_grounded"] for r in done) / n
    off_g = sum(r["off_grounded"] for r in done) / n
    on_c = sum(r["on_cost_cents"] for r in done) / n
    off_c = sum(r["off_cost_cents"] for r in done) / n
    # "lost 5 or more" (d ≤ −5) — recorded under the historical summary key name skus_losing_gt5_attrs,
    # kept as-is so the harness stays in correspondence with its recorded output.
    lost5 = sum(1 for r in done if r["d_grounded"] <= -5)
    gained = sum(1 for r in done if r["d_grounded"] > 0)
    g_delta_pct = ((on_g - off_g) / off_g * 100) if off_g else 0.0
    c_delta_pct = ((on_c - off_c) / off_c * 100) if off_c else 0.0
    summary = {
        "n": len(done),
        "mean_grounded_off": round(off_g, 2),
        "mean_grounded_on": round(on_g, 2),
        "grounded_delta_pct": round(g_delta_pct, 1),
        "mean_cost_off": round(off_c, 2),
        "mean_cost_on": round(on_c, 2),
        "cost_delta_pct": round(c_delta_pct, 1),
        "skus_losing_gt5_attrs": lost5,
        "skus_gaining_attrs": gained,
        # the gate: cost same-or-lower AND grounding within ~5% (no systematic loss)
        "PASS": (c_delta_pct <= 0) and (g_delta_pct >= -5.0) and (lost5 <= 5),
    }
    print("\n=== GA-0146c REWORKED active-inference A/B (flag-ON live vs flag-OFF oracle) ===")
    print(f"  n={summary['n']}")
    print(f"  mean grounded : {off_g:.1f} → {on_g:.1f}  ({g_delta_pct:+.1f}%)")
    print(f"  mean cost     : {off_c:.2f}¢ → {on_c:.2f}¢  ({c_delta_pct:+.1f}%)")
    print(f"  SKUs losing ≥5 attrs: {lost5}   |   SKUs gaining: {gained}")
    print(f"  GATE (cost≤0% AND grounding≥-5% AND ≤5 SKUs lose ≥5): {'PASS ✅' if summary['PASS'] else 'FAIL ❌'}")
    out = json.loads(Path(args.out).read_text())
    out["summary"] = summary
    Path(args.out).write_text(json.dumps(out, indent=2) + "\n")
    print(f"\n  results → {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
