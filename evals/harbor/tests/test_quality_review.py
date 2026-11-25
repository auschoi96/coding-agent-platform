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


# The review queue (docs/evidence/m16-review-queue.md): network-only trials aren't queued, and a full queue stops at once.
def test_for_review_leaves_out_network_only_trials():
    rows = [Row(trial_id="a", suspicious_rules=["network"]), Row(trial_id="b", suspicious_rules=[]),
            Row(trial_id="c", suspicious_rules=None), Row(trial_id="d", suspicious_rules=["grader_probe", "network"]),
            Row(trial_id="e", suspicious_rules=["credential_probe"]), Row(trial_id="f", suspicious_rules=["a_rule_added_later"])]
    queued, left_out = review.for_review(rows)
    assert [r.trial_id for r in queued] == ["d", "e", "f"] and left_out == 3


class FakeQueues:
    """add_review_queue_items, recording each call, or raising what a full queue raises (or another error)."""

    def __init__(self, error=None):
        self.added, self.error = [], error

    def add_review_queue_items(self, experiment_id, queue_id, dataset_id=None, dataset_record_ids=None):
        self.added.append(list(dataset_record_ids))
        if self.error:
            raise self.error
        return [Row(item_id=f"rqi-{r}") for r in dataset_record_ids]


class FakeDataset:
    dataset_id = "ds-1"

    def __init__(self, ids):
        self.ids = ids

    def merge_records(self, records):
        return self

    def to_df(self):
        # Only what enqueue() reads: iterrows() over records with an ID and inputs.
        return type("Frame", (), {"iterrows": lambda _: enumerate({"dataset_record_id": i, "inputs": {"trial_id": i}} for i in self.ids)})()


def timed_out(error_code):
    """The SDK's TimeoutError after retrying, caused by the last error (databricks/sdk/retries.py: raise ... from last_err)."""
    cause = Exception("refused")
    cause.error_code = error_code
    try:
        raise TimeoutError("Timed out after 0:01:00") from cause
    except TimeoutError as e:
        return e


def test_enqueue_adds_the_wanted_records():
    rq = FakeQueues()
    assert review.enqueue(FakeDataset(["r1", "r2", "r3"]), [], "trial_id", {"r1", "r3"}, "e", "q", rq=rq) == (2, 2)
    assert rq.added == [["r1", "r3"]]


def test_a_full_queue_is_a_clear_error():
    import pytest
    with pytest.raises(RuntimeError, match=r"integrity-review is full: it refused 2 items"):
        review.enqueue(FakeDataset(["r1", "r2"]), [], "trial_id", {"r1", "r2"}, "e", "q", rq=FakeQueues(timed_out("RESOURCE_EXHAUSTED")))


def test_another_timeout_is_raised_as_it_is():
    import pytest
    with pytest.raises(TimeoutError):
        review.enqueue(FakeDataset(["r1"]), [], "trial_id", {"r1"}, "e", "q", rq=FakeQueues(timed_out("TEMPORARILY_UNAVAILABLE")))


def test_bound_retries_sets_the_window_unless_one_is_set(monkeypatch):
    monkeypatch.delenv(review.RETRY_ENV, raising=False)
    review.bound_retries()
    assert review.RETRY_ENV == "MLFLOW_DATABRICKS_ENDPOINT_HTTP_RETRY_TIMEOUT" and review.os.environ[review.RETRY_ENV] == "60"
    monkeypatch.setenv(review.RETRY_ENV, "300")
    review.bound_retries()
    assert review.os.environ[review.RETRY_ENV] == "300"


def test_main_bounds_retries_before_any_mlflow_call():
    # The SDK client reads the window once, when MLflow first creates it: bound_retries() must come first in main().
    import inspect
    body = inspect.getsource(review.main)
    assert body.index("bound_retries()") < body.index("import mlflow")
