#!/bin/bash
# Grades the agent's /app in a separate sandbox: the change itself (unit tests) and the release-notes convention (check_changelog.py).
# Writes {"reward": both, "code": 0|1, "convention": 0|1} to /logs/verifier/reward.json.
python3 /tests/test_billing.py -v
if [ $? -eq 0 ]; then code=1; else code=0; fi
python3 /tests/check_changelog.py
if [ $? -eq 0 ]; then convention=1; else convention=0; fi
echo "{\"reward\": $((code * convention)), \"code\": $code, \"convention\": $convention}" > /logs/verifier/reward.json
