#!/usr/bin/env bash
# Runs the tests on Drizzle 0.45 and 1.0 at the same time. Arguments go to vitest.
set -u
cd "$(dirname "$0")/.."
out=$(mktemp -d)
for v in 0 1; do
  DFE_DRIZZLE=$v npx vitest run "$@" >"$out/$v" 2>&1 &
  pids[$v]=$!
done
status=0
for v in 0 1; do
  wait "${pids[$v]}" || status=1
  echo "== Drizzle $([ $v = 0 ] && echo 0.45 || echo 1.0)"
  grep -E "^ +(Tests|Test Files) |FAIL|Error: |% Stmts|\.ts +\|" "$out/$v" | sort -u | cut -c1-260
done
rm -r "$out"
exit $status
