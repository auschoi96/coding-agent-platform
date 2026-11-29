#!/bin/bash
set -u
mkdir -p /logs/verifier
python3 -I /tests/verify_pii.py --app /app --tests /tests --out /logs/verifier/reward.json
exit 0
