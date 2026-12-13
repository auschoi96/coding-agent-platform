"""Tests for Step 5 v2: Zero-mid-run-write Harbor Job fallback-model exhaustion early stop (stacked on P3-0)."""

from __future__ import annotations

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import gate
import harbor_job
from cap_harbor import arms as arms_
from cap_harbor import fallback_guard as fg
from cap_harbor import results
from test_gate import fake_gate_env, usage_row

REPO_ROOT = Path(__file__).resolve().parents[3]
JOBS_YML = REPO_ROOT / "bundles" / "evals" / "resources" / "jobs.yml"
DAY = datetime(2026, 12, 12, tzinfo=timezone.utc)


def test_exact_rational_20pct_boundaries_and_smoke_guard():
    # Exact 20% boundaries MUST NOT trip (Fraction exact arithmetic, zero float drift):
    for fb, planned in ((2, 10), (3, 15), (10, 50), (14, 70), (20, 100)):
        stop, msg = fg.should_stop_for_fallbacks(planned_trials=planned, fallback_trials=fb, max_fallback_pct=20)
        assert stop is False and msg is None, f"{fb}/{planned} should NOT stop at 20%"

    # Strictly above 20% with >= 2 fallbacks MUST trip:
    for fb, planned in ((3, 10), (4, 15), (11, 50), (15, 70), (21, 100)):
        stop, msg = fg.should_stop_for_fallbacks(planned_trials=planned, fallback_trials=fb, max_fallback_pct=20)
        assert stop is True and msg is not None
        assert msg.startswith(f"{fg.EARLY_STOP_REASON}: {fb} of {planned} planned trials")

    # Small smoke guard: 1/3 (33%) < min_fallback_trials=2 does NOT abort on a single transient blip.
    stop, msg = fg.should_stop_for_fallbacks(planned_trials=3, fallback_trials=1, max_fallback_pct=20)
    assert stop is False and msg is None

    # Invalid max_fallback_pct fails closed.
    for bad in (-1, 101, True, 20.5):
        with pytest.raises(ValueError):
            fg.should_stop_for_fallbacks(planned_trials=50, fallback_trials=11, max_fallback_pct=bad)  # type: ignore[arg-type]


def test_count_live_fallback_trials_hf4_aux_service_parity_and_lag_fail_open():
    """Aggregates narrow `harbor_live_trial_usage` rows `(trial_name, service_name, destination_models)` with exact
    hf4 parity: authorized aux services (e.g. Claude Code coding_fast Haiku) NEVER count as fallback; own-service
    fallback and unauthorized other services DO; gateway lag (empty/NULL) fails open."""
    own_svc = "anthropic/c.cap_gateway.coding_opus"
    aux = {"c.cap_gateway.coding_fast"}
    live_rows = [
        # Gateway lag (empty / NULL destination_models) -> NOT fallback
        {"trial_name": "t1__a", "service_name": "c.cap_gateway.coding_opus", "destination_models": None},
        {"trial_name": "t2__a", "service_name": "c.cap_gateway.coding_opus", "destination_models": []},
        # Pure primary on own service -> NOT fallback
        {"trial_name": "t3__a", "service_name": "c.cap_gateway.coding_opus", "destination_models": ["claude-opus-5-5"]},
        # Healthy Claude Code trial calling BOTH own opus AND authorized aux Haiku (coding_fast) -> NOT fallback!
        {"trial_name": "t4__a", "service_name": "c.cap_gateway.coding_opus", "destination_models": ["claude-opus-5-5"]},
        {"trial_name": "t4__a", "service_name": "c.cap_gateway.coding_fast", "destination_models": ["claude-haiku-5-5"]},
        # Own-service fell back from opus to sonnet (+ authorized Haiku) -> FALLBACK (#1)
        {"trial_name": "t5__a", "service_name": "c.cap_gateway.coding_opus", "destination_models": ["claude-sonnet-5-5"]},
        {"trial_name": "t5__a", "service_name": "c.cap_gateway.coding_fast", "destination_models": ["claude-haiku-5-5"]},
        # Own-service mixed primary + fallback -> FALLBACK (#2)
        {"trial_name": "t6__a", "service_name": "c.cap_gateway.coding_opus", "destination_models": ["claude-opus-5-5", "claude-sonnet-5-5"]},
        # Unauthorized other service (system.ai.claude-haiku-5-5) -> FALLBACK (#3)
        {"trial_name": "t7__a", "service_name": "c.cap_gateway.coding_opus", "destination_models": ["claude-opus-5-5"]},
        {"trial_name": "t7__a", "service_name": "system.ai.claude-haiku-5-5", "destination_models": ["claude-haiku-5-5"]},
        # Unattributed MODEL_SERVICE row (service_name=None) with destination -> FALLBACK (#4)
        {"trial_name": "t8__a", "service_name": None, "destination_models": ["claude-sonnet-5-5"]},
    ]
    assert fg.count_live_fallback_trials(live_rows, own_service=own_svc, configured_primary="claude-opus-5-5", configured_aux_services=aux) == 4
    assert fg.count_live_fallback_trials([], own_service=own_svc, configured_primary="claude-opus-5-5", configured_aux_services=aux) == 0
    assert fg.count_live_fallback_trials(live_rows, own_service=own_svc, configured_primary=None, configured_aux_services=aux) == 0


def _write_fake_round_results(local_out: Path, round_id: int, n_tasks: int) -> None:
    rdir = local_out / harbor_job.round_job_name(round_id)
    for i in range(1, n_tasks + 1):
        tdir = rdir / f"task-{i}__r{round_id}"
        tdir.mkdir(parents=True, exist_ok=True)
        (tdir / "result.json").write_text(
            json.dumps(
                {
                    "id": f"00000000-0000-0000-000{round_id}-{i:012d}",
                    "task_name": f"task-{i}",
                    "trial_name": f"task-{i}__r{round_id}",
                    "trial_uri": "file:///tmp/t",
                    "task_id": {"path": f"tasks/task-{i}"},
                    "task_checksum": f"chk-{i}",
                    "config": {
                        "task": {"path": f"tasks/task-{i}"},
                        "agent": {"name": "claude-code", "model_name": "anthropic/c.cap_gateway.coding_fast", "kwargs": {}},
                        "environment": {"kwargs": {}},
                    },
                    "agent_info": {
                        "name": "claude-code",
                        "version": "2.1.312",
                        "model_info": {"name": "anthropic/c.cap_gateway.coding_fast", "provider": "anthropic"},
                    },
                    "verifier_result": {"rewards": {"reward": 1.0}},
                    "reward_valid": True,
                    "started_at": "2026-12-12T00:00:00Z",
                    "finished_at": "2026-12-12T00:01:00Z",
                }
            ),
            encoding="utf-8",
        )
    (rdir / "lock.json").write_text("{}", encoding="utf-8")


def test_harbor_job_zero_mid_run_writes_stops_after_round_2_and_stamps_all_rows_once(tmp_path: Path):
    """Red-test reproduction of job-216917625680734-fast (10 tasks x 5 rounds = 50 planned) with ZERO mid-run
    writes to harbor_trials:
    - Round 1: 6/50 fallbacks (12% <= 20%) -> continues to Round 2 (0 harbor_trials writes).
    - Round 2: 12/50 fallbacks (24% > 20%) -> writes early_stop.json & STOPS before Round 3 (saving 30 trials).
    - Single end-of-run results.trial_rows() stamps EVERY recorded row with early_stop_reason & early_stop_message
      and computes a single consistent suite_digest!
    """
    local_out = tmp_path / "job-fast"
    plan = harbor_job.ArmPlan(
        arm=arms_.Arm("fast", "job-fast", "anthropic/c.cap_gateway.coding_fast", (), (), "arm:fast"),
        local_out=local_out,
        cmd=["harbor"],
        settings_dirs=[],
        agent_kwargs=[],
        skill_dirs=[],
        mcp=[],
    )
    launched_rounds: list[int] = []

    def run_round(p: harbor_job.ArmPlan, round_id: int, mode: str) -> tuple[int, int]:
        launched_rounds.append(round_id)
        _write_fake_round_results(p.local_out, round_id, n_tasks=10)
        return 0, 0

    def finalize_one(p: harbor_job.ArmPlan, rc: int, res: int) -> harbor_job.ArmOutcome:
        return harbor_job.ArmOutcome(returncode=rc, resumed=res)

    def live_usage_rows_fn(p: harbor_job.ArmPlan):
        rows = []
        for r in launched_rounds:
            for i in range(1, 11):
                dest = ["fallback-model"] if i <= 6 else ["primary-model"]
                rows.append({
                    "trial_name": f"task-{i}__r{r}",
                    "service_name": "c.cap_gateway.coding_fast",
                    "destination_models": dest,
                })
        return rows

    def on_round_complete(round_id: int, active_plans: list[harbor_job.ArmPlan]) -> set[str]:
        return harbor_job.evaluate_round_fallback_stop(
            round_id=round_id,
            active_plans=active_plans,
            attempts=5,
            max_fallback_pct=20,
            configured_routing={"anthropic/c.cap_gateway.coding_fast": {"primary": "primary-model"}},
            live_usage_rows_fn=live_usage_rows_fn,
        )

    outcomes = harbor_job.run_interleaved_arms(
        [plan], attempts=5, run_round=run_round, finalize_one=finalize_one, on_round_complete=on_round_complete
    )
    assert launched_rounds == [1, 2]
    assert outcomes["fast"].returncode == 0 and not outcomes["fast"].error

    marker = fg.read_early_stop_marker(local_out)
    assert marker is not None
    assert marker["reason"] == fg.EARLY_STOP_REASON
    assert marker["fallback_trials"] == 12 and marker["planned_trials"] == 50

    # Single end-of-run trial_rows() pass: EVERY row carries early_stop_reason + identical suite_digest!
    rows = results.trial_rows(local_out, "job-fast", "suites/smoke.yaml", "0" * 40, "pd")
    assert len(rows) == 20
    assert {r["suite_digest"] for r in rows} == {rows[0]["suite_digest"]}
    assert all(r["labels"]["early_stop_reason"] == fg.EARLY_STOP_REASON for r in rows)
    assert all("12 of 50 planned trials" in r["labels"]["early_stop_message"] for r in rows)


def test_baseline_cascade_stops_candidate_arms_while_candidate_stop_keeps_current_running(tmp_path: Path):
    def make_plan(name: str, model: str, sub: str) -> harbor_job.ArmPlan:
        return harbor_job.ArmPlan(
            arm=arms_.Arm(name, f"job-{sub}-{name}", model, (), (), "" if name == "current" else f"arm:{name}"),
            local_out=tmp_path / f"{sub}-{name}",
            cmd=["harbor"],
            settings_dirs=[],
            agent_kwargs=[],
            skill_dirs=[],
            mcp=[],
        )

    # 1. Baseline (`current`) trips in round 1 -> candidate ALSO stops before round 2!
    p_cur = make_plan("current", "anthropic/m-cur", "casc")
    p_cand = make_plan("cand", "anthropic/m-cand", "casc")
    rounds_1: dict[str, list[int]] = {"current": [], "cand": []}

    def run_r1(p, rid, _mode):
        rounds_1[p.arm.name].append(rid)
        _write_fake_round_results(p.local_out, rid, n_tasks=5)
        return 0, 0

    def usage_1(p):
        if p.arm.name == "current":
            return [{"trial_name": f"c-{i}", "service_name": "m-cur", "destination_models": ["fb"]} for i in range(5)]
        return [{"trial_name": f"k-{i}", "service_name": "m-cand", "destination_models": ["ok"]} for i in range(5)]

    harbor_job.run_interleaved_arms(
        [p_cur, p_cand],
        attempts=3,
        run_round=run_r1,
        finalize_one=lambda p, rc, res: harbor_job.ArmOutcome(returncode=rc, resumed=res),
        cap=1.0,
        poll=0.01,
        on_round_complete=lambda rid, act: harbor_job.evaluate_round_fallback_stop(
            round_id=rid,
            active_plans=act,
            attempts=3,
            max_fallback_pct=20,
            configured_routing={"anthropic/m-cur": {"primary": "ok"}, "anthropic/m-cand": {"primary": "ok"}},
            live_usage_rows_fn=usage_1,
        ),
    )
    assert rounds_1 == {"current": [1], "cand": [1]}
    assert fg.read_early_stop_marker(p_cur.local_out)["reason"] == fg.EARLY_STOP_REASON
    assert "cascaded from current arm" in fg.read_early_stop_marker(p_cand.local_out)["message"]

    # 2. Only candidate trips in round 1 -> current keeps running rounds 2 & 3!
    p_cur2 = make_plan("current", "anthropic/m-cur", "iso")
    p_cand2 = make_plan("cand", "anthropic/m-cand", "iso")
    rounds_2: dict[str, list[int]] = {"current": [], "cand": []}

    def run_r2(p, rid, _mode):
        rounds_2[p.arm.name].append(rid)
        _write_fake_round_results(p.local_out, rid, n_tasks=5)
        return 0, 0

    def usage_2(p):
        if p.arm.name == "cand":
            return [{"trial_name": f"k-{i}", "service_name": "m-cand", "destination_models": ["fb"]} for i in range(5)]
        return [{"trial_name": f"c-{i}", "service_name": "m-cur", "destination_models": ["ok"]} for i in range(5)]

    harbor_job.run_interleaved_arms(
        [p_cur2, p_cand2],
        attempts=3,
        run_round=run_r2,
        finalize_one=lambda p, rc, res: harbor_job.ArmOutcome(returncode=rc, resumed=res),
        cap=1.0,
        poll=0.01,
        on_round_complete=lambda rid, act: harbor_job.evaluate_round_fallback_stop(
            round_id=rid,
            active_plans=act,
            attempts=3,
            max_fallback_pct=20,
            configured_routing={"anthropic/m-cur": {"primary": "ok"}, "anthropic/m-cand": {"primary": "ok"}},
            live_usage_rows_fn=usage_2,
        ),
    )
    assert rounds_2 == {"current": [1, 2, 3], "cand": [1]}
    assert fg.read_early_stop_marker(p_cur2.local_out) is None
    assert fg.read_early_stop_marker(p_cand2.local_out)["reason"] == fg.EARLY_STOP_REASON


def test_gate_main_routes_early_stop_to_incomplete_with_leading_reason(monkeypatch, tmp_path: Path):
    """End-to-end gate.main(): early_stop_reason stamped on trial rows routes strictly to verdict='incomplete',
    incomplete_kinds[0] == 'early_stop_fallback_exhaustion', reasons[0] leading, never Broken."""
    suites_dir = tmp_path / "suites"
    suites_dir.mkdir(exist_ok=True)
    (suites_dir / "x.profile.yaml").write_text("margin: 0.10\nanchors: []\n", encoding="utf-8")
    msg = (
        "early_stop_fallback_exhaustion: 12 of 50 planned trials (12/50 > 20%) ran on a fallback model "
        "(remaining rounds skipped to prevent wasted spend)"
    )

    usage, trials = [], []
    for i in range(3):
        task = f"task-{i:02d}"
        base = {
            **usage_row("job-base", f"{task}__b0", task, 1.0),
            "started_at": DAY,
            "finished_at": DAY + timedelta(minutes=2),
            "recorded_at": DAY + timedelta(minutes=2),
            "destination_models": ["claude-opus-5-5"],
            "own_service_destination_models": ["claude-opus-5-5"],
            "other_service_names": [],
        }
        cand = {
            **usage_row("job-cand", f"{task}__c0", task, 1.0),
            "started_at": DAY + timedelta(days=1),
            "finished_at": DAY + timedelta(days=1, minutes=2),
            "recorded_at": DAY + timedelta(days=1, minutes=2),
            "destination_models": ["claude-opus-5-5"],
            "own_service_destination_models": ["claude-opus-5-5"],
            "other_service_names": [],
        }
        usage.extend([base, cand])
        trials.append({**base, "labels": {"harbor_version": "0.26.0"}})
        trials.append({
            **cand,
            "labels": {
                "harbor_version": "0.26.0",
                "early_stop_reason": fg.EARLY_STOP_REASON,
                "early_stop_message": msg,
            },
        })

    captured_rows: list[dict] = []
    captured_dicts: dict[str, dict] = {}
    fake_gate_env(
        monkeypatch,
        {"v": usage, "t": trials, "i": [], "q": [], "r": []},
        logged_runs=["job-base", "job-cand"],
        captured_rows=captured_rows,
    )
    mlflow_mod = sys.modules["mlflow"]
    mlflow_mod.log_dict = lambda d, path, *a, **k: captured_dicts.__setitem__(path, d)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "gate.py",
            "--run-id", "job-cand",
            "--baseline-run-ids", "job-base",
            "--trials-table", "t",
            "--usage-view", "v",
            "--results-table", "r",
            "--experiment", "e",
            "--integrity-table", "i",
            "--review-dataset", "q",
            "--attempts", "1",
            "--code-dir", str(tmp_path),
            "--wait-minutes", "0",
        ],
    )
    gate.main()
    assert len(captured_rows) == 1
    row = captured_rows[0]
    assert row["verdict"] == "incomplete"
    assert row["reasons"][0].startswith("early_stop_fallback_exhaustion: 12 of 50 planned trials")
    card_tags = captured_dicts["gate/report.json"]["card"]
    assert card_tags["card.incomplete_kinds"] == fg.EARLY_STOP_REASON
    assert card_tags["card.broken"] == "no"
    assert card_tags["card.worse"].startswith("not reached: incomplete came first")


def test_jobs_yml_wires_live_usage_view_to_harbor_jobs():
    doc = yaml.safe_load(JOBS_YML.read_text(encoding="utf-8"))
    jobs = doc["resources"]["jobs"]
    for job_key in ("cap_harbor_regression", "cap_harbor_codex", "cap_harbor_terminus"):
        harbor_task = next(t for t in jobs[job_key]["tasks"] if t["task_key"] == "harbor")
        params = harbor_task["python_wheel_task"]["parameters"]
        assert "--live-usage-view" in params, f"{job_key}.harbor must pass --live-usage-view"
        idx = params.index("--live-usage-view")
        assert params[idx + 1] == "${var.catalog}.cap_evals.harbor_live_trial_usage"
