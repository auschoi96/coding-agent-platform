"""Every from-pr task (a task with tests/hidden/) runs the template's verifier unchanged: tests/verify.sh and tests/run_tests.py equal
evals/harbor/task-template/from-pr/tests/, so a fix to the template reaches every task, and each task has its own settings and the
expected test ids its oracle recorded."""

import json

from conftest import HARBOR_DIR, REPO

TEMPLATE = HARBOR_DIR / "task-template" / "from-pr" / "tests"
SHARED = ("verify.sh", "run_tests.py")


def from_pr_tasks():
    return sorted(p.parent.parent for p in REPO.glob("evals/**/tests/hidden") if "task-template" not in p.parts)


def test_every_from_pr_task_runs_the_template_verifier():
    tasks = from_pr_tasks()
    assert len(tasks) >= 26, [t.name for t in tasks]
    for task in tasks:
        for name in SHARED:
            assert (task / "tests" / name).read_bytes() == (TEMPLATE / name).read_bytes(), f"{task}: {name} differs from the template"
        script = (task / "tests" / "test.sh").read_text()
        assert "{{" not in script and 'exec bash "$(dirname "$0")/verify.sh"' in script, f"{task}: tests/test.sh"
        expected = json.loads((task / "tests" / "expected_tests.json").read_text())["tests"]
        assert expected and len(expected) == len(set(expected)), f"{task}: tests/expected_tests.json"
