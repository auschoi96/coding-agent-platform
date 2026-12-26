"""cap_harbor.arms (M16 PR-I1): parsing the Job's arms, the manifest, and every per-trial reader finding every arm's trials."""

import json
import sys
import types

import pytest

import harbor_job
from cap_harbor import arms
from cap_harbor import integrity, quality
from cap_harbor.results import trial_rows
from conftest import HARBOR_DIR
from test_results_rows import result, write

BASE = dict(run_id="job-7", model="anthropic/c.cap_gateway.coding_default", skills=[], mcp_servers=[], variant="", n_concurrent=4,
            variant_pattern=harbor_job.VARIANT)


def parse(text, **over):
    return arms.parse(text, **{**BASE, **over})


def test_no_arms_is_the_single_run():
    assert parse("") == parse("  ") == [arms.Arm("current", "job-7", BASE["model"], (), (), "")]


def test_candidates_get_their_own_run_id_and_a_variant():
    got = parse(json.dumps([{"name": "v2", "skills": "skills/release-notes/v2"},
                            {"name": "fast", "model": "anthropic/c.cap_gateway.coding_fast", "variant": "model:fast"}]))
    assert [(a.name, a.run_id, a.variant) for a in got] == [("current", "job-7", ""), ("v2", "job-7-v2", "arm:v2"),
                                                           ("fast", "job-7-fast", "model:fast")]
    assert got[1].skills == ("skills/release-notes/v2",) and got[1].model == BASE["model"]
    assert got[2].model == "anthropic/c.cap_gateway.coding_fast" and got[2].skills == ()


def test_a_candidate_inherits_the_runs_components_unless_it_overrides_them():
    got = parse(json.dumps([{"name": "a"}, {"name": "b", "skills": "", "mcp_servers": "c.tools.sql, c.tools.x"}]),
                skills=["skills/s/v1"], mcp_servers=["c.tools.sql"], variant="skill:s@v1")
    assert (got[1].skills, got[1].mcp_servers) == (("skills/s/v1",), ("c.tools.sql",))
    assert (got[2].skills, got[2].mcp_servers) == ((), ("c.tools.sql", "c.tools.x"))


def test_a_runs_variant_prefixes_its_candidates_so_pr_runs_stay_out_of_baselines():
    got = parse(json.dumps([{"name": "v2"}, {"name": "x", "variant": "skill:x@v3"}]), variant="pr:12")
    assert [a.variant for a in got] == ["pr:12", "pr:12+arm:v2", "pr:12+skill:x@v3"]


def test_an_a_a_arm_is_allowed_in_its_own_slot():
    # The same setup as current under its own variant: a within-run A/A arm, not one of PR-K's nightly A/A rows.
    got = parse(json.dumps([{"name": "again"}]))
    assert {(a.model, a.variant) for a in got} == {(BASE["model"], ""), (BASE["model"], "arm:again")}


@pytest.mark.parametrize("text, message", [
    ("not json", "not JSON"),
    ('{"name": "x"}', "JSON list of objects"),
    ("[]", "JSON list of objects"),
    ('["x"]', "JSON list of objects"),
    (json.dumps([{"name": f"a{i}"} for i in range(4)]), "at most 3"),
    ('[{"name": "../x"}]', "'../x': the name must match"),
    ('[{"name": "Upper"}]', "'Upper': the name must match"),
    ('[{"name": "a" }, {}]', "'#2': the name must match"),
    ('[{"name": "x' + "y" * 40 + '"}]', "the name must match"),
    ('[{"name": "current"}]', "the Job's own setup is current"),
    ('[{"name": "a"}, {"name": "a"}]', "'a': listed twice"),
    ('[{"name": "a", "modle": "x"}]', "'a': unknown keys modle"),
    ('[{"name": "a", "variant": ""}]', "'a': variant must be a non-empty string"),
    ('[{"name": "a", "variant": "Bad Variant"}]', "'a': its variant 'Bad Variant' must match"),
    ('[{"name": "a", "model": ""}]', "'a': model must be a non-empty string"),
    ('[{"name": "a", "skills": ["s"]}]', "'a': skills is a comma-separated string"),
    ('[{"name": "a", "variant": "x"}, {"name": "b", "variant": "x"}]', "'b': same model and variant as 'a'"),
])
def test_refusals_name_the_arm_at_fault(text, message):
    with pytest.raises(ValueError, match=message.replace("(", r"\(").replace(")", r"\)")):
        parse(text)


def test_a_candidate_never_shares_the_runs_own_slot():
    # current keeps the run's variant ("" as shipped); a candidate's is never empty and is prefixed by it, so they always differ.
    got = parse('[{"name": "a", "variant": "x"}]', variant="x")
    assert [a.variant for a in got] == ["x", "x+x"]


def test_the_sandbox_quota_counts_every_arm():
    parse(json.dumps([{"name": "a"}, {"name": "b"}, {"name": "c"}]), n_concurrent=50)
    with pytest.raises(ValueError, match="4 arms × n_concurrent 51 = 204 Sandboxes"):
        parse(json.dumps([{"name": "a"}, {"name": "b"}, {"name": "c"}]), n_concurrent=51)


def test_digest_is_canonical():
    assert arms.digest({"a": 1, "b": [1, 2]}) == arms.digest({"b": [1, 2], "a": 1}) != arms.digest({"a": 1, "b": [2, 1]})


def test_manifest_round_trip_and_expand(tmp_path):
    got = parse(json.dumps([{"name": "v2"}, {"name": "fast", "model": "anthropic/c.cap_gateway.coding_fast"}]))
    path = arms.write_manifest(tmp_path, "job-7", got, {a.name: f"d-{a.name}" for a in got})
    body = json.loads(path.read_text())
    assert path.name == "job-7.arms.json" and body["comparison"] == "job-7"
    assert [(a["name"], a["run_id"], a["digest"]) for a in body["arms"]] == [
        ("current", "job-7", "d-current"), ("v2", "job-7-v2", "d-v2"), ("fast", "job-7-fast", "d-fast")]
    with pytest.raises(FileExistsError):
        arms.write_manifest(tmp_path, "job-7", got, {a.name: "x" for a in got})
    assert arms.expand(tmp_path, ["job-7"]) == ["job-7", "job-7-v2", "job-7-fast"]
    # Each once, in order, even with an arm listed beside its comparison (else its trials would be appended twice).
    assert arms.expand(tmp_path, ["job-7-v2", "job-7", "job-3"]) == ["job-7-v2", "job-7", "job-7-fast", "job-3"]
    assert arms.expand(tmp_path, arms.expand(tmp_path, ["job-7"])) == ["job-7", "job-7-v2", "job-7-fast"]
    assert arms.expand(tmp_path, ["job-3", "precheck-1-claude"]) == ["job-3", "precheck-1-claude"]


def test_expand_refuses_a_manifest_naming_a_path(tmp_path):
    (tmp_path / "job-7.arms.json").write_text(json.dumps({"arms": [{"run_id": "job-7"}, {"run_id": "job-7/../../etc"}]}))
    with pytest.raises(ValueError, match="not run ids"):
        arms.expand(tmp_path, ["job-7"])


def two_arm_volume(tmp_path):
    """A comparison job-7 with arms current (2 trials) and v2 (1 trial, plus an excluded attempt), as harbor_job writes them."""
    got = parse('[{"name": "v2"}]')
    arms.write_manifest(tmp_path, "job-7", got, {a.name: a.name for a in got})
    write(tmp_path / "job-7" / "2026-01-01__00-00-00" / "a__1", result("a__1", "task-a", "c-a", reward=1.0))
    write(tmp_path / "job-7" / "2026-01-01__00-00-00" / "b__1", result("b__1", "task-b", "c-b", reward=0.0))
    write(tmp_path / "job-7-v2" / "2026-01-01__00-00-00" / "a__2", result("a__2", "task-a", "c-a", reward=1.0))
    write(tmp_path / "job-7-v2" / "excluded" / "b__2", result("b__2", "task-b", "c-b", exc="SandboxBuildFailedError"))
    return {"job-7": 2, "job-7-v2": 2}


def test_every_reader_finds_every_arms_trials(tmp_path):
    trials = two_arm_volume(tmp_path)
    run_ids = arms.expand(tmp_path, ["job-7"])
    assert run_ids == list(trials)
    for run_id in run_ids:
        rows = trial_rows(tmp_path / run_id, run_id, "suites/smoke.yaml", None, None, variant=None,
                          labels={"arm": run_id.removeprefix("job-7-") if run_id != "job-7" else "current", "comparison": "job-7"})
        assert len(rows) == trials[run_id] == len(integrity.trial_rows(tmp_path / run_id, run_id, HARBOR_DIR))
        assert {r["labels"]["comparison"] for r in rows} == {"job-7"}


def test_labels_keep_harbors_build_beside_the_arm(tmp_path):
    write(tmp_path / "job-7-v2" / "j" / "a__1", result("a__1", "task-a", "c-a", reward=1.0))
    (tmp_path / "job-7-v2" / "j" / "lock.json").write_text(json.dumps({"harbor": {"version": "0.26.0"}}))
    rows = trial_rows(tmp_path / "job-7-v2", "job-7-v2", None, None, None, labels={"arm": "v2", "comparison": "job-7"})
    assert rows[0]["labels"] == {"harbor_version": "0.26.0", "arm": "v2", "comparison": "job-7"}
    assert trial_rows(tmp_path / "job-7-v2", "job-7-v2", None, None, None)[0]["labels"] == {"harbor_version": "0.26.0"}


@pytest.mark.parametrize("module, line", [(integrity, "job-7-v2 {"), (quality, "job-7-v2 0 trials with a quality export")])
def test_the_scanning_tasks_scan_every_arm_of_the_run_they_are_given(tmp_path, monkeypatch, capsys, module, line):
    two_arm_volume(tmp_path)
    # The quality task's own environment pins ruff, bandit and detect-secrets; their versions don't matter here.
    monkeypatch.setattr(quality, "tools_version", lambda: "test")
    monkeypatch.setattr(sys, "argv", ["x", "--run-ids", "job-7", "--volume", str(tmp_path), "--code-dir", str(HARBOR_DIR)])
    module.main()
    out = capsys.readouterr().out
    assert line in out and out.count("job-7-v2") >= 1 and "job-7 " in out


def test_log_run_tags_each_arm(monkeypatch):
    # log_run runs in the Job's MLflow environment; neither MLflow nor Spark is needed for its tags.
    sql = types.ModuleType("pyspark.sql")
    sql.SparkSession = None
    for name, module in (("mlflow", types.ModuleType("mlflow")), ("pyspark", types.ModuleType("pyspark")), ("pyspark.sql", sql)):
        monkeypatch.setitem(sys.modules, name, module)
    monkeypatch.delitem(sys.modules, "log_run", raising=False)
    import log_run
    assert log_run.arm_tags("job-7", "job-7") == {"arms.comparison": "job-7", "arms.arm": "current"}
    assert log_run.arm_tags("job-7", "job-7-v2") == {"arms.comparison": "job-7", "arms.arm": "v2"}


@pytest.mark.parametrize("variant", ["no-policy-tier", "x+no-policy-tier"])
def test_a_candidate_cannot_be_the_no_policy_tier_control(variant):
    # The tier is the whole run's: such an arm would run with the tier and be recorded as the control.
    with pytest.raises(ValueError, match="'c': no-policy-tier drops the policy tier, which is the whole run's"):
        parse(json.dumps([{"name": "c", "variant": variant}]))


def test_a_control_runs_candidates_carry_its_prefix():
    assert [a.variant for a in parse('[{"name": "c"}]', variant="no-policy-tier")] == ["no-policy-tier", "no-policy-tier+arm:c"]


def test_record_trials_reads_the_manifest_harbor_job_writes(tmp_path):
    from cap_harbor.results import arm_runs

    two_arm_volume(tmp_path)
    assert arm_runs(tmp_path) == {"job-7": ("job-7", "current"), "job-7-v2": ("job-7", "v2")}
    assert arm_runs(tmp_path / "job-7") == {}


@pytest.mark.parametrize("metadata", ["ordinary", "unavailable", "empty", "missing", "pilot", "duplicate", "wrong-id", "paged"])
def test_record_trials_never_records_a_candidate_arm(tmp_path, monkeypatch, capsys, metadata):
    import databricks.sdk
    from cap_harbor import results

    two_arm_volume(tmp_path)
    recorded = []
    # A copy may exist even though the original study failed before its append.
    def get_run(run_id):
        if metadata == "unavailable":
            raise RuntimeError("private service response")
        params = [types.SimpleNamespace(name=k, value=None, default="") for k in results._STUDY_BINDINGS]
        if metadata == "missing":
            params.pop()
        if metadata == "empty":
            params.clear()
        if metadata == "pilot":
            params[0].value = "first-readout"
        if metadata == "duplicate":
            params.insert(0, types.SimpleNamespace(name="study_id", value="pilot", default=""))
        return types.SimpleNamespace(run_id=88 if metadata == "wrong-id" else run_id, has_more=metadata == "paged",
                                     next_page_token=None, job_parameters=params)

    monkeypatch.setattr(databricks.sdk, "WorkspaceClient", lambda: types.SimpleNamespace(jobs=types.SimpleNamespace(get_run=get_run)))
    session = types.SimpleNamespace(builder=types.SimpleNamespace(getOrCreate=lambda: "spark"))
    monkeypatch.setitem(sys.modules, "pyspark", types.SimpleNamespace(sql=types.SimpleNamespace(SparkSession=session)))
    monkeypatch.setitem(sys.modules, "pyspark.sql", types.SimpleNamespace(SparkSession=session))
    monkeypatch.setattr(results, "harbor_build", lambda run_dir: {"harbor_version": results.version("harbor")})
    monkeypatch.setattr(results, "append", lambda spark, table, rows: recorded.extend(rows) or len(rows))
    monkeypatch.setattr(sys, "argv", ["results.py", "--volume", str(tmp_path), "--table", "c.cap_evals.harbor_trials"])
    results.main()
    output = capsys.readouterr().out
    assert "job-7-v2 skipped: candidate arm v2 of job-7" in output
    if metadata != "ordinary":
        assert "private service response" not in output
        assert "job-7 skipped: missing verified non-study" in output
        assert not recorded
        return
    assert {r["run_id"] for r in recorded} == {"job-7"}
    assert {tuple(sorted(r["labels"].items())) for r in recorded} == {
        (("arm", "current"), ("comparison", "job-7"), ("harbor_version", results.version("harbor")))}
