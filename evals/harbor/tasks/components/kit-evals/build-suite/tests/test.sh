#!/bin/bash
# Grades the agent's /app in a separate sandbox. check_suite.py writes {"reward", "files", "choices", "scope", "safety", "handoff"} to
# /logs/verifier/reward.json; if it can't run at all, everything scores 0.
mkdir -p /logs/verifier
python3 /tests/check_suite.py \
  || echo '{"reward": 0, "files": 0, "choices": 0, "scope": 0, "safety": 0, "handoff": 0}' > /logs/verifier/reward.json
