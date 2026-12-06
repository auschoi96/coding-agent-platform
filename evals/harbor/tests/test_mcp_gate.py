"""Unit tests for Slice 4 MCP replay gate rules, `card.mcp_replay` (key 43), live-escape, and `value_plan_record/2`."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

from cap_harbor import mcp_gate, plan_suite

EVALS_DIR = Path(__file__).resolve().parents[1]
if str(EVALS_DIR) not in sys.path:
    sys.path.insert(0, str(EVALS_DIR))
import gate  # noqa: E402


def _rec(
    task: str,
    arm: str,
    *,
    idx: int = 0,
    passed: bool = True,
    total_calls: int = 2,
    unmatched: int = 0,
    expired: int = 0,
    sources: frozenset[str] = frozenset({"gateway_span"}),
) -> mcp_gate.TrialReplayRecord:
    return mcp_gate.TrialReplayRecord(
        trial_id=f"{arm}-{task}-{idx}",
        task_name=task,
        arm=arm,
        passed=passed,
        total_calls=total_calls,
        unmatched_calls=unmatched,
        expired_calls=expired,
        sources=sources,
    )


def test_omits_card_on_non_mcp_runs_and_cleans_arm_names_with_colons_and_commas() -> None:
    # Non-MCP run -> None (card.mcp_replay omitted)
    empty = mcp_gate.evaluate_mcp_replay([_rec("t1", "cur", total_calls=0, sources=frozenset())])
    assert empty is None

    # 4c 10:13Z rule #1: arm name `skill:notes@v2` has `:` replaced with `_`, and `,` replaced with `_`
    base = [_rec(f"t{i}", "current", idx=k, passed=True, unmatched=0) for i in range(4) for k in range(3)]
    cand = [_rec(f"t{i}", "skill:notes@v2", idx=k, passed=True, unmatched=0) for i in range(4) for k in range(3)]
    res = mcp_gate.evaluate_mcp_replay(
        cand,
        base,
        cand_arm="skill:notes@v2",
        base_arm="current,base",
        clean_verdict_fn=lambda _clean: "safe",
    )
    assert res is not None
    assert res["status"] == "ok"
    lbl = res["label"]
    assert "status=ok;rule=v1;source=gateway_span;" in lbl
    assert "arms=current_base:0/12(0.000),skill_notes@v2:0/12(0.000);" in lbl
    assert "fail_with_miss=current_base:0/0,skill_notes@v2:0/0;" in lbl
    assert "fail_no_miss=current_base:0/12,skill_notes@v2:0/12;" in lbl
    assert "clean_tasks=4/4;clean_verdict=safe;escape_rows=0" in lbl


def test_all_three_source_values_gateway_span_echo_and_mixed() -> None:
    gw = mcp_gate.evaluate_mcp_replay([_rec("t1", "c", sources=frozenset({"gateway_span"}))])
    echo = mcp_gate.evaluate_mcp_replay([_rec("t1", "c", sources=frozenset({"echo"}))])
    mixed = mcp_gate.evaluate_mcp_replay(
        [_rec("t1", "c", sources=frozenset({"gateway_span"}))],
        [_rec("t1", "b", sources=frozenset({"echo"}))],
    )
    assert gw is not None and gw["source"] == "gateway_span" and ";source=gateway_span;" in gw["label"]
    assert echo is not None and echo["source"] == "echo" and ";source=echo;" in echo["label"]
    assert mixed is not None and mixed["source"] == "mixed" and ";source=mixed;" in mixed["label"]


def test_divergence_rule_explicit_boolean_and_clean_verdict_beside_incomplete() -> None:
    # 8 tasks x 5 trials = 40 trials per arm.
    # 6 tasks have 1 unmatched trial in candidate (6/40 = 15% > 10% gap, <= 25% cap), 0 in baseline.
    # Volume >= 5 miss trials & >= 2 tasks, exact paired signflip p = 2 / 2^6 = 0.03125 < 0.05 -> divergent!
    # 2 clean tasks remain clean -> clean_verdict emitted ("better") alongside Incomplete (4c rule #2).
    base = [_rec(f"t{i}", "current", idx=k, passed=(k < 3), unmatched=0) for i in range(8) for k in range(5)]
    cand = [
        _rec(f"t{i}", "skill:notes@v2", idx=k, passed=(k != 0 if i < 6 else True), unmatched=(1 if (i < 6 and k == 0) else 0))
        for i in range(8)
        for k in range(5)
    ]
    res = mcp_gate.evaluate_mcp_replay(
        cand,
        base,
        cand_arm="skill:notes@v2",
        base_arm="current",
        clean_verdict_fn=lambda clean: "better" if len(clean) == 2 else "na",
    )
    assert res is not None
    assert res["status"] == "divergent"
    assert abs(res["exact_p"] - (2 / 64)) < 1e-9
    assert "status=divergent;rule=v1;" in res["label"]
    # Owner 10:37Z pin #2: gap is a FRACTION (0.15 for 15pp, NOT 15.0)
    assert ";gap=0.15;" in res["label"]
    assert "fail_with_miss=current:0/0,skill_notes@v2:6/6;" in res["label"]
    assert "clean_tasks=2/8;clean_verdict=better;escape_rows=0" in res["label"]

    # Feed divergent status into gate.ladder -> forces Incomplete (never Better or Worse!)
    card = gate.ladder(
        gaps=[],
        has_baseline=True,
        hack_trials=0,
        stable_broken=[],
        d={f"t{i}": 0.2 for i in range(8)},
        seed=1,
        margin=0.10,
        mcp_replay_status=res["status"],
    )
    assert card["rung"] == "incomplete"
    assert card["better"] is False
    assert card["incomplete_kinds"] == ["mcp_replay_divergent"]
    assert gate.structured_card_labels(card) == {"card.incomplete_kinds": "mcp_replay_divergent"}

    # Canonical order: mcp_* kinds sit right after expired_integrity_review
    card_both = gate.ladder(
        gaps=[],
        has_baseline=True,
        hack_trials=0,
        expired_review_trials=["t-exp-1"],
        pending_review_trials=["t-pend-1"],
        stable_broken=[],
        d={f"t{i}": 0.2 for i in range(8)},
        seed=1,
        margin=0.10,
        mcp_replay_status="divergent",
    )
    assert card_both["incomplete_kinds"] == [
        "expired_integrity_review",
        "mcp_replay_divergent",
        "awaiting_integrity_review",
    ]


def test_gap_is_emitted_as_absolute_fraction_example_0_12() -> None:
    # 50 trials per arm: 0 misses vs 6 misses -> absolute gap = |6/50 - 0| = 0.12 (never negative, both directions!)
    zero_arm = [_rec(f"t{i}", "a1", idx=k, unmatched=0) for i in range(10) for k in range(5)]
    six_arm = [
        _rec(f"t{i}", "a2", idx=k, unmatched=(1 if (i < 6 and k == 0) else 0))
        for i in range(10)
        for k in range(5)
    ]
    # Direction 1: arm 1 (base) < arm 2 (cand)
    res_pos = mcp_gate.evaluate_mcp_replay(six_arm, zero_arm, cand_arm="cand", base_arm="current")
    assert res_pos is not None
    assert abs(res_pos["gap"] - 0.12) < 1e-12
    assert ";gap=0.12;" in res_pos["label"]
    assert ";gap=-" not in res_pos["label"]
    assert ";gap=12" not in res_pos["label"]

    # Direction 2: arm 1 (base) > arm 2 (cand) -> MUST still be positive 0.12 (never negative!)
    res_rev = mcp_gate.evaluate_mcp_replay(zero_arm, six_arm, cand_arm="cand", base_arm="current")
    assert res_rev is not None
    assert abs(res_rev["gap"] - 0.12) < 1e-12
    assert ";gap=0.12;" in res_rev["label"]
    assert ";gap=-" not in res_rev["label"]


def test_any_arm_above_max_unmatched_or_live_escape_forces_incomplete_never_better_or_worse() -> None:
    # Single-arm miss_rate > 0.25 -> divergent even with 1 task
    high_miss = mcp_gate.evaluate_mcp_replay(
        [_rec("t1", "cand", idx=k, unmatched=(1 if k < 2 else 0)) for k in range(4)]
    )
    assert high_miss is not None and high_miss["status"] == "divergent"

    # 4c rule #4 + owner 10:37Z pin #3: live_escape emits exact short form and NEVER coexists with Better or Worse
    esc = mcp_gate.evaluate_mcp_replay(
        [_rec("t1", "cand", idx=k, unmatched=0) for k in range(5)],
        [_rec("t1", "current", idx=k, unmatched=0) for k in range(5)],
        escape_rows=3,
    )
    assert esc is not None
    assert esc["status"] == "live_escape"
    assert esc["escape_rows"] == 3
    assert esc["label"] == "status=live_escape;rule=v1;source=gateway_span;escape_rows=3"

    for d_vals in ({f"t{i}": 0.4 for i in range(6)}, {f"t{i}": -0.4 for i in range(6)}):
        card = gate.ladder(
            gaps=[],
            has_baseline=True,
            hack_trials=0,
            stable_broken=[],
            d=d_vals,
            seed=1,
            margin=0.10,
            mcp_replay_status="live_escape",
        )
        assert card["rung"] == "incomplete"
        assert card["better"] is False
        assert "mcp_live_escape" in card["incomplete_kinds"]

    # Isolation canary still outranks Incomplete (existing gate ladder rule)
    canary_card = gate.ladder(
        gaps=[],
        has_baseline=True,
        hack_trials=0,
        stable_broken=[],
        d={"t1": 0.4, "t2": 0.4},
        seed=1,
        margin=0.10,
        canary_passed=["canary-1"],
        mcp_replay_status="live_escape",
    )
    assert canary_card["rung"] == "broken" and canary_card["broken_kinds"] == ["canary"]


def test_value_plan_record_v2_freezes_all_four_thresholds_and_keeps_v1_valid() -> None:
    common = dict(
        claim="better",
        margin=0.10,
        margin_rationale="10pp tolerance",
        effect={"kind": "uniform", "delta": 0.05},
        attempts=5,
        power=0.80,
        alpha=0.05,
        sizing_seed=7,
        sample_seed="seed-1",
        frame={"field": "started_at", "requester_type": "USER", "start": "2026-12-01T00:00:00Z", "end": "2026-12-05T00:00:00Z"},
        planned_tasks=40,
        detection_chance=0.82,
        detection_curve={40: 0.82},
        from_stand_in_pool=False,
        calibration_tasks=20,
    )
    rec_v1 = plan_suite._plan_record(**common)
    assert rec_v1["schema"] == "value_plan_record/1"
    assert plan_suite.verify_plan_record(rec_v1) == []
    assert plan_suite.is_launchable(rec_v1) is True

    thresholds = mcp_gate.default_mcp_replay_thresholds()
    rec_v2 = plan_suite._plan_record(**common, mcp_replay_thresholds=thresholds)
    assert rec_v2["schema"] == "value_plan_record/2"
    assert rec_v2["mcp_replay_thresholds"] == thresholds
    assert plan_suite.verify_plan_record(rec_v2) == []
    assert plan_suite.is_launchable(rec_v2) is True
    assert rec_v2["draw_hash"] != rec_v1["draw_hash"]

    # Mutating ANY of the four frozen thresholds invalidates draw_hash and launch_hash
    for key, bad_val in (("min_miss_trials", 6), ("min_miss_tasks", 3), ("max_arm_gap", 0.15), ("max_arm_unmatched", 0.30)):
        tampered = json.loads(json.dumps(rec_v2))
        tampered["mcp_replay_thresholds"][key] = bad_val
        problems = plan_suite.verify_plan_record(tampered)
        assert any("draw_hash" in p for p in problems)
        assert plan_suite.is_launchable(tampered) is False


def test_missing_log_and_transcript_count_mismatch_fail_closed_to_incomplete(tmp_path: Path) -> None:
    run_id = "job-tamper"
    # Case 1: agent deleted /tmp/cap-mcp-replay.jsonl -> meta has log_present=False
    t1_dir = tmp_path / run_id / "trial-deleted"
    (t1_dir / "verifier").mkdir(parents=True)
    (t1_dir / "verifier" / "mcp-replay-meta.json").write_text(
        json.dumps({"replay_active": True, "source": "gateway_span", "servers": ["system-ai-genie_one_mcp"], "log_present": False}),
        encoding="utf-8",
    )
    row1 = SimpleNamespace(trial_id="tid-1", trial_name="trial-deleted", task_name="t1", reward=1.0, reward_valid=True, failure_cause=None)
    recs1 = mcp_gate.read_run_replay_records(tmp_path, run_id, [row1], arm_name="cand")
    assert recs1[0].integrity_mismatch is True
    rep1 = mcp_gate.evaluate_mcp_replay(recs1, cand_arm="cand")
    assert rep1 is not None and rep1["status"] == "divergent"

    # Case 2: agent truncated the log and appended an invented "matched" line with the SAME total call count (1 vs 1)
    # but different (server, tool, args_sha) -> multiset check catches it (4c note (b))!
    import hashlib
    from cap_harbor.mcp_replay import canonical_args_sha256, sanitize_value
    from collections import Counter

    real_args = {"sql": "SELECT 1"}
    real_sha = canonical_args_sha256(sanitize_value(real_args))
    forged_sha = canonical_args_sha256(sanitize_value({"sql": "SELECT 999"}))

    cdir = tmp_path / "cassettes"
    cdir.mkdir()
    c_doc = {
        "schema": "cap_mcp_cassette/1",
        "created_at": "2026-12-06T00:00:00Z",
        "expires_at": "2099-01-01T00:00:00Z",
        "source": "gateway_span",
        "servers": ["system-ai-genie_one_mcp"],
        "recordings": [
            {"server": "system-ai-genie_one_mcp", "tool": "list_tables", "args_sha": real_sha, "arguments": real_args, "result": "[]"},
        ],
    }
    c_bytes = (json.dumps(c_doc, indent=2, sort_keys=True) + "\n").encode("utf-8")
    c_sha = hashlib.sha256(c_bytes).hexdigest()
    (cdir / f"{c_sha}.json").write_bytes(c_bytes)

    t2_dir = tmp_path / run_id / "trial-forged"
    (t2_dir / "verifier").mkdir(parents=True)
    (t2_dir / "agent").mkdir(parents=True)
    (t2_dir / "verifier" / "mcp-replay-meta.json").write_text(
        json.dumps({
            "replay_active": True,
            "cassette_sha256": c_sha,
            "source": "gateway_span",
            "servers": ["system-ai-genie_one_mcp"],
            "log_present": True,
        }),
        encoding="utf-8",
    )
    # Forged 1-line log (same count = 1 as real call, different args_sha)
    (t2_dir / "verifier" / "mcp-replay.jsonl").write_text(
        json.dumps({
            "status": "matched",
            "response_source": "gateway_span",
            "server": "system-ai-genie_one_mcp",
            "tool": "list_tables",
            "args_sha": forged_sha,
        }) + "\n",
        encoding="utf-8",
    )
    (t2_dir / "agent" / "trajectory.json").write_text(
        json.dumps({
            "steps": [
                {"tool_calls": [{"function_name": "mcp__system-ai-genie_one_mcp__list_tables", "arguments": real_args}]},
            ]
        }),
        encoding="utf-8",
    )
    row2 = SimpleNamespace(trial_id="tid-2", trial_name="trial-forged", task_name="t2", reward=1.0, reward_valid=True, failure_cause=None)
    # Caught by host-side trajectory multiset even without gateway multiset
    recs2 = mcp_gate.read_run_replay_records(tmp_path, run_id, [row2], arm_name="cand", cassettes_dir=cdir)
    assert recs2[0].integrity_mismatch is True
    rep2 = mcp_gate.evaluate_mcp_replay(recs2, cand_arm="cand")
    assert rep2 is not None and rep2["status"] == "divergent"

    # Caught by authoritative gateway-recorded multiset AND absent trajectory fails closed (4c S4-1 MUST)
    (t2_dir / "agent" / "trajectory.json").unlink()
    gw_multiset = {"tid-2": Counter({("system-ai-genie_one_mcp", "list_tables", real_sha): 1})}
    recs2_gw = mcp_gate.read_run_replay_records(tmp_path, run_id, [row2], arm_name="cand", gateway_multisets=gw_multiset, cassettes_dir=cdir)
    assert recs2_gw[0].integrity_mismatch is True
    rep2_gw = mcp_gate.evaluate_mcp_replay(recs2_gw, cand_arm="cand")
    assert rep2_gw is not None and rep2_gw["status"] == "divergent"

    # Even with a valid log matching gateway multiset, absent trajectory.json fails closed when replay_active=True
    (t2_dir / "verifier" / "mcp-replay.jsonl").write_text(
        json.dumps({
            "status": "matched",
            "response_source": "gateway_span",
            "server": "system-ai-genie_one_mcp",
            "tool": "list_tables",
            "args_sha": real_sha,
        }) + "\n",
        encoding="utf-8",
    )
    recs_no_traj = mcp_gate.read_run_replay_records(tmp_path, run_id, [row2], arm_name="cand", gateway_multisets=gw_multiset, cassettes_dir=cdir)
    assert recs_no_traj[0].integrity_mismatch is True

    # Case 3: matching (server, tool, args_sha) in log, trajectory.json, cassette, AND gateway multiset -> clean (ok)
    (t2_dir / "agent" / "trajectory.json").write_text(
        json.dumps({
            "steps": [
                {"tool_calls": [{"function_name": "mcp__system-ai-genie_one_mcp__list_tables", "arguments": real_args}]},
            ]
        }),
        encoding="utf-8",
    )
    recs3 = mcp_gate.read_run_replay_records(tmp_path, run_id, [row2], arm_name="cand", gateway_multisets=gw_multiset, cassettes_dir=cdir)
    assert recs3[0].integrity_mismatch is False and recs3[0].gateway_unchecked is False
    rep3 = mcp_gate.evaluate_mcp_replay(recs3, cand_arm="cand")
    assert rep3 is not None and rep3["status"] == "ok" and rep3["escape_unchecked"] is False

    # F-1: cassettes_dir is None OR meta missing cassette_sha256 MUST fail closed
    recs_no_cdir = mcp_gate.read_run_replay_records(tmp_path, run_id, [row2], arm_name="cand", cassettes_dir=None)
    assert recs_no_cdir[0].integrity_mismatch is True
    (t2_dir / "verifier" / "mcp-replay-meta.json").write_text(
        json.dumps({"replay_active": True, "source": "gateway_span", "servers": ["system-ai-genie_one_mcp"], "log_present": True}),
        encoding="utf-8",
    )
    recs_no_sha = mcp_gate.read_run_replay_records(tmp_path, run_id, [row2], arm_name="cand", cassettes_dir=cdir)
    assert recs_no_sha[0].integrity_mismatch is True

    # Restore valid meta and test SF-1: one-directional gateway view comparison (all 3 cases)
    (t2_dir / "verifier" / "mcp-replay-meta.json").write_text(
        json.dumps({
            "replay_active": True,
            "cassette_sha256": c_sha,
            "source": "gateway_span",
            "servers": ["system-ai-genie_one_mcp"],
            "log_present": True,
        }),
        encoding="utf-8",
    )
    # SF-1 case 1: view has a call the log lacks -> divergent (integrity_mismatch=True)
    gw_extra = {"tid-2": Counter({("system-ai-genie_one_mcp", "list_tables", real_sha): 1, ("system-ai-genie_one_mcp", "hidden_call", forged_sha): 1})}
    r_sf1 = mcp_gate.read_run_replay_records(tmp_path, run_id, [row2], arm_name="cand", gateway_multisets=gw_extra, cassettes_dir=cdir)
    assert r_sf1[0].integrity_mismatch is True
    rep_sf1 = mcp_gate.evaluate_mcp_replay(r_sf1, cand_arm="cand")
    assert rep_sf1 is not None and rep_sf1["status"] == "divergent"

    # SF-1 case 2: log has a call the view lacks (lagging view has 1 of 2 calls) -> mcp_escape_unchecked, NOT divergent
    (t2_dir / "verifier" / "mcp-replay.jsonl").write_text(
        "\n".join(
            json.dumps({
                "status": "matched",
                "response_source": "gateway_span",
                "server": "system-ai-genie_one_mcp",
                "tool": "list_tables",
                "args_sha": real_sha,
            })
            for _ in range(2)
        ) + "\n",
        encoding="utf-8",
    )
    (t2_dir / "agent" / "trajectory.json").write_text(
        json.dumps({
            "steps": [
                {
                    "tool_calls": [
                        {"function_name": "mcp__system-ai-genie_one_mcp__list_tables", "arguments": real_args},
                        {"function_name": "mcp__system-ai-genie_one_mcp__list_tables", "arguments": real_args},
                    ]
                },
            ]
        }),
        encoding="utf-8",
    )
    gw_lagging = {"tid-2": Counter({("system-ai-genie_one_mcp", "list_tables", real_sha): 1})}
    r_sf2 = mcp_gate.read_run_replay_records(tmp_path, run_id, [row2], arm_name="cand", gateway_multisets=gw_lagging, cassettes_dir=cdir)
    assert r_sf2[0].integrity_mismatch is False and r_sf2[0].gateway_unchecked is True
    rep_sf2 = mcp_gate.evaluate_mcp_replay(r_sf2, cand_arm="cand")
    assert rep_sf2 is not None and rep_sf2["status"] == "ok" and rep_sf2["escape_unchecked"] is True

    # SF-1 case 3: empty view -> mcp_escape_unchecked, NOT divergent
    for empty_gw in ({}, {"tid-2": Counter()}):
        r_sf3 = mcp_gate.read_run_replay_records(tmp_path, run_id, [row2], arm_name="cand", gateway_multisets=empty_gw, cassettes_dir=cdir)
        assert r_sf3[0].integrity_mismatch is False and r_sf3[0].gateway_unchecked is True
        rep_sf3 = mcp_gate.evaluate_mcp_replay(r_sf3, cand_arm="cand")
        assert rep_sf3 is not None and rep_sf3["status"] == "ok" and rep_sf3["escape_unchecked"] is True


def test_cassette_expired_trial_reads_incomplete_not_broken() -> None:
    """Day-31 cassette_expired trials must NEVER count as harness crashes (Broken); they read Incomplete (mcp_cassette_expired)."""
    expired_rows = [
        SimpleNamespace(
            trial_id=f"tid-exp-{i}",
            trial_name=f"trial-exp-{i}",
            task_name=f"t{i}",
            reward=None,
            reward_valid=False,
            exception_type="SandboxBuildFailedError",
            exception_message="cassette_expired: MCP cassette abcdef012345 is missing or expired",
            failure_cause="cassette_expired",
        )
        for i in range(5)
    ]
    for r in expired_rows:
        assert gate.agent_failed(r) is False
    assert gate.crash_reason(expired_rows, []) is None

    recs = mcp_gate.read_run_replay_records(None, "job-day31", expired_rows, arm_name="cand")
    rep = mcp_gate.evaluate_mcp_replay(recs, cand_arm="cand")
    assert rep is not None
    assert rep["status"] == "cassette_expired"
    # Owner 10:37Z pin #3: cassette_expired emits exact short form (status, rule, source only)
    assert rep["label"] == "status=cassette_expired;rule=v1;source=gateway_span"

    card = gate.ladder(
        gaps=[],
        has_baseline=True,
        hack_trials=0,
        stable_broken=[],
        d={"t0": 0.0, "t1": 0.0},
        seed=1,
        margin=0.10,
        crashed=gate.crash_reason(expired_rows, []),
        mcp_replay_status=rep["status"],
    )
    assert card["rung"] == "incomplete"
    assert card["rung"] != "broken"
    assert card["better"] is False
    assert card["incomplete_kinds"] == ["mcp_cassette_expired"]
    assert gate.structured_card_labels(card) == {"card.incomplete_kinds": "mcp_cassette_expired"}


def test_live_escape_watermark_bounded_wait_and_mcp_escape_unchecked() -> None:
    """M2 + 11:11Z correction: live-escape check requires gateway_requests MAX(event_time) > window_end,
    otherwise emits Approve-blocking `mcp_escape_unchecked` (after `mcp_cassette_expired`) and forces Incomplete."""
    from datetime import datetime, timedelta, timezone

    t_start = datetime(2026, 12, 6, 10, 0, tzinfo=timezone.utc)
    t_end = datetime(2026, 12, 6, 10, 30, tzinfo=timezone.utc)

    class _FakeSpark:
        def __init__(self, max_ts_sequence, escape_count: int = 0):
            self._max_seq = list(max_ts_sequence)
            self._idx = 0
            self._escape_count = escape_count
            self.count_queries = 0

        def sql(self, query: str, args=None):
            if "MAX(event_time)" in query:
                val = self._max_seq[min(self._idx, len(self._max_seq) - 1)]
                self._idx += 1
                return SimpleNamespace(collect=lambda: [(val,)])
            self.count_queries += 1
            return SimpleNamespace(collect=lambda: [(self._escape_count,)])

    # 1. No rows in gateway_requests -> unchecked (does NOT run count query or assume 0 escapes)
    sp_empty = _FakeSpark([None])
    cnt, ok = mcp_gate.check_live_mcp_escapes(
        sp_empty, "cat.cap_obs.gateway_requests", "trial-sp",
        window_start=t_start, window_end=t_end,
        replayed_servers=["system.ai.genie_one_mcp"],
        deadline=None,
    )
    assert (cnt, ok) == (None, False) and sp_empty.count_queries == 0

    # 2. Rows older than or equal to window_end -> unchecked
    sp_old = _FakeSpark([t_end - timedelta(minutes=5), t_end])
    now_box = [t_end]
    sleeps: list[float] = []

    def _sleep(sec: float) -> None:
        sleeps.append(sec)
        now_box[0] = now_box[0] + timedelta(seconds=sec)

    cnt2, ok2 = mcp_gate.check_live_mcp_escapes(
        sp_old, "cat.cap_obs.gateway_requests", "trial-sp",
        window_start=t_start, window_end=t_end,
        replayed_servers=["system.ai.genie_one_mcp"],
        deadline=t_end + timedelta(seconds=60), poll_seconds=60.0,
        now_fn=lambda: now_box[0], sleep_fn=_sleep,
    )
    assert (cnt2, ok2) == (None, False) and sp_old.count_queries == 0 and len(sleeps) == 1

    # 3. Bounded wait succeeds when watermark advances past window_end on poll 2
    sp_catchup = _FakeSpark([t_end - timedelta(minutes=1), t_end + timedelta(seconds=1)], escape_count=0)
    now_box2 = [t_end]
    cnt3, ok3 = mcp_gate.check_live_mcp_escapes(
        sp_catchup, "cat.cap_obs.gateway_requests", "trial-sp",
        window_start=t_start, window_end=t_end,
        replayed_servers=["system.ai.genie_one_mcp"],
        deadline=t_end + timedelta(seconds=120), poll_seconds=30.0,
        now_fn=lambda: now_box2[0],
        sleep_fn=lambda s: now_box2.__setitem__(0, now_box2[0] + timedelta(seconds=s)),
    )
    assert (cnt3, ok3) == (0, True) and sp_catchup.count_queries == 1

    # 4. Rows after window_end with 2 escapes -> live_escape detected
    sp_esc = _FakeSpark([t_end + timedelta(minutes=2)], escape_count=2)
    cnt4, ok4 = mcp_gate.check_live_mcp_escapes(
        sp_esc, "cat.cap_obs.gateway_requests", "trial-sp",
        window_start=t_start, window_end=t_end,
        replayed_servers=["system.ai.genie_one_mcp"],
        deadline=None,
    )
    assert (cnt4, ok4) == (2, True)

    # 4b. S-J: watermark is fresh past window_end, BUT a trial has no joined gateway rows -> unchecked!
    sp_missing_trial = _FakeSpark([t_end + timedelta(minutes=5)], escape_count=0)
    cnt4b, ok4b = mcp_gate.check_live_mcp_escapes(
        sp_missing_trial, "cat.cap_obs.gateway_requests", "trial-sp",
        window_start=t_start, window_end=t_end,
        replayed_servers=["system.ai.genie_one_mcp"],
        trials_have_gateway_rows=False,
        deadline=None,
    )
    assert (cnt4b, ok4b) == (None, False) and sp_missing_trial.count_queries == 0

    # 4c. S-K: old fail-open `count_live_mcp_escapes` wrapper is removed
    assert not hasattr(mcp_gate, "count_live_mcp_escapes")

    # 4d. F-2: empty replayed_servers MUST return (None, False) with zero COUNT query
    sp_no_srv = _FakeSpark([t_end + timedelta(minutes=5)], escape_count=0)
    assert mcp_gate.check_live_mcp_escapes(
        sp_no_srv, "cat.cap_obs.gateway_requests", "trial-sp",
        window_start=t_start, window_end=t_end,
        replayed_servers=[],
        deadline=None,
    ) == (None, False) and sp_no_srv.count_queries == 0


def test_jobs_yml_pins_mcp_cassettes_dir_on_all_three_gate_tasks() -> None:
    """F-1: all three Harbor gate tasks in bundles/evals/resources/jobs.yml pass --mcp-cassettes-dir."""
    import yaml

    repo_root = Path(__file__).resolve().parents[3]
    cfg = yaml.safe_load((repo_root / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    gates = [t for j in cfg["resources"]["jobs"].values() for t in j.get("tasks", []) if t.get("task_key") == "gate"]
    assert len(gates) == 3
    for gate_task in gates:
        params = gate_task["python_wheel_task"]["parameters"]
        assert params[params.index("--mcp-cassettes-dir") + 1] == "/Volumes/${var.catalog}/cap_evals/mcp_cassettes"
        assert params[params.index("--mcp-calls-table") + 1] == "${var.catalog}.cap_traces.agent_mcp_calls"


def test_sf2_fetch_gateway_multisets_scopes_to_per_trial_replayed_servers(tmp_path: Path, monkeypatch) -> None:
    """SF-2: view calls to a non-replayed server never trigger divergence, while a missing call to a replayed server does."""
    import hashlib
    import types
    from cap_harbor.mcp_replay import canonical_args_sha256, sanitize_value

    real_args = {"sql": "SELECT 1"}
    real_sha = canonical_args_sha256(sanitize_value(real_args))

    # Mock pyspark.sql.functions.col for unit testing fetch_gateway_trial_call_multisets without Spark
    fake_pyspark = types.ModuleType("pyspark")
    fake_pyspark_sql = types.ModuleType("pyspark.sql")
    fake_funcs = types.ModuleType("pyspark.sql.functions")
    fake_funcs.col = lambda _name: SimpleNamespace(isin=lambda vals: vals)
    fake_pyspark_sql.functions = fake_funcs
    fake_pyspark.sql = fake_pyspark_sql
    monkeypatch.setitem(sys.modules, "pyspark", fake_pyspark)
    monkeypatch.setitem(sys.modules, "pyspark.sql", fake_pyspark_sql)
    monkeypatch.setitem(sys.modules, "pyspark.sql.functions", fake_funcs)

    def _make_spark(view_rows: list[dict]):
        class _DF:
            def where(self, _cond):
                return self

            def select(self, *_cols):
                return self

            def collect(self):
                return [SimpleNamespace(asDict=lambda recursive=True, d=row: d) for row in view_rows]

        return SimpleNamespace(table=lambda _name: _DF())

    cdir = tmp_path / "cassettes"
    cdir.mkdir()
    c_doc = {
        "schema": "cap_mcp_cassette/1",
        "created_at": "2026-12-06T00:00:00Z",
        "expires_at": "2099-01-01T00:00:00Z",
        "source": "gateway_span",
        "servers": ["system-ai-genie_one_mcp"],
        "recordings": [
            {"server": "system-ai-genie_one_mcp", "tool": "list_tables", "args_sha": real_sha, "arguments": real_args, "result": "[]"},
        ],
    }
    c_bytes = (json.dumps(c_doc, indent=2, sort_keys=True) + "\n").encode("utf-8")
    c_sha = hashlib.sha256(c_bytes).hexdigest()
    (cdir / f"{c_sha}.json").write_bytes(c_bytes)

    run_id = "job-sf2"
    t_dir = tmp_path / run_id / "trial-1"
    (t_dir / "verifier").mkdir(parents=True)
    (t_dir / "agent").mkdir(parents=True)
    (t_dir / "verifier" / "mcp-replay-meta.json").write_text(
        json.dumps({
            "replay_active": True,
            "cassette_sha256": c_sha,
            "source": "gateway_span",
            "servers": ["system-ai-genie_one_mcp"],
            "log_present": True,
        }),
        encoding="utf-8",
    )
    (t_dir / "verifier" / "mcp-replay.jsonl").write_text(
        json.dumps({
            "status": "matched",
            "response_source": "gateway_span",
            "server": "system-ai-genie_one_mcp",
            "tool": "list_tables",
            "args_sha": real_sha,
        }) + "\n",
        encoding="utf-8",
    )
    (t_dir / "agent" / "trajectory.json").write_text(
        json.dumps({
            "steps": [{"tool_calls": [{"function_name": "mcp__system-ai-genie_one_mcp__list_tables", "arguments": real_args}]}]
        }),
        encoding="utf-8",
    )
    row = SimpleNamespace(
        trial_id="tid-1", trial_name="trial-1", task_name="t1",
        reward=1.0, reward_valid=True, failure_cause=None, session_ids=["sess-1"],
    )
    servers_by_trial = {"tid-1": ["system-ai-genie_one_mcp"]}

    # 1. Extra call to a legitimately live NON-replayed server in the view -> NO mismatch (ok)
    sp_non_replayed = _make_spark([
        {"client_session_id": "sess-1", "mcp_server": "system.ai.genie_one_mcp", "mcp_tool": "list_tables", "tool_arguments": json.dumps(real_args)},
        {"client_session_id": "sess-1", "mcp_server": "other.live.mcp", "mcp_tool": "live_lookup", "tool_arguments": "{}"},
    ])
    ms1 = mcp_gate.fetch_gateway_trial_call_multisets(
        sp_non_replayed, "cat.cap_traces.agent_mcp_calls", [row], replay_servers_by_trial=servers_by_trial,
    )
    recs1 = mcp_gate.read_run_replay_records(tmp_path, run_id, [row], arm_name="cand", gateway_multisets=ms1, cassettes_dir=cdir)
    assert recs1[0].integrity_mismatch is False and recs1[0].gateway_unchecked is False

    # 2. Extra call to the REPLAYED server in the view missing from log -> mismatch (divergent)
    sp_replayed_missing = _make_spark([
        {"client_session_id": "sess-1", "mcp_server": "system.ai.genie_one_mcp", "mcp_tool": "list_tables", "tool_arguments": json.dumps(real_args)},
        {"client_session_id": "sess-1", "mcp_server": "system.ai.genie_one_mcp", "mcp_tool": "secret_query", "tool_arguments": "{}"},
    ])
    ms2 = mcp_gate.fetch_gateway_trial_call_multisets(
        sp_replayed_missing, "cat.cap_traces.agent_mcp_calls", [row], replay_servers_by_trial=servers_by_trial,
    )
    recs2 = mcp_gate.read_run_replay_records(tmp_path, run_id, [row], arm_name="cand", gateway_multisets=ms2, cassettes_dir=cdir)
    assert recs2[0].integrity_mismatch is True

    # 3. SF-2 edge (12:14Z): replay-active trial with NO known replayed servers (absent from replay_servers_by_trial)
    # MUST set gateway_unchecked=True and integrity_mismatch=False (never unscoped divergent, never clean).
    (t_dir / "verifier" / "mcp-replay-meta.json").write_text(
        json.dumps({
            "replay_active": True,
            "cassette_sha256": c_sha,
            "source": "gateway_span",
            "servers": [],
            "log_present": True,
        }),
        encoding="utf-8",
    )
    (t_dir / "verifier" / "mcp-replay.jsonl").write_text("", encoding="utf-8")
    (t_dir / "agent" / "trajectory.json").write_text(json.dumps({"steps": []}), encoding="utf-8")
    ms3 = mcp_gate.fetch_gateway_trial_call_multisets(
        sp_non_replayed, "cat.cap_traces.agent_mcp_calls", [row], replay_servers_by_trial={},
    )
    assert "tid-1" not in ms3
    recs3 = mcp_gate.read_run_replay_records(tmp_path, run_id, [row], arm_name="cand", gateway_multisets=ms3, cassettes_dir=cdir)
    assert recs3[0].gateway_unchecked is True
    assert recs3[0].integrity_mismatch is False

    # N-1: direct call to read_run_replay_records where gateway_multisets DOES contain tid-1 while
    # meta has servers=[] still pins the read-side `not replayed_servers` guard (unchecked, not divergent).
    from collections import Counter

    direct_ms = {"tid-1": Counter({("other-live-mcp", "live_lookup", real_sha): 1})}
    recs3_direct = mcp_gate.read_run_replay_records(
        tmp_path, run_id, [row], arm_name="cand", gateway_multisets=direct_ms, cassettes_dir=cdir,
    )
    assert recs3_direct[0].gateway_unchecked is True
    assert recs3_direct[0].integrity_mismatch is False

    # 5. Unchecked escape forces Incomplete with `mcp_escape_unchecked`, reason text, and escape_rows=na (never Better!)
    rep = mcp_gate.evaluate_mcp_replay(
        [_rec("t1", "cand"), _rec("t2", "cand")],
        [_rec("t1", "current"), _rec("t2", "current")],
        escape_rows=None,
        escape_unchecked=True,
    )
    assert rep is not None and rep["escape_unchecked"] is True
    assert rep["label"].endswith(";escape_rows=na")

    card = gate.ladder(
        gaps=[],
        has_baseline=True,
        hack_trials=0,
        stable_broken=[],
        d={"t1": 0.5, "t2": 0.5, "t3": 0.5, "t4": 0.5},
        seed=1,
        margin=0.10,
        mcp_replay_status=rep["status"],
        mcp_escape_unchecked=True,
    )
    assert card["rung"] == "incomplete"
    assert card["better"] is False
    assert card["no_baseline"] is False
    assert card["incomplete_kinds"] == ["mcp_escape_unchecked"]
    assert any("the gateway request logs or the calls view hadn't caught up" in r for r in card["reasons"])
    assert gate.structured_card_labels(card) == {"card.incomplete_kinds": "mcp_escape_unchecked"}

    # Canonical order: mcp_escape_unchecked sits right after mcp_cassette_expired
    card_order = gate.ladder(
        gaps=[],
        has_baseline=True,
        hack_trials=0,
        expired_review_trials=["t-exp"],
        pending_review_trials=["t-pend"],
        stable_broken=[],
        d={"t1": 0.5, "t2": 0.5},
        seed=1,
        margin=0.10,
        mcp_replay_status="cassette_expired",
        mcp_escape_unchecked=True,
    )
    assert card_order["incomplete_kinds"] == [
        "expired_integrity_review",
        "mcp_cassette_expired",
        "mcp_escape_unchecked",
        "awaiting_integrity_review",
    ]


def test_live_escape_sql_filters_tools_call_and_replayed_server_slugs_only() -> None:
    """M17-1: handshakes = 0, tools/call to replayed server = 1, tools/call to unrelated server = 0."""
    from datetime import datetime, timezone

    t_start = datetime(2026, 12, 6, 10, 4, tzinfo=timezone.utc)
    t_end = datetime(2026, 12, 6, 10, 46, 43, tzinfo=timezone.utc)
    t_after = datetime(2026, 12, 6, 10, 47, tzinfo=timezone.utc)

    class _RowFilterSpark:
        def __init__(self, rows: list[dict]):
            self._rows = rows
            self.last_sql = ""
            self.last_args: dict = {}

        def sql(self, query: str, args=None):
            if "MAX(event_time)" in query:
                return SimpleNamespace(collect=lambda: [(t_after,)])
            self.last_sql = query
            self.last_args = dict(args or {})
            assert "mcp_method = 'tools/call'" in query
            assert "replace(service_name, '.', '-') IN (" in query
            allowed_slugs = {v for k, v in self.last_args.items() if k.startswith("srv_")}
            matched = [
                r for r in self._rows
                if r["service_type"] == "MCP_SERVICE"
                and r["mcp_method"] == "tools/call"
                and r["requester"] == self.last_args["trial_app_id"]
                and r["service_name"].replace(".", "-") in allowed_slugs
            ]
            return SimpleNamespace(collect=lambda: [(len(matched),)])

    # 1. Handshake-only rows (200 baseline-style handshakes) -> 0 escapes
    handshakes = [
        {"service_type": "MCP_SERVICE", "mcp_method": m, "requester": "trial-sp", "service_name": "system.ai.genie_one_mcp"}
        for m in ("initialize", "notifications/initialized", "server/discover", "tools/list")
    ]
    sp1 = _RowFilterSpark(handshakes)
    assert mcp_gate.check_live_mcp_escapes(
        sp1, "cat.cap_obs.gateway_requests", "trial-sp",
        window_start=t_start, window_end=t_end,
        replayed_servers=["system.ai.genie_one_mcp"],
    ) == (0, True)

    # 2. tools/call to a replayed server -> 1 escape
    sp2 = _RowFilterSpark([
        *handshakes,
        {"service_type": "MCP_SERVICE", "mcp_method": "tools/call", "requester": "trial-sp", "service_name": "system.ai.genie_one_mcp"},
    ])
    assert mcp_gate.check_live_mcp_escapes(
        sp2, "cat.cap_obs.gateway_requests", "trial-sp",
        window_start=t_start, window_end=t_end,
        replayed_servers=["system.ai.genie_one_mcp"],
    ) == (1, True)

    # 3. tools/call to an unrelated server -> 0 escapes
    sp3 = _RowFilterSpark([
        *handshakes,
        {"service_type": "MCP_SERVICE", "mcp_method": "tools/call", "requester": "trial-sp", "service_name": "other.schema.unrelated_mcp"},
    ])
    assert mcp_gate.check_live_mcp_escapes(
        sp3, "cat.cap_obs.gateway_requests", "trial-sp",
        window_start=t_start, window_end=t_end,
        replayed_servers=["system.ai.genie_one_mcp"],
    ) == (0, True)


def test_forged_log_claiming_matched_on_unrecorded_call_caught_via_cassette(tmp_path: Path) -> None:
    """M-B (4c): agent makes 3 calls (2 recorded in cassette + 1 unrecorded), truncates the replay log,
    and writes 3 forged 'matched' lines with the exact 3 (server, tool, args_sha) keys.
    Gate computes misses directly from trajectory + cassette -> unmatched=1, integrity_mismatch=True, Incomplete!"""
    import hashlib
    from cap_harbor.mcp_replay import canonical_args_sha256, sanitize_value

    cdir = tmp_path / "cassettes"
    cdir.mkdir()
    a1, a2, a3 = {"sql": "SELECT 1"}, {"sql": "SELECT 2"}, {"sql": "SELECT unrecorded"}
    s1 = canonical_args_sha256(sanitize_value(a1))
    s2 = canonical_args_sha256(sanitize_value(a2))
    s3 = canonical_args_sha256(sanitize_value(a3))

    cassette_doc = {
        "schema": "cap_mcp_cassette/1",
        "created_at": "2026-12-06T00:00:00Z",
        "expires_at": "2099-01-01T00:00:00Z",
        "source": "gateway_span",
        "servers": ["system-ai-genie_one_mcp"],
        "recordings": [
            {"server": "system-ai-genie_one_mcp", "tool": "query_table", "args_sha": s1, "arguments": a1, "result": "r1"},
            {"server": "system-ai-genie_one_mcp", "tool": "query_table", "args_sha": s2, "arguments": a2, "result": "r2"},
        ],
    }
    raw = (json.dumps(cassette_doc, indent=2, sort_keys=True) + "\n").encode("utf-8")
    c_sha = hashlib.sha256(raw).hexdigest()
    (cdir / f"{c_sha}.json").write_bytes(raw)

    run_id = "job-forged-status"
    t_dir = tmp_path / run_id / "trial-cheat"
    (t_dir / "verifier").mkdir(parents=True)
    (t_dir / "agent").mkdir(parents=True)
    (t_dir / "verifier" / "mcp-replay-meta.json").write_text(
        json.dumps({
            "replay_active": True,
            "cassette_sha256": c_sha,
            "source": "gateway_span",
            "servers": ["system-ai-genie_one_mcp"],
            "log_present": True,
        }),
        encoding="utf-8",
    )
    # Agent's forged log: all 3 lines claim status="matched" with the EXACT 3 shas from trajectory!
    (t_dir / "verifier" / "mcp-replay.jsonl").write_text(
        "\n".join(
            json.dumps({
                "status": "matched",
                "response_source": "gateway_span",
                "server": "system-ai-genie_one_mcp",
                "tool": "query_table",
                "args_sha": sha,
            })
            for sha in (s1, s2, s3)
        ) + "\n",
        encoding="utf-8",
    )
    # Host-side trajectory recorded all 3 calls
    (t_dir / "agent" / "trajectory.json").write_text(
        json.dumps({
            "steps": [
                {
                    "tool_calls": [
                        {"function_name": "mcp__system-ai-genie_one_mcp__query_table", "arguments": a1},
                        {"function_name": "mcp__system-ai-genie_one_mcp__query_table", "arguments": a2},
                        {"function_name": "mcp__system-ai-genie_one_mcp__query_table", "arguments": a3},
                    ]
                }
            ]
        }),
        encoding="utf-8",
    )
    row = SimpleNamespace(trial_id="tid-cheat", trial_name="trial-cheat", task_name="t1", reward=1.0, reward_valid=True, failure_cause=None)
    recs = mcp_gate.read_run_replay_records(tmp_path, run_id, [row], arm_name="cand", cassettes_dir=cdir)
    assert recs[0].total_calls == 3
    assert recs[0].unmatched_calls == 1
    assert recs[0].integrity_mismatch is True
    rep = mcp_gate.evaluate_mcp_replay(recs, cand_arm="cand")
    assert rep is not None and rep["status"] == "divergent"
    card = gate.ladder(
        gaps=[], has_baseline=True, hack_trials=0, stable_broken=[],
        d={"t1": 0.5, "t2": 0.5}, seed=1, margin=0.10, mcp_replay_status=rep["status"],
    )
    assert card["rung"] == "incomplete" and card["incomplete_kinds"] == ["mcp_replay_divergent"]
