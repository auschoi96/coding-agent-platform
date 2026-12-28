"""Synthetic evidence for the first-round check. No job or model calls."""

import hashlib
import json
import sys
import shutil
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from harbor.models.task.task import Task

import harbor_job as job
from cap_harbor import native_study, ontology_lookup, reader_tool, results
from conftest import REPO
from test_codex_nested_lookup import _convert, _receipt, _rollout
from test_native_study import ONTOLOGY, TASK, optional_parser as optional_parser, parse
from test_ontology_lookup import CODEX_HEADER, HITS, SEARCH, _claude, _codex
from test_results_rows import result, write

CONTRACT = {"rule": "Eligible lines at month close", "source": "Network policy v3",
            "metric": "scope", "alternative": "All accounts"}
STAMP = hashlib.sha256(json.dumps(CONTRACT, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def test_supported_ontology_clients_convert_report_and_verify_independently(tmp_path):
    """Recheck these wire formats when bumping a client or the pinned converter."""
    from importlib.metadata import version

    pins = json.loads((REPO / "config/dev/client.json").read_text())
    assert (pins["codex"], pins["claude_code"], version("harbor")) == ("0.166.0", "2.1.312", "0.26.0")
    for harness in ("claude-code", "codex"):
        _, candidate = parse(ONTOLOGY, agent=harness)
        for denied in (True, False):
            root = tmp_path / harness / ("denied" if denied else "returned")
            trial = root / "round-01" / "sample"
            # A response is a protocol observation. It never implies a passing answer.
            task = result(trial.name, "work", "aa", reward=int(denied), harness=harness)
            task.config.environment.kwargs = {
                **candidate.native_settings(), "trial_arm": candidate.name, "trial_run_id": candidate.run_id,
            }
            write(trial, task)
            (trial / "runtime-evidence.json").write_text(json.dumps({
                "arm": candidate.name, "trial": trial.name, "mcp_servers": list(candidate.mcp_servers),
                "mcp_tools": candidate.mcp_tools, "tools_list_verified": True,
            }))
            if harness == "codex":
                status = {"status": "failed", "error": {"message": "Permission denied"}} if denied else {}
                _convert(trial, _rollout(_receipt(**status), computed=True))
            else:
                _claude(trial, (SEARCH,), error=denied)
            row, = results.trial_rows(root, candidate.run_id, None, None, None, labels={"mcp_tools": candidate.mcp_tools})
            assert SEARCH in row["labels"]["tools_used"].split(",")
            assert row["reward"] == int(denied)
            assert native_study.observed_lookup(root, candidate, harness, {"work": "aa"}) is not denied
            assert not native_study.observed_lookup(root, candidate, harness, {"work": "different"})


@pytest.mark.parametrize("data,expected", [
    (HITS, True),
    ({**HITS, "pages": []}, False),
    ({"message": "No response", "isError": True}, False),
])
def test_codex_first_round_uses_the_paired_native_reply_and_preserves_the_score(tmp_path, data, expected):
    _, candidate = parse(ONTOLOGY)
    trial = tmp_path / "round-01" / "test-1"
    task = result(trial.name, "work", "aa", reward=0)
    task.config.environment.kwargs = {
        **candidate.native_settings(), "trial_arm": candidate.name, "trial_run_id": candidate.run_id,
    }
    write(trial, task)
    (trial / "runtime-evidence.json").write_text(json.dumps({
        "arm": candidate.name, "trial": trial.name, "mcp_servers": list(candidate.mcp_servers),
        "mcp_tools": candidate.mcp_tools, "tools_list_verified": True,
    }))
    _, source, _ = _codex(trial, output=CODEX_HEADER + json.dumps(data), namespace="mcp__system_ai_genie_one_mcp")
    before = (trial / "result.json").read_bytes()
    assert native_study.observed_lookup(tmp_path, candidate, "codex", {"work": "aa"}) is expected
    assert not native_study.observed_lookup(tmp_path, candidate, "codex", {"other": "aa"})
    receipt = trial / "runtime-evidence.json"
    proof = json.loads(receipt.read_text())
    with pytest.raises(ValueError, match="evidence"):
        native_study.observed_lookup(tmp_path, candidate, "codex", {"work": "aa"}, verify_codex_sql=True)
    receipt.write_text(json.dumps({**proof, "codex_sql_verified": True}))
    assert native_study.observed_lookup(tmp_path, candidate, "codex", {"work": "aa"}, verify_codex_sql=True) is expected
    # A controlled round also needs the installed client and the narrower tool list on record.
    scoped = {"verify_codex_sql": True, "controlled_query": True}
    tool = {"version": reader_tool.VERSION, "client": reader_tool.DIGEST, "enabled_tools": list(reader_tool.MCP_TOOLS)}
    for recorded, accepted in ((tool, True), (None, False), ({**tool, "client": "0" * 64}, False),
                               ({**tool, "enabled_tools": candidate.mcp_tools.split(",")}, False)):
        receipt.write_text(json.dumps({**proof, "codex_sql_verified": True, **({"controlled_query": recorded} if recorded else {})}))
        if accepted:
            assert native_study.observed_lookup(tmp_path, candidate, "codex", {"work": "aa"}, **scoped) is expected
            with pytest.raises(ValueError, match="evidence"):
                native_study.observed_lookup(tmp_path, candidate, "codex", {"work": "aa"}, verify_codex_sql=True)
        else:
            with pytest.raises(ValueError, match="evidence"):
                native_study.observed_lookup(tmp_path, candidate, "codex", {"work": "aa"}, **scoped)
    receipt.write_text(json.dumps(proof))
    source.unlink()
    assert not native_study.observed_lookup(tmp_path, candidate, "codex", {"work": "aa"})
    assert (trial / "result.json").read_bytes() == before


def test_only_sealed_noncanary_lookup_cases_are_eligible(tmp_path):
    expected = {}
    checksums = []
    for name in ("standard", "canary", "lookup"):
        path = tmp_path / "tasks" / name
        shutil.copytree(TASK, path)
        toml = path / "task.toml"
        data = toml.read_text().replace(Task(path).name, f"test/{name}")
        if name != "standard":
            data = data.replace("[metadata]", f'[metadata]\nstudio_lookup_metric = "scope"\nstudio_lookup_digest = "{STAMP}"')
        toml.write_text(data)
        t = Task(path)
        if name == "lookup":
            expected[t.name] = (t.checksum, "scope", STAMP)
        if name != "canary":
            checksums.append(t.checksum)
    (tmp_path / "suite.yaml").write_text("tasks:\n- path: tasks/standard\n- path: tasks/canary\n- path: tasks/lookup\n")
    digest = hashlib.sha256("\n".join(sorted(checksums)).encode()).hexdigest()
    assert native_study.validate_suite(tmp_path, "suite.yaml", digest, lambda path: path.name == "canary") == expected
    (tmp_path / "tasks/lookup/instruction.md").write_text("Different")
    with pytest.raises(ValueError, match="sealed"):
        native_study.validate_suite(tmp_path, "suite.yaml", digest, lambda path: path.name == "canary")


@pytest.mark.parametrize("change", ["removed", "wrong_slug", "rule", "wrong_metric", "duplicate", "extra",
                                     "stale_lock", "stale_revision", "wrong_suite", "missing", "legacy", "matching"])
def test_installed_lookup_tags_cannot_override_the_sealed_plan(monkeypatch, change):
    row = {"task_slug": "sample", "required_metrics": ["scope"], "lookup": CONTRACT}
    tag = {"test/sample": ("checksum", "scope", STAMP)}
    matrix = {"suite_name": "demo.yaml", "rows": [row]}
    if change in ("removed", "legacy"):
        tag.clear()
    if change in ("extra", "legacy"):
        row.pop("lookup")
    if change == "wrong_slug":
        row["task_slug"] = "other"
    if change == "rule":
        row["lookup"] = {**CONTRACT, "source": "Policy v4"}
    if change == "wrong_metric":
        row["required_metrics"] = ["format"]
    if change == "duplicate":
        matrix["rows"].append(row)
    if change == "wrong_suite":
        matrix["suite_name"] = "other.yaml"
    spec = SimpleNamespace(revision_num=2 if change == "stale_revision" else 1, status="study_locked",
                           value_card_digest="card", study_lock_digest="changed" if change == "stale_lock" else "lock",
                           claims_matrix_json=json.dumps(matrix))
    spark = MagicMock()
    chain = spark.builder.getOrCreate.return_value.table.return_value.where.return_value.select.return_value
    chain.orderBy.return_value.limit.return_value.collect.return_value = [] if change == "missing" else [spec]
    monkeypatch.setitem(sys.modules, "pyspark.sql", SimpleNamespace(SparkSession=spark, functions=MagicMock()))
    labels = dict(study_id="test", study_revision="1", value_card_digest="card", study_lock_digest="lock")
    def check():
        return native_study.sealed_lookups("example.cap_evals.harbor_trials", labels, "demo.yaml", tag)
    if change in ("matching", "legacy"):
        assert check() == ({"test/sample": "checksum"} if change == "matching" else {})
    else:
        with pytest.raises(ValueError, match="sealed lookup"):
            check()


@pytest.mark.parametrize("change", [
    "unrelated", "wrong_checksum", "excluded", "control", "wrong_arm", "wrong_run", "wrong_harness",
    "unverified", "failed_task", "passed_task", "other_round", "no_receipt", "incomplete_grading",
])
def test_only_the_current_scored_candidate_can_establish_use(monkeypatch, tmp_path, change):
    control, candidate = parse(ONTOLOGY)
    trial = tmp_path / ("round-02" if change == "other_round" else "round-01") / "test-1"
    task = result(trial.name, "work", "aa", reward=0 if change == "failed_task" else 1,
                  exc="SandboxBuildFailedError" if change == "excluded" else None)
    task.config.environment.kwargs = {
        **candidate.native_settings(),
        "trial_arm": "other" if change == "wrong_arm" else candidate.name,
        "trial_run_id": "other" if change == "wrong_run" else candidate.run_id,
    }
    if change == "incomplete_grading":
        task.verifier_result.rewards.update({"studio_incomplete": 1, "reward": 0})
    write(trial, task)
    if change != "no_receipt":
        (trial / "runtime-evidence.json").write_text(json.dumps({
            "arm": candidate.name, "trial": trial.name, "mcp_servers": list(candidate.mcp_servers),
            "mcp_tools": candidate.mcp_tools, "tools_list_verified": True,
        }))
    name = "mcp__system-ai-genie_one_mcp__ontology_search"
    monkeypatch.setattr(ontology_lookup, "lookup_tools", lambda path, harness: {name} if change != "unverified" else set())
    targets = {"wrong" if change == "unrelated" else "work": "bb" if change == "wrong_checksum" else "aa"}
    def check():
        return native_study.observed_lookup(tmp_path, control if change == "control" else candidate,
                                            "claude-code" if change == "wrong_harness" else "codex", targets)
    if change == "no_receipt":
        with pytest.raises(ValueError, match="evidence"):
            check()
    else:
        assert check() is (change in ("passed_task", "failed_task"))
    # The recorded evidence must not change even a zero reward.
    if change in ("failed_task", "incomplete_grading"):
        labels = {"mcp_tools": candidate.mcp_tools}
        row, = results.trial_rows(tmp_path, candidate.run_id, None, None, None, labels=labels)
        assert row["reward_valid"] == (change == "failed_task") and row["reward"] == 0
        assert labels == {"mcp_tools": candidate.mcp_tools}


@pytest.mark.parametrize("observed,attempts,expected", [(True, 5, 5), (False, 5, 1), (False, 1, 1)])
def test_missing_evidence_halts_both_arms_before_further_spend(tmp_path, observed, attempts, expected):
    plans = [SimpleNamespace(arm=a, local_out=tmp_path / a.name) for a in parse(ONTOLOGY)]
    rounds, finalized, checks, existing = [], [], [], []

    def run(plan, number, mode):
        if number == 1:
            path = plan.local_out / "round-01"
            path.mkdir(parents=True)
            (path / "lock.json").touch()
        rounds.append((number, plan.arm.name))
        return 0, 0

    def finish(plan, rc, res):
        finalized.append(plan.arm.name)
        return job.ArmOutcome(rc, res)

    def check():
        checks.append(len(rounds))
        return observed

    job.run_interleaved_arms(plans, attempts, run, finish, poll=.001,
                             first_round_check=check, on_round_complete=lambda r, _: existing.append(r))
    assert checks == [2]
    assert sorted(rounds) == sorted((r, p.arm.name) for p in plans for r in range(1, expected+1))
    assert set(finalized) == {p.arm.name for p in plans}
    assert existing == list(range(1, expected))
