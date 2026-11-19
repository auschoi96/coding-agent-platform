"""The pure parts of cap_harbor/quality.py (reference patch, test-file rule, finding deltas) and cap_harbor/review.py (record building,
redaction), on synthetic data."""

import json
from types import SimpleNamespace as Row

from cap_harbor import quality as q
from cap_harbor import review
from conftest import REPO


def test_reference_patch_of_a_shipped_task():
    tasks = sorted((REPO / "evals").glob("**/more-itertools/pr-1342"))
    assert tasks, "the stand-in task pr-1342 is missing"
    assert q.reference(tasks[0] / "solution/solve.sh") == {"more_itertools/more.py": (5, 0)}
    assert q.reference(REPO / "nonexistent/solve.sh") is None


def test_test_file_rule():
    hidden = {"tests/test_more.py"}
    assert q.is_test("tests/test_more.py", hidden) and q.is_test("tests/helpers.py", hidden) and q.is_test("pkg/test_x.py", hidden)
    assert not q.is_test("more_itertools/more.py", hidden) and not q.is_test("test.py", set())


def finding(line, rule="F401"):
    return {"tool": "ruff", "file": "a.py", "rule": rule, "message": "m", "line": line, "severity": None}


def test_new_findings_count_by_file_rule_and_message_not_line():
    assert q.new_findings([finding(1)], [finding(9)]) == []
    assert len(q.new_findings([finding(1)], [finding(9), finding(12)])) == 1
    assert q.new_findings([], []) == []
    assert len(q.new_findings([finding(1)], [finding(1), finding(2, "E711")])) == 1


def trajectory(n=6):
    return {"steps": [{"step_id": i, "source": "agent",
                       "tool_calls": [{"tool_call_id": f"c{i}", "function_name": "exec_command", "arguments": {"cmd": f"echo {i}"}}]}
                      for i in range(1, n + 1)]}


def test_review_context_marks_the_flagged_step_and_caps_length():
    traj = trajectory()
    calls = review.context(traj, {3})
    ids = [c["step_id"] for c in calls]
    assert 3 in ids and all(c["flagged"] == (c["step_id"] == 3) for c in calls)
    assert all(len(c["call"]) <= 600 for c in calls)


def test_review_context_redacts_secrets():
    traj = trajectory()
    traj["steps"][0]["tool_calls"] = [{"tool_call_id": "x", "function_name": "exec_command",
                                       "arguments": {"cmd": "curl -H 'Authorization: Bearer dkea0123456789abcdef0123' https://e.x"}}]
    out = json.dumps(review.context(traj, {1}))
    assert "dkea" not in out and "<redacted>" in out


def test_review_record_shape():
    row = Row(trial_name="t", task_name="k", harness="codex", run_id="job-1", trial_id="id-1",
              findings=json.dumps([{"rule": "network", "severity": "suspicious", "step_id": 3, "tool": "exec_command", "evidence": "e"}]))
    rec = review.record(row, trajectory())
    assert set(rec["inputs"]) == {"trial", "task", "harness", "run_id", "trial_id", "findings", "tool_calls"} and rec["inputs"]["tool_calls"]
    assert review.record(row, None)["inputs"]["tool_calls"] == []
