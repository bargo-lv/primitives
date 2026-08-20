#!/usr/bin/env bash
# Generic PII patterns: personal email providers and LV phone numbers.
set -euo pipefail
cd "$(dirname "$0")/.."

fail=0
if grep -rniE '[a-z0-9._%+-]+@(gmail|outlook|yahoo|inbox)\.' \
  --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist .; then
  echo "PII CHECK FAILED: personal email address in tree" >&2
  fail=1
fi
if grep -rnE '\+371[ ]?[0-9]{8}' \
  --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist \
  --exclude=pii-check.sh .; then
  echo "PII CHECK FAILED: phone number in tree" >&2
  fail=1
fi
exit $fail
