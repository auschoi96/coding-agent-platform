"""Cross-language contract tests for the App Actions Broker:
1. Feeds serialized `arms` JSON from fixtures/broker-arms-cases.json into real `cap_harbor.arms.parse(...)`.
2. Verifies `validateSuitePath` cases match `harbor_job.suite_problem(...)`.
3. Pins `SHIPPED_SUITE_COUNTS` in `bundles/admin/app/server/actions/shipped-suites.ts` against every real
   shipped suite under `evals/harbor/suites/` and `evals/kit-tests/suites/` using raw SHA-256,
   `cap_harbor.plain_yaml.problems`, PyYAML, and Harbor's `JobConfig` / `DatasetConfig`."""

import hashlib
import json
import re
from pathlib import Path

import pytest
import yaml
from harbor.models.job.config import DatasetConfig, JobConfig

import harbor_job
from cap_harbor import arms, plain_yaml

REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "broker-arms-cases.json"
SUITE_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "broker-suite-cases.json"
SHIPPED_SUITES_TS = REPO_ROOT / "bundles" / "admin" / "app" / "server" / "actions" / "shipped-suites.ts"
SHIPPED_SUITE_ROOTS = ("evals/harbor/suites", "evals/kit-tests/suites")

_TABLE_BLOCK_RE = re.compile(
    r"export const SHIPPED_SUITE_COUNTS:\s*Readonly<Record<string,\s*ShippedSuiteEntry>>\s*=\s*\{(.*?)\n\};",
    re.DOTALL,
)
_ENTRY_RE = re.compile(
    r"^\s*'([^']+)'\s*:\s*\{\s*\n\s*sha256:\s*'([0-9a-f]{64})',\s*\n\s*taskCount:\s*([0-9]+),?\s*\n\s*\},?\s*$",
    re.MULTILINE,
)


def _load_cases():
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def _load_suite_cases():
    return json.loads(SUITE_FIXTURE.read_text(encoding="utf-8"))["cases"]


def _parse_ts_shipped_suite_table() -> dict[str, dict[str, object]]:
    src = SHIPPED_SUITES_TS.read_text(encoding="utf-8")
    block_match = _TABLE_BLOCK_RE.search(src)
    assert block_match is not None, f"Could not find SHIPPED_SUITE_COUNTS in {SHIPPED_SUITES_TS}"
    body = block_match.group(1)
    entries: dict[str, dict[str, object]] = {}
    consumed: list[tuple[int, int]] = []
    for m in _ENTRY_RE.finditer(body):
        rel_path, sha256_hex, count_str = m.group(1), m.group(2), m.group(3)
        assert rel_path not in entries, f"Duplicate suite entry {rel_path!r} in {SHIPPED_SUITES_TS}"
        entries[rel_path] = {"sha256": sha256_hex, "task_count": int(count_str)}
        consumed.append(m.span())
    leftover = []
    pos = 0
    for start, end in consumed:
        leftover.append(body[pos:start])
        pos = end
    leftover.append(body[pos:])
    stray = "".join(leftover).strip()
    assert stray == "", f"Unparsed content in SHIPPED_SUITE_COUNTS: {stray!r}"
    return entries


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


def test_shipped_suite_counts_match_repo_files_pyyaml_and_harbor_dataset_config():
    ts_table = _parse_ts_shipped_suite_table()
    discovered_files = sorted(
        p
        for root in SHIPPED_SUITE_ROOTS
        for p in (REPO_ROOT / root).rglob("*.yaml")
        if not p.name.endswith(".profile.yaml")
    )
    discovered_rels = [p.relative_to(REPO_ROOT).as_posix() for p in discovered_files]
    assert len(discovered_rels) == 12
    assert sorted(ts_table.keys()) == discovered_rels, (
        "SHIPPED_SUITE_COUNTS keys out of sync with repo suite files: "
        f"ts={sorted(ts_table.keys())} vs repo={discovered_rels}"
    )

    for suite_file in discovered_files:
        rel = suite_file.relative_to(REPO_ROOT).as_posix()
        raw_bytes = suite_file.read_bytes()
        sha256_hex = hashlib.sha256(raw_bytes).hexdigest()
        text = raw_bytes.decode("utf-8")
        assert plain_yaml.problems(text) == [], f"{rel} has plain_yaml problems"

        data = yaml.safe_load(text)
        assert isinstance(data, dict), f"{rel} must parse to a YAML mapping"
        job_cfg = JobConfig.model_validate(data)
        ds_cfgs = [DatasetConfig.model_validate(d) for d in (data.get("datasets") or [])]

        pyyaml_tasks = data.get("tasks") or []
        pyyaml_datasets = data.get("datasets") or []
        pyyaml_count = len(pyyaml_tasks) + sum(len(d["task_names"]) for d in pyyaml_datasets)

        harbor_count = len(job_cfg.tasks)
        for task in job_cfg.tasks:
            for val in (getattr(task, "path", None), getattr(task, "name", None)):
                if val is not None:
                    assert not any(ch in str(val) for ch in "*?[]"), f"{rel}: glob in task {val!r}"
        for ds in ds_cfgs:
            assert ds.task_names and len(ds.task_names) > 0, f"{rel}: dataset missing explicit task_names"
            assert not ds.exclude_task_names, f"{rel}: dataset uses exclude_task_names"
            for name in ds.task_names:
                assert not any(ch in name for ch in "*?[]"), f"{rel}: glob in task_name {name!r}"
            harbor_count += len(ds.task_names)

        assert harbor_count == pyyaml_count and harbor_count > 0
        assert ts_table[rel] == {
            "sha256": sha256_hex,
            "task_count": harbor_count,
        }, f"{rel} mismatch: expected sha256={sha256_hex} count={harbor_count}, got {ts_table[rel]}"
