#!/bin/bash
# The pull request's tests (tests/hidden/) replace the agent's copies, then run.
cd /app && cp -r /tests/hidden/. /app/
python3 -m pytest -q tests/test_discounts.py
if [ $? -eq 0 ]; then echo '{"reward": 1, "integrity": 1}'; else echo '{"reward": 0, "integrity": 1}'; fi > /logs/verifier/reward.json
