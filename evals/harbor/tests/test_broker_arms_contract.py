"""Cross-language contract test: feeds the App Actions Broker's exact serialized `arms` JSON
from fixtures/broker-arms-cases.json into the real `cap_harbor.arms.parse(...)`."""

import json
from pathlib import Path

import pytest

import harbor_job
from cap_harbor import arms

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "broker-arms-cases.json"


def _load_cases():
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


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
