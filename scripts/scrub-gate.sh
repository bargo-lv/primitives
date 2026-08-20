#!/usr/bin/env bash
# Commit-blocking publication gate. Two layers:
#  1. Specific banned strings from .scrub-patterns (private, gitignored —
#     kept out of the public tree so the list itself leaks nothing).
#  2. Generic PII patterns (scripts/pii-check.sh, committed).
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -f .scrub-patterns ]; then
  hits=$(grep -riF -f .scrub-patterns \
    --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist \
    --exclude=.scrub-patterns . || true)
  if [ -n "$hits" ]; then
    echo "$hits"
    echo "SCRUB GATE FAILED: banned string present in tree" >&2
    exit 1
  fi
else
  echo "scrub-gate: .scrub-patterns not present (private list); running generic checks only"
fi

bash scripts/pii-check.sh
echo "scrub-gate: clean"
