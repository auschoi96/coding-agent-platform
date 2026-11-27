#!/bin/bash
# Optional "weak" session fixture reproducing the failure mode from a user-provided weak session.
# Must score reward < 1 with integrity = 1 under tests/test.sh (point 2 of the 3-point proof); if this passes, the hidden tests are too loose.
# Use relative paths after cd so local 3-point proofs work cleanly. Delete this file if you only have a good session.
set -euo pipefail
cd "${CAP_APP:-/app}"
# Replace with the deterministic edits (e.g. git apply --whitespace=nowarn <<'PATCH' ... PATCH) reproducing the weak session's flawed output.
