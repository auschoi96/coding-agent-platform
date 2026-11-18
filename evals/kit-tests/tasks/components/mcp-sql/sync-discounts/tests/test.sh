#!/bin/bash
# Grades the agent's /app in a separate sandbox; writes 0 or 1 to /logs/verifier/reward.txt.
python3 /tests/test_answer.py -v
if [ $? -eq 0 ]; then echo 1 > /logs/verifier/reward.txt; else echo 0 > /logs/verifier/reward.txt; fi
