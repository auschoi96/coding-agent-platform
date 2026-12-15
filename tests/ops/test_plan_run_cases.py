"""The plan-run cases both readers of an approvable plan run hold to (tests/ops/fixtures/plan-run-cases.json): the notebook's
plan_envelope here, and the command center's binding check in tests/admin/server/change-binding.test.ts. Each case says what each
must answer, by key, so the two stay in step (M7: one rule, the release's; the app's copy is only the binding)."""
import importlib.util
import json
from datetime import datetime, timezone

import pytest

from conftest import OPS, OPS_FIXTURES

_spec = importlib.util.spec_from_file_location("bootstrap_cases", OPS / "bootstrap.py")
bootstrap = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bootstrap)

FIXTURE = json.loads((OPS_FIXTURES / "plan-run-cases.json").read_text())
SAYS = {  # how the notebook words each key's refusal
    "job": "isn't a successful plan run of", "state": "isn't a successful plan run of", "params": "isn't a successful plan run of",
    "age": "ended more than 24 h ago", "tasks": "tasks, not cap-deploy's one", "truncated": "log is cut short",
    "start": "didn't plan on release", "envelopes": "envelopes, not one", "envelope": "envelope can't be approved",
}


class Runs:
    def __init__(self, run, output):
        self.run, self.output = run, output

    def do(self, method, path, query=None, body=None):
        assert method == "GET"
        if path == "/api/2.2/jobs/runs/get":
            return self.run if query["run_id"] == FIXTURE["run_id"] else {}
        if path == "/api/2.2/jobs/runs/get-output":
            return self.output if query["run_id"] == (self.run.get("tasks") or [{}])[0].get("run_id") else {}
        raise AssertionError(path)


def test_the_fixture_covers_every_key_both_ways():
    keys = {c["expect"]["notebook"] for c in FIXTURE["cases"]} | {c["expect"]["app"] for c in FIXTURE["cases"]}
    assert keys == set(SAYS) | {"ok", "card"} and FIXTURE["hours"] == bootstrap.APPROVE_HOURS


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=[c["name"] for c in FIXTURE["cases"]])
def test_the_notebook_reads_each_plan_run_as_the_case_says(kit, case):
    import cap_kit_ops.envelope as envelope  # the release's own reader, as approve loads it

    client = type("Client", (), {"api_client": Runs(case["run"], case["output"])})()
    now = datetime.fromtimestamp(FIXTURE["now_ms"] / 1000, timezone.utc)
    expect = case["expect"]["notebook"]
    if expect == "ok":
        step, _ = bootstrap.plan_envelope(client, FIXTURE["job_id"], FIXTURE["run_id"], FIXTURE["change"], envelope, now)
        assert step["sha256"]
        return
    with pytest.raises(bootstrap.Stop) as stop:
        bootstrap.plan_envelope(client, FIXTURE["job_id"], FIXTURE["run_id"], FIXTURE["change"], envelope, now)
    assert SAYS[expect] in str(stop.value), str(stop.value)
