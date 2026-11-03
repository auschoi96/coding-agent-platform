#!/bin/bash
# The pull request's versions of the test files it changed (tests/hidden/, same paths as in the repository) replace the agent's
# copies, then those test files run in full: the new tests must pass and the old ones must still pass.
cp -r /tests/hidden/. /app/
cd /app && python3 -m unittest -q tests.test_more tests.test_recipes
if [ $? -eq 0 ]; then
  echo 1 > /logs/verifier/reward.txt
else
  echo 0 > /logs/verifier/reward.txt
fi
