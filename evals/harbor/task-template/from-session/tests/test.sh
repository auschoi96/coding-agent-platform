#!/bin/bash
# This task's verifier settings. Reuses the hardened from-pr verifier (tests/verify.sh + tests/run_tests.py) and
# tests/expected_tests.json so exit-code tricks, runner shadowing, and test-setup edits cannot pass.
export CAP_LANGUAGE="python"
export CAP_TEST_RUNNER="unittest"
export CAP_IMPORT_ROOTS="."
export CAP_TESTS="tests.test_example"
exec bash "$(dirname "$0")/verify.sh"
