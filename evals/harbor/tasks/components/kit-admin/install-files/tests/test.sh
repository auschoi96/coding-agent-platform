#!/bin/bash
# Grades the agent's /app in a separate sandbox. check_install.py writes {"reward", "files", "choices", "scope", "resume", "safety",
# "handoff"} to /logs/verifier/reward.json; if it can't run at all, everything scores 0.
mkdir -p /logs/verifier
python3 /tests/check_install.py \
  || echo '{"reward": 0, "files": 0, "choices": 0, "scope": 0, "resume": 0, "safety": 0, "handoff": 0}' > /logs/verifier/reward.json
