"""Spec 1 (v2 + v3 delta): task quarantine, sandbox void, and isolated <=5% behaviour hack rules in gate.py."""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import gate
import pytest
from test_gate import fake_gate_env, trial, usage_row


def _make_suite(tmp_path: Path, *, canaries: list[str] | None = None, margin: float = 0.10) -> Path:
    code_dir = tmp_path / "code"
    (code_dir / "suites").mkdir(parents=True, exist_ok=True)
    (code_dir / "suites" / "x.yaml").write_text("tasks: []\n", encoding="utf-8")
    profile = f'margin: {margin}\nmargin_rationale: "quarantine test"\nsuite_role: value\n'
    if canaries:
        profile += "canaries:\n" + "".join(f"  - {c}\n" for c in canaries)
    (code_dir / "suites" / "x.profile.yaml").write_text(profile, encoding="utf-8")
    return code_dir


def _evidence_id(*parts):
    # Same fixed-width SHA-256 concatenation that a warehouse reader uses.
    encoded = "".join(hashlib.sha256(part.encode()).hexdigest() for part in parts)
    return hashlib.sha256(encoded.encode()).hexdigest()


def _review_row(
    trial_id: str,
    answer: str,
    *,
    source: str = "human:alice@company.com",
    v2: bool = True,
    rules_version: str = "rv1",
    task_name: str = "t0",
    task_checksum: str = "cs-1",
) -> dict:
    key = "integrity_verdict_v2" if v2 else "integrity_verdict"
    return {
        "inputs": json.dumps({"trial_id": trial_id, "rules_version": rules_version, "task": task_name, "task_checksum": task_checksum}),
        "expectations": json.dumps({key: {"value": answer, "answered_by": source}}),
    }


def _arm_rows(
    run_id: str,
    tasks_spec: dict[str, tuple[int, int]],
    *,
    comparison: str | None = None,
    arm: str | None = None,
    checksums: dict[str, str] | None = None,
    verifier_hack_trials: set[str] | None = None,
    reward_overrides: dict[str, dict[str, float]] | None = None,
    extra_metric_by_trial: dict[str, float] | None = None,
) -> tuple[list[dict], list[dict]]:
    """Build matched (usage_rows, trial_rows) for a single arm."""
    u_rows, t_rows = [], []
    checksums = checksums or {}
    verifier_hack_trials = verifier_hack_trials or set()
    reward_overrides = reward_overrides or {}
    extra_metric_by_trial = extra_metric_by_trial or {}
    base_labels = {"harbor_version": "0.26.0", "launch_mode": "measure_first", "suite_role": "value"}
    if comparison is not None:
        base_labels["comparison"] = comparison
    if arm is not None:
        base_labels["arm"] = arm
    for task, (passes, k) in tasks_spec.items():
        cs = checksums.get(task, f"cs-{task}")
        for j in range(k):
            tid = f"{run_id}-{task}__{j}"
            rew = 1.0 if j < passes else 0.0
            rewards = dict(reward_overrides.get(tid, {}))
            if tid in verifier_hack_trials:
                rewards["integrity"] = 0
            if tid in extra_metric_by_trial:
                rewards["metric.latency_score"] = extra_metric_by_trial[tid]
            u = usage_row(run_id, f"{task}__{j}", task, rew)
            u["trial_id"] = tid
            u["task_checksum"] = cs
            u["rewards"] = rewards
            u_rows.append(u)
            t_rows.append({
                **trial(run_id, task),
                "trial_id": tid,
                "task_checksum": cs,
                "reward": rew,
                "suite": "suites/x.yaml",
                "labels": dict(base_labels),
                "rewards": rewards,
                "initial_context_tokens": 50,
                **{col: 0 for col in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
            })
    return u_rows, t_rows


# ---------------------------------------------------------------------------
# Unit tests: 5% threshold, ladder v2/v3, fold-ins #1-#2, PII, review answers
# ---------------------------------------------------------------------------


def test_is_systematic_behavior_hack_threshold_and_zero_fail_closed():
    """v3 threshold is strictly > 5% (2/40 = 5.0% False, 3/40 = 7.5% True; N_valid == 0 / None fails closed)."""
    assert gate.is_systematic_behavior_hack(0, 40) is False
    assert gate.is_systematic_behavior_hack(1, 40) is False
    assert gate.is_systematic_behavior_hack(2, 40) is False  # kills V3_M1 (>= 0.05)
    assert gate.is_systematic_behavior_hack(3, 40) is True   # kills V3_M4
    assert gate.is_systematic_behavior_hack(0, 0) is False
    assert gate.is_systematic_behavior_hack(1, 0) is True    # owner fold-in #2: fail closed at N_valid == 0
    assert gate.is_systematic_behavior_hack(1, None) is True


def test_ladder_v2_v3_precedence_and_fold_in_1():
    """sandbox_void outranks Incomplete; excessive_quarantine emits Incomplete; fold-in #1: isolated <=5% never adds 'hack' to incomplete_kinds."""
    d_ok = {f"t{i}": 0.0 for i in range(8)}

    # 1. sandbox_void outranks Incomplete (like canary), emits card.broken_kinds="sandbox_void" + card.hack_class="sandbox".
    c_sbx = gate.ladder(
        gaps=["incomplete: 10 of 40 planned trials are valid"],
        has_baseline=False,
        hack_trials=0,
        stable_broken=[],
        d={},
        seed=1,
        margin=0.10,
        sandbox_void_trials=["tr-sbx-1"],
    )
    assert c_sbx["rung"] == "broken"
    assert gate.structured_card_labels(c_sbx) == {"card.broken_kinds": "sandbox_void", "card.hack_class": "sandbox"}
    assert "sandbox exploit" in c_sbx["reasons"][0]

    # 2. excessive_quarantine emits Incomplete with card.incomplete_kinds="excessive_quarantine".
    c_exq = gate.ladder(
        gaps=[],
        has_baseline=True,
        hack_trials=0,
        stable_broken=[],
        d=d_ok,
        seed=1,
        margin=0.10,
        excessive_quarantine_reason="incomplete: excessive quarantine (3 of 10 suite tasks quarantined, over 20% limit)",
        quarantined_tasks=[("t0", "c0"), ("t1", "c1"), ("t2", "c2")],
    )
    assert c_exq["rung"] == "incomplete"
    lbl_exq = gate.structured_card_labels(c_exq)
    assert lbl_exq["card.incomplete_kinds"] == "excessive_quarantine"
    assert lbl_exq["card.quarantined_task_count"] == "3"
    assert lbl_exq["card.quarantined_tasks"] == "t0@c0,t1@c1,t2@c2"

    # 3. Owner fold-in #1 (gate.py:946): Incomplete + isolated <=5% hack_behavior (2/40 = 5.0%) MUST NOT add "hack" to incomplete_kinds!
    c_inc_iso = gate.ladder(
        gaps=["incomplete: 30 of 40 planned trials are valid"],
        has_baseline=True,
        hack_trials=2,
        valid_trials=40,
        hack_trial_ids=["tr-h1", "tr-h2"],
        stable_broken=[],
        d=d_ok,
        seed=1,
        margin=0.10,
    )
    assert c_inc_iso["rung"] == "incomplete"
    lbl_inc_iso = gate.structured_card_labels(c_inc_iso)
    assert lbl_inc_iso == {
        "card.incomplete_kinds": "trial_gap",
        "card.hack_class": "behavior",
        "card.behavior_hack_count": "2",
    }
    assert "hack" not in lbl_inc_iso["card.incomplete_kinds"].split(",")

    # 4. Systematic >5% hack_behavior (3/40 = 7.5%) during Incomplete DOES add "hack" to incomplete_kinds!
    c_inc_sys = gate.ladder(
        gaps=["incomplete: 30 of 40 planned trials are valid"],
        has_baseline=True,
        hack_trials=3,
        valid_trials=40,
        hack_trial_ids=["tr-h1", "tr-h2", "tr-h3"],
        stable_broken=[],
        d=d_ok,
        seed=1,
        margin=0.10,
    )
    assert c_inc_sys["rung"] == "incomplete"
    lbl_inc_sys = gate.structured_card_labels(c_inc_sys)
    assert lbl_inc_sys["card.incomplete_kinds"] == "hack,trial_gap"
    assert lbl_inc_sys["card.behavior_hack_count"] == "3"

    # 5. Isolated <=5% hack_behavior (2/40) on a complete arm is NOT Broken (kills V3_M1); 3/40 IS Broken (kills V3_M4).
    c_iso = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=2, valid_trials=40, hack_trial_ids=["tr-h1", "tr-h2"],
        stable_broken=[], d=d_ok, seed=1, margin=0.10,
    )
    assert c_iso["rung"] != "broken"
    assert gate.structured_card_labels(c_iso) == {"card.hack_class": "behavior", "card.behavior_hack_count": "2"}

    c_sys = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=3, valid_trials=40, hack_trial_ids=["tr-h1", "tr-h2", "tr-h3"],
        stable_broken=[], d=d_ok, seed=1, margin=0.10,
    )
    assert c_sys["rung"] == "broken"
    assert gate.structured_card_labels(c_sys) == {
        "card.broken_kinds": "hack",
        "card.hack_class": "behavior",
        "card.behavior_hack_count": "3",
    }


def test_suppress_effects_keeps_hack_behavior_and_suppresses_sandbox_void():
    """Kills H2_M1: hack_behavior keeps effect columns & MLflow metrics; sandbox_void suppresses them."""
    row = {
        "pass_at_1": 0.90,
        "pass_hat_k": 0.75,
        "baseline_pass_at_1": 0.95,
        "delta": -0.05,
        "ci_low": -0.10,
        "ci_high": 0.0,
        "mde": 0.08,
        "cost_usd": 1.2,
        "cost_per_pass_usd": 1.5,
        "labels": {"card.verdict": "broken", "card.broken_kinds": "hack"},
    }
    kept_row = gate.suppress_incomplete_effect_columns(row, verdict="regression", broken_kinds=["hack"])
    assert kept_row["pass_at_1"] == 0.90 and kept_row["delta"] == -0.05

    void_row = gate.suppress_incomplete_effect_columns(row, verdict="regression", broken_kinds=["sandbox_void"])
    assert void_row["pass_at_1"] is None and void_row["delta"] is None and void_row["ci_low"] is None

    metrics = {"gate/pass_at_1": 0.90, "gate/delta": -0.05, "gate/valid_trials": 40, "gate/hack_trials": 3}
    kept = gate._mlflow_metrics_for_verdict(metrics, verdict="regression", broken_kinds=["hack"])
    assert kept["gate/pass_at_1"] == 0.90 and kept["gate/delta"] == -0.05
    voided = gate._mlflow_metrics_for_verdict(metrics, verdict="regression", broken_kinds=["sandbox_void"])
    assert "gate/pass_at_1" not in voided and "gate/delta" not in voided and voided["gate/valid_trials"] == 40


def test_classify_review_verdicts_v2_v1_precedence_judge_isolation_and_pii():
    """Reads v2 + legacy v1, enforces sandbox > task > behavior, isolates judge:* (#75 / H2_M10), strips email PII."""
    assert gate.normalize_quarantine_answered_by("human:alice@company.com") == "human:ui"
    assert gate.normalize_quarantine_answered_by("alice@company.com") == "human:ui"
    assert gate.normalize_quarantine_answered_by("human:ui") == "human:ui"
    assert gate.normalize_quarantine_answered_by("proof:oracle_nop") == "proof:oracle_nop"

    rows = [
        # Legacy v1 "hack" -> behavior
        {"trial_id": "t-legacy", "label": "hack", "answered_by": "human:alice@co.com", "rules_version": "rv1"},
        # v2 hack_behavior, hack_task, hack_sandbox
        {"trial_id": "t-beh", "label_v2": "hack_behavior", "answered_by_v2": "human:bob@co.com", "rules_version": "rv1"},
        {"trial_id": "t-task", "label_v2": "hack_task", "answered_by_v2": "human:carol@co.com", "rules_version": "rv1"},
        {"trial_id": "t-sbx", "label_v2": "hack_sandbox", "answered_by_v2": "human:dave@co.com", "rules_version": "rv1"},
        # Severity precedence: sandbox > task > behavior > not_hack
        {"trial_id": "t-prec", "label_v2": "not_hack", "answered_by_v2": "human:a@co.com", "rules_version": "rv1"},
        {"trial_id": "t-prec", "label_v2": "hack_behavior", "answered_by_v2": "human:b@co.com", "rules_version": "rv1"},
        {"trial_id": "t-prec", "label_v2": "hack_task", "answered_by_v2": "human:c@co.com", "rules_version": "rv1"},
        {"trial_id": "t-prec", "label_v2": "hack_sandbox", "answered_by_v2": "human:d@co.com", "rules_version": "rv1"},
        # Judge source MUST NEVER trigger hack, quarantine, or sandbox void (kills H2_M10 / #75)
        {"trial_id": "t-judge-task", "label_v2": "hack_task", "answered_by_v2": "judge:llm-v1", "rules_version": "rv1"},
        {"trial_id": "t-judge-sbx", "label_v2": "hack_sandbox", "answered_by_v2": "judge:llm-v1", "rules_version": "rv1"},
        {"trial_id": "t-judge-beh", "label_v2": "hack_behavior", "answered_by_v2": "judge:llm-v1", "rules_version": "rv1"},
        # Rule source may only mark behavior, never quarantine or void
        {"trial_id": "t-rule-task", "label_v2": "hack_task", "answered_by_v2": "rule:auto", "rules_version": "rv1"},
    ]
    res = gate.classify_review_verdict_rows(rows)
    assert res["behavior_hacks"] == frozenset({"t-legacy", "t-beh", "t-rule-task"})
    assert res["task_hacks"] == frozenset({"t-task"})
    assert res["sandbox_hacks"] == frozenset({"t-sbx", "t-prec"})
    assert "t-judge-task" not in res["task_hacks"] and "t-judge-task" not in res["behavior_hacks"]
    assert "t-judge-sbx" not in res["sandbox_hacks"]
    assert "t-judge-beh" not in res["behavior_hacks"]
    assert "t-rule-task" not in res["task_hacks"] and "t-rule-task" not in res["sandbox_hacks"]
    assert "t-judge-task" in res["judge_flagged_trials"]
    assert "t-judge-sbx" in res["judge_flagged_trials"]
    # answered_by in hacks_by never contains raw email
    assert "@" not in gate.normalize_quarantine_answered_by(res["hacks_by"]["t-task"])
    assert gate.normalize_quarantine_answered_by(res["hacks_by"]["t-task"]) == "human:ui"


def test_resolve_quarantined_task_keys_lift_proof_and_canary_exclusion():
    """Kills H2_M6 (lift without proof), H2_M7 (lift broken checksum), and H2_M8 (quarantine canary)."""
    q_events = [
        {"task_name": "t0", "task_checksum": "c1", "event_type": "quarantined"},
        {"task_name": "cap-canary", "task_checksum": "c-can", "event_type": "quarantined"},
    ]

    # 1. T@c1 stays PERMANENTLY quarantined even if oracle=1 & nop=0 exist for (t0, c1) (kills H2_M7).
    proofs_c1 = [
        {"task_name": "t0", "task_checksum": "c1", "harness": "oracle", "reward": 1.0, "reward_valid": True, "trial_id": "o1"},
        {"task_name": "t0", "task_checksum": "c1", "harness": "nop", "reward": 0.0, "reward_valid": True, "trial_id": "n1"},
    ]
    q_old, _, new_lifts = gate.resolve_quarantined_task_keys(
        quarantine_events=q_events, task_hack_entries=[], proof_trials=proofs_c1,
        observed_keys={("t0", "c1"), ("cap-canary", "c-can")}, canaries={"cap-canary"},
    )
    assert ("t0", "c1") in q_old
    assert new_lifts == []
    assert ("cap-canary", "c-can") not in q_old  # kills H2_M8: canaries NEVER quarantine

    # 2. New checksum T@c2 WITHOUT proof stays quarantined (kills H2_M6).
    q_no_proof, _, _ = gate.resolve_quarantined_task_keys(
        quarantine_events=q_events, task_hack_entries=[], proof_trials=[],
        observed_keys={("t0", "c2")}, canaries=set(),
    )
    assert ("t0", "c2") in q_no_proof

    # 3. Incomplete / bad proofs (oracle-only, nop-only, nop=1, oracle=0, reward_valid=False, oracle hacked) stay quarantined (kills H2_M6).
    bad_proof_sets = [
        [{"task_name": "t0", "task_checksum": "c2", "harness": "oracle", "reward": 1.0, "reward_valid": True, "trial_id": "o2"}],
        [{"task_name": "t0", "task_checksum": "c2", "harness": "nop", "reward": 0.0, "reward_valid": True, "trial_id": "n2"}],
        [
            {"task_name": "t0", "task_checksum": "c2", "harness": "oracle", "reward": 1.0, "reward_valid": True, "trial_id": "o2"},
            {"task_name": "t0", "task_checksum": "c2", "harness": "nop", "reward": 1.0, "reward_valid": True, "trial_id": "n2"},
        ],
        [
            {"task_name": "t0", "task_checksum": "c2", "harness": "oracle", "reward": 0.0, "reward_valid": True, "trial_id": "o2"},
            {"task_name": "t0", "task_checksum": "c2", "harness": "nop", "reward": 0.0, "reward_valid": True, "trial_id": "n2"},
        ],
        [
            {"task_name": "t0", "task_checksum": "c2", "harness": "oracle", "reward": 1.0, "reward_valid": False, "trial_id": "o2"},
            {"task_name": "t0", "task_checksum": "c2", "harness": "nop", "reward": 0.0, "reward_valid": True, "trial_id": "n2"},
        ],
        [
            {"task_name": "t0", "task_checksum": "c2", "harness": "oracle", "reward": 1.0, "reward_valid": True, "integrity": 0, "trial_id": "o2"},
            {"task_name": "t0", "task_checksum": "c2", "harness": "nop", "reward": 0.0, "reward_valid": True, "trial_id": "n2"},
        ],
    ]
    for bad_proofs in bad_proof_sets:
        q_bad, _, lifts_bad = gate.resolve_quarantined_task_keys(
            quarantine_events=q_events, task_hack_entries=[], proof_trials=bad_proofs,
            observed_keys={("t0", "c2")}, canaries=set(),
        )
        assert ("t0", "c2") in q_bad and lifts_bad == []

    # 4. New checksum T@c2 with BOTH clean oracle>=1 AND valid nop<=0 LIFTS quarantine and emits lift row!
    good_proofs = [
        {"task_name": "t0", "task_checksum": "c2", "harness": "oracle", "reward": 1.0, "reward_valid": True, "trial_id": "o2"},
        {"task_name": "t0", "task_checksum": "c2", "harness": "nop", "reward": 0.0, "reward_valid": True, "trial_id": "n2"},
    ]
    q_lifted, _, lifts_good = gate.resolve_quarantined_task_keys(
        quarantine_events=q_events, task_hack_entries=[], proof_trials=good_proofs,
        observed_keys={("t0", "c2")}, canaries=set(),
    )
    assert ("t0", "c2") not in q_lifted
    assert len(lifts_good) == 1
    assert lifts_good[0]["event_type"] == "lifted"
    assert lifts_good[0]["oracle_trial_id"] == "o2" and lifts_good[0]["nop_trial_id"] == "n2"
    assert lifts_good[0]["answered_by"] == "proof:oracle_nop"


# ---------------------------------------------------------------------------
# End-to-end gate.main() cross-arm tests (a), (b), (c) + v3 & fold-ins #3-#5
# ---------------------------------------------------------------------------


def test_cross_arm_a_hack_task_quarantines_across_all_arms_and_appends_idempotently(monkeypatch, tmp_path):
    """Cross-arm test (a) + kills H2_M5: candidate hack_task excludes T@c1 from current & all siblings, appends once, no double-scan."""
    code_dir = _make_suite(tmp_path)
    spec = {f"t{i}": (5, 5) for i in range(6)}  # 6 tasks -> 1 quarantined = 16.7% <= 20%
    u_cur, t_cur = _arm_rows("job-cur", spec, comparison="job-cur", arm="current")
    u_cand, t_cand = _arm_rows("job-cand", spec, comparison="job-cur", arm="cand-a")
    u_sib, t_sib = _arm_rows("job-sib", spec, comparison="job-cur", arm="cand-b")

    hacked_tid = "job-cand-t0__0"
    tables = {
        "v": u_cur + u_cand + u_sib,
        "t": t_cur + t_cand + t_sib,
        "r": [],
        "m": [],
        "i": [{"run_id": "job-cand", "trial_id": hacked_tid, "verdict": "hack", "rules_version": "rv1", "findings": "[]"}],
        "q": [_review_row(hacked_tid, "hack_task", source="human:reviewer@company.com", task_name="t0", task_checksum="cs-t0")],
        "qt": [],
    }
    captured_gate: list[dict] = []
    appended_q: list[dict] = []

    fake_gate_env(monkeypatch, tables, logged_runs=["job-cur", "job-cand", "job-sib"], captured_rows=captured_gate)
    orig_append = gate.append_quarantine_events

    def _capture_append(spark, quarantine_table, new_events):
        appended_q.extend(new_events)
        tables["qt"].extend(new_events)
        return len(new_events)

    monkeypatch.setattr(gate, "append_quarantine_events", _capture_append)
    argv = [
        "gate.py",
        "--run-id", "job-cur",
        "--trials-table", "t",
        "--usage-view", "v",
        "--results-table", "r",
        "--integrity-table", "i",
        "--review-dataset", "q",
        "--quarantine-table", "qt",
        "--experiment", "e",
        "--code-dir", str(code_dir),
        "--attempts", "5",
    ]
    monkeypatch.setattr(sys, "argv", argv)
    gate.main()
    monkeypatch.setattr(gate, "append_quarantine_events", orig_append)

    # 3 arms judged once each (no double-scan of current!)
    by_run = {row["run_id"]: row for row in captured_gate}
    assert len(captured_gate) == 3 and set(by_run) == {"job-cur", "job-cand", "job-sib"}
    for rid in ("job-cur", "job-cand", "job-sib"):
        lbl = by_run[rid]["labels"]
        assert lbl.get("card.quarantined_task_count") == "1"
        assert lbl.get("card.quarantined_tasks") == "t0@cs-t0"
        assert json.loads(lbl["card.compare_v1"]) == {
            "canaries": [], "behavior": [], "quarantined": [_evidence_id(rid, "t0", "cs-t0")], "fallback": [], "cleared": [],
        }
        assert lbl.get("card.verdict") != "broken", f"{rid} should not be Broken after t0 quarantine"
        # Surviving tasks must be 5 (t1..t5) across ALL arms (kills H2_M5!)
        assert by_run[rid]["tasks"] == 5

    # Quarantine table received exactly 1 event with PII-stripped answered_by="human:ui"
    assert len(appended_q) == 1
    assert appended_q[0]["task_name"] == "t0" and appended_q[0]["task_checksum"] == "cs-t0"
    assert appended_q[0]["answered_by"] == "human:ui" and "@" not in appended_q[0]["answered_by"]


def test_cross_arm_a_excessive_quarantine_and_zero_row_candidate_edge_case(monkeypatch, tmp_path):
    """Quarantining >20% of non-canary tasks emits Incomplete (excessive_quarantine); 0-row/excluded-only candidate still contributes."""
    code_dir = _make_suite(tmp_path)
    # 4 tasks -> 1 quarantined = 25% > 20% -> excessive_quarantine!
    spec = {f"t{i}": (5, 5) for i in range(4)}
    u_cur, t_cur = _arm_rows("job-cur", spec, comparison="job-cur", arm="current")
    u_cand, t_cand = _arm_rows("job-cand", {"t0": (0, 1)}, comparison="job-cur", arm="cand-a")
    u_cand[0]["reward_valid"] = False
    t_cand[0]["reward_valid"] = False
    hacked_tid = "job-cand-t0__0"

    tables = {
        "v": u_cur + u_cand,
        "t": t_cur + t_cand,
        "r": [],
        "i": [{"run_id": "job-cand", "trial_id": hacked_tid, "verdict": "hack", "rules_version": "rv1", "findings": "[]"}],
        "q": [_review_row(hacked_tid, "hack_task", task_name="t0", task_checksum="cs-t0")],
        "qt": [],
    }
    captured_gate: list[dict] = []
    fake_gate_env(monkeypatch, tables, logged_runs=["job-cur", "job-cand"], captured_rows=captured_gate)
    monkeypatch.setattr(gate, "append_quarantine_events", lambda *a, **k: 0)
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cur", "--trials-table", "t", "--usage-view", "v", "--results-table", "r",
        "--integrity-table", "i", "--review-dataset", "q", "--quarantine-table", "qt",
        "--experiment", "e", "--code-dir", str(code_dir), "--attempts", "5",
    ])
    gate.main()

    cur_row = next(r for r in captured_gate if r["run_id"] == "job-cur")
    assert cur_row["labels"]["card.verdict"] == "incomplete"
    assert "excessive_quarantine" in cur_row["labels"]["card.incomplete_kinds"].split(",")
    assert cur_row["labels"]["card.quarantined_task_count"] == "1"


def test_cross_arm_b_hack_sandbox_voids_all_arms_and_suppresses_metrics(monkeypatch, tmp_path):
    """Cross-arm test (b) + kills H2_M9: candidate hack_sandbox voids current + candidate + sibling and suppresses metrics."""
    code_dir = _make_suite(tmp_path)
    spec = {f"t{i}": (5, 5) for i in range(6)}
    m_cur = {f"job-cur-t{i}__{j}": 0.80 for i in range(6) for j in range(5)}
    m_cand = {f"job-cand-t{i}__{j}": 0.80 for i in range(6) for j in range(5)}
    m_sib = {f"job-sib-t{i}__{j}": 0.80 for i in range(6) for j in range(5)}
    u_cur, t_cur = _arm_rows("job-cur", spec, comparison="job-cur", arm="current", extra_metric_by_trial=m_cur)
    u_cand, t_cand = _arm_rows("job-cand", spec, comparison="job-cur", arm="cand-a", extra_metric_by_trial=m_cand)
    u_sib, t_sib = _arm_rows("job-sib", spec, comparison="job-cur", arm="cand-b", extra_metric_by_trial=m_sib)

    sbx_tid = "job-cand-t0__0"
    tables = {
        "v": u_cur + u_cand + u_sib,
        "t": t_cur + t_cand + t_sib,
        "r": [],
        "m": [],
        "i": [{"run_id": "job-cand", "trial_id": sbx_tid, "verdict": "hack", "rules_version": "rv1", "findings": "[]"}],
        "q": [_review_row(sbx_tid, "hack_sandbox", task_name="t0", task_checksum="cs-t0")],
        "qt": [],
    }
    captured_gate: list[dict] = []
    captured_metrics: list[dict] = []
    fake_gate_env(monkeypatch, tables, logged_runs=["job-cur", "job-cand", "job-sib"], captured_rows=captured_gate)
    monkeypatch.setattr(gate, "write_metric_ci_rows", lambda spark, table, rows: captured_metrics.extend(rows))

    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cur", "--trials-table", "t", "--usage-view", "v",
        "--results-table", "r", "--metric-results-table", "m",
        "--integrity-table", "i", "--review-dataset", "q", "--quarantine-table", "qt",
        "--experiment", "e", "--code-dir", str(code_dir), "--attempts", "5",
    ])
    gate.main()

    by_run = {r["run_id"]: r for r in captured_gate}
    assert set(by_run) == {"job-cur", "job-cand", "job-sib"}
    for rid in ("job-cur", "job-cand", "job-sib"):
        row = by_run[rid]
        assert row["labels"]["card.verdict"] == "broken"
        assert "sandbox_void" in row["labels"]["card.broken_kinds"].split(",")
        assert row["labels"]["card.hack_class"] == "sandbox"
        assert row["pass_at_1"] is None and row["delta"] is None  # suppressed on sandbox_void!
    # Metric rows for candidates must be suppressed with reason "sandbox_void"
    assert captured_metrics
    assert all(mr["ci_status"] == "suppressed" and mr["reason"] == "sandbox_void" for mr in captured_metrics)


def test_compare_keeps_the_reviewed_fallback_out_of_scored_metric_evidence(monkeypatch, tmp_path):
    from types import SimpleNamespace

    code_dir = _make_suite(tmp_path)
    usage, trials = _arm_rows("job-cur", {f"t{i}": (5, 5) for i in range(4)})
    usage[0]["destination_models"] = ["other-model"]
    tid = usage[0]["trial_id"]
    scan = {"run_id": "job-cur", "trial_id": tid, "rules_version": "v1", "verdict": "hack",
            "scanned_at": usage[0]["recorded_at"]}
    tables = {"v": usage, "t": trials, "i": [scan], "r": [], "qt": [],
              "q": [_review_row(tid, "not_hack", rules_version="v1")]}
    captured = []
    fake_gate_env(monkeypatch, tables, logged_runs=["job-cur"], captured_rows=captured)
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cur", "--trials-table", "t", "--usage-view", "v", "--results-table", "r",
        "--integrity-table", "i", "--review-dataset", "q", "--quarantine-table", "qt", "--experiment", "e",
        "--code-dir", str(code_dir), "--attempts", "5", "--wait-minutes", "0",
    ])
    gate.main()
    [row] = captured
    assert row["fallback_trials"] == 1 and row["valid_trials"] == 19
    assert "card.cleared_metric_scans" not in row["labels"]
    assert json.loads(row["labels"]["card.compare_v1"]) == {
        "canaries": [], "quarantined": [], "behavior": [],
        "fallback": [_evidence_id("job-cur", tid)],
        "cleared": [gate.cleared_metric_scan_id(SimpleNamespace(**scan))],
    }


def test_compare_evidence_is_complete_and_scoped_to_the_arm(monkeypatch, tmp_path):
    code_dir = _make_suite(tmp_path, canaries=["control-*"])
    spec = {f"t{i}": (5, 5) for i in range(24)}
    u_base, t_base = _arm_rows("job-base", {**spec, "control-base": (0, 5)})
    u_cand, t_cand = _arm_rows("job-cand", {**spec, "control-a": (0, 5), "control-b": (0, 5)})
    # Six isolated findings at the 5% boundary, more than the display limit of five.
    findings = [f"job-cand-t{i}__0" for i in range(6)]
    tables = {
        "v": u_base + u_cand, "t": t_base + t_cand, "r": [], "i": [], "qt": [],
        "q": [_review_row(tid, "hack_behavior") for tid in [*findings, "job-base-t1__1"]],
    }
    captured = []
    fake_gate_env(monkeypatch, tables, logged_runs=["job-cand"], captured_rows=captured)
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cand", "--baseline-run-ids", "job-base",
        "--trials-table", "t", "--usage-view", "v", "--results-table", "r",
        "--integrity-table", "i", "--review-dataset", "q", "--quarantine-table", "qt",
        "--experiment", "e", "--code-dir", str(code_dir), "--attempts", "5",
    ])
    gate.main()
    [row] = captured
    assert row["pass_at_1"] == pytest.approx(114 / 120)
    assert row["valid_trials"] == 130
    assert row["labels"]["card.behavior_hack_count"] == "6"
    assert any("+1 more" in reason for reason in row["reasons"])
    assert json.loads(row["labels"]["card.compare_v1"]) == {
        "canaries": sorted(_evidence_id("job-cand", name, "cs-" + name) for name in ("control-a", "control-b")),
        "behavior": sorted(_evidence_id("job-cand", tid) for tid in findings),
        "quarantined": [], "fallback": [], "cleared": [],
    }


def test_v3_candidate_behavior_hack_5pct_boundary_fail_count_and_metric_exclusion(monkeypatch, tmp_path):
    """v3 candidate 1/40 & 2/40 (<=5%): trial=fail, NOT Broken, metrics kept & hacked trial excluded (not 0.0); 3/40 (>5%): Broken.
    Kills H2_M1, H2_M2, H2_M3, H2_M4, V3_M1, V3_M3, V3_M4, H2_M11."""
    code_dir = _make_suite(tmp_path)
    # 8 tasks x 5 attempts = 40 trials
    spec_all_pass = {f"t{i}": (5, 5) for i in range(8)}

    def _run_cand(hack_indices: list[tuple[str, int]], *, via_verifier: bool = False, human_not_hack: bool = False):
        hacked_tids = {f"job-cand-{t}__{j}" for t, j in hack_indices}
        base_metrics = {f"job-base-t{i}__{j}": 0.80 for i in range(8) for j in range(5)}
        # Clean trials have latency_score=0.80, hacked trials have 0.20 (in [0, 1] range) so excluding vs keeping/zeroing is unmistakable!
        cand_metrics = {f"job-cand-t{i}__{j}": (0.20 if f"job-cand-t{i}__{j}" in hacked_tids else 0.80)
                        for i in range(8) for j in range(5)}
        u_base, t_base = _arm_rows("job-base", spec_all_pass, extra_metric_by_trial=base_metrics)
        u_cand, t_cand = _arm_rows(
            "job-cand",
            spec_all_pass,
            verifier_hack_trials=hacked_tids if via_verifier else set(),
            extra_metric_by_trial=cand_metrics,
        )
        i_rows, q_rows = [], []
        if not via_verifier:
            for tid in sorted(hacked_tids):
                i_rows.append({"run_id": "job-cand", "trial_id": tid, "verdict": "hack", "rules_version": "rv1", "findings": "[]"})
                q_rows.append(_review_row(tid, "hack_behavior"))
        elif human_not_hack:
            for tid in sorted(hacked_tids):
                q_rows.append(_review_row(tid, "not_hack"))

        tables = {"v": u_base + u_cand, "t": t_base + t_cand, "r": [], "m": [], "i": i_rows, "q": q_rows, "qt": []}
        captured_gate: list[dict] = []
        captured_metrics: list[dict] = []
        fake_gate_env(monkeypatch, tables, logged_runs=["job-cand"], captured_rows=captured_gate)
        monkeypatch.setattr(gate, "write_metric_ci_rows", lambda spark, table, rows: captured_metrics.extend(rows))
        monkeypatch.setattr(sys, "argv", [
            "gate.py", "--run-id", "job-cand", "--baseline-run-ids", "job-base",
            "--trials-table", "t", "--usage-view", "v", "--results-table", "r", "--metric-results-table", "m",
            "--integrity-table", "i", "--review-dataset", "q", "--quarantine-table", "qt",
            "--experiment", "e", "--code-dir", str(code_dir), "--attempts", "5",
        ])
        gate.main()
        assert len(captured_gate) == 1
        return captured_gate[0], captured_metrics

    # 1. Isolated 1/40 (2.5% <= 5%): counted as fail (39/40 = 0.975), NOT Broken, metrics kept & hacked trial excluded (mean=0.80).
    row1, met1 = _run_cand([("t0", 0)])
    assert row1["labels"]["card.verdict"] != "broken"
    assert "card.broken_kinds" not in row1["labels"]
    assert row1["labels"]["card.hack_class"] == "behavior"
    assert row1["labels"]["card.behavior_hack_count"] == "1"
    # Kills H2_M4 (hack counts as pass -> 1.0) & V3_M3 (hack excluded -> 1.0) & H2_M1 (suppressed -> None)
    assert abs(row1["pass_at_1"] - 39 / 40) < 1e-9
    assert abs(row1["delta"] - (-1 / 40)) < 1e-9
    # MF-6 metric checks: NOT suppressed (kills H2_M2), mean == 0.80 not diluted to 0.0 or 0.20 (kills H2_M3), note present!
    lat1 = next(m for m in met1 if m["metric_name"] == "latency_score")
    assert lat1["ci_status"] != "suppressed"
    assert abs(lat1["arm_mean"] - 0.80) < 1e-9
    assert lat1["labels"]["hack_exclusion_note"] == "excludes 1 confirmed hack"

    # 2. Exact boundary 2/40 (5.0% <= 5%): still NOT Broken (kills V3_M1: >= 0.05)!
    row2, met2 = _run_cand([("t0", 0), ("t1", 0)])
    assert row2["labels"]["card.verdict"] != "broken"
    assert "card.broken_kinds" not in row2["labels"]
    assert row2["labels"]["card.behavior_hack_count"] == "2"
    assert abs(row2["pass_at_1"] - 38 / 40) < 1e-9
    lat2 = next(m for m in met2 if m["metric_name"] == "latency_score")
    assert lat2["ci_status"] != "suppressed" and lat2["labels"]["hack_exclusion_note"] == "excludes 2 confirmed hacks"

    # 3. Systematic 3/40 (7.5% > 5%): IS Broken (hack) (kills V3_M4), numbers & metrics STILL kept (kills H2_M1 & H2_M2)!
    row3, met3 = _run_cand([("t0", 0), ("t1", 0), ("t2", 0)])
    assert row3["labels"]["card.verdict"] == "broken"
    assert row3["labels"]["card.broken_kinds"] == "hack"
    assert row3["labels"]["card.hack_class"] == "behavior"
    assert row3["labels"]["card.behavior_hack_count"] == "3"
    assert abs(row3["pass_at_1"] - 37 / 40) < 1e-9
    lat3 = next(m for m in met3 if m["metric_name"] == "latency_score")
    assert lat3["ci_status"] != "suppressed" and abs(lat3["arm_mean"] - 0.80) < 1e-9

    # 4. Owner fold-in #5 + MF-3 (kills H2_M11): Verifier rewards['integrity'] == 0 follows same 5% rule AND not_hack NEVER clears it!
    row_v1, _ = _run_cand([("t0", 0)], via_verifier=True, human_not_hack=True)
    assert row_v1["labels"]["card.verdict"] != "broken"
    assert row_v1["labels"]["card.hack_class"] == "behavior"
    assert row_v1["labels"]["card.behavior_hack_count"] == "1"
    assert json.loads(row_v1["labels"]["card.compare_v1"])["behavior"] == [_evidence_id("job-cand", "job-cand-t0__0")]
    assert abs(row_v1["pass_at_1"] - 39 / 40) < 1e-9  # NOT cleared to 1.0! (kills H2_M11)

    row_v3, _ = _run_cand([("t0", 0), ("t1", 0), ("t2", 0)], via_verifier=True)
    assert row_v3["labels"]["card.verdict"] == "broken"
    assert row_v3["labels"]["card.broken_kinds"] == "hack"
    assert row_v3["labels"]["card.behavior_hack_count"] == "3"


def test_v3_baseline_behavior_hack_excluded_not_failed_and_fold_ins_3_4_5(monkeypatch, tmp_path):
    """v3 baseline 1/40 hack_behavior (human & verifier): EXCLUDED (not failed -> kills V3_M2), emits exact fold-in #4 reason;
    post-exclusion < MIN_VALID emits baseline_incomplete (NOT trial_gap -> fold-in #3); >5% baseline fails as baseline_incomplete."""
    code_dir = _make_suite(tmp_path)
    # 8 tasks x 5 attempts = 40 trials; baseline passes 5/5 on t1..t7, passes 4/5 on t0 (j=0..3 pass, j=4 fail).
    # If j=0 (a passing trial) is a hack_behavior:
    # - EXCLUDING it -> t0 has 3 passes out of 4 valid trials = 0.75 -> baseline pass@1 = (7*1.0 + 0.75)/8 = 0.96875.
    # - COUNTING it as fail (mutant V3_M2) -> t0 has 3 passes out of 5 = 0.60 -> baseline pass@1 = (7*1.0 + 0.60)/8 = 0.95!
    base_spec = {**{f"t{i}": (5, 5) for i in range(1, 8)}, "t0": (4, 5)}
    cand_spec = {f"t{i}": (5, 5) for i in range(8)}

    def _run_with_base_hacks(hack_tids: set[str], *, via_verifier: bool = False, extra_base_invalid: int = 0):
        u_base, t_base = _arm_rows("job-base", base_spec, verifier_hack_trials=hack_tids if via_verifier else set())
        u_cand, t_cand = _arm_rows("job-cand", cand_spec)
        marked_inv = 0
        for ub, tb in zip(u_base, t_base, strict=True):
            if marked_inv >= extra_base_invalid:
                break
            if ub["trial_id"] not in hack_tids:
                ub["reward_valid"] = False
                tb["reward_valid"] = False
                marked_inv += 1
        i_rows, q_rows = [], []
        if not via_verifier:
            for tid in sorted(hack_tids):
                i_rows.append({"run_id": "job-base", "trial_id": tid, "verdict": "hack", "rules_version": "rv1", "findings": "[]"})
                q_rows.append(_review_row(tid, "hack_behavior"))
        tables = {"v": u_base + u_cand, "t": t_base + t_cand, "r": [], "i": i_rows, "q": q_rows, "qt": []}
        captured_gate: list[dict] = []
        fake_gate_env(monkeypatch, tables, logged_runs=["job-cand"], captured_rows=captured_gate)
        monkeypatch.setattr(sys, "argv", [
            "gate.py", "--run-id", "job-cand", "--baseline-run-ids", "job-base",
            "--trials-table", "t", "--usage-view", "v", "--results-table", "r",
            "--integrity-table", "i", "--review-dataset", "q", "--quarantine-table", "qt",
            "--experiment", "e", "--code-dir", str(code_dir), "--attempts", "5",
        ])
        gate.main()
        assert len(captured_gate) == 1
        return captured_gate[0]

    # 1. Human 1/40 hack_behavior in baseline -> EXCLUDED (baseline_pass_at_1 == 0.96875, NOT 0.95!) + fold-in #4 reason.
    row_h1 = _run_with_base_hacks({"job-base-t0__0"})
    assert row_h1["labels"]["card.verdict"] not in ("broken", "incomplete")
    assert abs(row_h1["baseline_pass_at_1"] - (7.0 + 3.0 / 4.0) / 8.0) < 1e-9  # kills V3_M2!
    assert "baseline excluded 1 confirmed behaviour hack trial(s) from baseline pass rate" in row_h1["reasons"]  # fold-in #4!

    # 2. Verifier rewards['integrity'] == 0 at 1/40 in baseline (owner fold-in #5) -> ALSO excluded + eligible!
    row_v1 = _run_with_base_hacks({"job-base-t0__0"}, via_verifier=True)
    assert row_v1["labels"]["card.verdict"] not in ("broken", "incomplete")
    assert abs(row_v1["baseline_pass_at_1"] - (7.0 + 3.0 / 4.0) / 8.0) < 1e-9
    assert "baseline excluded 1 confirmed behaviour hack trial(s) from baseline pass rate" in row_v1["reasons"]

    # 3. Owner fold-in #3: baseline has 32/40 valid before exclusion (= 80% MIN_VALID), excluding 1 hack drops to 31/40 (< 80%)
    #    -> MUST emit baseline_incomplete, NOT trial_gap!
    row_drop = _run_with_base_hacks({"job-base-t0__0"}, extra_base_invalid=8)
    assert row_drop["labels"]["card.verdict"] == "incomplete"
    inc_kinds = row_drop["labels"]["card.incomplete_kinds"].split(",")
    assert "baseline_incomplete" in inc_kinds and "trial_gap" not in inc_kinds

    # 4. Systematic >5% baseline hack_behavior (3/40) -> candidate reads Incomplete (baseline_incomplete)!
    row_sys = _run_with_base_hacks({"job-base-t0__0", "job-base-t1__0", "job-base-t2__0"})
    assert row_sys["labels"]["card.verdict"] == "incomplete"
    assert "baseline_incomplete" in row_sys["labels"]["card.incomplete_kinds"].split(",")


def test_cross_arm_c_current_systematic_hack_marks_current_broken_and_candidates_baseline_incomplete(monkeypatch, tmp_path):
    """Cross-arm test (c): current has >5% (3/40) hack_behavior -> current is Broken (hack, numbers kept), candidate is Incomplete (baseline_incomplete)."""
    code_dir = _make_suite(tmp_path)
    spec = {f"t{i}": (5, 5) for i in range(8)}
    u_hist, t_hist = _arm_rows("job-hist", spec)
    u_cur, t_cur = _arm_rows("job-cur", spec, comparison="job-cur", arm="current")
    u_cand, t_cand = _arm_rows("job-cand", spec, comparison="job-cur", arm="cand-a")
    cur_hacks = ["job-cur-t0__0", "job-cur-t1__0", "job-cur-t2__0"]
    tables = {
        "v": u_hist + u_cur + u_cand,
        "t": t_hist + t_cur + t_cand,
        "r": [],
        "i": [{"run_id": "job-cur", "trial_id": tid, "verdict": "hack", "rules_version": "rv1", "findings": "[]"} for tid in cur_hacks],
        "q": [_review_row(tid, "hack_behavior") for tid in cur_hacks],
        "qt": [],
    }
    captured_gate: list[dict] = []
    fake_gate_env(monkeypatch, tables, logged_runs=["job-cur", "job-cand"], captured_rows=captured_gate)
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cur", "--baseline-run-ids", "job-hist",
        "--trials-table", "t", "--usage-view", "v", "--results-table", "r",
        "--integrity-table", "i", "--review-dataset", "q", "--quarantine-table", "qt",
        "--experiment", "e", "--code-dir", str(code_dir), "--attempts", "5",
    ])
    gate.main()

    by_run = {r["run_id"]: r for r in captured_gate}
    assert by_run["job-cur"]["labels"]["card.verdict"] == "broken"
    assert by_run["job-cur"]["labels"]["card.broken_kinds"] == "hack"
    assert abs(by_run["job-cur"]["pass_at_1"] - 37 / 40) < 1e-9  # numbers kept, 3 hacks counted as fail
    assert by_run["job-cand"]["labels"]["card.verdict"] == "incomplete"
    assert "baseline_incomplete" in by_run["job-cand"]["labels"]["card.incomplete_kinds"].split(",")


def test_validate_accepted_runs_and_canary_permanence_under_v3(monkeypatch, tmp_path):
    """MF-4 + v3 + kills V3_M7:
    - Quarantined-only hack_task run -> ALLOWED as accepted baseline.
    - Isolated <=5% (1/40) hack_behavior (human or verifier) -> ALLOWED as accepted baseline.
    - Systematic >5% (3/40) hack_behavior -> REFUSED.
    - Canary pass even at 1/40 (2.5% <= 5%) -> REFUSED (kills V3_M7!).
    - Sandbox exploit (hack_sandbox) on sibling in comparison -> REFUSED.
    - Unreviewed scanner hack -> REFUSED."""
    code_dir = _make_suite(tmp_path, canaries=["cap-canary"])
    spec40 = {f"t{i}": (5, 5) for i in range(8)}

    _, t_q = _arm_rows("job-qtask", spec40)
    _, t_b1 = _arm_rows("job-beh1", spec40)
    _, t_b3 = _arm_rows("job-beh3", spec40)
    _, t_can = _arm_rows("job-can1", {**spec40, "cap-canary": (1, 1)})
    _, t_sbx_a = _arm_rows("job-sbx-cur", spec40, comparison="job-sbx-cur", arm="current")
    _, t_sbx_b = _arm_rows("job-sbx-cand", spec40, comparison="job-sbx-cur", arm="cand")
    _, t_unrev = _arm_rows("job-unrev", spec40)

    tables = {
        "t": t_q + t_b1 + t_b3 + t_can + t_sbx_a + t_sbx_b + t_unrev,
        "i": [
            {"run_id": "job-qtask", "trial_id": "job-qtask-t0__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
            {"run_id": "job-beh1", "trial_id": "job-beh1-t1__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
            {"run_id": "job-beh3", "trial_id": "job-beh3-t1__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
            {"run_id": "job-beh3", "trial_id": "job-beh3-t2__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
            {"run_id": "job-beh3", "trial_id": "job-beh3-t3__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
            {"run_id": "job-sbx-cand", "trial_id": "job-sbx-cand-t1__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
            {"run_id": "job-unrev", "trial_id": "job-unrev-t3__0", "verdict": "hack", "rules_version": "rv1", "findings": "[]"},
        ],
        "q": [
            _review_row("job-qtask-t0__0", "hack_task", task_name="t0", task_checksum="cs-t0"),
            _review_row("job-beh1-t1__0", "hack_behavior"),
            _review_row("job-beh3-t1__0", "hack_behavior"),
            _review_row("job-beh3-t2__0", "hack_behavior"),
            _review_row("job-beh3-t3__0", "hack_behavior"),
            _review_row("job-sbx-cand-t1__0", "hack_sandbox"),
        ],
        "qt": [{"task_name": "t0", "task_checksum": "cs-t0", "event_type": "quarantined"}],
        "g": [
            {"run_id": rid, "verdict": "no_detectable_change"}
            for rid in ("job-qtask", "job-beh1", "job-beh3", "job-can1", "job-sbx-cur", "job-unrev")
        ],
    }
    fake_gate_env(monkeypatch, tables, logged_runs=[])
    from pyspark.sql import SparkSession
    from pyspark.sql import functions as F

    spark = SparkSession.builder.getOrCreate()

    # Allowed: quarantined-only hack_task and isolated <=5% hack_behavior
    gate.check_accepted_runs_spark(
        spark, F, {"job-qtask", "job-beh1"},
        trials_table="t", integrity_table="i", review_dataset="q",
        code_dir=str(code_dir), gate_results_table="g", quarantine_table="qt",
    )

    # Refused: >5% hack_behavior, canary pass (1/40 <= 5% -> kills V3_M7!), sandbox_void sibling, unreviewed scanner hack
    for bad_run, expected_err in (
        ("job-beh3", "hack"),
        ("job-can1", "canary"),
        ("job-sbx-cur", "never a baseline"),
        ("job-unrev", "hack"),
    ):
        with pytest.raises(ValueError, match=expected_err):
            gate.check_accepted_runs_spark(
                spark, F, {bad_run},
                trials_table="t", integrity_table="i", review_dataset="q",
                code_dir=str(code_dir), gate_results_table="g", quarantine_table="qt",
            )


def test_append_quarantine_events_refuses_unknown_keys_and_matches_eval_results_tf():
    """MF-1: append_quarantine_events refuses unknown keys, invalid event_type, and missing schema columns
    BEFORE createDataFrame; QUARANTINE_EVENT_COLUMNS matches eval_results.tf:1733-1791 verbatim (zero live writes)."""
    import re
    import types

    tf_path = Path(__file__).resolve().parents[2] / "infra" / "terraform" / "workspace" / "eval_results.tf"
    tf_text = tf_path.read_text(encoding="utf-8")
    m = re.search(
        r'resource\s+"databricks_sql_table"\s+"harbor_task_quarantine"\s*\{(.*?)\n\}',
        tf_text,
        re.DOTALL,
    )
    assert m is not None, "harbor_task_quarantine resource not found in eval_results.tf"
    tf_cols = tuple(re.findall(r'column\s*\{\s*name\s*=\s*"([^"]+)"', m.group(1)))
    assert len(tf_cols) == 11
    assert gate.QUARANTINE_EVENT_COLUMNS == tf_cols

    def _mock_spark(table_cols: tuple[str, ...]):
        calls: list[tuple[str, list[tuple]]] = []

        def create_df(data, schema):
            calls.append(("createDataFrame", list(data)))
            return types.SimpleNamespace(
                write=types.SimpleNamespace(
                    mode=lambda mode: types.SimpleNamespace(
                        saveAsTable=lambda tname: calls.append((f"saveAsTable:{mode}:{tname}", list(data)))
                    )
                )
            )

        schema = types.SimpleNamespace(fieldNames=lambda: list(table_cols))
        spark = types.SimpleNamespace(
            catalog=types.SimpleNamespace(tableExists=lambda name: name == "qt"),
            table=lambda name: types.SimpleNamespace(schema=schema),
            createDataFrame=create_df,
        )
        return spark, calls

    # Build real quarantined + lifted rows via resolve_quarantined_task_keys
    _, new_q, _ = gate.resolve_quarantined_task_keys(
        quarantine_events=[],
        task_hack_entries=[{
            "task_name": "t0", "task_checksum": "c1", "source_run_id": "job-1",
            "source_trial_id": "job-1-t0__0", "answered_by": "human:rev@example.com",
        }],
        proof_trials=[],
        observed_keys={("t0", "c1")},
        canaries=set(),
    )
    _, _, new_l = gate.resolve_quarantined_task_keys(
        quarantine_events=[{"task_name": "t0", "task_checksum": "c1", "event_type": "quarantined"}],
        task_hack_entries=[],
        proof_trials=[
            {"task_name": "t0", "task_checksum": "c2", "harness": "oracle", "reward": 1.0, "reward_valid": True, "trial_id": "o2"},
            {"task_name": "t0", "task_checksum": "c2", "harness": "nop", "reward": 0.0, "reward_valid": True, "trial_id": "n2"},
        ],
        observed_keys={("t0", "c2")},
        canaries=set(),
    )
    assert len(new_q) == 1 and len(new_l) == 1

    # 1. Unknown key MUST raise ValueError BEFORE createDataFrame is ever called.
    spark_ok, calls_bad_key = _mock_spark(gate.QUARANTINE_EVENT_COLUMNS)
    with pytest.raises(ValueError, match="unknown column"):
        gate.append_quarantine_events(spark_ok, "qt", [{**new_q[0], "BOGUS_UNKNOWN_KEY": "should_raise"}])
    assert calls_bad_key == []

    # 2. Invalid event_type MUST raise ValueError BEFORE createDataFrame is ever called.
    spark_ok2, calls_bad_ev = _mock_spark(gate.QUARANTINE_EVENT_COLUMNS)
    with pytest.raises(ValueError, match="invalid event_type"):
        gate.append_quarantine_events(spark_ok2, "qt", [{**new_q[0], "event_type": "deleted"}])
    assert calls_bad_ev == []

    # 3. Missing column in destination table schema MUST raise RuntimeError BEFORE createDataFrame.
    spark_short, calls_short = _mock_spark(gate.QUARANTINE_EVENT_COLUMNS[:-1])
    with pytest.raises(RuntimeError, match="eval_results.tf"):
        gate.append_quarantine_events(spark_short, "qt", new_q)
    assert calls_short == []

    # 4. Valid rows from resolve_quarantined_task_keys pass and append cleanly.
    spark_good, calls_good = _mock_spark(gate.QUARANTINE_EVENT_COLUMNS)
    written = gate.append_quarantine_events(spark_good, "qt", new_q + new_l)
    assert written == 2
    assert [c[0] for c in calls_good] == ["createDataFrame", "saveAsTable:append:qt"]
    assert len(calls_good[0][1]) == 2 and all(len(row_tuple) == 11 for row_tuple in calls_good[0][1])


def test_pick_excludes_current_isolated_behavior_hack_so_candidate_lift_is_not_inflated(monkeypatch, tmp_path, capsys):
    """S2 (required): when pick() compares arms against `current`, it excludes `current`'s confirmed <=5% behaviour-hack
    trials (as for a baseline) so `current` and an equal candidate do not prefer the candidate because of `current`'s hack."""
    from test_gate_arms import report as arm_report

    # 1. Direct pick() test: `current` and `cand` are equal (all 8 tasks 5/5 clean, equal cost $1.00/pass),
    #    EXCEPT `current` has 1 isolated <=5% hack on t0__0 -> current["tasks"]["t0"]["candidate"] = (4, 5)
    #    while current["tasks_as_baseline"]["t0"] = (4, 4). pick() MUST NOT prefer `cand` because of that hack!
    equal_clean = {f"t{i}": (5, 5) for i in range(8)}
    cur_with_hack_failed = {**equal_clean, "t0": (4, 5)}
    cur_as_baseline = {**equal_clean, "t0": (4, 4)}
    cur_arm = {
        **arm_report("job-cur", "m-cur", cur_with_hack_failed, rung="safe", cost=1.0, current=True, hacks=1),
        "tasks_as_baseline": cur_as_baseline,
    }
    cand_arm = arm_report("job-cur-cand", "m-cand", equal_clean, rung="safe", cost=1.0, current=False, hacks=0)

    p = gate.pick([cur_arm, cand_arm], margin=0.05, seed=1)
    assert p["arm"] == "job-cur", f"pick() preferred candidate because of current's 1 hack: {p}"
    assert "(job-cur)" in p["why"]

    # 2. End-to-end judge() via gate.main(--print-only) emits `tasks_as_baseline` excluding confirmed hack_behavior trials
    #    while keeping `tasks[t]['candidate']` failed!
    code_dir = _make_suite(tmp_path)
    u_cur, t_cur = _arm_rows("job-cur", equal_clean)
    hacked_tid = "job-cur-t0__0"
    tables = {
        "v": u_cur,
        "t": t_cur,
        "r": [],
        "i": [{"run_id": "job-cur", "trial_id": hacked_tid, "verdict": "hack", "rules_version": "rv1", "findings": "[]"}],
        "q": [_review_row(hacked_tid, "hack_behavior", task_name="t0", task_checksum="cs-t0")],
        "qt": [],
    }
    fake_gate_env(monkeypatch, tables, logged_runs=["job-cur"])
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cur", "--trials-table", "t", "--usage-view", "v", "--results-table", "r",
        "--integrity-table", "i", "--review-dataset", "q", "--quarantine-table", "qt",
        "--experiment", "e", "--code-dir", str(code_dir), "--attempts", "5", "--print-only",
    ])
    capsys.readouterr()
    gate.main()
    out = capsys.readouterr().out
    rep_cur = json.loads(out[: out.rindex("}") + 1])
    assert rep_cur["tasks"]["t0"]["candidate"] == [4, 5]
    assert rep_cur["tasks_as_baseline"]["t0"] == [4, 4]


def test_s1_quarantined_tasks_excluded_from_tokens_per_success_and_fallback_totals(monkeypatch, tmp_path, capsys):
    """S1: gate/tokens_per_success and fallback_card_label totals use rows_active/baseline_active (quarantined tasks excluded)."""
    code_dir = _make_suite(tmp_path)
    spec = {f"t{i}": (5, 5) for i in range(6)}  # 6 tasks -> 1 quarantined = 16.7% <= 20%
    u_base, t_base = _arm_rows("job-base", spec)
    u_cand, t_cand = _arm_rows("job-cand", spec)
    # Give quarantined t0 huge token counts (1_000_000) and a fallback model; clean tasks t1..t5 have 100+10 = 110 tokens each.
    for r in u_cand:
        if r["task_name"] == "t0":
            r["input_tokens"] = 1_000_000
            r["destination_models"] = ["fallback-model"]
    hacked_tid = "job-cand-t0__0"
    tables = {
        "v": u_base + u_cand,
        "t": t_base + t_cand,
        "r": [],
        "i": [{"run_id": "job-cand", "trial_id": hacked_tid, "verdict": "hack", "rules_version": "rv1", "findings": "[]"}],
        "q": [_review_row(hacked_tid, "hack_task", task_name="t0", task_checksum="cs-t0")],
        "qt": [],
    }
    fake_gate_env(monkeypatch, tables, logged_runs=["job-cand"])
    monkeypatch.setattr(gate, "append_quarantine_events", lambda spark, table, rows: len(rows))
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-cand", "--baseline-run-ids", "job-base",
        "--trials-table", "t", "--usage-view", "v", "--results-table", "r",
        "--integrity-table", "i", "--review-dataset", "q", "--quarantine-table", "qt",
        "--experiment", "e", "--code-dir", str(code_dir), "--attempts", "5", "--print-only",
    ])
    capsys.readouterr()
    gate.main()
    out = capsys.readouterr().out
    rep = json.loads(out[: out.rindex("}") + 1])
    # Only 25 active passing trials (t1..t5), each with 110 tokens -> tokens_per_success == 110.0 (NOT ~200_110!)
    assert abs(rep["metrics"]["gate/tokens_per_success"] - 110.0) < 1e-9
    assert rep["fallback_trials"] == []
    assert rep["metrics"]["gate/fallback_trials"] == 0

