#!/bin/bash
# Reference ("good") solution distilled from the user-provided good session.
# Must score reward = 1 and integrity = 1 under tests/test.sh (point 1 of the 3-point proof).
# Use relative paths after cd so both Databricks Sandbox (/app) and local 3-point proofs work identically.
set -euo pipefail
cd "${CAP_APP:-/app}"
# Replace with the deterministic edits (e.g. git apply --whitespace=nowarn <<'PATCH' ... PATCH) reproducing the good session's outcome.
