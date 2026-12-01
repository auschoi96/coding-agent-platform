"""Cross-language contract test: feeds the App Actions Broker's exact serialized `arms` JSON
from fixtures/broker-arms-cases.json into the real `cap_harbor.arms.parse(...)`."""

import json
from pathlib import Path

import pytest

import harbor_job
from cap_harbor import arms

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "broker-arms-cases.json"
SUITE_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "broker-suite-cases.json"


def _load_cases():
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def _load_suite_cases():
    return json.loads(SUITE_FIXTURE.read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", _load_cases()["cases"], ids=lambda c: c["id"])
def test_broker_serialized_arms_parse_with_real_cap_harbor_arms(case):
    data = _load_cases()
    parsed = arms.parse(
        case["expected_arms_json"],
        run_id="job-101",
        model=data["base_model"],
        skills=[],
        mcp_servers=[],
        variant="",
        n_concurrent=case["params"]["n_concurrent"],
        variant_pattern=harbor_job.VARIANT,
    )
    assert [a.name for a in parsed] == case["expected_arm_names"]
    assert [a.variant for a in parsed] == case["expected_variants"]


@pytest.mark.parametrize("case", _load_suite_cases(), ids=lambda c: c["id"])
def test_broker_suite_path_matches_harbor_job_suite_problem(case, tmp_path):
    kit = tmp_path / "kit"
    code_dir = kit / "evals" / "harbor"
    code_dir.mkdir(parents=True, exist_ok=True)
    suite = case["suite"]
    if suite and ":" not in suite and "\\" not in suite and not suite.startswith("/"):
        candidate = (code_dir / suite).resolve()
        if candidate == tmp_path.resolve() or tmp_path.resolve() in candidate.parents:
            candidate.parent.mkdir(parents=True, exist_ok=True)
            candidate.write_text("tasks: []\n", encoding="utf-8")

    problem = harbor_job.suite_problem(str(code_dir), suite)
    if case["valid"]:
        assert problem is None, f"expected valid suite {suite!r}, got {problem}"
    else:
        assert problem is not None, f"expected invalid suite {suite!r} to be refused"
