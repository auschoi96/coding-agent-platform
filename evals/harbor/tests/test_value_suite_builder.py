"""E7 (Value-Suite Builder): pinning tests for uniform random session sampling (ignoring flags),
append-only value_sample_draws logging & TF schema parity, rank-order adoption (never first-to-finish),
one-task-per-session & near-duplicate drop, full attrition manifest, planner margin, and gate.load_profile."""

from __future__ import annotations

import re
from pathlib import Path

import gate
import pytest
import yaml
from cap_harbor import plain_yaml, session_intake, session_review
from conftest import REPO


def _fake_session(sid: str, *, flagged: bool = False) -> dict:
    return {
        "client_session_id": sid,
        "coding_agent": "claude-code",
        "agent_version": "2.1.312",
        "requester": "dev@example.invalid",
        "started_at": "2026-12-03T00:00:00Z",
        "last_request_at": "2026-12-03T01:00:00Z",
        "touched_credentials": flagged,
        "looped": False,
        "tool_denials": 0,
        "tool_hallucinations": 0,
        "tool_results": 10,
        "tool_errors": 0,
    }


def _review_rec(sid: str, rank: int, ans: str | None, prompt: str, *, reasons: list[str] | None = None) -> dict:
    rec = session_review.record(
        _fake_session(sid),
        reasons if reasons is not None else ["value_sample"],
        [{"time": "2026-12-03T00:01:00Z", "prompt": prompt, "tool_calls": [], "tool_results": [], "reply": "done"}],
        max_turns=10,
        limit=500,
        sample_seed="seed-2026-12-03",
        sample_rank=rank,
        suite_name="org-value",
    )
    rec["expectations"] = {"offline_testable": ans} if ans is not None else {}
    return rec


def test_e7_pick_value_sample_is_uniform_ignoring_flags_and_reuses_existing_labels():
    """S1: value_sample draws uniformly WITHOUT replacement over ALL eligible USER sessions (reviewed or not),
    so flagged + already-reviewed sessions are never under-sampled. Existing offline_testable labels are reused
    as label_source='existing' (not re-queued); existing records lacking offline_testable are queued again."""
    sessions = [_fake_session(f"flag-{i:03d}", flagged=True) for i in range(50)] + [
        _fake_session(f"clean-{i:03d}", flagged=False) for i in range(50)
    ]
    # Mark ALL 50 flagged sessions as previously reviewed: half with offline_testable='yes', half lacking it.
    existing_labels = {f"flag-{i:03d}": "yes" for i in range(25)}
    # Sessions flag-025..flag-049 were reviewed in online mode with only session_outcome (no offline_testable -> absent from existing_labels).
    p1 = session_review.pick_value_sample(sessions, sample=20, seed="pre-reg-seed-1", existing_labels=existing_labels)
    p2 = session_review.pick_value_sample(sessions, sample=20, seed="pre-reg-seed-1", existing_labels=existing_labels)
    assert [(s["client_session_id"], r, src) for s, _, r, src in p1] == [
        (s["client_session_id"], r, src) for s, _, r, src in p2
    ]
    assert [r for _, _, r, _ in p1] == list(range(20))
    assert all(why == ["value_sample"] for _, why, _, _ in p1)
    # In online mode, all 50 flagged sessions would always be picked; if reviewed were dropped, 0 of the 25 labelled
    # flagged sessions could ever be drawn. Uniform draw across all 100 picks both flagged and clean sessions, and
    # reuses existing offline_testable labels without re-queuing.
    flagged_picked = [s["client_session_id"] for s, _, _, _ in p1 if s["touched_credentials"]]
    assert 3 <= len(flagged_picked) <= 17
    for s, _, _, src in p1:
        sid = s["client_session_id"]
        if sid in existing_labels:
            assert src == "existing"
        else:
            assert src == "queued"
    assert any(src == "existing" for _, _, _, src in p1)
    # Existing record with non-offline_testable / invalid value is queued again.
    p_missing = session_review.pick_value_sample(
        [_fake_session("flag-001", flagged=True)], sample=1, seed="s1", existing_labels={"flag-001": ""}
    )
    assert p_missing[0][3] == "queued"

    with pytest.raises(ValueError, match="pre-registered seed"):
        session_review.pick_value_sample(sessions, sample=5, seed="   ")


def test_e7_value_sample_draws_row_matches_terraform_schema_and_refuses_unknown_keys():
    """S3 & Minor: draw_id uses job/task run IDs, eligible_population_digest is sha256 of sorted eligible IDs,
    draw_log_row matches eval_results.tf exactly, and validate_draw_row refuses unknown columns."""
    import hashlib

    sessions = [_fake_session("s-b"), _fake_session("s-a")]
    pop_digest = session_review.eligible_population_digest(sessions)
    assert pop_digest == hashlib.sha256(b"s-a\ns-b").hexdigest()
    assert session_review.make_draw_id("111", "222") == "111:222"
    assert session_review.make_draw_id("", "") != session_review.make_draw_id("", "")

    row = session_review.draw_log_row(
        draw_id=session_review.make_draw_id("111", "222"),
        suite_name="org-value",
        seed="a" * 64,
        requested_n=40,
        eligible_n=120,
        eligible_population_digest=pop_digest,
        sampled_n=2,
        drawn_session_ids=["s-b", "s-a"],
        actor="admin@example.invalid",
        pre_registration_digest="a" * 64,
        window_hours=72.0,
    )
    tf_text = (REPO / "infra" / "terraform" / "workspace" / "eval_results.tf").read_text(encoding="utf-8")
    block = re.search(r'resource "databricks_sql_table" "value_sample_draws" \{(.*?)\n\}', tf_text, re.S)
    assert block is not None
    assert '"delta.appendOnly" = "true"' in block.group(1)
    tf_cols = set(re.findall(r'column\s*\{\s*name\s*=\s*"([^"]+)"', block.group(1)))
    assert set(row.keys()) == tf_cols

    # validate_draw_row passes on exact schema and refuses any unknown key.
    session_review.validate_draw_row(row, tf_cols, "cat.cap_evals.value_sample_draws")
    with pytest.raises(RuntimeError, match="has no column for \\['rogue_col'\\]"):
        session_review.validate_draw_row({**row, "rogue_col": 1}, tf_cols, "cat.cap_evals.value_sample_draws")


def test_e7_export_value_sample_rank_order_dedup_full_exit_manifest_and_redraw_warning():
    """S2: export_value_sample derives draw_count strictly from value_sample_draws (no caller override),
    adopts strictly by ascending sample_rank, enforces 1 task/session, drops near-duplicate prompts keeping
    lower rank, records all exit counters + eligible_population_digest, and flags draw_count > 1."""
    # Deliberately supply records OUT OF RANK ORDER to prove rank-order sorting.
    records = [
        _review_rec("s-rank-5", 5, "yes", "Write a binary search utility for sorted timestamps in python"),
        _review_rec("s-rank-1", 1, "no", "Deploy to production AWS cluster right now"),
        _review_rec("s-rank-0", 0, "yes", "Fix the CSV parser escaping bug when quotes appear in middle of field"),
        _review_rec("s-rank-2", 2, "yes", "Fix the CSV parser escaping bug when quotes appear in middle of field please"),  # near-dup of rank 0
        _review_rec("s-rank-0", 9, "yes", "Duplicate session_id must be dropped"),
        _review_rec("s-rank-3", 3, "unsure", "Help debug flaky integration test"),
        _review_rec("s-rank-4", 4, "yes", "Add sliding window rate limiter to middleware handler"),
        _review_rec("s-rank-6", 6, "yes", "Implement SQLite connection pool retry with backoff"),
        _review_rec("s-rank-7", 7, "yes", "Refactor markdown table renderer to support alignment"),
        _review_rec("s-online", 0, "yes", "Not a value sample record", reasons=["sampled"]),
    ]
    # Note: generation_outcomes has s-rank-5, s-rank-6, s-rank-7 passing; rank 4 fails E2, rank 6 fails proof.
    # With target_n = 2, rank 0 and rank 5 MUST be adopted (NOT rank 7 ahead of rank 0!).
    outcomes = {
        "s-rank-7": "passed",
        "s-rank-5": "passed",
        "s-rank-4": "E2_fail",
        "s-rank-6": "proof_fail",
        "s-rank-0": "passed",
    }
    draws = [
        {
            "draw_id": "10:1",
            "suite_name": "org-value",
            "seed": "seed-old",
            "eligible_n": 95,
            "eligible_population_digest": "1" * 64,
            "drawn_at": "2026-12-01T00:00:00Z",
        },
        {
            "draw_id": "11:1",
            "suite_name": "org-value",
            "seed": "seed-2026-12-03",
            "eligible_n": 100,
            "eligible_population_digest": "2" * 64,
            "drawn_at": "2026-12-03T00:00:00Z",
        },
    ]
    res = session_intake.export_value_sample(
        records,
        suite_name="org-value",
        target_n=2,
        draw_rows=draws,
        generation_outcomes=outcomes,
    )
    m = res["sample_manifest"]
    assert m["selection_rule"] == "uniform_without_replacement_by_rank"
    assert m["draw_count"] == 2 and m["draw_warning"] is True
    assert m["eligible_n"] == 100
    assert m["eligible_population_digest"] == "2" * 64
    assert m["sampled"] == 8  # s-online excluded; duplicate s-rank-0 counted separately
    assert m["duplicate_session_dropped"] == 1
    assert m["reviewed"] == 8
    assert (m["yes"], m["no"], m["unsure"]) == (6, 1, 1)
    assert m["near_duplicate_dropped"] == 1
    assert m["generated"] == 5
    assert m["E2_fail"] == 1
    assert m["proof_fail"] == 1
    assert m["adopted"] == 2
    assert m["adopted_session_ids"] == ["s-rank-0", "s-rank-5"]

    # Missing draw_rows for the suite fails closed (never defaults to draw_count=1).
    with pytest.raises(ValueError, match="no value_sample_draws rows"):
        session_intake.export_value_sample(records, suite_name="unknown-suite", target_n=2, draw_rows=draws)


def test_e7_value_suite_profile_uses_planner_margin_and_loads_via_gate(tmp_path: Path):
    """Profile takes margin + rationale from E6 planner (never hard-coded 0.10) and passes gate.load_profile."""
    manifest = {
        "seed": "seed-2026-12-03",
        "draw_count": 1,
        "draw_warning": False,
        "selection_rule": "uniform_without_replacement_by_rank",
        "sampled": 40,
        "adopted": 28,
    }
    prof = session_intake.build_value_suite_profile(
        margin=0.07,
        margin_rationale="Planner-registered 7-point bound for Q4 rollout.",
        target_gain=0.04,
        power=0.80,
        pre_registration_digest="b" * 64,
        sample_manifest=manifest,
        guard_anchors=[],
    )
    rendered = yaml.safe_dump(prof, sort_keys=False)
    assert plain_yaml.problems(rendered) == []
    p = tmp_path / "org-value.profile.yaml"
    p.write_text(rendered, encoding="utf-8")
    loaded = gate.load_profile(p)
    assert loaded["suite_role"] == "value"
    assert loaded["anchors"] == []
    assert loaded["margin"] == 0.07
    assert loaded["margin_rationale"] == "Planner-registered 7-point bound for Q4 rollout."
    assert loaded["sample_manifest"]["seed"] == "seed-2026-12-03"

    # Empty margin_rationale refused.
    with pytest.raises(ValueError, match="margin_rationale"):
        session_intake.build_value_suite_profile(
            margin=0.07,
            margin_rationale="  ",
            target_gain=0.04,
            power=0.80,
            pre_registration_digest="b" * 64,
            sample_manifest=manifest,
        )


def test_e7_value_export_mode_rank_order_refuses_unlabelled_and_writes_manifest(tmp_path: Path):
    """E7 step 4a: cap-session-review --mode value_export refuses while drawn sessions are unlabelled,
    exports strictly in sample_rank order once labelled, writes ranked_manifest.json + sample_manifest + draw_warning,
    and is wired in jobs.yml cap_session_review."""
    import json

    from conftest import REPO

    # 1. jobs.yml cap_session_review wires mode, target_n, suite_name, job/task run IDs, and --export-volume benchmark_sessions.
    jobs_doc = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    sr_job = jobs_doc["resources"]["jobs"]["cap_session_review"]
    sr_param_names = {p["name"] for p in sr_job["parameters"]}
    assert {"mode", "value_sample_size", "target_n", "suite_name", "value_seed", "pre_registration_digest"} <= sr_param_names
    task_params = sr_job["tasks"][0]["python_wheel_task"]["parameters"]
    assert "--target-n" in task_params and "{{job.parameters.target_n}}" in task_params
    assert "--job-run-id" in task_params and "{{job.run_id}}" in task_params
    assert "--task-run-id" in task_params and "{{task.run_id}}" in task_params
    assert "--export-volume" in task_params
    assert task_params[task_params.index("--export-volume") + 1] == "/Volumes/${var.catalog}/cap_evals/benchmark_sessions"

    draws = [
        {
            "draw_id": "100:1",
            "suite_name": "org-value",
            "seed": "seed-1",
            "eligible_n": 100,
            "eligible_population_digest": "a" * 64,
            "drawn_session_ids": ["s-old"],
            "drawn_at": "2026-12-01T00:00:00Z",
        },
        {
            "draw_id": "200:1",
            "suite_name": "org-value",
            "seed": "seed-2",
            "eligible_n": 120,
            "eligible_population_digest": "b" * 64,
            "drawn_session_ids": ["s-0", "s-1", "s-2", "s-3"],
            "drawn_at": "2026-12-03T00:00:00Z",
        },
    ]

    def _rec(sid: str, rank: int, prompt: str, label: str | None, *, existing_daily: bool = False) -> dict:
        exp = {"offline_testable": {"value": label}} if label is not None else {}
        if existing_daily:
            return {
                "inputs": {
                    "session_id": sid,
                    "reasons": ["tool_hallucination"],
                    "transcript": [{"role": "user", "text": prompt}],
                },
                "expectations": exp,
            }
        return {
            "inputs": {
                "session_id": sid,
                "suite_name": "org-value",
                "sample_seed": "seed-2",
                "sample_rank": rank,
                "reasons": ["value_sample"],
                "transcript": [{"role": "user", "text": prompt}],
            },
            "expectations": exp,
        }

    # 2. Refuses while unlabelled drawn sessions remain, stating the exact remaining count, and writes nothing.
    partial_records = [
        _rec("s-2", 2, "Fix parquet schema evolution in pipeline", "yes"),
        _rec("s-0", 0, "Add retry backoff to gateway client", None),
        _rec("s-3", 3, "Write unit test for delta merge", "no"),
        _rec("s-1", 1, "Refactor warehouse query helper", None),
    ]
    with pytest.raises(ValueError, match="2 of 4 drawn sessions.*still unlabelled"):
        session_review.export_value_draw(
            partial_records, suite_name="org-value", target_n=2, draw_rows=draws, export_dir=tmp_path
        )
    assert not (tmp_path / "value_exports" / "org-value" / "ranked_manifest.json").exists()

    # 3. Traversal suite_name is refused.
    with pytest.raises(ValueError, match="invalid suite_name"):
        session_review.export_value_draw(
            partial_records, suite_name="../escape", target_n=2, draw_rows=draws, export_dir=tmp_path
        )

    # 4. Once all drawn sessions are labelled (including s-0 reused from prior daily review as label_source='existing'),
    #    exports strictly by ascending sample_rank (s-0, s-1 — NOT s-2), flags draw_warning=True (draw_count=2),
    #    propagates eligible_population_digest, and writes ranked_manifest.json to benchmark_sessions.
    complete_records = [
        _rec("s-2", 2, "Fix parquet schema evolution in pipeline", "yes"),
        _rec("s-0", 0, "Add retry backoff to gateway client", "yes", existing_daily=True),
        _rec("s-3", 3, "Write unit test for delta merge", "no"),
        _rec("s-1", 1, "Refactor warehouse query helper", "yes"),
    ]
    out = session_review.export_value_draw(
        complete_records, suite_name="org-value", target_n=2, draw_rows=draws, export_dir=tmp_path
    )
    manifest_file = tmp_path / "value_exports" / "org-value" / "ranked_manifest.json"
    assert manifest_file.is_file()
    written = json.loads(manifest_file.read_text(encoding="utf-8"))
    assert written["suite_name"] == "org-value"
    assert written["seed"] == "seed-2"
    assert written["draw_count"] == 2
    assert written["draw_warning"] is True
    assert written["sample_manifest"]["draw_count"] == 2
    assert written["sample_manifest"]["draw_warning"] is True
    assert written["sample_manifest"]["eligible_population_digest"] == "b" * 64
    assert written["sample_manifest"]["reused_existing_labels"] == 1
    assert [x["session_id"] for x in written["adopted"]] == ["s-0", "s-1"]
    assert [x["label_source"] for x in written["adopted"]] == ["existing", "queued"]
    assert written["sample_manifest"]["adopted_session_ids"] == ["s-0", "s-1"]
    assert out["manifest_path"] == str(manifest_file)

