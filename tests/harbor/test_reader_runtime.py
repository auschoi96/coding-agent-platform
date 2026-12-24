"""Offline reader-pair integration. Fake the lease, Harbor subprocess and Spark, use real Job and evidence code."""

import asyncio
import hashlib
import json
import sys
import tomllib
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import pytest
from harbor.cli.utils import parse_kwargs
from harbor.models.task.task import Task

import cap_harbor
import harbor_job as job
from cap_harbor import arms, databricks_sandbox as dbx, native_study, reader_policy, results, study_receipts
from test_gate import Col, Frame
from test_native_study import HOST, TASK, fake_sandbox, launch_args, optional_parser as optional_parser, parse
from test_ontology_lookup import CODEX_HEADER, HITS, SEARCH, _claude, _codex
from test_results_rows import result

PAIR = "a5" * 32
SPEC = dict(name="modeled-data", mcp_servers=arms.ONTOLOGY_SERVER, mcp_tools=arms.ONTOLOGY_TOOLS, reader_pair=PAIR)
MODELS = {"codex": "openai/cat.cap_gateway.coding_astra", "claude-code": "anthropic/cat.cap_gateway.coding_default"}
# Reverse the order to catch accidental positional assignment.
READERS = {"modeled-data": ("synthetic-reader-b", "private-example-b"), "current": ("synthetic-reader-a", "private-example-a")}
PRIVATE = ("synthetic-parent", "synthetic-canary", *(s for pair in READERS.values() for s in pair))


@pytest.mark.parametrize("override", [
    {"name": "other"}, {"reader_pair": ""}, {"reader_pair": None}, {"reader_pair": PAIR.upper()},
    {"reader_pair": PAIR + "\n"}, {"reader_pair": PAIR[1:]}, {"reader_pair": ["digest"]},
    {"mcp_servers": arms.ONTOLOGY_SERVER + ",other"}, {"mcp_tools": "ontology_search"},
    {"model": MODELS["codex"]}, {"agent": "codex"}, {"kind": "harness"}, {"variant": "custom"},
    {"skills": ""}, {"runtime_image": ""}, {"instructions_file": ""}, {"command_argv_json": ""},
    {"trial_client_id": "untrusted"}, {"secret": "untrusted"},
])
def test_only_exact_pin_can_select_readers(override):
    with pytest.raises(ValueError):
        parse({**SPEC, **override}, model=MODELS["codex"])


def test_reader_arm_cannot_mix_or_shadow_pins():
    for spec in ({"name": "modeled-data", "reader_pair": PAIR}, {**SPEC, "mcp_tools": None}):
        with pytest.raises(ValueError):
            parse(spec)
    with pytest.raises(ValueError):
        parse(SPEC, {"name": "other"})
    with pytest.raises(ValueError, match="duplicate"):
        arms.parse('[' + json.dumps(SPEC).replace('{', '{"reader_pair":"ignored",') + ']',
                   run_id="job-1", model=MODELS["codex"], skills=[], mcp_servers=[], variant="study:explicit-components",
                   agent="codex", n_concurrent=1, variant_pattern=job.VARIANT)


def _args(tmp_path, harness):
    argv = launch_args(tmp_path, harness, SPEC)
    for flag, value in (("--model", MODELS[harness]), ("--attempts", "2"), ("--n-concurrent", "2"),
                        ("--volume", str(tmp_path / "volume"))):
        argv[argv.index(flag) + 1] = value
    if harness == "codex":
        argv[argv.index("--agent-kwarg") + 1] = "reasoning_effort=high"
    return argv


@pytest.mark.parametrize("flag,value", [
    ("--ontology-access", "tools"), ("--study-id", ""), ("--study-run-kind", "calibration"),
    ("--study-lock-digest", ""), ("--study-suite-digest", "e" * 64), ("--shipped-components", "config"),
    ("--model", "openai/cat.cap_gateway.coding_codex"), ("--model", "openai/another.cap_gateway.coding_astra"),
    ("--agent-kwarg", "reasoning_effort=low"), ("--attempts", "0"), ("--n-concurrent", "5"),
    ("--dataset", "example"), ("--suite", "suites/calibrated.yaml"), ("--mcp-servers", arms.ONTOLOGY_SERVER),
    ("--skills", "added"), ("--claude-settings", "overlay"), ("--command-env-allowlist", "EXTRA=1"),
])
def test_refuse_unsealed_or_modified_launch_before_access(tmp_path, monkeypatch, flag, value):
    def unexpected(*args):
        pytest.fail("reached workspace")

    monkeypatch.setattr(cap_harbor, "reader_runtime", SimpleNamespace(job_workspace=unexpected), raising=False)
    monkeypatch.setattr(job, "WorkspaceClient", unexpected)
    argv = _args(tmp_path, "codex")
    if flag == "--agent-kwarg":
        argv[argv.index(flag) + 1] = value
    else:
        argv.append(f"{flag}={value}")
    with pytest.raises(SystemExit):
        job.main(argv)


@pytest.fixture
def run(tmp_path, monkeypatch):
    volume, scratch = tmp_path / "volume", tmp_path / "scratch"
    volume.mkdir()
    state = SimpleNamespace(volume=volume, scratch=scratch, readers=READERS.copy(), events=[], paths={}, calls=[],
                            harness="codex", defect="", retry=False, rows=[], scrubbed=[])
    client = SimpleNamespace(config=SimpleNamespace(host=HOST, authenticate=lambda: {"Authorization": "Bearer " + PRIVATE[0]}))

    @contextmanager
    def acquire(w, a, labels, pair):
        assert w is client and (a, labels, pair) == workspace.call_args.args
        assert set(labels) == set(reader_policy.FIELDS)
        assert labels["study_run_kind"] == "measurement" and not a.ontology_access
        assert tuple(arm.name for arm in pair) == reader_policy.SIDES
        assert all(arm.reader_pair == PAIR and not arm.ontology_control for arm in pair)
        if state.defect == "preflight":
            raise RuntimeError("unverified")
        state.events.append("acquire")
        try:
            yield state.readers
        finally:
            assert all(not path.parent.exists() for path in state.paths.values())
            state.events.append("release")
            if state.defect == "release":
                raise RuntimeError("unconfirmed release")

    workspace = Mock(return_value=client)
    state.workspace = workspace
    monkeypatch.setattr(cap_harbor, "reader_runtime", SimpleNamespace(job_workspace=workspace, acquire=acquire), raising=False)
    monkeypatch.setattr(job, "Path", lambda p: scratch if str(p) == "/tmp/harbor-jobs" else Path(p))
    monkeypatch.setattr(job.tempfile, "tempdir", str(tmp_path))
    monkeypatch.setattr(job, "STAGGER_POLL_SEC", .001)
    def stage(*args, suite, **kwargs):
        path = tmp_path / "staged-canary"
        path.mkdir()
        return path, suite, None, {"demo/canary": PRIVATE[1]}

    monkeypatch.setattr(job, "stage_canaries", stage)
    for module, name in ((job, "WorkspaceClient"), (job, "verified_trial_client"), (job, "run_arms"),
                         (native_study, "sealed_lookups")):
        monkeypatch.setattr(module, name, lambda *a, **k: pytest.fail("unexpected legacy path"))
    routing = Mock(return_value={})
    state.routing = routing
    monkeypatch.setattr(job, "resolve_configured_routing", routing)
    monkeypatch.setitem(sys.modules, "pyspark.sql", SimpleNamespace(SparkSession=MagicMock(), functions=MagicMock()))

    def append(spark, table, rows, fresh):
        assert fresh and table == "cat.cap_evals.harbor_trials" and state.events[-1] == "release"
        assert not list(scratch.iterdir())
        state.events.append("append")
        if state.defect == "append":
            raise RuntimeError("append refused")
        state.rows.extend(rows)
        return len(rows)

    scrub = job.scrub

    def scrub_both(path, *sensitive):
        assert set(PRIVATE) <= set(sensitive)
        state.scrubbed.append(path)
        if state.defect == "scrub" and len(state.scrubbed) == 1:
            raise OSError("scrub failed")
        return scrub(path, *sensitive)

    monkeypatch.setattr(job, "scrub", scrub_both)
    monkeypatch.setattr(results, "append", append)
    task = Task(TASK)
    checksum = task.checksum

    def harbor(cmd, *, env, stdout, **kwargs):
        resume = "resume" in cmd
        if resume:
            root = Path(cmd[cmd.index("-p") + 1])
            kw, agent = json.loads((root / "config.json").read_text())
        else:
            root = Path(cmd[cmd.index("-o") + 1]) / cmd[cmd.index("--job-name") + 1]
            root.mkdir(parents=True)
            kw, agent = (parse_kwargs([v for i, v in enumerate(cmd) if cmd[i-1] == flag]) for flag in ("--ek", "--ak"))
            dbx.DatabricksSandboxEnvironment.preflight(kw)
            (root / "config.json").write_text(json.dumps([kw, agent]))
            (root / "lock.json").write_text("{}")
            assert cmd[cmd.index("-m") + 1] == MODELS[state.harness] and cmd[cmd.index("-k") + 1] == "1"
        name = kw["trial_arm"]
        assert state.events == ["acquire"]
        assert kw["reader_pair"] == PAIR and kw["mcp_servers"] == job.trial_mcp(HOST, [arms.ONTOLOGY_SERVER])
        assert kw["mcp_tools"] == arms.ONTOLOGY_TOOLS and "ontology_control" not in kw
        client_id, secret = READERS[name]
        path = Path(env["CAP_TRIAL_CLIENT_SECRET_FILE"])
        assert env["CAP_TRIAL_CLIENT_ID"] == client_id and dbx._read_secret_file(str(path)) == secret
        assert path.parent.stat().st_mode & 0o777 == 0o700 and path.stat().st_mode & 0o777 == 0o600
        assert state.paths.setdefault(name, path) == path
        assert not any(s in str(cmd) or (s != client_id and s in str(env)) for s in PRIVATE)
        state.calls.append((root.name, kw, resume))
        stdout.write(" ".join(PRIVATE) + " untrusted transcript " + SEARCH + "\n")
        _simulate_trial(state, root, kw, agent, task.name, checksum, resume)
        failure = state.defect == "nonzero" or (state.defect == "resume" and resume)
        return SimpleNamespace(returncode=int(failure and name == "modeled-data"))

    monkeypatch.setattr(job.subprocess, "run", harbor)
    state.launch = lambda: job.main(_args(tmp_path, state.harness))
    return state


def _simulate_trial(state, root, kw, agent, task, checksum, resume):
    name = kw["trial_arm"]
    defect = state.defect if name == "modeled-data" else ""
    if defect == "crash":
        raise RuntimeError(PRIVATE[-1])
    if defect == "interrupt":
        raise KeyboardInterrupt
    if defect == "missing-round" and root.name == "round-02":
        return
    trial = root / ("sample-" + name)
    trial.mkdir(exist_ok=True)
    invalid = state.retry and root.name == "round-01" and not resume
    if defect == "canary":
        task = "demo/canary"
    r = result(trial.name, task, checksum, harness=state.harness, reward=None if invalid else 0,
               exc="SandboxBuildFailedError" if invalid else None, message=" ".join(PRIVATE))
    r.config.agent.kwargs = agent
    r.config.environment.kwargs = kw
    r.agent_info.model_info.name = MODELS[state.harness].split("/")[1]
    if defect == "wrong-model":
        r.agent_info.model_info.name = "unexpected"
    if defect == "wrong-service":
        r.config.environment.kwargs["mcp_servers"] = job.trial_mcp(HOST, ["other"])
    if defect == "wrong-run":
        r.config.environment.kwargs["trial_run_id"] = "job-999"
    if defect == "incomplete":
        r.verifier_result.rewards["studio_incomplete"] = 1
    (trial / "result.json").write_text(r.model_dump_json())
    if invalid or (defect == "missing-receipt" and root.name == "round-02"):
        return
    (trial / "runtime-evidence.json").write_text(json.dumps({
        "arm": name, "trial": trial.name, "mcp_servers": [arms.ONTOLOGY_SERVER],
        "mcp_tools": arms.ONTOLOGY_TOOLS, "tools_list_verified": True,
    }))
    if state.defect != "missing-" + name and root.name == "round-01":
        if state.harness == "codex":
            data = {"isError": True, "message": "denied"} if defect == "denied" else HITS
            _codex(trial, output=CODEX_HEADER + json.dumps(data))
        else:
            _claude(trial)


def _clean(run, tmp_path):
    assert not list(tmp_path.glob("cap-trial-auth-*"))
    assert not (tmp_path / "staged-canary").exists()
    assert not list(run.scratch.glob("*"))


@pytest.mark.parametrize("harness", list(MODELS))
def test_interleaved_pair_uses_two_private_environments_and_one_append(run, harness, tmp_path, capsys):
    run.harness, run.retry = harness, True
    assert run.launch() == 0
    assert run.events == ["acquire", "release", "append"]
    run.workspace.assert_called_once()
    assert run.routing.call_args.args[0] is run.workspace.return_value
    assert len({p.parent for p in run.paths.values()}) == 2
    assert len(set(run.scrubbed)) == 2
    _clean(run, tmp_path)
    manifest = json.loads((run.volume / "job-111.arms.json").read_text())
    assert len(run.rows) == 6 and len({r["labels"]["arm_config_digest"] for r in run.rows}) == 1
    assert len({r["policy_digest"] for r in run.rows}) == 1
    for arm in manifest["arms"]:
        name = arm["name"]
        calls = [(rnd, resume) for rnd, kw, resume in run.calls if kw["trial_arm"] == name]
        assert calls == [("round-01", False), ("round-01", True), ("round-02", False)]
        assert arm["reader_pair"] == PAIR and arm["mcp_tools"] == SPEC["mcp_tools"]
        rows = [r for r in run.rows if r["run_id"] == arm["run_id"]]
        assert sorted(r["reward_valid"] for r in rows) == [False, True, True]
        for row in rows:
            labels = row["labels"]
            assert labels["study_reader_pair"] == PAIR and labels["arm"] == name
            assert labels["study_reader_id"] == hashlib.sha256(READERS[name][0].encode()).hexdigest()
        root = run.volume / arm["run_id"]
        fingerprint = json.loads((root / "round-01/resume_fingerprint.json").read_text())
        cfg = fingerprint["inputs"]["arm_config"]
        assert cfg["reader_pair"] == PAIR and arms.digest(cfg) == arm["digest"]
        assert job.arm_runtime_config_digest({**cfg, "reader_pair": "1" * 64}) != labels["arm_config_digest"]
        if harness == "codex":
            managed = tomllib.loads((root / "codex-settings/managed_config.toml").read_text())
            server, = managed["mcp_servers"].values()
            assert server["enabled_tools"] == arms.ONTOLOGY_TOOLS.split(",")
        else:
            permissions = json.loads((root / "trial-settings/59-native-permissions.json").read_text())
            assert [x for x in permissions["permissions"]["allow"] if x.startswith("mcp__")] == [
                f"mcp__{job.mcp_name(arms.ONTOLOGY_SERVER)}__{t}" for t in arms.ONTOLOGY_TOOLS.split(",")]
    output = str(capsys.readouterr())
    assert "untrusted transcript" not in output and "job-111 observed" in output
    saved = "".join(path.read_text() for path in run.volume.rglob("*") if path.is_file())
    assert not any(s in output + saved + str(run.rows) for s in PRIVATE)
    # Exercise the gate's actual projection of the locked plan and all written attempts.
    a, study, pair = run.workspace.call_args.args
    assert set(study) == set(study_receipts.STUDY_LABEL_KEYS)
    plan = dict(job_key="cap_harbor_regression", current_model=a.model, attempts=a.attempts,
                n_concurrent=a.n_concurrent, shipped_components="none", arms=[SPEC])
    if harness == "codex":
        plan.update(job_key="cap_harbor_codex", reasoning_effort="high")
    spec = dict(study, revision_num=1, status="study_locked", arms_plan_json=json.dumps(plan))
    spark = SimpleNamespace(table=lambda name: Frame(run.rows if name == a.results_table else [spec]))
    functions = SimpleNamespace(col=Col)
    loaded = study_receipts.load_latest_study_spec(spark, functions, "cat.cap_evals.study_specs_v1", a.study_id)
    assert study_receipts.measurement_runner_diffs(spark, functions, a.results_table, [p.run_id for p in pair],
                                                   loaded, study) == []


@pytest.mark.parametrize("defect", [
    "missing-current", "missing-modeled-data", "denied", "canary", "incomplete", "nonzero", "crash",
    "missing-receipt", "wrong-model", "wrong-service", "missing-round", "release", "copy", "append",
    "resume", "interrupt", "scrub", "fallback", "wrong-run",
])
def test_failure_never_records_a_single_arm(run, tmp_path, monkeypatch, capsys, defect):
    run.defect = defect
    run.retry = defect == "resume"
    if defect == "fallback":
        monkeypatch.setattr(job, "evaluate_round_fallback_stop", lambda **kw: {"modeled-data"})
    if defect == "copy":
        copyfile = job.shutil.copyfile

        def fail_copy(src, dst, **kwargs):
            if "job-111-modeled-data" in Path(dst).parts:
                raise OSError("copy interrupted")
            return copyfile(src, dst, **kwargs)

        monkeypatch.setattr(job.shutil, "copyfile", fail_copy)
    with pytest.raises(KeyboardInterrupt if defect == "interrupt" else (RuntimeError, OSError, ValueError)) as err:
        run.launch()
    if defect in {"missing-current", "missing-modeled-data", "denied", "canary", "incomplete", "wrong-run"}:
        assert "STUDIO_ONTOLOGY_LOOKUP_UNVERIFIED" in str(err.value)
        assert len(run.calls) == 2
    assert run.events == ["acquire", "release"] + (["append"] if defect == "append" else [])
    assert not run.rows and not list(run.volume.iterdir()) and len(set(run.scrubbed)) == 2
    _clean(run, tmp_path)
    output = str(capsys.readouterr()) + str(err.value)
    assert not any(s in output for s in (*PRIVATE, "untrusted transcript"))


@pytest.mark.parametrize("defect", ["workspace", "preflight"])
def test_job_binding_and_reader_preflight_are_mandatory(run, defect, tmp_path):
    run.defect = defect
    if defect == "workspace":
        run.workspace.side_effect = RuntimeError("unverified")
    with pytest.raises(RuntimeError, match="unverified"):
        run.launch()
    assert not run.events and not run.calls and not list(run.volume.iterdir())
    _clean(run, tmp_path)


@pytest.mark.parametrize("harness", list(MODELS))
def test_mismatched_managed_tool_settings_rejected_before_lease(run, harness, tmp_path, monkeypatch):
    run.harness = harness
    plan_arm = job.plan_arm

    def change_settings(*args, **kwargs):
        plan = plan_arm(*args, **kwargs)
        if plan.arm.name == "modeled-data":
            file = "codex-settings/managed_config.toml" if harness == "codex" else "trial-settings/59-native-permissions.json"
            path = plan.local_out / file
            path.write_text(path.read_text().replace("ontology_search", "other"))
        return plan

    monkeypatch.setattr(job, "plan_arm", change_settings)
    with pytest.raises(ValueError, match="settings changed"):
        run.launch()
    assert not run.events and not run.calls and not list(run.volume.iterdir())
    _clean(run, tmp_path)


@pytest.mark.parametrize("defect", ["missing", "extra", "empty", "duplicate", "kit", "secret", "partial"])
def test_bad_lease_or_second_file_failure_cleans_first_before_release(run, monkeypatch, tmp_path, defect):
    if defect == "missing":
        del run.readers["current"]
    elif defect == "extra":
        run.readers["other"] = ("another", "example")
    elif defect == "partial":
        write_secret = job.write_secret_file

        def fail_second(value):
            if value == READERS["current"][1]:
                raise OSError("second secret file failed")
            return write_secret(value)

        monkeypatch.setattr(job, "write_secret_file", fail_second)
    else:
        client_id = {"empty": " ", "duplicate": READERS["modeled-data"][0].upper(),
                     "kit": "11111111-1111-1111-1111-111111111111"}.get(defect, READERS["current"][0])
        run.readers["current"] = (client_id, "" if defect == "secret" else READERS["current"][1])
    with pytest.raises((RuntimeError, OSError)):
        run.launch()
    assert run.events == ["acquire", "release"] and not run.calls and not list(run.volume.iterdir())
    _clean(run, tmp_path)


def test_both_provider_roles_require_live_discovery_and_exact_service(tmp_path, monkeypatch):
    for arm in parse(SPEC, model=MODELS["codex"]):
        kw = dict(arm.native_settings(), trial_arm=arm.name, trial_run_id=arm.run_id, claude_settings_dirs="policy",
                  mcp_servers=job.trial_mcp(HOST, list(arm.mcp_servers)))
        env, _ = fake_sandbox(monkeypatch, tmp_path, kw, reported=None)
        asyncio.run(env.start(force_build=False))
        receipt = json.loads((env.trial_paths.trial_dir / "runtime-evidence.json").read_text())
        assert receipt["tools_list_verified"] and receipt["mcp_tools"] == arms.ONTOLOGY_TOOLS
        for change in ({"reader_pair": PAIR.upper()}, {"trial_arm": "other"}, {"ontology_control": True},
                       {"mcp_servers": job.trial_mcp(HOST, ["other"])}, {"mcp_tools": ""}, {"keep_sandbox": True}):
            with pytest.raises(ValueError):
                dbx.DatabricksSandboxEnvironment.preflight({**kw, **change})
