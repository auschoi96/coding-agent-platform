"""E8: pinning tests for measurement_group combination rule, no-peeking, error-rate accounting,
3-line card wording contract, and on-change covers_* suite resolution."""

from __future__ import annotations

from pathlib import Path

import pytest
from cap_harbor import measurement_group as mg


def _child(
    role: str,
    rung: str,
    *,
    better: bool = False,
    status: str = "finished",
    integrity_broken: bool = False,
    stable_broken: bool = False,
    delta: float | None = 0.05,
    ci_low: float | None = 0.01,
    ci_high: float | None = 0.09,
    invalid_trial_share: float = 0.0,
    planned_power: float | None = 0.82,
    guard_false_alarm: float | None = 0.011,
    guard_catch_15pt: float | None = 0.85,
    n_tasks: int | None = 64,
    seed: str | None = "seed-1",
    draw_count: int | None = 1,
    margin: float | None = 0.10,
    reason: str | None = None,
    plan_check: str | None = None,
) -> dict:
    return {
        "role": role,
        "rung": rung,
        "better": better,
        "status": status,
        "integrity_broken": integrity_broken,
        "stable_broken": stable_broken,
        "delta": delta,
        "ci_low": ci_low,
        "ci_high": ci_high,
        "invalid_trial_share": invalid_trial_share,
        "planned_power": planned_power,
        "guard_false_alarm": guard_false_alarm,
        "guard_catch_15pt": guard_catch_15pt,
        "n_tasks": n_tasks,
        "seed": seed,
        "draw_count": draw_count,
        "margin": margin,
        "reason": reason,
        "plan_check": plan_check,
    }


def test_e8_combination_rule_approve_block_diagnostic_isolation_and_no_peeking():
    """Approve iff Value passes pre-registered claim AND Guard is neither Worse nor Broken AND zero integrity Broken."""
    # Happy path: Value Better + Guard no_breakage + Diagnostic Moved -> Approve.
    ok = mg.combine_group_verdicts(
        [
            _child("value", "safe", better=True, delta=0.045, ci_low=0.012, ci_high=0.078),
            _child("guard", "no_breakage", delta=0.0, ci_low=-0.02, ci_high=0.02, guard_catch_15pt=0.82),
            _child("diagnostic", "safe", better=True, delta=0.18, ci_low=0.08, ci_high=0.28),
        ],
        pre_registered_claim="better",
        launch_mode="measure_first",
    )
    assert ok["approved"] is True and ok["group_status"] == "approve"
    # Points not %, guard never says "Safe", diagnostic says "Moved" never "improved".
    assert "+4.5 points" in ok["lines"]["decision"]["summary"]
    assert "Better = the 95% interval is above 0, not a size." in ok["lines"]["decision"]["caveats"]
    assert "no breakage detected (catches a 15-point easy-task drop about 82% of the time)" == ok["lines"]["guard"]["summary"]
    assert "safe" not in ok["lines"]["guard"]["summary"].lower()
    assert ok["lines"]["diagnostic"]["summary"].startswith("Moved (+18.0 points")
    assert "improved" not in ok["lines"]["diagnostic"]["summary"].lower()
    assert "its sign can differ from your workload's" in ok["lines"]["diagnostic"]["summary"]
    assert ok["error_rates"]["p_false_approve"] is not None
    assert ok["error_rates"]["p_false_block"] > 0

    # Guard Worse BLOCKS approval (owner decision).
    guard_worse = mg.combine_group_verdicts(
        [
            _child("value", "safe", better=True),
            _child("guard", "worse", delta=-0.12, ci_low=-0.20, ci_high=-0.04, reason="sign-flip p=0.01"),
        ],
        pre_registered_claim="better",
    )
    assert guard_worse["approved"] is False and guard_worse["group_status"] == "blocked"
    assert guard_worse["lines"]["guard"]["blocks"] is True

    # Diagnostic stable-task Broken does NOT block, while diagnostic INTEGRITY Broken DOES block!
    diag_stable = mg.combine_group_verdicts(
        [
            _child("value", "safe", better=True),
            _child("guard", "no_breakage"),
            _child("diagnostic", "broken", stable_broken=True, integrity_broken=False),
        ],
        pre_registered_claim="better",
    )
    assert diag_stable["approved"] is True

    diag_integrity = mg.combine_group_verdicts(
        [
            _child("value", "safe", better=True),
            _child("guard", "no_breakage"),
            _child("diagnostic", "broken", integrity_broken=True),
        ],
        pre_registered_claim="better",
    )
    assert diag_integrity["approved"] is False and diag_integrity["group_status"] == "blocked"

    # Diagnostic Better NEVER approves when no Value suite ran ("No decision").
    no_val = mg.combine_group_verdicts(
        [
            _child("guard", "no_breakage"),
            _child("diagnostic", "safe", better=True),
        ],
        pre_registered_claim="better",
    )
    assert no_val["approved"] is False
    assert no_val["lines"]["decision"]["status"] == "no_decision"

    # Safe claim accepts Safe; Better claim rejects Safe (pre-registered claim cannot be switched post-hoc).
    safe_on_better = mg.combine_group_verdicts(
        [_child("value", "safe", better=False), _child("guard", "no_breakage")],
        pre_registered_claim="better",
    )
    safe_on_safe = mg.combine_group_verdicts(
        [_child("value", "safe", better=False), _child("guard", "no_breakage")],
        pre_registered_claim="safe",
    )
    assert safe_on_better["approved"] is False
    assert safe_on_safe["approved"] is True

    # No peeking: running child suppresses all provisional verdicts.
    running = mg.combine_group_verdicts(
        [_child("value", "safe", better=True, status="finished"), _child("guard", "no_breakage", status="running")],
    )
    assert running["group_status"] == "running" and running["lines"] is None and running["approved"] is False

    # Any Incomplete child makes group Incomplete.
    inc = mg.combine_group_verdicts(
        [_child("value", "safe", better=True), _child("guard", "incomplete")],
    )
    assert inc["group_status"] == "incomplete" and inc["approved"] is False


def test_e8_caveats_cross_time_low_power_redraw_and_invalid_trials():
    """on_change adds cross-time caveat; planned_power < 0.80 adds repeatability caveat; draw_count > 1 & >10% invalid warn."""
    res = mg.combine_group_verdicts(
        [
            _child(
                "value", "safe", better=True, planned_power=0.45, draw_count=2, invalid_trial_share=0.14
            ),
            _child("guard", "no_breakage"),
        ],
        pre_registered_claim="better",
        launch_mode="on_change",
    )
    joined = " | ".join(res["warnings"])
    assert "Cross-time comparison" in joined
    assert "repeats with probability about 45%" in joined
    assert "Sample redrawn (2 draws" in joined
    assert "14.0% invalid trials" in joined


def test_e8_resolve_on_change_suites_matches_covers_skills(tmp_path: Path):
    """resolve_on_change_suites picks value suite by suite_role=value, guard suite, and targeted suite via covers_skills."""
    code = tmp_path / "harbor"
    suites = code / "envs" / "prod" / "suites"
    suites.mkdir(parents=True)
    # Value suite
    (suites / "org-value.yaml").write_text("tasks:\n- path: tasks/custom/t1\n", encoding="utf-8")
    (suites / "org-value.profile.yaml").write_text('suite_role: "value"\nanchors: []\nmargin: 0.10\n', encoding="utf-8")
    # Targeted suite covering skill "release-notes"
    task_dir = code / "tasks" / "custom" / "t-relnotes"
    task_dir.mkdir(parents=True)
    (task_dir / "task.toml").write_text(
        '[task]\nname = "custom/t-relnotes"\n[metadata]\ncovers_skills = ["release-notes"]\n',
        encoding="utf-8",
    )
    (suites / "targeted-relnotes.yaml").write_text("tasks:\n- path: tasks/custom/t-relnotes\n", encoding="utf-8")
    (suites / "targeted-relnotes.profile.yaml").write_text('suite_role: "diagnostic"\nanchors: []\nmargin: 0.10\n', encoding="utf-8")

    plan = mg.resolve_on_change_suites(
        code,
        env="prod",
        changed_paths=["skills/release-notes/v2/release-notes/SKILL.md"],
        default_suite="suites/calibrated.yaml",
        guard_suite="suites/calibrated.yaml",
    )
    assert plan == {
        "value_suite": "envs/prod/suites/org-value.yaml",
        "guard_suite": "suites/calibrated.yaml",
        "targeted_suite": "envs/prod/suites/targeted-relnotes.yaml",
        "measurement_group_roles": "value,guard,diagnostic",
        "pre_registered_claim": "better",
    }

    # Unrelated change leaves targeted_suite empty and narrows measurement_group_roles.
    plan_other = mg.resolve_on_change_suites(
        code,
        env="prod",
        changed_paths=["config/prod/client.json"],
        default_suite="suites/calibrated.yaml",
        guard_suite="suites/calibrated.yaml",
    )
    assert plan_other["targeted_suite"] == ""
    assert plan_other["measurement_group_roles"] == "value,guard"

    with pytest.raises(ValueError, match="pre_registered_claim"):
        mg.combine_group_verdicts([_child("value", "safe")], pre_registered_claim="invalid")


def test_e8_v3_launch_labels_flow_through_gate_jobs_and_on_change():
    """Design-E8 v3 §1a: launch labels flow from jobs.yml/on_change.yml -> harbor_job.py -> gate.launch_card_labels."""
    from types import SimpleNamespace

    import gate
    import yaml
    from conftest import REPO

    # 1. All v3 §1a launch labels propagate to card.* and omit empty/unset fields for hand-written suites.
    rows = [
        SimpleNamespace(
            labels={
                "measurement_group": "act-123",
                "measurement_group_roles": "value,guard",
                "suite_role": "value",
                "launch_mode": "measure_first",
                "pre_registered_claim": "better",
                "sample_seed": "seed-2026",
                "sample_draws": "1",
                "false_approve_rate": "0.018",
                "false_block_rate": "0.052",
                "guard_false_alarm_rate": "0.021",
                "guard_catch_15pt": "0.84",
            }
        )
    ]
    labels = gate.launch_card_labels(rows, {"power": 0.80, "suite_role": "value"})
    assert labels == {
        "card.measurement_group": "act-123",
        "card.measurement_group_roles": "value,guard",
        "card.suite_role": "value",
        "card.launch_mode": "measure_first",
        "card.pre_registered_claim": "better",
        "card.planned_power": "0.8",
        "card.sample_seed": "seed-2026",
        "card.sample_draws": "1",
        "card.false_approve_rate": "0.018",
        "card.false_block_rate": "0.052",
        "card.guard_false_alarm_rate": "0.021",
        "card.guard_catch_15pt": "0.84",
    }
    assert "suite_role" not in labels and "card.cross_time_caveat" not in labels

    # 2. Exact key sets across all three launch paths (design-E8 v3.1):
    #    (a) Nightly schedule (missing launch_mode -> fail-closed card.cross_time_caveat="true", profile suite_role copied to card.suite_role)
    nightly_labels = gate.launch_card_labels([SimpleNamespace(labels={})], {"suite_role": "value"})
    assert nightly_labels == {"card.suite_role": "value", "card.cross_time_caveat": "true"}

    #    (b) on_change sets card.cross_time_caveat="true" + card.suite_role; profile sample_manifest backfills sample_seed/sample_draws.
    on_chg_rows = [SimpleNamespace(labels={"launch_mode": "on_change", "suite_role": "value", "measurement_group_roles": "value,guard"})]
    manifest_labels = gate.launch_card_labels(
        on_chg_rows, {"suite_role": "value", "sample_manifest": {"seed": "s9", "draw_count": 2}}
    )
    assert manifest_labels == {
        "card.measurement_group_roles": "value,guard",
        "card.suite_role": "value",
        "card.launch_mode": "on_change",
        "card.sample_seed": "s9",
        "card.sample_draws": "2",
        "card.cross_time_caveat": "true",
    }

    #    (c) Profile without suite_role (and no launch suite_role) writes NO card.suite_role (excluded from Value by design).
    hand_written = gate.launch_card_labels([SimpleNamespace(labels={"launch_mode": "measure_first"})], {})
    assert hand_written == {"card.launch_mode": "measure_first"}

    #    (d) Missing launch_mode with no profile still fails closed on card.cross_time_caveat="true".
    bare_missing = gate.launch_card_labels([SimpleNamespace(labels={})], {})
    assert bare_missing == {"card.cross_time_caveat": "true"}

    #    (e) Mismatch between launch suite_role and profile suite_role is refused so a value claim cannot be relabelled.
    with pytest.raises(ValueError, match="disagrees with suite profile suite_role"):
        gate.launch_card_labels([SimpleNamespace(labels={"suite_role": "value"})], {"suite_role": "diagnostic"})

    # 3. Param-parity across ALL 3 Harbor Jobs (cap_harbor_regression, cap_harbor_codex, cap_harbor_terminus):
    #    every Harbor Job declares arms + the exact 12 E8 group params (including planned_power) and passes their flags.
    jobs_doc = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    e8_params = {
        "arms": "--arms",
        "measurement_group": "--measurement-group",
        "measurement_group_roles": "--measurement-group-roles",
        "suite_role": "--suite-role",
        "launch_mode": "--launch-mode",
        "pre_registered_claim": "--pre-registered-claim",
        "planned_power": "--planned-power",
        "sample_seed": "--sample-seed",
        "sample_draws": "--sample-draws",
        "false_approve_rate": "--false-approve-rate",
        "false_block_rate": "--false-block-rate",
        "guard_false_alarm_rate": "--guard-false-alarm-rate",
        "guard_catch_15pt": "--guard-catch-15pt",
    }
    for job_key in ("cap_harbor_regression", "cap_harbor_codex", "cap_harbor_terminus"):
        job = jobs_doc["resources"]["jobs"][job_key]
        declared = {p["name"] for p in job["parameters"]}
        assert set(e8_params) <= declared, (job_key, set(e8_params) - declared)
        harbor_task = next(t for t in job["tasks"] if t["task_key"] == "harbor")
        cli_params = harbor_task["python_wheel_task"]["parameters"]
        for pname, flag in e8_params.items():
            assert flag in cli_params, (job_key, flag)
            assert cli_params[cli_params.index(flag) + 1] == f"{{{{job.parameters.{pname}}}}}", (job_key, pname)

    on_change_doc = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "on_change.yml").read_text(encoding="utf-8"))
    tasks = {t["task_key"]: t for t in on_change_doc["resources"]["jobs"]["cap_evals_on_change"]["tasks"]}
    # B8: on_change per-child params & condition guards (including has_guard_suite and pre_registered_claim).
    assert tasks["has_guard_suite"]["condition_task"]["left"] == "{{tasks.wait_for_deploy.values.guard_suite}}"
    assert tasks["claude_code"]["depends_on"] == [{"task_key": "has_guard_suite", "outcome": "true"}]
    expected_child_roles = {"claude_code": "guard", "eval_value": "value", "eval_targeted": "diagnostic"}
    for tk, role in expected_child_roles.items():
        jp = tasks[tk]["run_job_task"]["job_parameters"]
        assert jp["launch_mode"] == "on_change"
        assert jp["suite_role"] == role
        assert jp["measurement_group"] == "{{job.run_id}}"
        assert jp["measurement_group_roles"] == "{{tasks.wait_for_deploy.values.measurement_group_roles}}"
        assert jp["pre_registered_claim"] == "{{tasks.wait_for_deploy.values.pre_registered_claim}}"


def test_e8_v32_card_label_keys_exact_equality_with_gate_source():
    """Design-E8 v3.10 §1c + cost provenance: gate.CARD_LABEL_KEYS equals the exact 48-key list AND every card.* key emitted in gate.py."""
    import re
    from pathlib import Path

    import gate

    expected_v32 = frozenset({
        "card.arm",
        "card.baseline",
        "card.behavior_hack_count",
        "card.better",
        "card.broken",
        "card.broken_kinds",
        "card.cleared_metric_scans",
        "card.comparison",
        "card.cost_basis",
        "card.cost_left_out",
        "card.cost_left_out_reason",
        "card.cost_priced",
        "card.costs_more",
        "card.cross_time_caveat",
        "card.faithfulness",
        "card.fallback",
        "card.false_approve_rate",
        "card.false_block_rate",
        "card.guard_catch_15pt",
        "card.guard_false_alarm_rate",
        "card.hack_class",
        "card.incomplete_kinds",
        "card.informative_tasks",
        "card.known_answer",
        "card.launch_mode",
        "card.margin",
        "card.margin_note",
        "card.mcp_replay",
        "card.measurement_group",
        "card.measurement_group_roles",
        "card.new_tasks",
        "card.plan_check",
        "card.planned_power",
        "card.pre_registered_claim",
        "card.price_list_version",
        "card.process",
        "card.quarantined_task_count",
        "card.quarantined_tasks",
        "card.review_provenance",
        "card.sample_draws",
        "card.sample_seed",
        "card.segment",
        "card.signflip_p",
        "card.study_evidence_reason",
        "card.study_evidence_status",
        "card.study_id",
        "card.study_lock_digest",
        "card.study_pair",
        "card.study_revision",
        "card.study_run_kind",
        "card.study_suite_digest",
        "card.suite_role",
        "card.task_movement",
        "card.tested",
        "card.tie_kind",
        "card.tie_margin_points",
        "card.tie_n",
        "card.tie_n_min",
        "card.tie_score",
        "card.tie_task",
        "card.tool_calls_per_trial",
        "card.total_tokens_per_trial",
        "card.unfiled_change",
        "card.value_card_digest",
        "card.verdict",
        "card.worse",
    })
    assert gate.CARD_LABEL_KEYS == expected_v32
    assert len(gate.CARD_LABEL_KEYS) == 66

    # Verify structured_card_labels emits card.incomplete_kinds on every incomplete cause.
    c_nobase = gate.ladder(gaps=[], has_baseline=False, hack_trials=0, stable_broken=[], d={}, seed=1, margin=0.1)
    assert gate.structured_card_labels(c_nobase) == {"card.incomplete_kinds": "no_baseline"}
    c_gap_hack = gate.ladder(
        gaps=["incomplete: 10 of 30 planned trials are valid"],
        has_baseline=True,
        hack_trials=1,
        stable_broken=[],
        d={"t1": 0.0, "t2": 0.0},
        seed=1,
        margin=0.1,
    )
    assert gate.structured_card_labels(c_gap_hack) == {
        "card.incomplete_kinds": "hack,trial_gap",
        "card.hack_class": "behavior",
        "card.behavior_hack_count": "1",
    }
    c_short = gate.ladder(gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d={"t1": 0.0}, seed=1, margin=0.1)
    assert gate.structured_card_labels(c_short) == {"card.incomplete_kinds": "insufficient_tasks"}
    c_base_inc = gate.ladder(
        gaps=[],
        baseline_gaps=["incomplete: named baseline job-9691564125112 was judged incomplete, and an incomplete run is never a baseline"],
        has_baseline=True,
        hack_trials=0,
        stable_broken=[],
        d={"t1": 0.0, "t2": 0.0},
        seed=1,
        margin=0.1,
    )
    assert c_base_inc["no_baseline"] is False
    assert gate.legacy_verdict(c_base_inc) == "incomplete"
    assert gate.structured_card_labels(c_base_inc) == {"card.incomplete_kinds": "baseline_incomplete"}
    # Kills M3-2: even when d={} (named baseline has no trials / no shared tasks), baseline_gaps MUST keep no_baseline=False
    # so legacy_verdict stays "incomplete" (never "no_baseline") and H8 effect suppression holds.
    c_base_empty = gate.ladder(
        gaps=[],
        baseline_gaps=["incomplete: named baseline job-missing has no trials"],
        has_baseline=True,
        hack_trials=0,
        stable_broken=[],
        d={},
        seed=1,
        margin=0.1,
    )
    assert c_base_empty["no_baseline"] is False
    assert gate.legacy_verdict(c_base_empty) == "incomplete"
    assert gate.structured_card_labels(c_base_empty) == {"card.incomplete_kinds": "baseline_incomplete"}
    c_base_and_gap = gate.ladder(
        gaps=["incomplete: 10 of 30 planned trials are valid (under 80%)"],
        baseline_gaps=["incomplete: named baseline job-9691564125112 was judged incomplete, and an incomplete run is never a baseline"],
        has_baseline=True,
        hack_trials=0,
        stable_broken=[],
        d={"t1": 0.0, "t2": 0.0},
        seed=1,
        margin=0.1,
    )
    assert gate.structured_card_labels(c_base_and_gap) == {"card.incomplete_kinds": "baseline_incomplete,trial_gap"}

    # Parse gate.py directly to verify every emitted literal "card.<x>" and dynamic f"card.{k}" pair equals CARD_LABEL_KEYS.
    src = Path(gate.__file__).read_text(encoding="utf-8")
    # Strip the CARD_LABEL_KEYS constant definition itself before scanning emissions.
    body = re.sub(r"CARD_LABEL_KEYS:.*?^\}\)", "", src, flags=re.M | re.S)
    emitted_literals = set(re.findall(r'"(card\.[a-z0-9_]+)"', body))
    # Extract the dynamic launch_card_labels tuple keys ("measurement_group", ...).
    m = re.search(r"def launch_card_labels.*?pairs = \((.*?)\n    \)", body, flags=re.S)
    assert m is not None
    dynamic_keys = {f"card.{k}" for k in re.findall(r'\("([a-z0-9_]+)",', m.group(1))}
    emitted = emitted_literals | dynamic_keys
    assert emitted == gate.CARD_LABEL_KEYS


def test_e8_targeted_diagnostic_normalizer_and_b6_harbor_job_refusal_before_spend(tmp_path: Path, monkeypatch):
    """B6 + role normalizer: targeted ≡ diagnostic across harbor_job and gate; mismatch refuses BEFORE any spend."""
    import sys
    from types import SimpleNamespace

    import gate
    import harbor_job

    # 1. Normalizer: targeted ≡ diagnostic in both harbor_job and gate.launch_card_labels.
    assert mg.normalize_suite_role("targeted") == "diagnostic"
    assert mg.normalize_suite_role("diagnostic") == "diagnostic"
    assert harbor_job.check_launch_suite_role("diagnostic", {"suite_role": "targeted"}) == "diagnostic"
    assert harbor_job.check_launch_suite_role("targeted", {"suite_role": "diagnostic"}) == "diagnostic"
    lbl = gate.launch_card_labels([SimpleNamespace(labels={"suite_role": "diagnostic", "launch_mode": "on_change"})], {"suite_role": "targeted"})
    assert lbl["card.suite_role"] == "diagnostic"
    with pytest.raises(ValueError, match="disagrees with suite profile suite_role"):
        harbor_job.check_launch_suite_role("diagnostic", {"suite_role": "value"})

    # 2. B6: harbor_job.main() refuses role/profile mismatch BEFORE instantiating WorkspaceClient or spending anything.
    code_dir = tmp_path / "code"
    (code_dir / "suites").mkdir(parents=True)
    (code_dir / "suites" / "org-val.yaml").write_text("tasks: []\n", encoding="utf-8")
    (code_dir / "suites" / "org-val.profile.yaml").write_text("suite_role: value\n", encoding="utf-8")
    dev_dir = tmp_path / "dev-settings"
    dev_dir.mkdir()
    monkeypatch.setattr(
        harbor_job,
        "WorkspaceClient",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("WorkspaceClient must not be called on role mismatch")),
    )
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "harbor_job.py",
            "--code-dir",
            str(code_dir),
            "--suite",
            "suites/org-val.yaml",
            "--suite-role",
            "diagnostic",
            "--agent",
            "claude-code",
            "--developer-settings",
            str(dev_dir),
            "--model",
            "anthropic/cat.cap_gateway.coding_default",
            "--run-id",
            "job-1",
            "--volume",
            str(tmp_path),
            "--trial-client-id",
            "cid",
            "--trial-secret",
            "sec",
        ],
    )
    with pytest.raises(SystemExit) as exc:
        harbor_job.main()
    assert exc.value.code == 2


def test_e8_b7_group_labels_reach_trial_rows_and_gate_card(tmp_path: Path):
    """B7: harbor_job.build_group_labels flows end-to-end into results.trial_rows and gate.launch_card_labels."""
    from types import SimpleNamespace

    import gate
    import harbor_job
    from cap_harbor import results

    args = SimpleNamespace(
        measurement_group="grp-99",
        measurement_group_roles="value,guard,diagnostic",
        suite_role="targeted",  # normalized to diagnostic
        launch_mode="on_change",
        pre_registered_claim="better",
        planned_power="0.82",
        sample_seed="seed-7",
        sample_draws="1",
        false_approve_rate="0.019",
        false_block_rate="0.051",
        guard_false_alarm_rate="0.020",
        guard_catch_15pt="0.83",
    )
    group_labels = harbor_job.build_group_labels(args)
    assert group_labels["suite_role"] == "diagnostic"
    assert group_labels["measurement_group"] == "grp-99"
    assert group_labels["planned_power"] == "0.82"

    # Build a minimal Harbor trial directory (<run>/<job>/<trial>/result.json) so results.trial_rows emits a real trial row carrying labels.
    from test_arms import result as harbor_result
    from test_arms import write as write_trial

    run_dir = tmp_path / "job-99"
    write_trial(run_dir / "job" / "t1__abc", harbor_result("t1__abc", "t1", "chk1", reward=1.0))
    rows = results.trial_rows(run_dir, "job-99", "suites/diag.yaml", "a" * 40, "pol", labels=group_labels)
    assert len(rows) == 1
    row_labels = rows[0]["labels"]
    for k, v in group_labels.items():
        assert row_labels[k] == v

    # And gate.launch_card_labels copies every one of them onto card.<name>.
    card_labels = gate.launch_card_labels([SimpleNamespace(labels=row_labels)], {"suite_role": "targeted"})
    assert card_labels["card.measurement_group"] == "grp-99"
    assert card_labels["card.measurement_group_roles"] == "value,guard,diagnostic"
    assert card_labels["card.suite_role"] == "diagnostic"
    assert card_labels["card.launch_mode"] == "on_change"
    assert card_labels["card.pre_registered_claim"] == "better"
    assert card_labels["card.planned_power"] == "0.82"
    assert card_labels["card.cross_time_caveat"] == "true"


def test_e8_guard_skip_b9_value_as_targeted_refusal_bad_profile_and_wait_for_deploy_errors(tmp_path: Path, monkeypatch):
    """B9 + guard role skip + _role_of fail closed + wait_for_deploy swallows ImportError only."""
    import sys
    import types
    from types import SimpleNamespace

    import wait_for_deploy

    code_dir = tmp_path / "harbor"
    env_suites = code_dir / "envs" / "prod" / "suites"
    env_suites.mkdir(parents=True)
    (code_dir / "suites").mkdir(parents=True)

    # 1. When fallback guard_suite's profile declares suite_role: value, skip guard child & omit 'guard' from roster.
    (code_dir / "suites" / "default-val.yaml").write_text("tasks: []\n", encoding="utf-8")
    (code_dir / "suites" / "default-val.profile.yaml").write_text(
        "suite_role: value\npre_registered_claim: safe\n", encoding="utf-8"
    )
    plan = mg.resolve_on_change_suites(
        code_dir, env="prod", changed_paths=[], default_suite="suites/default-val.yaml", guard_suite="suites/default-val.yaml"
    )
    assert plan["value_suite"] == "suites/default-val.yaml"
    assert plan["guard_suite"] == ""
    assert plan["measurement_group_roles"] == "value"
    assert plan["pre_registered_claim"] == "safe"

    # 2. B9: a value suite can NEVER be picked or paired as targeted_suite (auto-discovery skips value suites; explicit pairing raises).
    task_dir = code_dir / "tasks" / "sk1"
    task_dir.mkdir(parents=True)
    (task_dir / "task.toml").write_text('[metadata]\ncovers_skills = ["my-skill"]\n', encoding="utf-8")
    (env_suites / "other-val.yaml").write_text("tasks:\n  - path: tasks/sk1\n", encoding="utf-8")
    (env_suites / "other-val.profile.yaml").write_text("suite_role: value\n", encoding="utf-8")
    plan_auto = mg.resolve_on_change_suites(
        code_dir,
        env="prod",
        changed_paths=["skills/my-skill/SKILL.md"],
        default_suite="suites/default-val.yaml",
        guard_suite="suites/default-val.yaml",
    )
    assert plan_auto["targeted_suite"] == ""

    with pytest.raises(ValueError, match="one role per group|value suite"):
        mg.resolve_on_change_suites(
            code_dir,
            env="prod",
            changed_paths=[],
            default_suite="suites/default-val.yaml",
            guard_suite="",
            targeted_suite="suites/default-val.yaml",
        )
    with pytest.raises(ValueError, match="value suite"):
        mg.resolve_on_change_suites(
            code_dir,
            env="prod",
            changed_paths=[],
            default_suite="suites/default-val.yaml",
            guard_suite="",
            targeted_suite="envs/prod/suites/other-val.yaml",
        )

    # 3. _role_of fails closed on malformed YAML profile instead of silently returning "".
    (env_suites / "broken.yaml").write_text("tasks: []\n", encoding="utf-8")
    (env_suites / "broken.profile.yaml").write_text("suite_role: [unclosed\n", encoding="utf-8")
    with pytest.raises(ValueError, match="not valid YAML|plain YAML"):
        mg.resolve_on_change_suites(code_dir, env="prod", changed_paths=[], default_suite="suites/default-val.yaml")
    (env_suites / "broken.profile.yaml").unlink()
    (env_suites / "broken.yaml").unlink()

    # 4. wait_for_deploy._emit_suite_plan swallows ONLY ImportError, NOT RuntimeError from dbutils.jobs.taskValues.set.
    fake_pyspark = types.ModuleType("pyspark")
    fake_dbutils_mod = types.ModuleType("pyspark.dbutils")
    fake_sql_mod = types.ModuleType("pyspark.sql")

    class _BoomDBUtils:
        def __init__(self, _spark):
            self.jobs = SimpleNamespace(
                taskValues=SimpleNamespace(set=lambda **kw: (_ for _ in ()).throw(RuntimeError("taskValues failed")))
            )

    fake_dbutils_mod.DBUtils = _BoomDBUtils
    fake_sql_mod.SparkSession = SimpleNamespace(builder=SimpleNamespace(getOrCreate=lambda: object()))
    monkeypatch.setitem(sys.modules, "pyspark", fake_pyspark)
    monkeypatch.setitem(sys.modules, "pyspark.dbutils", fake_dbutils_mod)
    monkeypatch.setitem(sys.modules, "pyspark.sql", fake_sql_mod)
    args = SimpleNamespace(
        code_dir=str(code_dir), env="prod", eval_suite="suites/default-val.yaml", guard_suite="suites/default-val.yaml"
    )
    with pytest.raises(RuntimeError, match="taskValues failed"):
        wait_for_deploy._emit_suite_plan(args, [])


def test_e8_b7_harbor_job_main_recording_path_writes_group_labels_to_trial_rows(tmp_path: Path, monkeypatch):
    """B7 (kills N5): executes harbor_job.main()'s recording path with E8 group CLI params and asserts that
    measurement_group, measurement_group_roles, suite_role, launch_mode, pre_registered_claim, and planned_power
    land verbatim on the persisted trial row. Mutating group_labels = {} in harbor_job.py fails this test."""
    import json
    import shutil
    import sys
    import types
    from types import SimpleNamespace

    import harbor_job
    from cap_harbor import results
    from test_arms import result as harbor_result
    from test_arms import write as write_trial

    code_dir = tmp_path / "code"
    (code_dir / "suites").mkdir(parents=True)
    (code_dir / "suites" / "val.yaml").write_text("tasks: []\n", encoding="utf-8")
    (code_dir / "suites" / "val.profile.yaml").write_text("suite_role: value\n", encoding="utf-8")
    dev_dir = tmp_path / "dev-settings"
    dev_dir.mkdir()
    (dev_dir / "50-cap.json").write_text(json.dumps({"apiKeyHelper": "ug auth-token"}) + "\n", encoding="utf-8")

    run_id = f"job-b7-{tmp_path.name}"
    vol_dir = tmp_path / "vol"
    write_trial(vol_dir / run_id / "j" / "t1__abc", harbor_result("t1__abc", "t1", "chk1", reward=1.0))

    class _FakeWS:
        def __init__(self, *a, **k):
            self.config = SimpleNamespace(
                host="https://fake.example.invalid",
                authenticate=lambda: {"Authorization": "Bearer fake-token"},
            )
            self.secrets_uc = SimpleNamespace(
                get_secret=lambda *a, **k: SimpleNamespace(effective_value="fake-trial-secret")
            )
            self.current_user = SimpleNamespace(me=lambda: SimpleNamespace(user_name="cid"))

    captured: list[dict] = []

    def _fake_append(spark, table, rows, *, fresh=False):
        captured.extend(rows)
        return len(rows)

    fake_pyspark = types.ModuleType("pyspark")
    fake_sql = types.ModuleType("pyspark.sql")
    fake_sql.SparkSession = SimpleNamespace(builder=SimpleNamespace(getOrCreate=lambda: object()))
    monkeypatch.setitem(sys.modules, "pyspark", fake_pyspark)
    monkeypatch.setitem(sys.modules, "pyspark.sql", fake_sql)
    monkeypatch.setattr(harbor_job, "WorkspaceClient", _FakeWS)
    monkeypatch.setattr(harbor_job, "Config", lambda **k: SimpleNamespace(**k))
    monkeypatch.setattr(harbor_job, "run_arm", lambda *a, **k: harbor_job.ArmOutcome(returncode=0, resumed=0))
    monkeypatch.setattr(results, "append", _fake_append)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "harbor_job.py",
            "--code-dir", str(code_dir),
            "--suite", "suites/val.yaml",
            "--agent", "claude-code",
            "--developer-settings", str(dev_dir),
            "--shipped-components", "none",
            "--model", "anthropic/cat.cap_gateway.coding_default",
            "--run-id", run_id,
            "--volume", str(vol_dir),
            "--results-table", "cat.cap_evals.harbor_trials",
            "--kit-commit", "a" * 40,
            "--trial-client-id", "cid",
            "--trial-secret", "sec",
            "--measurement-group", "grp-b7-42",
            "--measurement-group-roles", "value,guard",
            "--suite-role", "value",
            "--launch-mode", "measure_first",
            "--pre-registered-claim", "better",
            "--planned-power", "0.84",
        ],
    )
    try:
        rc = harbor_job.main()
    finally:
        shutil.rmtree(Path("/tmp/harbor-jobs") / run_id, ignore_errors=True)
    assert rc == 0
    assert len(captured) == 1
    labels = captured[0]["labels"]
    assert labels["measurement_group"] == "grp-b7-42"
    assert labels["measurement_group_roles"] == "value,guard"
    assert labels["suite_role"] == "value"
    assert labels["launch_mode"] == "measure_first"
    assert labels["pre_registered_claim"] == "better"
    assert labels["planned_power"] == "0.84"





def test_wp38_group_blocks_value_suite_over_5pct_expired_review_and_expired_integrity():
    """WP3.8-lite: combine_group_verdicts refuses approval when value expired_review_rate > 5%,
    warns at 0 < rate <= 5%, and stays incomplete on expired_integrity_review_count > 0."""
    base_val = {
        "role": "value",
        "status": "finished",
        "rung": "safe",
        "better": True,
        "delta": 0.08,
        "ci_low": 0.02,
        "ci_high": 0.14,
        "n_tasks": 50,
        "seed": "seed-1",
        "draw_count": 1,
        "margin": 0.05,
        "planned_power": 0.85,
    }
    base_grd = {
        "role": "guard",
        "status": "finished",
        "rung": "safe",
        "better": False,
        "guard_catch_15pt": 0.80,
    }

    # 1. 4% expired unreviewed -> approved with explicit caveat & warning
    res_warn = mg.combine_group_verdicts(
        [{**base_val, "expired_review_rate": 0.04}, base_grd],
        pre_registered_claim="better",
        launch_mode="measure_first",
    )
    assert res_warn["approved"] is True
    assert res_warn["group_status"] == "approve"
    assert any("4.0% expired unreviewed" in w for w in res_warn["warnings"])
    assert any("never defaulted to no" in c for c in res_warn["lines"]["decision"]["caveats"])

    # 2. 6% expired unreviewed -> refused (not_approved)
    res_block = mg.combine_group_verdicts(
        [{**base_val, "expired_review_rate": 0.06}, base_grd],
        pre_registered_claim="better",
        launch_mode="measure_first",
    )
    assert res_block["approved"] is False
    assert res_block["group_status"] == "not_approved"
    assert any("6.0% exceeds 5% cap" in r for r in res_block["blocking_reasons"])

    # 3. Expired integrity review -> stays incomplete, never approves
    res_exp_int = mg.combine_group_verdicts(
        [{**base_val, "rung": "incomplete", "better": False, "expired_integrity_review_count": 1}, base_grd],
        pre_registered_claim="better",
        launch_mode="measure_first",
    )
    assert res_exp_int["approved"] is False
    assert res_exp_int["group_status"] == "incomplete"
    assert any("expired unreviewed integrity review" in r for r in res_exp_int["blocking_reasons"])


def test_wp38_rollout_missingness_caps_imbalance_and_manski_bounds():
    """WP3.8-lite §4: rollout arms refuse 'confirmed' when missingness >10%, arm imbalance >5pp, or pending >0,
    and compute exact Manski [lo, hi] sensitivity bounds."""
    # 1. Clean balanced arms (4% vs 6% missing, diff 2pp <= 5pp) -> eligible_for_confirmation + exact Manski bounds
    ok = mg.check_rollout_missingness(
        curr_sampled=100, curr_reviewed=96, curr_done=72,
        cand_sampled=100, cand_reviewed=94, cand_done=80,
        curr_answered_by={"human": 96}, cand_answered_by={"human": 94},
    )
    assert ok["status"] == "eligible_for_confirmation"
    assert ok["can_confirm"] is True
    assert ok["arms"]["current"]["missing_rate"] == 0.04
    assert ok["arms"]["candidate"]["missing_rate"] == 0.06
    assert ok["arms"]["current"]["unreviewed_expired"] == 4
    assert ok["arms"]["candidate"]["unreviewed_expired"] == 6
    # Manski lo: cand_lo (80/100=0.80) - curr_hi ((72+4)/100=0.76) = +0.04
    # Manski hi: cand_hi ((80+6)/100=0.86) - curr_lo (72/100=0.72) = +0.14
    assert ok["manski_bounds"] == [0.04, 0.14]

    # 2. High missingness (>10% in candidate) -> refused
    high = mg.check_rollout_missingness(
        curr_sampled=100, curr_reviewed=92, curr_done=70,
        cand_sampled=100, cand_reviewed=88, cand_done=75,
    )
    assert high["status"] == "inconclusive_missingness"
    assert high["can_confirm"] is False
    assert any("exceeds 10% cap" in r for r in high["reasons"])

    # 3. Unbalanced missingness (both <= 10%, but 2% vs 9% -> 7pp > 5pp) -> refused
    unbal = mg.check_rollout_missingness(
        curr_sampled=100, curr_reviewed=98, curr_done=70,
        cand_sampled=100, cand_reviewed=91, cand_done=75,
    )
    assert unbal["status"] == "inconclusive_missingness"
    assert unbal["can_confirm"] is False
    assert any("unbalanced arm missingness" in r for r in unbal["reasons"])

    # 4. Pending items within 7d window -> pending_review (no peeking)
    pend = mg.check_rollout_missingness(
        curr_sampled=100, curr_reviewed=95, curr_done=70, curr_pending=5,
        cand_sampled=100, cand_reviewed=96, cand_done=75, cand_pending=4,
    )
    assert pend["status"] == "pending_review"
    assert pend["can_confirm"] is False


def test_wp06_plan_check_mismatch_refuses_approval_whatever_the_rung():
    """WP0.6: a value run whose card.plan_check names a mismatch can't approve, even on a clean Better; the reason names the fields."""
    clean = [
        _child("value", "safe", better=True, delta=0.045, ci_low=0.012, ci_high=0.078, plan_check="ok:16/16"),
        _child("guard", "no_breakage", delta=0.0, ci_low=-0.02, ci_high=0.02),
    ]
    assert mg.combine_group_verdicts(clean, pre_registered_claim="better")["approved"] is True
    for label in ("mismatch:claim", "mismatch:margin,attempts"):
        group = mg.combine_group_verdicts(
            [{**clean[0], "plan_check": label}, clean[1]], pre_registered_claim="better"
        )
        assert group["approved"] is False and group["group_status"] == "not_approved"
        assert any("doesn't match its pre-registered plan" in r for r in group["blocking_reasons"])
        assert group["lines"]["decision"]["plan_check"] == label
    # The rung failure is still reported under the mismatch, not replaced by it.
    both = mg.combine_group_verdicts(
        [_child("value", "worse", plan_check="mismatch:measure"), clean[1]], pre_registered_claim="better"
    )
    reasons = " | ".join(both["blocking_reasons"])
    assert "value suite read worse" in reasons and "doesn't match its pre-registered plan (measure)" in reasons


def test_wp06_short_run_warns_and_its_chance_drives_the_repeat_caveat():
    """WP0.6: a short run is reported as judged-of-planned, and its caveat is an upper bound on card.planned_power (the planned chance)."""
    short = mg.combine_group_verdicts(
        [_child("value", "better", better=True, planned_power=0.62, plan_check="short:30/60")], pre_registered_claim="better"
    )
    assert short["approved"] is True
    joined = " | ".join(short["warnings"])
    assert "value suite judged 30 of 60 planned tasks; a Better here repeats with probability at most 62%" in joined
    assert "repeats with probability about 62%" in joined
    assert short["lines"]["decision"]["plan_check"] == "short:30/60"
    ok = mg.combine_group_verdicts(
        [_child("value", "better", better=True, planned_power=0.84, plan_check="ok:16/16")], pre_registered_claim="better"
    )
    assert "repeats with probability" not in " | ".join(ok["warnings"])


def test_wp06_plan_check_mismatch_fields_parse_only_mismatches():
    assert mg.plan_check_mismatch_fields("mismatch:measure,claim") == ("measure", "claim")
    assert mg.plan_check_mismatch_fields("mismatch:record") == ("record",)
    for raw in ("ok", "none", "short:3/60", "", None):
        assert mg.plan_check_mismatch_fields(raw) == (), raw


def test_v37_unplanned_value_run_refuses_approval_and_reads_not_a_planned_measurement():
    """v3.7: a value run with no pre-registered claim (card.plan_check `unplanned`) can't approve, even on a clean Better. The reason
    reads "Not a planned measurement", never a plan mismatch."""
    clean = [
        _child("value", "safe", better=True, delta=0.045, ci_low=0.012, ci_high=0.078, plan_check="ok:16/16"),
        _child("guard", "no_breakage", delta=0.0, ci_low=-0.02, ci_high=0.02),
    ]
    group = mg.combine_group_verdicts([{**clean[0], "plan_check": "unplanned"}, clean[1]], pre_registered_claim="better")
    assert group["approved"] is False and group["group_status"] == "not_approved"
    reasons = " | ".join(group["blocking_reasons"])
    assert "Not a planned measurement" in reasons and "mismatch" not in reasons and "doesn't match" not in reasons
    assert group["lines"]["decision"]["plan_check"] == "unplanned"
    assert mg.plan_check_unplanned("unplanned") is True
    assert mg.plan_check_unplanned("mismatch:claim") is False and mg.plan_check_unplanned(None) is False
    assert mg.plan_check_mismatch_fields("unplanned") == ()
