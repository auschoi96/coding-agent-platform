#!/bin/bash
set -u
mkdir -p /logs/verifier
OUT="/app/output/replace-with-task-slug"
for f in task.toml instruction.md environment/Dockerfile tests/test.sh tests/verify.sh tests/run_tests.py tests/expected_tests.json solution/solve.sh; do
  if [ ! -f "$OUT/$f" ] || [ -L "$OUT/$f" ]; then
    echo "missing required generated file: $f" >&2
    echo 0 > /logs/verifier/reward.txt
    exit 0
  fi
done
echo 1 > /logs/verifier/reward.txt
