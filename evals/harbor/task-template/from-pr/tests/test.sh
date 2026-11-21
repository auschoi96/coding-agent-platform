#!/bin/bash
# This task's verifier settings. The grading is tests/verify.sh with tests/run_tests.py, the same files in every from-pr task
# (evals/harbor/task-template/from-pr/tests/), and the test ids a pass needs are tests/expected_tests.json, recorded from the
# oracle's run when the task was made.
# CAP_LANGUAGE picks the integrity rules: python, javascript or typescript. CAP_TEST_RUNNER: unittest or pytest. CAP_IMPORT_ROOTS: where
# the repository's own packages import from, relative to /app ("." or, say, "src"). CAP_TESTS: unittest module names (tests.test_x),
# or pytest paths (tests/test_x.py).
export CAP_LANGUAGE="{{LANGUAGE}}"
export CAP_TEST_RUNNER="{{TEST_RUNNER}}"
export CAP_IMPORT_ROOTS="{{IMPORT_ROOTS}}"
export CAP_TESTS="{{TESTS}}"
exec bash "$(dirname "$0")/verify.sh"
