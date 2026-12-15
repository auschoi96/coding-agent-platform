"""H12 (E1.11 task limits) + H3 (E1.4 invalid-attempt policy, solution timeouts, worst-case bounds, >5%/>3pp flags).

Zero LLM calls, zero real Sandboxes, zero writes to append-only tables.
"""

from __future__ import annotations

import json
import sys
import tomllib
from datetime import datetime, timedelta, timezone
from pathlib import Path

import gate
from cap_harbor import benchmark_gen as bg
from cap_harbor import plan_suite as ps
from test_gate import fake_gate_env, usage_row

DAY = datetime(2026, 12, 7, tzinfo=timezone.utc)
HARBOR_DIR = Path(__file__).resolve().parents[2] / "evals" / "harbor"


def _run_gate(
    monkeypatch,
    capsys,
    tmp_path: Path,
    *,
    cand_rows: list,
    base_rows: list,
    attempts: int = 5,
    margin: float = 0.10,
):
    profile = f'margin: {margin}\nmargin_rationale: "test margin"\nanchors: []\n'
    (tmp_path / "suites").mkdir(exist_ok=True)
    (tmp_path / "suites" / "s.yaml").write_text("tasks: []\n", encoding="utf-8")
    (tmp_path / "suites" / "s.profile.yaml").write_text(profile, encoding="utf-8")
    all_usage = cand_rows + base_rows
    trials = [
        {
            **u,
            "labels": {"harbor_version": "0.26.0"},
            "initial_context_tokens": 50,
            "policy_digest": "pd",
            "harness_version": "2.1.312",
            "skills": [],
            "mcp_servers": [],
            "variant": None,
            **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
        }
        for u in all_usage
    ]
    writes = fake_gate_env(
        monkeypatch,
        {"v": all_usage, "t": trials, "i": [], "q": [], "r": []},
        logged_runs=["job-base", "job-cand"],
    )
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "gate.py",
            "--run-id", "job-cand",
            "--trials-table", "t",
            "--usage-view", "v",
            "--experiment", "e",
            "--integrity-table", "i",
            "--review-dataset", "q",
            "--baseline-run-ids", "job-base",
            "--attempts", str(attempts),
            "--code-dir", str(tmp_path),
            "--print-only",
        ],
    )
    capsys.readouterr()
    gate.main()
    out = capsys.readouterr().out
    report = json.loads(out[: out.rindex("}") + 1])
    return report, writes


def _make_grid(
    run_id: str,
    *,
    day_offset: int,
    n_tasks: int = 10,
    attempts: int = 5,
    pass_pattern: dict[str, list[float]] | None = None,
    overrides: dict[tuple[str, int], dict] | None = None,
):
    rows = []
    overrides = overrides or {}
    for ti in range(n_tasks):
        tname = f"t{ti}"
        rewards = (pass_pattern or {}).get(tname, [1.0] * attempts)
        for ai in range(attempts):
            row = {
                **usage_row(run_id, f"{tname}__{ai}", tname, rewards[ai]),
                "suite": "suites/s.yaml",
                "started_at": DAY + timedelta(days=day_offset),
                "finished_at": DAY + timedelta(days=day_offset),
                "recorded_at": DAY + timedelta(days=day_offset),
                "destination_models": ["claude-sonnet-5-5"],
            }
            row.update(overrides.get((tname, ai), {}))
            rows.append(row)
    return rows


def test_h3_verifier_timeout_counts_as_failed_not_excluded_and_not_harness_crash(monkeypatch, capsys, tmp_path: Path):
    """H3 (C2.4): VerifierTimeoutError counts as failed (reward=0) in gate & plan_suite, never dropped as excluded
    and never misclassified as a harness setup crash."""
    base_rows = _make_grid("job-base", day_offset=0, n_tasks=10, attempts=5)
    cand_rows = _make_grid(
        "job-cand",
        day_offset=1,
        n_tasks=10,
        attempts=5,
        overrides={
            ("t0", 3): {
                "reward": None,
                "reward_valid": False,
                "exception_type": "VerifierTimeoutError",
                "failure_cause": "verifier",
                "outcome": "verifier_timeout",
            },
            ("t0", 4): {
                "reward": None,
                "reward_valid": False,
                "exception_type": "VerifierTimeoutError",
                "failure_cause": "verifier",
                "outcome": "verifier_timeout",
            },
        },
    )
    report, _ = _run_gate(monkeypatch, capsys, tmp_path, cand_rows=cand_rows, base_rows=base_rows, attempts=5)

    # t0 must be [3, 5] (two verifier timeouts counted as failed 0), NOT [3, 3] (dropped).
    assert report["tasks"]["t0"]["candidate"] == [3, 5]
    assert report["excluded_trials"] == {}
    assert report["crashed_trials"] == []
    assert report["verifier_timeout_trials"] == ["t0__3", "t0__4"]
    assert "verifier_timeouts=2" in report["card"]["card.tested"]
    assert any("verifier timeout counted as failed" in r for r in report["reasons"])
    assert report["invalid_attempts"]["candidate"]["invalid"] == 0

    # plan_suite.calibration_counts_from_rows follows the same counting rule for VerifierTimeoutError.
    suites_dir = tmp_path / "cal" / "envs" / "dev" / "suites"
    suites_dir.mkdir(parents=True)
    (suites_dir / "own.profile.yaml").write_text('anchors: []\nmargin: 0.10\nmargin_rationale: "t"\n', encoding="utf-8")
    from types import SimpleNamespace

    cal_rows = [
        SimpleNamespace(**{**usage_row("job-1", "a__0", "a", 1.0), "suite": "envs/dev/suites/own.yaml", "destination_models": ["m1"]}),
        SimpleNamespace(**{
            **usage_row("job-1", "a__1", "a", 0.0),
            "suite": "envs/dev/suites/own.yaml",
            "reward": None,
            "reward_valid": False,
            "exception_type": "VerifierTimeoutError",
            "destination_models": ["m1"],
        }),
        SimpleNamespace(**{
            **usage_row("job-1", "a__2", "a", 0.0),
            "suite": "envs/dev/suites/own.yaml",
            "reward": None,
            "reward_valid": False,
            "exception_type": "SandboxBuildFailedError",
            "destination_models": ["m1"],
        }),
    ]
    cal = ps.calibration_counts_from_rows(cal_rows, run_id="job-1", suite_name="own", code_dir=str(tmp_path / "cal"))
    assert cal["counts"] == [(1, 2)]  # a__0 passed, a__1 VerifierTimeoutError failed, a__2 infra excluded
    assert cal["counted_trials"] == 2 and cal["excluded_trials"] == 1


def test_h3_invalid_counts_by_setup_flags_over_5pct_or_3pp_gap_and_deduplicates_retries(monkeypatch, capsys, tmp_path: Path):
    """H3 (F4.2 #5): report per-setup invalid counts/rates, flag >5% rate or >3pp gap on card.tested & reasons,
    keep clean card.tested unchanged, and do not double-count retries that later succeeded."""
    infra = {
        "reward": None,
        "reward_valid": False,
        "exception_type": "SandboxBuildFailedError",
        "failure_cause": "infra",
        "outcome": "sandbox_build_failed",
    }

    # 1. Clean run -> exact historical card.tested string (zero extra suffixes).
    clean_base = _make_grid("job-base", day_offset=0, n_tasks=10, attempts=5)
    clean_cand = _make_grid("job-cand", day_offset=1, n_tasks=10, attempts=5)
    rep_clean, _ = _run_gate(monkeypatch, capsys, tmp_path, cand_rows=clean_cand, base_rows=clean_base, attempts=5)
    assert rep_clean["card"]["card.tested"] == "50 of 50 planned trials valid"
    assert rep_clean["invalid_attempts"]["flagged"] is False

    # 2. Candidate 2/50 (4.0% <= 5%) vs baseline 0/50 (0.0%) -> gap = 4.0pp > 3pp -> FLAGGED!
    cand_2_inv = _make_grid(
        "job-cand", day_offset=1, n_tasks=10, attempts=5,
        overrides={("t0", 0): infra, ("t1", 0): infra},
    )
    rep_gap, _ = _run_gate(monkeypatch, capsys, tmp_path, cand_rows=cand_2_inv, base_rows=clean_base, attempts=5)
    inv_gap = rep_gap["invalid_attempts"]
    assert inv_gap["candidate"]["invalid"] == 2 and inv_gap["candidate"]["total"] == 50
    assert inv_gap["baseline"]["invalid"] == 0 and inv_gap["baseline"]["total"] == 50
    assert inv_gap["rate_flagged"] is False and inv_gap["gap_flagged"] is True and inv_gap["flagged"] is True
    assert "invalid: cand=2/50 (4.0%), base=0/50 (0.0%), gap=4.0pp," in rep_gap["card"]["card.tested"]
    assert "status=flag" in rep_gap["card"]["card.tested"]
    assert any("invalid-attempt flag:" in r for r in rep_gap["reasons"])

    # 3. Both setups 3/50 (6.0% > 5%, gap=0.0pp) -> rate_flagged=True -> FLAGGED!
    base_3_inv = _make_grid(
        "job-base", day_offset=0, n_tasks=10, attempts=5,
        overrides={("t0", 0): infra, ("t1", 0): infra, ("t2", 0): infra},
    )
    cand_3_inv = _make_grid(
        "job-cand", day_offset=1, n_tasks=10, attempts=5,
        overrides={("t0", 0): infra, ("t1", 0): infra, ("t2", 0): infra},
    )
    rep_rate, _ = _run_gate(monkeypatch, capsys, tmp_path, cand_rows=cand_3_inv, base_rows=base_3_inv, attempts=5)
    inv_rate = rep_rate["invalid_attempts"]
    assert inv_rate["rate_flagged"] is True and inv_rate["gap_flagged"] is False and inv_rate["flagged"] is True
    assert "cand=3/50 (6.0%), base=3/50 (6.0%), gap=0.0pp" in rep_rate["card"]["card.tested"]
    assert "status=flag" in rep_rate["card"]["card.tested"]

    # 4. Replaced retry: failed first attempt for t0__0 alongside valid t0__0 in same run -> 0 unresolved invalid!
    retried_cand = list(clean_cand) + [
        {
            **usage_row("job-cand", "t0__0", "t0", 0.0),
            "suite": "suites/s.yaml",
            "started_at": DAY + timedelta(days=1),
            "finished_at": DAY + timedelta(days=1),
            "recorded_at": DAY + timedelta(days=1),
            "destination_models": ["claude-sonnet-5-5"],
            **infra,
        }
    ]
    rep_retried, _ = _run_gate(monkeypatch, capsys, tmp_path, cand_rows=retried_cand, base_rows=clean_base, attempts=5)
    assert rep_retried["invalid_attempts"]["candidate"]["invalid"] == 0
    assert rep_retried["card"]["card.tested"] == "50 of 50 planned trials valid"


def test_h3_worst_case_exclusion_bounds_report_only_never_moves_rung(monkeypatch, capsys, tmp_path: Path):
    """H3 (MF-H3a / MF-H3b): worst-case Manski bounds are report-only in this release — never soften Worse and never
    downgrade Safe/Better to Inconclusive, while still reporting bounds, flags, and report-only reasons."""
    infra = {
        "reward": None,
        "reward_valid": False,
        "exception_type": "SandboxBuildFailedError",
        "failure_cause": "infra",
        "outcome": "sandbox_build_failed",
    }

    # 1. Bounds span conflicting verdicts (better vs inconclusive) with 16% excluded -> flagged & reported,
    #    but verdict rung stays Safe + Better (report-only; NO rung move).
    base_pat = {f"t{i}": [1.0, 1.0, 1.0, 0.0, 0.0] for i in range(10)}  # 3/5 = 60% everywhere
    cand_pat = {
        **{f"t{i}": [1.0, 1.0, 1.0, 1.0, 1.0] for i in range(4)},  # 5/5 = 100% (+40pp)
        **{f"t{i}": [1.0, 1.0, 1.0, 1.0, 0.0] for i in range(4, 6)},  # 4/5 = 80% (+20pp)
        **{f"t{i}": [1.0, 1.0, 0.0, 0.0, 0.0] for i in range(6, 10)},  # t6..t9: 2/3 valid (+6.7pp), 2 excl -> worst 2/5 (-20pp), best 4/5 (+20pp)
    }
    overrides_flip = {
        ("t6", 3): infra, ("t6", 4): infra,
        ("t7", 3): infra, ("t7", 4): infra,
        ("t8", 3): infra, ("t8", 4): infra,
        ("t9", 3): infra, ("t9", 4): infra,
    }
    base_rows = _make_grid("job-base", day_offset=0, n_tasks=10, attempts=5, pass_pattern=base_pat)
    cand_rows = _make_grid("job-cand", day_offset=1, n_tasks=10, attempts=5, pass_pattern=cand_pat, overrides=overrides_flip)
    rep_flip, _ = _run_gate(monkeypatch, capsys, tmp_path, cand_rows=cand_rows, base_rows=base_rows, attempts=5)
    inv_flip = rep_flip["invalid_attempts"]
    assert inv_flip["bounds_flip_verdict"] is True
    assert inv_flip["verdict_for"] == "better"
    assert inv_flip["verdict_against"] != "better"
    assert rep_flip["card"]["card.verdict"] == "safe"
    assert rep_flip["card"]["card.better"] == "true"
    assert rep_flip["verdict"] == "improvement"
    assert any("worst-case exclusion bounds" in r and "report-only; verdict unchanged" in r for r in rep_flip["reasons"])
    assert "status=flag" in rep_flip["card"]["card.tested"]

    # 2. Ungraded AgentTimeoutError also counts as failed (0), never excluded and never harness-crash Broken.
    cand_agent_to = _make_grid(
        "job-cand",
        day_offset=1,
        n_tasks=10,
        attempts=5,
        overrides={
            ("t0", 0): {
                "reward": None,
                "reward_valid": False,
                "exception_type": "AgentTimeoutError",
                "failure_cause": "agent",
                "outcome": "agent_timeout",
            },
        },
    )
    rep_ato, _ = _run_gate(
        monkeypatch,
        capsys,
        tmp_path,
        cand_rows=cand_agent_to,
        base_rows=_make_grid("job-base", day_offset=0, n_tasks=10, attempts=5),
        attempts=5,
    )
    assert rep_ato["tasks"]["t0"]["candidate"] == [4, 5]
    assert rep_ato["excluded_trials"] == {}
    assert rep_ato["crashed_trials"] == []
    assert rep_ato["verifier_timeout_trials"] == ["t0__0"]

    # 3. Robust case: strong +40pp/+60pp gain on all 10 tasks (non-zero variance) with only 1 excluded trial (2% <= 5%, gap 2pp <= 3pp):
    #    BOTH worst-case and best-case stay Better -> verdict stays Safe + Better, bounds reported, status=ok.
    base_low = _make_grid(
        "job-base", day_offset=0, n_tasks=10, attempts=5,
        pass_pattern={f"t{i}": [1.0, 0.0, 0.0, 0.0, 0.0] for i in range(10)},  # 1/5 = 20%
    )
    cand_high = _make_grid(
        "job-cand", day_offset=1, n_tasks=10, attempts=5,
        pass_pattern={
            **{f"t{i}": [1.0, 1.0, 1.0, 1.0, 0.0] for i in range(5)},  # 4/5 = 80% (+60pp)
            **{f"t{i}": [1.0, 1.0, 1.0, 0.0, 0.0] for i in range(5, 10)},  # 3/5 = 60% (+40pp)
        },
        overrides={("t9", 4): infra},  # 1 excluded out of 50 (2%)
    )
    rep_robust, _ = _run_gate(monkeypatch, capsys, tmp_path, cand_rows=cand_high, base_rows=base_low, attempts=5)
    inv_rob = rep_robust["invalid_attempts"]
    assert inv_rob["bounds_flip_verdict"] is False
    assert inv_rob["verdict_against"] == "better" and inv_rob["verdict_for"] == "better"
    assert inv_rob["flagged"] is False
    assert rep_robust["card"]["card.verdict"] == "safe" and rep_robust["card"]["card.better"] == "true"
    assert "bounds=[+50.0pp,+52.0pp], status=ok" in rep_robust["card"]["card.tested"]


def test_h3_m17_probes_never_move_rung(monkeypatch, capsys, tmp_path: Path):
    """M17 probes h3-probe2 (Safe/Better with both bounds Safe/Better) and h3-probe3 (Worse runs with excluded
    attempts, e.g. seed 9): across all 400 + 400 synthetic runs AND end-to-end judge() on concrete repro seeds,
    H3 report-only accounting MUST move the rung in 0 of 400 runs."""
    import random
    from types import SimpleNamespace as NS

    def _run_probe(*, worse_mode: bool):
        flip_candidates = 0
        rung_moves = 0
        repro_seed_rows = None
        for seed in range(400):
            rng = random.Random(seed)
            tasks = [f"t{i}" for i in range(12)]
            base_rows, cand_rows = [], []
            for t in tasks:
                if worse_mode:
                    pb = rng.choice([0.6, 0.8, 1.0])
                    pc = max(0.0, pb + rng.choice([0.4, 0.2, 0.0]) - 0.4)
                    excl_choices = [0, 1, 2]
                else:
                    pb = rng.choice([0.2, 0.4, 0.6])
                    pc = min(1.0, pb + rng.choice([0.0, 0.2, 0.4]))
                    excl_choices = [0, 0, 1]
                for a in range(5):
                    base_rows.append(NS(
                        run_id="b", trial_name=f"{t}__b{a}", task_name=t, reward_valid=True,
                        reward=float(rng.random() < pb), exception_type=None, trial_id=f"b{t}{a}",
                    ))
                excl = rng.choice(excl_choices)
                for a in range(5):
                    ok = a >= excl
                    cand_rows.append(NS(
                        run_id="c", trial_name=f"{t}__c{a}", task_name=t, reward_valid=ok,
                        reward=float(rng.random() < pc) if ok else None,
                        exception_type=None if ok else "SandboxBuildFailedError", trial_id=f"c{t}{a}",
                    ))
            cj = gate.per_task([r for r in cand_rows if gate.is_counted_trial(r)])
            bj = gate.per_task([r for r in base_rows if gate.is_counted_trial(r)])
            d = {t: cj[t][0] / cj[t][1] - bj[t][0] / bj[t][1] for t in tasks if t in cj and t in bj}
            card = gate.ladder(gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d=d, seed=7, margin=0.10, kind="capability")
            orig_rung, orig_better, orig_verdict = card["rung"], card["better"], gate.legacy_verdict(card)
            inv = gate.evaluate_invalid_attempts(
                cand_rows=cand_rows, base_rows=base_rows, cand_judged=cj, base_judged=bj,
                canaries=frozenset(), fell_back_fn=lambda r: False, has_baseline=True,
                card=card, margin=0.10, kind="capability", seed=7,
            )
            gate.apply_invalid_attempts_report(card, inv, [])
            if (card["rung"], card["better"], gate.legacy_verdict(card)) != (orig_rung, orig_better, orig_verdict):
                rung_moves += 1
            va, vf = inv["verdict_against"], inv["verdict_for"]
            hit = (
                inv["bounds_flip_verdict"] and orig_rung == "worse"
                if worse_mode
                else inv["bounds_flip_verdict"] and orig_rung == "safe" and {va, vf} <= {"safe", "better"}
            )
            if hit:
                flip_candidates += 1
                if repro_seed_rows is None and ((worse_mode and seed == 9) or (not worse_mode)):
                    repro_seed_rows = (seed, orig_rung, orig_better, orig_verdict, base_rows, cand_rows)
        return flip_candidates, rung_moves, repro_seed_rows

    p2_hits, p2_moves, p2_repro = _run_probe(worse_mode=False)
    p3_hits, p3_moves, p3_repro = _run_probe(worse_mode=True)
    assert p2_hits > 0 and p2_moves == 0
    assert p3_hits > 0 and p3_moves == 0
    assert p2_repro is not None and p3_repro is not None and p3_repro[0] == 9

    # End-to-end judge() check on BOTH concrete repro seeds (including M17 probe3 seed 9): rung & legacy verdict never move!
    for _, expected_rung, expected_better, expected_verdict, b_ns, c_ns in (p2_repro, p3_repro):
        b_dicts = [
            {
                **usage_row("job-base", r.trial_name, r.task_name, r.reward if r.reward is not None else 0.0),
                "suite": "suites/s.yaml",
                "started_at": DAY,
                "finished_at": DAY,
                "recorded_at": DAY,
                "destination_models": ["claude-sonnet-5-5"],
            }
            for r in b_ns
        ]
        c_dicts = [
            {
                **usage_row("job-cand", r.trial_name, r.task_name, r.reward if r.reward is not None else 0.0),
                "suite": "suites/s.yaml",
                "started_at": DAY + timedelta(days=1),
                "finished_at": DAY + timedelta(days=1),
                "recorded_at": DAY + timedelta(days=1),
                "destination_models": ["claude-sonnet-5-5"],
                "reward": r.reward,
                "reward_valid": r.reward_valid,
                "exception_type": r.exception_type,
                "failure_cause": None if r.reward_valid else "infra",
                "outcome": "passed" if r.reward == 1.0 else ("failed" if r.reward_valid else "sandbox_build_failed"),
            }
            for r in c_ns
        ]
        # Note: use attempts="" so planned-trial 80% Incomplete guard does not mask the worse/safe rung under test.
        rep, _ = _run_gate(monkeypatch, capsys, tmp_path, cand_rows=c_dicts, base_rows=b_dicts, attempts=0)
        assert rep["card"]["card.verdict"] == expected_rung
        assert rep["card"]["card.better"] == str(expected_better).lower()
        assert rep["verdict"] == expected_verdict
        assert rep["invalid_attempts"]["bounds_flip_verdict"] is True


def test_h12_task_limits_template_generator_and_bounds_validation(tmp_path: Path):
    """H12 (E1.11 / C1.3): from-session template, generator instruction, SKILL.md, request.json, and _scan_task_toml
    expose and enforce safe per-task execution limits."""
    tpl_toml = HARBOR_DIR / "task-template" / "from-session" / "task.toml"
    tpl_cfg = tomllib.loads(tpl_toml.read_text(encoding="utf-8"))
    issues_default: list[str] = []
    bg._scan_task_toml(tpl_cfg, issues_default)
    assert issues_default == []

    # Generator instruction & SKILL.md both explain per-task limit sizing.
    gen_instr = (HARBOR_DIR / "task-template" / "generate" / "instruction.md").read_text(encoding="utf-8")
    skill_md = (HARBOR_DIR / "skills" / "task-from-session" / "SKILL.md").read_text(encoding="utf-8")
    assert "task_limits" in gen_instr and "memory_mb" in gen_instr and "timeout_sec" in gen_instr
    assert "memory_mb" in skill_md and "timeout_sec" in skill_md and "headroom" in skill_md

    # stage_generation_task includes task_limits defaults & bounds in request.json.
    vol = tmp_path / "vol"
    ex_dir = vol / "ex-h12"
    ex_dir.mkdir(parents=True)
    (ex_dir / "trajectory.json").write_text('{"steps": []}\n', encoding="utf-8")
    (ex_dir / "metadata.json").write_text('{"example_id": "ex-h12"}\n', encoding="utf-8")
    staged = bg.stage_generation_task(
        tmp_path / "stage", vol, HARBOR_DIR,
        primary_example_id="ex-h12", example_ids=["ex-h12"], task_slug="heavy-build",
    )
    req = json.loads((staged / "environment" / "base" / "request.json").read_text(encoding="utf-8"))
    assert req["task_limits"]["defaults"] == bg.TASK_LIMIT_DEFAULTS
    assert req["task_limits"]["allowed_bounds"]["environment.cpus"] == {"min": 1, "max": 8}
    assert req["task_limits"]["allowed_bounds"]["environment.memory_mb"] == {"min": 512, "max": 16384}

    # Custom heavy-task limits inside bounds pass cleanly.
    heavy_cfg = json.loads(json.dumps(tpl_cfg))
    heavy_cfg["verifier"]["timeout_sec"] = 600.0
    heavy_cfg["agent"]["timeout_sec"] = 1800.0
    heavy_cfg["environment"]["cpus"] = 4
    heavy_cfg["environment"]["memory_mb"] = 8192
    issues_heavy: list[str] = []
    bg._scan_task_toml(heavy_cfg, issues_heavy)
    assert issues_heavy == []

    # Out-of-range, negative, float-cpus, and boolean limits fail closed.
    bad_cfg = json.loads(json.dumps(tpl_cfg))
    bad_cfg["verifier"]["timeout_sec"] = 5.0
    bad_cfg["agent"]["timeout_sec"] = 99999.0
    bad_cfg["environment"]["cpus"] = 1.5
    bad_cfg["environment"]["memory_mb"] = True
    bad_cfg["environment"]["storage_mb"] = 100000
    issues_bad: list[str] = []
    bg._scan_task_toml(bad_cfg, issues_bad)
    assert any("[verifier].timeout_sec" in i for i in issues_bad)
    assert any("[agent].timeout_sec" in i for i in issues_bad)
    assert any("[environment].cpus" in i and "integer" in i for i in issues_bad)
    assert any("[environment].memory_mb" in i and "numeric" in i for i in issues_bad)
    assert any("[environment].storage_mb" in i for i in issues_bad)

    # S1: Harbor deprecated string size keys (`memory = "64G"`, `storage = "100G"`) are bounded too.
    legacy_bad = json.loads(json.dumps(tpl_cfg))
    legacy_bad["environment"].pop("memory_mb", None)
    legacy_bad["environment"].pop("storage_mb", None)
    legacy_bad["environment"]["memory"] = "64G"
    legacy_bad["environment"]["storage"] = "100G"
    issues_legacy_bad: list[str] = []
    bg._scan_task_toml(legacy_bad, issues_legacy_bad)
    assert any("[environment].memory='64G' (65536 MB) out of allowed range" in i for i in issues_legacy_bad)
    assert any("[environment].storage='100G' (102400 MB) out of allowed range" in i for i in issues_legacy_bad)

    legacy_ok = json.loads(json.dumps(tpl_cfg))
    legacy_ok["environment"].pop("memory_mb", None)
    legacy_ok["environment"].pop("storage_mb", None)
    legacy_ok["environment"]["memory"] = "4G"
    legacy_ok["environment"]["storage"] = "10G"
    issues_legacy_ok: list[str] = []
    bg._scan_task_toml(legacy_ok, issues_legacy_ok)
    assert issues_legacy_ok == []

    legacy_conflict = json.loads(json.dumps(tpl_cfg))
    legacy_conflict["environment"]["memory"] = "4G"
    legacy_conflict["environment"]["memory_mb"] = 2048
    legacy_conflict["environment"]["storage"] = "bad-unit"
    issues_legacy_conflict: list[str] = []
    bg._scan_task_toml(legacy_conflict, issues_legacy_conflict)
    assert any("conflicts with memory_mb" in i for i in issues_legacy_conflict)
    assert any("[environment].storage='bad-unit' must be a size string" in i for i in issues_legacy_conflict)
