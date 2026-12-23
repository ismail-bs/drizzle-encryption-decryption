#!/usr/bin/env bash
# Runs all tests on Drizzle 0.45 and 1.0 and measures the coverage of both runs
# together. Each version has code of its own that the other cannot run, so the
# number of one version alone says little. Fails if a test fails, or below the
# thresholds in vitest.config.ts.
set -uo pipefail
cd "$(dirname "$0")/.."

rm -rf coverage
pids=()
for version in 0 1; do
  DFE_DRIZZLE=$version DFE_COVERAGE_PART=$version npx vitest run --coverage \
    --reporter=default --reporter=blob --outputFile.blob="coverage/blob/$version.json" &
  pids+=($!)
done
failed=0
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
[[ $failed == 0 ]] || { echo 'A test run failed.' >&2; exit 1; }

npx vitest --merge-reports=coverage/blob --coverage
