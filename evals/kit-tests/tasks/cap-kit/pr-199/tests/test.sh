#!/bin/bash
# This task's verifier settings. The grading is tests/verify.sh with tests/run_tests.py, the same files in every from-pr task
# (evals/harbor/task-template/from-pr/tests/), and the test ids a pass needs are tests/expected_tests.json, recorded from the
# oracle's run when the task was made.
export CAP_LANGUAGE="python"
export CAP_TEST_RUNNER="pytest"
export CAP_IMPORT_ROOTS="evals/harbor evals/harbor/tests"
export CAP_TESTS="evals/harbor/tests/test_integrity.py --deselect evals/harbor/tests/test_integrity.py::test_hostile_input_scans_in_linear_time"
exec bash "$(dirname "$0")/verify.sh"
