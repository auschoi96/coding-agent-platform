"""H4 (E1.3 part a) tests: attempt-by-attempt interleaved multi-arm rounds, round_id schema/recording,
log_run multi-round aggregation, and gate.summarize_interleaving (including legacy round_id=None compatibility)."""

from __future__ import annotations

import json
import re
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import gate
import harbor_job
from cap_harbor import results as results_mod
from cap_harbor.arms import Arm
from test_gate import fake_gate_env, usage_row
from test_results_rows import result as make_result
from test_results_rows import write as write_trial

DAY = datetime(2026, 12, 7, tzinfo=timezone.utc)


def _make_plans(tmp_path: Path, names: list[str]) -> list[harbor_job.ArmPlan]:
    return [
        harbor_job.ArmPlan(
            Arm(name, f"job-h4-{name}", "anthropic/c.cap_gateway.coding_default", (), (), f"v-{name}"),
            tmp_path / name,
            ["harbor", "run", "-k", "3", "-o", str(tmp_path / name)],
            [],
            [],
            [],
            [],
        )
        for name in names
    ]


def test_recheck_cache_when_worker_finishes_while_listing(tmp_path, monkeypatch):
    plans = _make_plans(tmp_path, ["current", "cand"])
    published = threading.Event()
    original = Path.glob
    first = True

    def listing(path, pattern):
        nonlocal first
        if first and path == plans[0].local_out and pattern == "*/lock.json":
            first = False
            assert published.wait(5)
            return iter(())  # The listing snapshot preceded the cache write.
        return original(path, pattern)

    def run(plan, _round, _mode):
        folder = plan.local_out / "round-01"
        folder.mkdir(parents=True)
        (folder / "lock.json").write_text("{}")
        published.set()
        return 0, 0

    monkeypatch.setattr(Path, "glob", listing)
    result = harbor_job.run_interleaved_arms(plans, 1, run, lambda *_: harbor_job.ArmOutcome(0, 0), cap=0)
    assert set(result) == {"current", "cand"} and not any(o.error for o in result.values())


def test_h4_round_cmd_arm_order_and_barrier_interleaving(tmp_path: Path):
    """Multi-arm rounds execute attempt-by-attempt with a round barrier (all arms finish round r before any arm
    starts round r+1) and rotate arm start order across rounds after round 1 caches tasks."""
    plans = _make_plans(tmp_path, ["current", "cand"])
    assert [p.arm.name for p in harbor_job.round_arm_order(plans, 1)] == ["current", "cand"]
    assert [p.arm.name for p in harbor_job.round_arm_order(plans, 2)] == ["cand", "current"]
    assert [p.arm.name for p in harbor_job.round_arm_order(plans, 3)] == ["current", "cand"]

    rcmd = harbor_job.round_cmd(["harbor", "run", "-k", "5", "-o", "/tmp/x"], 2)
    assert rcmd[rcmd.index("-k") + 1] == "1"
    assert rcmd[rcmd.index("--job-name") + 1] == "round-02"

    events: list[tuple[str, int, str]] = []
    lock = threading.Lock()
    finalized: list[str] = []

    def run_round(plan: harbor_job.ArmPlan, round_id: int, log_mode: str):
        with lock:
            events.append(("start", round_id, plan.arm.name))
        assert log_mode == ("w" if round_id == 1 else "a")
        rdir = plan.local_out / harbor_job.round_job_name(round_id)
        rdir.mkdir(parents=True, exist_ok=True)
        (rdir / "config.json").write_text("{}")
        (rdir / "lock.json").write_text("{}")
        time.sleep(0.03 if plan.arm.name == "cand" else 0.01)
        with lock:
            events.append(("end", round_id, plan.arm.name))
        return 0, 0

    def finalize_one(plan: harbor_job.ArmPlan, rc: int, res: int):
        with lock:
            finalized.append(plan.arm.name)
        return harbor_job.ArmOutcome(returncode=rc, resumed=res)

    outcomes = harbor_job.run_interleaved_arms(plans, 3, run_round, finalize_one, cap=5, poll=0.01)
    assert set(outcomes) == {"current", "cand"}
    assert all(o.error == "" and o.returncode == 0 for o in outcomes.values())
    assert set(finalized) == {"current", "cand"} and len(finalized) == 2

    # Round barrier invariant: every arm finishes round r BEFORE any arm starts round r+1.
    for r in (1, 2):
        last_end_r = max(i for i, (ev, rid, _) in enumerate(events) if ev == "end" and rid == r)
        first_start_next = min(i for i, (ev, rid, _) in enumerate(events) if ev == "start" and rid == r + 1)
        assert last_end_r < first_start_next


def test_h4_round_id_recorded_by_trial_rows_and_matches_eval_results_tf(tmp_path: Path):
    """results.trial_rows records round_id=1..N from round-NN/ and excluded-round-NN/ (None for legacy dirs),
    and infra/terraform/workspace/eval_results.tf defines round_id (bigint) as the last column on harbor_trials."""
    assert results_mod.round_id_from_dir("round-01") == 1
    assert results_mod.round_id_from_dir("round-12") == 12
    assert results_mod.round_id_from_dir("excluded-round-03") == 3
    assert results_mod.round_id_from_dir("2026-12-07__01-00-00") is None
    assert results_mod.round_id_from_dir("excluded") is None

    run = tmp_path / "job-h4"
    write_trial(run / "round-01" / "t0__1", make_result("t0__1", "task-0", "c0", reward=1.0))
    write_trial(run / "excluded-round-01" / "t0__1", make_result("t0__1", "task-0", "c0", exc="SandboxBuildFailedError"))
    write_trial(run / "round-02" / "t0__2", make_result("t0__2", "task-0", "c0", reward=0.0))
    write_trial(run / "2026-12-07__00-00-00" / "legacy__1", make_result("legacy__1", "task-0", "c0", reward=1.0))
    (run / "round-01" / "lock.json").write_text(json.dumps({"harbor": {"version": "0.26.0"}, "trials": []}))

    rows = results_mod.trial_rows(run, "job-h4", "suites/s.yaml", "a" * 40, "pd")
    by = {(r["trial_name"], r["exception_type"]): r for r in rows}
    assert by[("t0__1", None)]["round_id"] == 1
    assert by[("t0__1", "SandboxBuildFailedError")]["round_id"] == 1
    assert by[("t0__2", None)]["round_id"] == 2
    assert by[("legacy__1", None)]["round_id"] is None

    tf_text = (Path(__file__).resolve().parents[2] / "infra" / "terraform" / "workspace" / "eval_results.tf").read_text(encoding="utf-8")
    block = re.search(r'resource "databricks_sql_table" "harbor_trials" \{(.*?)\n\}', tf_text, re.S)
    assert block is not None
    cols = re.findall(r'column\s*\{\s*name\s*=\s*"([^"]+)"\s*type\s*=\s*"([^"]+)"', block.group(1))
    assert ("round_id", "bigint") in cols
    assert cols[-2:] == [("round_id", "bigint"), ("metric_provenance", "map<string,string>")]
    assert set(rows[0].keys()) <= {name for name, _ in cols}


def test_h4_gate_interleaving_summary_and_legacy_null_compatibility(monkeypatch, capsys, tmp_path: Path):
    """gate.py reads round_id from harbor_trials (via extra_by_trial/SIGNALS) even when the usage view
    omits round_id (Databricks view SCHEMA COMPENSATION on SELECT t.*), reports interleaved coverage & per-round
    delta without adding card.* keys, and tolerates legacy rows where round_id is None/absent."""
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "s.yaml").write_text("tasks: []\n", encoding="utf-8")
    (tmp_path / "suites" / "s.profile.yaml").write_text('margin: 0.10\nmargin_rationale: "t"\nanchors: []\n', encoding="utf-8")

    def _view_and_trial_rows(run_id: str, rewards_by_round: dict[int | None, list[float]], *, comparison: str | None = "job-base"):
        view_rows = []
        trial_rows = []
        for rid, vals in rewards_by_round.items():
            round_offset = timedelta(minutes=(rid - 1) * 5) if isinstance(rid, int) else timedelta(0)
            for ti, rew in enumerate(vals):
                base_u = {
                    **usage_row(run_id, f"t{ti}__r{rid}", f"t{ti}", rew),
                    "suite": "suites/s.yaml",
                    "started_at": DAY + round_offset,
                    "finished_at": DAY + round_offset + timedelta(minutes=1),
                    "recorded_at": DAY + round_offset + timedelta(minutes=1),
                    "destination_models": ["claude-sonnet-5-5"],
                }
                # Production usage view does NOT project round_id (schema frozen at view creation).
                assert "round_id" not in base_u
                view_rows.append(base_u)
                trial_rows.append({
                    **base_u,
                    "labels": {"harbor_version": "0.26.0", **({"comparison": comparison} if comparison else {})},
                    "initial_context_tokens": 50,
                    "policy_digest": "pd",
                    "harness_version": "2.1.312",
                    "skills": [],
                    "mcp_servers": [],
                    "variant": None,
                    "round_id": rid,
                    **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
                })
        return view_rows, trial_rows

    # 1. Interleaved 3-round comparison: view rows omit round_id; harbor_trials rows supply round_id + comparison via SIGNALS.
    #    Round 1 delta +0.25, round 2 delta 0.0, round 3 delta +0.50.
    base_v, base_t = _view_and_trial_rows("job-base", {1: [1.0, 0.0, 1.0, 0.0], 2: [1.0, 1.0, 0.0, 0.0], 3: [0.0, 0.0, 1.0, 1.0]})
    cand_v, cand_t = _view_and_trial_rows("job-cand", {1: [1.0, 1.0, 1.0, 0.0], 2: [1.0, 1.0, 0.0, 0.0], 3: [1.0, 1.0, 1.0, 1.0]})
    fake_gate_env(monkeypatch, {"v": cand_v + base_v, "t": cand_t + base_t, "i": [], "q": [], "r": []}, logged_runs=["job-base", "job-cand"])
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cand", "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
        "--integrity-table", "i", "--review-dataset", "q", "--baseline-run-ids", "job-base",
        "--attempts", "3", "--code-dir", str(tmp_path), "--print-only",
    ])
    capsys.readouterr()
    gate.main()
    out = capsys.readouterr().out
    rep = json.loads(out[: out.rindex("}") + 1])
    assert rep["interleaving"] == {
        "interleaved": True,
        "same_comparison": True,
        "comparison_id": "job-base",
        "candidate_rounds": [1, 2, 3],
        "baseline_rounds": [1, 2, 3],
        "shared_rounds": [1, 2, 3],
        "per_round_delta": {"1": 0.25, "2": 0.0, "3": 0.5},
        "candidate_window": {
            "start": DAY.isoformat(),
            "end": (DAY + timedelta(minutes=11)).isoformat(),
            "duration_sec": 660.0,
        },
        "baseline_window": {
            "start": DAY.isoformat(),
            "end": (DAY + timedelta(minutes=11)).isoformat(),
            "duration_sec": 660.0,
        },
        "window_overlap_sec": 660.0,
        "window_overlap_ratio": 1.0,
        "max_round_skew_sec": 0.0,
        "per_task_round_parity": {
            "all_tasks_balanced": True,
            "tasks_checked": 4,
            "unbalanced_tasks": {},
        },
    }

    # 2. Direct helper check: view rows without round_id + extra_by_trial carrying round_id + matching comparison -> interleaved=True.
    direct = gate.summarize_interleaving(
        [SimpleNamespace(trial_id="c1", task_name="t0", reward=1.0, reward_valid=True, exception_type=None)],
        [SimpleNamespace(trial_id="b1", task_name="t0", reward=0.0, reward_valid=True, exception_type=None)],
        extra_by_trial={
            "c1": SimpleNamespace(round_id=1, labels={"comparison": "job-comp"}),
            "b1": SimpleNamespace(round_id=1, labels={"comparison": "job-comp"}),
        },
    )
    assert direct["interleaved"] is True
    assert direct["same_comparison"] is True
    assert direct["comparison_id"] == "job-comp"
    assert direct["candidate_rounds"] == [1]
    assert direct["baseline_rounds"] == [1]
    assert direct["shared_rounds"] == [1]
    assert direct["per_round_delta"] == {"1": 1.0}
    assert direct["per_task_round_parity"] == {"all_tasks_balanced": True, "tasks_checked": 1, "unbalanced_tasks": {}}

    # 3. Non-interleaved / mismatched or missing labels['comparison'] MUST NOT claim interleaving even with identical round_ids.
    no_comp = gate.summarize_interleaving(
        [SimpleNamespace(trial_id="c1", task_name="t0", reward=1.0, reward_valid=True, exception_type=None)],
        [SimpleNamespace(trial_id="b1", task_name="t0", reward=0.0, reward_valid=True, exception_type=None)],
        extra_by_trial={"c1": SimpleNamespace(round_id=1, labels={}), "b1": SimpleNamespace(round_id=1, labels={})},
    )
    assert no_comp["interleaved"] is False
    assert no_comp["same_comparison"] is False
    assert no_comp["comparison_id"] is None
    assert no_comp["shared_rounds"] == []
    assert no_comp["per_round_delta"] == {}
    assert no_comp["per_task_round_parity"]["all_tasks_balanced"] is False

    diff_comp = gate.summarize_interleaving(
        [SimpleNamespace(trial_id="c1", task_name="t0", reward=1.0, reward_valid=True, exception_type=None)],
        [SimpleNamespace(trial_id="b1", task_name="t0", reward=0.0, reward_valid=True, exception_type=None)],
        extra_by_trial={
            "c1": SimpleNamespace(round_id=1, labels={"comparison": "job-a"}),
            "b1": SimpleNamespace(round_id=1, labels={"comparison": "job-b"}),
        },
    )
    assert diff_comp["interleaved"] is False
    assert diff_comp["same_comparison"] is False
    assert diff_comp["shared_rounds"] == []
    assert diff_comp["per_round_delta"] == {}

    # 4. Legacy rows without round_id -> cleanly reports interleaved=False.
    leg = gate.summarize_interleaving(
        [SimpleNamespace(trial_id="c0", task_name="t0", reward=1.0, reward_valid=True, exception_type=None)],
        [SimpleNamespace(trial_id="b0", task_name="t0", reward=1.0, reward_valid=True, exception_type=None, round_id=None)],
        extra_by_trial={"c0": SimpleNamespace(round_id=None), "b0": SimpleNamespace(round_id=None)},
    )
    assert leg["interleaved"] is False
    assert leg["same_comparison"] is False
    assert leg["candidate_rounds"] == []
    assert leg["baseline_rounds"] == []
    assert leg["shared_rounds"] == []
    assert leg["per_round_delta"] == {}
    assert leg["per_task_round_parity"]["all_tasks_balanced"] is False


def test_h4_round1_stagger_waits_for_lock_json_and_blocks_next_arm_if_missing(tmp_path: Path):
    """H4-3 guard: arm 2 must not start round 1 until arm 1 creates round-01/lock.json, and if arm 1 exits
    round 1 without creating lock.json, subsequent arms are not started and not finalized."""
    # Case 1: arm 2 waits until arm 1 writes lock.json before starting round 1.
    plans = _make_plans(tmp_path / "ok", ["current", "cand"])
    lock_written = threading.Event()
    cand_saw_lock: list[bool] = []

    def run_round_stagger(plan: harbor_job.ArmPlan, round_id: int, log_mode: str):
        rdir = plan.local_out / harbor_job.round_job_name(round_id)
        rdir.mkdir(parents=True, exist_ok=True)
        if round_id == 1 and plan.arm.name == "current":
            time.sleep(0.06)
            lock_written.set()
            (rdir / "lock.json").write_text("{}")
        elif round_id == 1 and plan.arm.name == "cand":
            cand_saw_lock.append(lock_written.is_set() and any(plans[0].local_out.glob("*/lock.json")))
            (rdir / "lock.json").write_text("{}")
        return 0, 0

    outcomes = harbor_job.run_interleaved_arms(
        plans, 2, run_round_stagger,
        lambda p, rc, res: harbor_job.ArmOutcome(returncode=rc, resumed=res),
        cap=5, poll=0.005,
    )
    assert cand_saw_lock == [True]
    assert all(o.error == "" and o.returncode == 0 for o in outcomes.values())

    # Case 2: arm 1 exits round 1 without writing lock.json -> arm 2 is never started and never finalized.
    plans_fail = _make_plans(tmp_path / "nolock", ["current", "cand"])
    started: list[str] = []
    finalized: list[str] = []

    def run_round_no_lock(plan: harbor_job.ArmPlan, round_id: int, log_mode: str):
        started.append(plan.arm.name)
        return 1, 0

    def finalize_track(plan: harbor_job.ArmPlan, rc: int, res: int):
        finalized.append(plan.arm.name)
        return harbor_job.ArmOutcome(returncode=rc, resumed=res)

    outcomes_fail = harbor_job.run_interleaved_arms(plans_fail, 2, run_round_no_lock, finalize_track, cap=5, poll=0.005)
    assert "cand" not in started
    assert finalized == ["current"]
    assert outcomes_fail["cand"].error.startswith("not started:")
    assert "no lock.json" in outcomes_fail["cand"].error


def test_h4_raised_round_drops_failed_arm_without_finalizing_while_healthy_arm_records(tmp_path: Path):
    """H4-4 guard: an arm whose round raises is dropped from remaining rounds and never finalized,
    while healthy arms still complete all rounds and finalize cleanly."""
    plans = _make_plans(tmp_path, ["current", "cand"])
    rounds_run: dict[str, list[int]] = {"current": [], "cand": []}
    finalized: list[str] = []
    lock = threading.Lock()

    def run_round_with_crash(plan: harbor_job.ArmPlan, round_id: int, log_mode: str):
        with lock:
            rounds_run[plan.arm.name].append(round_id)
        rdir = plan.local_out / harbor_job.round_job_name(round_id)
        rdir.mkdir(parents=True, exist_ok=True)
        (rdir / "lock.json").write_text("{}")
        if plan.arm.name == "cand" and round_id == 2:
            raise RuntimeError("simulated round 2 crash")
        return 0, 0

    def finalize_track(plan: harbor_job.ArmPlan, rc: int, res: int):
        with lock:
            finalized.append(plan.arm.name)
        return harbor_job.ArmOutcome(returncode=rc, resumed=res)

    outcomes = harbor_job.run_interleaved_arms(plans, 3, run_round_with_crash, finalize_track, cap=5, poll=0.005)
    assert rounds_run["cand"] == [1, 2]
    assert rounds_run["current"] == [1, 2, 3]
    assert finalized == ["current"]
    assert outcomes["cand"].error == "raised (traceback above)"
    assert outcomes["cand"].returncode == 1
    assert outcomes["current"].error == ""
    assert outcomes["current"].returncode == 0


def test_h4_log_run_sums_attempts_and_retries_across_round_dirs(monkeypatch, tmp_path: Path):
    """log_run.log_one aggregates attempts_per_task and n_retries across round-01..round-NN directories."""
    vol = tmp_path / "vol"
    run_dir = vol / "job-multi"
    for r in (1, 2, 3):
        rd = run_dir / f"round-0{r}"
        rd.mkdir(parents=True)
        (rd / "config.json").write_text("{}")
        (rd / "lock.json").write_text(json.dumps({
            "harbor": {"version": "0.26.0", "git_commit_hash": "3cb6273"},
            "trials": [{"task": {"name": "t0"}}, {"task": {"name": "t1"}}],
        }))
        (rd / "result.json").write_text(json.dumps({"stats": {"n_retries": 1}}))

    logged_params: dict = {}
    logged_metrics: dict = {}

    class _RunCtx:
        info = SimpleNamespace(run_id="mlf-1")
        def __enter__(self): return self
        def __exit__(self, *a): return False

    fake_mlflow = SimpleNamespace(
        search_runs=lambda *a, **k: [],
        start_run=lambda **k: _RunCtx(),
        log_params=lambda d: logged_params.update(d),
        log_metrics=lambda d: logged_metrics.update(d),
        log_artifact=lambda *a, **k: None,
    )
    monkeypatch.setitem(sys.modules, "mlflow", fake_mlflow)
    monkeypatch.setitem(sys.modules, "pyspark", SimpleNamespace(sql=SimpleNamespace(SparkSession=object)))
    monkeypatch.setitem(sys.modules, "pyspark.sql", SimpleNamespace(SparkSession=object))
    import importlib
    sys.modules.pop("log_run", None)
    log_run = importlib.import_module("log_run")
    monkeypatch.setattr(log_run, "mlflow", fake_mlflow)
    fake_rows = [
        SimpleNamespace(
            harness="claude-code", harness_version="2.1.312", model="m", reasoning_effort=None, suite="suites/s.yaml",
            suite_digest="sd", policy_digest="pd", variant=None, kit_commit="a" * 40, task_name="t0",
            reward=1.0, reward_valid=True, exception_type=None, input_tokens=10, cache_tokens=0, output_tokens=5,
            started_at=DAY, finished_at=DAY + timedelta(seconds=10),
        )
    ]
    fake_spark = SimpleNamespace(sql=lambda *a, **k: SimpleNamespace(collect=lambda: fake_rows))
    ok = log_run.log_one(fake_spark, SimpleNamespace(experiment_id="e1"), SimpleNamespace(volume=str(vol), table="t"), "job-multi", {})
    assert ok is True
    assert logged_params["attempts_per_task"] == 3
    assert logged_metrics["n_retries"] == 3

    # Native Harbor aggregates may impute zero. The kit summary isolates
    # checksums, counts a real zero and leaves wholly unobserved means null.
    seen = {}
    fake_mlflow.start_run = lambda **kw: (seen.update(kw) or _RunCtx())
    fake_mlflow.log_dict = lambda doc, name: seen.update({name: doc})
    missing = {"missing_observation.lineage": 1.0}
    for checksum, raw, valid in (
        ("a", {"metric.lineage": 1.0}, True), ("a", missing, True), ("a", {"metric.lineage": 0.0}, False),
        ("b", missing, True), ("c", {"metric.lineage": 0.0}, True), ("c", missing, True),
    ):
        item = {**vars(fake_rows[0]), "task_checksum": checksum, "rewards": raw, "reward_valid": valid}
        fake_rows.append(SimpleNamespace(**item))
    assert log_run.log_one(fake_spark, SimpleNamespace(experiment_id="e1"), SimpleNamespace(volume=str(vol), table="t"),
                           "job-multi", {})
    assert "result.json" in seen["tags"]["harbor.observation_coverage"]
    coverage = seen["observation-coverage.json"]["metrics"]
    assert [(m["task_checksum"], m["observed"], m["explicitly_missing"], m["observed_mean"]) for m in coverage] == [
        ("a", 1, 1, 1.0), ("b", 0, 1, None), ("c", 1, 1, 0.0),
    ]
