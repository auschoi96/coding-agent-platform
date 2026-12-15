"""harbor_job.main with arms (M16 PR-I1): one Harbor process per arm, staggered on the task cache, each arm its own run; Harbor faked."""

import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

import harbor_job
from cap_harbor.arms import Arm
from conftest import REPO
from test_harbor_job_golden import CASES, COMMON, DEVELOPER, FIXTURE, FakeWorkspace


def fake_harbor(calls: list, lock: bool = True, returncode: int = 0):
    """subprocess.run as `harbor run` would leave its job folder: config.json and lock.json, no trials."""
    def run(cmd, env=None, cwd=None, stdout=None, **_):
        calls.append({"cmd": list(cmd), "stdout": stdout, "no_color": (env or {}).get("NO_COLOR")})
        out = Path(cmd[cmd.index("-o") + 1])
        jname = cmd[cmd.index("--job-name") + 1] if "--job-name" in cmd else "2026-01-01__00-00-00"
        job = out / jname
        job.mkdir(parents=True, exist_ok=True)
        (job / "config.json").write_text("{}")
        if lock:
            (job / "lock.json").write_text("{}")
        if stdout is not None:
            stdout.write("harbor progress line\n")
        return SimpleNamespace(returncode=returncode)
    return run


def main_with(monkeypatch, tmp_path, args, run, run_id=None):
    run_id = run_id or f"job-arms-{os.getpid()}"
    volume = tmp_path / "volume"
    volume.mkdir(exist_ok=True)
    monkeypatch.setattr(harbor_job, "STAGGER_POLL_SEC", 0.01)
    for key in [k for k in os.environ if k not in ("HOME", "PATH")]:
        monkeypatch.delenv(key)
    monkeypatch.setattr(sys, "argv", ["harbor_job.py", *args, *COMMON, "--volume", str(volume), "--run-id", run_id])
    monkeypatch.setattr(harbor_job, "WorkspaceClient", FakeWorkspace)
    monkeypatch.setattr(harbor_job, "Config", type("FakeConfig", (SimpleNamespace,), {}))
    monkeypatch.setattr(subprocess, "run", run)
    try:
        code = harbor_job.main()
    finally:
        for d in Path("/tmp/harbor-jobs").glob(f"{run_id}*"):
            harbor_job.shutil.rmtree(d, ignore_errors=True)
    return code, run_id, volume


SKILL_ARGS = list(CASES["skills-mcp-variant"])


def test_two_arms_run_as_two_runs_and_current_runs_exactly_the_single_run(monkeypatch, tmp_path):
    calls = []
    arms = [{"name": "v1", "skills": "release-notes/v1"}, {"name": "fast", "model": "anthropic/c.cap_gateway.coding_fast"}]
    code, run_id, volume = main_with(monkeypatch, tmp_path, [*SKILL_ARGS, "--arms", json.dumps(arms)], fake_harbor(calls))
    assert code == 0
    outs = [c["cmd"][c["cmd"].index("-o") + 1] for c in calls]
    # COMMON uses --attempts 2 across 3 arms -> 2 interleaved rounds x 3 arms = 6 invocations.
    assert len(calls) == 6
    assert outs[:3] == [f"/tmp/harbor-jobs/{run_id}", f"/tmp/harbor-jobs/{run_id}-v1", f"/tmp/harbor-jobs/{run_id}-fast"]
    assert set(outs[3:]) == {f"/tmp/harbor-jobs/{run_id}", f"/tmp/harbor-jobs/{run_id}-v1", f"/tmp/harbor-jobs/{run_id}-fast"}
    assert [c["cmd"][c["cmd"].index("--job-name") + 1] for c in calls[:3]] == ["round-01"] * 3
    assert [c["cmd"][c["cmd"].index("--job-name") + 1] for c in calls[3:]] == ["round-02"] * 3
    assert all(c["cmd"][c["cmd"].index("-k") + 1] == "1" for c in calls)
    # current's command matches the single run's except -k 1 + --job-name round-01 for interleaved rounds.
    single = json.loads(FIXTURE.read_text())["skills-mcp-variant"]["argv"]
    expected_r1 = harbor_job.round_cmd(single, 1)
    assert [a.replace(f"/tmp/harbor-jobs/{run_id}", "<run>").replace(run_id, "<run-id>").replace(sys.executable, "<python>").replace(str(REPO), "<repo>")
            for a in calls[0]["cmd"]] == expected_r1
    v1, fast = calls[1]["cmd"], calls[2]["cmd"]
    assert v1[v1.index("--skill") + 1] == str(REPO / "skills" / "release-notes" / "v1")
    assert fast[fast.index("-m") + 1] == "anthropic/c.cap_gateway.coding_fast"
    # Each arm's drop-ins are its own: 58-trial-model.json pins the arm's model.
    assert f"claude_settings_dirs=/tmp/harbor-jobs/{run_id}-fast/trial-settings" in fast
    # Harbor's output goes to a log per arm: several processes would interleave in the task output.
    assert all(c["stdout"] is not None and c["no_color"] == "1" for c in calls)
    assert sorted(p.name for p in volume.iterdir()) == sorted([run_id, f"{run_id}-v1", f"{run_id}-fast", f"{run_id}.arms.json"])
    manifest = json.loads((volume / f"{run_id}.arms.json").read_text())
    assert [(a["name"], a["run_id"], a["variant"]) for a in manifest["arms"]] == [
        ("current", run_id, "skill:release-notes@v2"), ("v1", f"{run_id}-v1", "skill:release-notes@v2+arm:v1"),
        ("fast", f"{run_id}-fast", "skill:release-notes@v2+arm:fast")]
    assert len({a["digest"] for a in manifest["arms"]}) == 3
    assert (volume / f"{run_id}-fast" / "harbor.log").read_text() == "harbor progress line\nharbor progress line\n"


def test_a_single_run_writes_no_manifest_and_keeps_harbors_output(monkeypatch, tmp_path):
    calls = []
    code, run_id, volume = main_with(monkeypatch, tmp_path, SKILL_ARGS, fake_harbor(calls))
    assert code == 0 and len(calls) == 1 and calls[0]["stdout"] is None and calls[0]["no_color"] is None
    assert [p.name for p in volume.iterdir()] == [run_id]


@pytest.mark.parametrize("source", [["--suite", "suites/calibrated.yaml"], ["--dataset", "terminal-bench@2.0", "--include", "regex-log"]])
def test_two_arms_run_on_a_dataset_source(monkeypatch, tmp_path, source):
    calls = []
    args = [*source, "--model", "anthropic/c.cap_gateway.coding_default", "--developer-settings", str(DEVELOPER),
            "--arms", '[{"name": "fast", "model": "anthropic/c.cap_gateway.coding_fast"}]']
    code, run_id, volume = main_with(monkeypatch, tmp_path, args, fake_harbor(calls))
    assert code == 0 and len(calls) == 4  # 2 arms x 2 interleaved rounds
    assert (volume / f"{run_id}.arms.json").is_file()


@pytest.mark.parametrize("source", [["--suite", "suites/calibrated.yaml"], ["--dataset", "terminal-bench@2.0", "--include", "regex-log"]])
def test_more_than_two_arms_on_a_dataset_source_are_refused_before_the_workspace(monkeypatch, tmp_path, capsys, source):
    args = [*source, "--model", "anthropic/c.cap_gateway.coding_default", "--developer-settings", str(DEVELOPER),
            "--arms", '[{"name": "b"}, {"name": "c"}]']
    monkeypatch.setattr(harbor_job, "WorkspaceClient", lambda *a, **k: pytest.fail("reached the workspace"))
    with pytest.raises(SystemExit) as e:
        main_with(monkeypatch, tmp_path, args, fake_harbor([]))
    err = capsys.readouterr().err
    assert e.value.code == 2 and "at most 2 arms" in err and "7200s" in err


def test_a_local_task_suite_runs_with_arms(monkeypatch, tmp_path):
    calls = []
    args = ["--suite", "suites/smoke.yaml", "--model", "anthropic/c.cap_gateway.coding_default", "--developer-settings", str(DEVELOPER),
            "--arms", '[{"name": "b"}]']
    assert main_with(monkeypatch, tmp_path, args, fake_harbor(calls))[0] == 0 and len(calls) == 4  # 2 arms x 2 rounds


def test_bad_arms_fail_before_the_workspace(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(harbor_job, "WorkspaceClient", lambda *a, **k: pytest.fail("reached the workspace"))
    with pytest.raises(SystemExit):
        main_with(monkeypatch, tmp_path, [*SKILL_ARGS, "--arms", '[{"name": "../up"}]'], fake_harbor([]))
    assert "--arms: arm '../up': the name must match" in capsys.readouterr().err


def test_an_arm_whose_folder_exists_stops_the_run_before_harbor(monkeypatch, tmp_path):
    calls = []
    (tmp_path / "volume" / "job-taken-b").mkdir(parents=True)
    with pytest.raises(RuntimeError, match="already exist"):
        main_with(monkeypatch, tmp_path, [*SKILL_ARGS, "--arms", '[{"name": "b"}]'], fake_harbor(calls), run_id="job-taken")
    assert calls == []


def plans(tmp_path, n):
    return [harbor_job.ArmPlan(Arm(f"a{i}", f"job-1-a{i}", "m", (), (), f"v{i}"), tmp_path / f"a{i}", [], [], [], [], []) for i in range(n)]


def test_each_arm_starts_only_after_the_one_before_cached_the_tasks(tmp_path):
    started, order = {}, []

    def run_one(plan):
        started[plan.arm.name] = time.monotonic()
        order.append(plan.arm.name)
        time.sleep(0.05)
        (plan.local_out / "job").mkdir(parents=True)
        (plan.local_out / "job" / "lock.json").write_text("{}")
        time.sleep(0.05)
        return harbor_job.ArmOutcome()

    got = harbor_job.run_arms(plans(tmp_path, 3), run_one, cap=5, poll=0.01)
    assert order == ["a0", "a1", "a2"] and all(o.error == "" for o in got.values())
    assert started["a1"] - started["a0"] >= 0.05 and started["a2"] - started["a1"] >= 0.05


def test_an_arm_that_exits_without_caching_stops_the_rest(tmp_path):
    got = harbor_job.run_arms(plans(tmp_path, 3), lambda plan: harbor_job.ArmOutcome(returncode=1), cap=5, poll=0.01)
    assert got["a0"].returncode == 1 and got["a0"].error == ""
    assert got["a1"].error == got["a2"].error == "not started: a0 exited without caching the tasks (no lock.json)"


def test_the_cap_stops_the_rest_while_the_slow_arm_finishes(tmp_path):
    release = threading.Event()

    def run_one(plan):
        release.wait(5)
        return harbor_job.ArmOutcome()

    def stop_waiting():
        time.sleep(0.3)
        release.set()

    threading.Thread(target=stop_waiting).start()
    got = harbor_job.run_arms(plans(tmp_path, 2), run_one, cap=0.1, poll=0.01)
    assert got["a0"].error == "" and got["a1"].error == "not started: a0 had no lock.json after 0 s"


def test_an_arm_that_raises_is_an_error_and_the_others_finish(tmp_path, capsys):
    def run_one(plan):
        (plan.local_out / "job").mkdir(parents=True)
        (plan.local_out / "job" / "lock.json").write_text("{}")
        if plan.arm.name == "a1":
            raise OSError("volume write failed")
        return harbor_job.ArmOutcome()

    got = harbor_job.run_arms(plans(tmp_path, 3), run_one, cap=5, poll=0.01)
    assert got["a1"].error == "raised (traceback above)" and got["a0"].error == got["a2"].error == ""
    assert "volume write failed" in capsys.readouterr().err


def test_an_arm_that_ran_another_model_is_not_recorded_and_fails_the_task_after_the_others(monkeypatch, tmp_path):
    from cap_harbor import results

    recorded = []
    monkeypatch.setattr(results, "model_mismatches", lambda run_dir: ["j/t__1: asked m, ran other"] if run_dir.name.endswith("-b") else [])
    monkeypatch.setattr(results, "trial_rows", lambda run_dir, run_id, *a, **k: [{"run_id": run_id, "labels": k.get("labels")}])
    monkeypatch.setattr(results, "append", lambda spark, table, rows, fresh: recorded.extend(rows) or len(rows))
    session = SimpleNamespace(builder=SimpleNamespace(getOrCreate=lambda: "spark"))
    monkeypatch.setitem(sys.modules, "pyspark", SimpleNamespace(sql=SimpleNamespace(SparkSession=session)))
    monkeypatch.setitem(sys.modules, "pyspark.sql", SimpleNamespace(SparkSession=session))
    calls = []
    with pytest.raises(RuntimeError, match="b: 1 trials ran another model"):
        main_with(monkeypatch, tmp_path, [*SKILL_ARGS, "--results-table", "c.cap_evals.harbor_trials", "--arms",
                                          '[{"name": "b"}, {"name": "c"}]'], fake_harbor(calls), run_id="job-mm")
    expected_aux = ",".join(harbor_job.resolve_configured_aux_services("claude-code", [DEVELOPER])) or "none"
    assert [r["run_id"] for r in recorded] == ["job-mm", "job-mm-c"]
    digests = [r["labels"]["arm_config_digest"] for r in recorded]
    assert all(isinstance(d, str) and len(d) == 64 for d in digests) and digests[0] == digests[1]
    assert [(r["run_id"], {k: v for k, v in r["labels"].items() if k != "arm_config_digest"}) for r in recorded] == [
        ("job-mm", {"arm": "current", "comparison": "job-mm", "configured_routing": "unknown", "configured_aux_services": expected_aux}),
        ("job-mm-c", {"arm": "c", "comparison": "job-mm", "configured_routing": "unknown", "configured_aux_services": expected_aux}),
    ]


def test_a_harbor_exit_code_is_the_tasks_and_every_arm_still_records(monkeypatch, tmp_path):
    calls = []
    run = fake_harbor(calls)

    def run_b_fails(cmd, **kw):
        out = run(cmd, **kw)
        return SimpleNamespace(returncode=3) if cmd[cmd.index("-o") + 1].endswith("-b") else out

    code, run_id, volume = main_with(monkeypatch, tmp_path, [*SKILL_ARGS, "--arms", '[{"name": "b"}]'], run_b_fails)
    assert code == 3 and len(calls) == 4 and (volume / f"{run_id}-b").is_dir()


def test_a_leftover_arm_folder_on_this_host_stops_the_run(monkeypatch, tmp_path):
    calls = []
    leftover = Path("/tmp/harbor-jobs/job-leftover-b/job")
    leftover.mkdir(parents=True, exist_ok=True)
    (leftover / "lock.json").write_text("{}")
    try:
        with pytest.raises(RuntimeError, match="job-leftover-b"):
            main_with(monkeypatch, tmp_path, [*SKILL_ARGS, "--arms", '[{"name": "b"}]'], fake_harbor(calls), run_id="job-leftover")
    finally:
        harbor_job.shutil.rmtree("/tmp/harbor-jobs/job-leftover-b", ignore_errors=True)
    assert calls == []


def test_the_arms_share_the_copy_workers(monkeypatch, tmp_path):
    seen = []
    real = harbor_job.copy_out
    monkeypatch.setattr(harbor_job, "copy_out", lambda src, dest, workers=32: seen.append(workers) or real(src, dest, workers))
    main_with(monkeypatch, tmp_path, [*SKILL_ARGS, "--arms", '[{"name": "b"}, {"name": "c"}, {"name": "d"}]'], fake_harbor([]))
    assert seen == [8, 8, 8, 8]
    seen.clear()
    main_with(monkeypatch, tmp_path, SKILL_ARGS, fake_harbor([]), run_id="job-single")
    assert seen == [32]


def test_a_single_run_raises_as_it_always_did(tmp_path):
    def run_one(plan):
        raise OSError("volume write failed")

    with pytest.raises(OSError, match="volume write failed"):
        harbor_job.run_arms(plans(tmp_path, 1), run_one)


def test_a_leftover_manifest_stops_the_run_by_name(monkeypatch, tmp_path):
    (tmp_path / "volume").mkdir()
    (tmp_path / "volume" / "job-again.arms.json").write_text("{}")
    with pytest.raises(RuntimeError, match=r"job-again\.arms\.json"):
        main_with(monkeypatch, tmp_path, [*SKILL_ARGS, "--arms", '[{"name": "b"}]'], fake_harbor([]), run_id="job-again")


@pytest.mark.parametrize("suite, says", [("https://example.invalid/s.yaml", "with no scheme"),
                                         ("envs/dev/prices.yaml", "neither a release suite"),
                                         ("./suites/smoke.yaml", "write 'suites/smoke.yaml'")])
def test_a_suite_that_cant_run_is_refused_before_the_workspace(monkeypatch, tmp_path, capsys, suite, says):
    """PR-10c: main refuses --suite by suite_problem's rule on a checkout install too, before anything is created."""
    args = ["--suite", suite, "--model", "anthropic/c.cap_gateway.coding_default", "--developer-settings", str(DEVELOPER)]
    monkeypatch.setattr(harbor_job, "WorkspaceClient", lambda *a, **k: pytest.fail("reached the workspace"))
    with pytest.raises(SystemExit) as e:
        main_with(monkeypatch, tmp_path, args, fake_harbor([]))
    err = capsys.readouterr().err
    assert e.value.code == 2 and f"--suite: {suite!r}" in err and says in err
