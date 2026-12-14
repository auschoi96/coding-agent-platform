"""Tests for SDK artifact identity and same-window pair provenance (wip/next12-sdk-provenance).

Covers:
1. Zero-schema-change provenance labels on every arm (`arm_config_digest` without `variant`, plus
   `byo_requirements_digest`, `byo_config_digest`, `byo_wheelhouse_digest`, `byo_artifact_pinning` /
   `byo_artifact_warning`), deterministic byte-sensitive wheelhouse hashing, and manifest `command_pip_find_links`.
2. BYO A/A fix (`gate.py` `tested[run_id]` includes `labels['arm_config_digest']`): distinct SDK wheels
   on the same model/policy/skills/MCPs never read `aa=True`, while true A/A arms still read `aa=True`.
3. Honest same-window interleaving (`gate.summarize_interleaving`): requires identical non-empty
   `labels['comparison']` before `interleaved=True`, and reports per-arm windows, overlap, max per-round
   skew, and per-task round parity.
4. Known-not-fixed provenance notes for Gaps 3 & 4 (`harness_version` NULL for BYO, no sandbox image digest).
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from cap_harbor import arms, results
import gate
import harbor_job
from test_gate import fake_gate_env, trial as base_trial, usage_row

DAY = datetime(2026, 12, 13, 12, 0, tzinfo=timezone.utc)
VALID_SHA256 = "a" * 64


def _make_byo_fixtures(tmp_path: Path):
    dev_settings = tmp_path / "dev-settings"
    dev_settings.mkdir()
    (dev_settings / "50-cap-gateway.json").write_text(
        json.dumps({"apiKeyHelper": "/usr/bin/true", "env": {"ANTHROPIC_MODEL": "c.cap_gateway.coding_opus"}}),
        encoding="utf-8",
    )
    policy_tier = tmp_path / "policy-tier"
    policy_tier.mkdir()
    (policy_tier / "60-cap-standard.json").write_text("{}", encoding="utf-8")

    lock_v1 = tmp_path / "req-v1.lock"
    lock_v1.write_text(f"my-sdk==1.0.0 --hash=sha256:{'1' * 64}\n", encoding="utf-8")
    lock_v2 = tmp_path / "req-v2.lock"
    lock_v2.write_text(f"my-sdk==2.0.0 --hash=sha256:{'2' * 64}\n", encoding="utf-8")

    wh_v1 = tmp_path / "wheels-v1"
    wh_v1.mkdir()
    (wh_v1 / "my_sdk-1.0.0-py3-none-any.whl").write_bytes(b"PK\x03\x04sdk-v1-bytes")

    wh_v2 = tmp_path / "wheels-v2"
    wh_v2.mkdir()
    (wh_v2 / "my_sdk-2.0.0-py3-none-any.whl").write_bytes(b"PK\x03\x04sdk-v2-bytes")

    cfg_v1 = tmp_path / "cfg-v1"
    cfg_v1.mkdir()
    (cfg_v1 / "driver.py").write_text("print('sdk-v1')\n", encoding="utf-8")

    return SimpleNamespace(
        dev_settings=dev_settings,
        policy_tier=policy_tier,
        lock_v1=lock_v1,
        lock_v2=lock_v2,
        wh_v1=wh_v1,
        wh_v2=wh_v2,
        cfg_v1=cfg_v1,
    )


def _base_args(fx, *, agent: str = "command", reqs: str = "", links: str = "", cfg_dir: str = ""):
    return SimpleNamespace(
        agent=agent,
        agent_version="2.1.312",
        claude_settings=[],
        claude_dropins_dir="",
        claude_instructions_file="",
        subagents_dir="",
        developer_settings=str(fx.dev_settings),
        policy_tier=str(fx.policy_tier),
        policy_tier_kwarg=[],
        agent_kwarg=[],
        mcp_cassettes_dir="",
        command_argv_json='["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
        command_setup_requirements=reqs,
        command_pip_find_links=links,
        command_allow_apt_venv=False,
        command_config_dir=cfg_dir,
        command_env_allowlist=[],
        suite="suites/smoke.yaml",
        dataset="",
        include=[],
        task_path="",
        task="",
        attempts=3,
        n_concurrent=2,
        image_schema="c.cap_images",
    )


def test_wheelhouse_digest_deterministic_byte_sensitive_and_refuses_symlinks(tmp_path: Path):
    wh_a = tmp_path / "wh-a"
    wh_b = tmp_path / "wh-b"
    wh_a.mkdir(parents=True)
    wh_b.mkdir(parents=True)
    (wh_a / "a-1.0-py3-none-any.whl").write_bytes(b"wheel-a-v1")
    (wh_a / "b-1.0-py3-none-any.whl").write_bytes(b"wheel-b-v1")
    (wh_b / "a-1.0-py3-none-any.whl").write_bytes(b"wheel-a-v1")
    (wh_b / "b-1.0-py3-none-any.whl").write_bytes(b"wheel-b-v1")

    d_a = harbor_job.wheelhouse_digest(str(wh_a))
    d_b = harbor_job.wheelhouse_digest(str(wh_b))
    assert d_a is not None and len(d_a) == 64
    assert d_a == d_b
    assert harbor_job.wheelhouse_digest(f"file://{wh_a}") == d_a

    # Mutating a single byte of a wheel in-place at the SAME path flips the digest.
    (wh_a / "a-1.0-py3-none-any.whl").write_bytes(b"wheel-a-v2")
    d_mut = harbor_job.wheelhouse_digest(str(wh_a))
    assert d_mut is not None and d_mut != d_a

    # Non-existent dir, empty dir, remote URL return None cleanly.
    empty = tmp_path / "empty"
    empty.mkdir()
    assert harbor_job.wheelhouse_digest("") is None
    assert harbor_job.wheelhouse_digest(str(tmp_path / "missing")) is None
    assert harbor_job.wheelhouse_digest(str(empty)) is None
    assert harbor_job.wheelhouse_digest("https://wheels.example.internal/simple") is None

    # Symlinks inside a wheelhouse directory are refused fail-closed.
    outside = tmp_path / "outside.whl"
    outside.write_bytes(b"outside")
    sym_wh = tmp_path / "wh-sym"
    sym_wh.mkdir()
    (sym_wh / "link.whl").symlink_to(outside)
    with pytest.raises(ValueError, match="symlink"):
        harbor_job.wheelhouse_digest(str(sym_wh))

    # Nested subdirectories inside a wheelhouse are refused fail-closed (`pip --find-links` does not recurse).
    nested_wh = tmp_path / "wh-nested"
    (nested_wh / "sub").mkdir(parents=True)
    (nested_wh / "sub" / "b-1.0-py3-none-any.whl").write_bytes(b"wheel-b-v1")
    with pytest.raises(ValueError, match="does not recurse"):
        harbor_job.wheelhouse_digest(str(nested_wh))


def test_provenance_labels_for_single_arm_byo_ab_true_aa_unpinned_and_manifest(tmp_path: Path):
    fx = _make_byo_fixtures(tmp_path)
    run_id = f"job-sdk-{tmp_path.name}"

    # 1. Multi-arm BYO: current (v1), aa-null (identical v1 setup, distinct variant), sdk-v2 (distinct wheel + lock), unpinned (no lock).
    arms_json = json.dumps([
        {
            "name": "aa-null",
            "agent": "command",
            "variant": "arm:aa-null",
            "command_argv_json": '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
            "command_setup_requirements": str(fx.lock_v1),
            "command_pip_find_links": str(fx.wh_v1),
            "command_config_dir": str(fx.cfg_v1),
        },
        {
            "name": "sdk-v2",
            "agent": "command",
            "variant": "arm:sdk-v2",
            "command_argv_json": '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
            "command_setup_requirements": str(fx.lock_v2),
            "command_pip_find_links": str(fx.wh_v2),
            "command_config_dir": str(fx.cfg_v1),
        },
    ])
    parsed = arms.parse(
        arms_json,
        run_id=run_id,
        model="anthropic/c.cap_gateway.coding_opus",
        skills=[],
        mcp_servers=[],
        variant="",
        n_concurrent=2,
        variant_pattern=harbor_job.VARIANT,
        agent="command",
        command_argv_json='["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
        command_setup_requirements=str(fx.lock_v1),
        command_pip_find_links=str(fx.wh_v1),
        command_config_dir=str(fx.cfg_v1),
    )
    a = _base_args(fx, agent="command", reqs=str(fx.lock_v1), links=str(fx.wh_v1), cfg_dir=str(fx.cfg_v1))
    plans = {
        arm.name: harbor_job.plan_arm(
            a, arm, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=len(parsed)
        )
        for arm in parsed
    }
    try:
        labels = {name: harbor_job.build_arm_provenance_labels(a, pl, results.digest) for name, pl in plans.items()}

        # True A/A matches current's arm_config_digest (variant excluded) and all BYO artifact digests.
        assert labels["current"]["arm_config_digest"] == labels["aa-null"]["arm_config_digest"]
        assert labels["current"]["byo_requirements_digest"] == labels["aa-null"]["byo_requirements_digest"]
        assert labels["current"]["byo_config_digest"] == labels["aa-null"]["byo_config_digest"]
        assert labels["current"]["byo_wheelhouse_digest"] == labels["aa-null"]["byo_wheelhouse_digest"]
        assert labels["current"]["byo_artifact_pinning"] == "requirements_hashes"
        assert "byo_artifact_warning" not in labels["current"]

        # Distinct SDK v2 arm differs on arm_config_digest, byo_requirements_digest, and byo_wheelhouse_digest.
        assert labels["sdk-v2"]["arm_config_digest"] != labels["current"]["arm_config_digest"]
        assert labels["sdk-v2"]["byo_requirements_digest"] != labels["current"]["byo_requirements_digest"]
        assert labels["sdk-v2"]["byo_wheelhouse_digest"] != labels["current"]["byo_wheelhouse_digest"]
        assert labels["sdk-v2"]["byo_config_digest"] == labels["current"]["byo_config_digest"]

        # Unpinned arm (no command_setup_requirements at top-level or arm-level) records explicit unpinned warning labels.
        unpinned_arm = arms.parse(
            "",
            run_id=f"{run_id}-unpinned",
            model="anthropic/c.cap_gateway.coding_opus",
            skills=[],
            mcp_servers=[],
            variant="arm:unpinned",
            n_concurrent=1,
            variant_pattern=harbor_job.VARIANT,
            agent="command",
            command_argv_json='["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
            command_config_dir=str(fx.cfg_v1),
        )[0]
        a_unpinned = _base_args(fx, agent="command", reqs="", links="", cfg_dir=str(fx.cfg_v1))
        unpinned_plan = harbor_job.plan_arm(
            a_unpinned, unpinned_arm, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
        )
        try:
            unpinned_labels = harbor_job.build_arm_provenance_labels(a_unpinned, unpinned_plan, results.digest)
            assert unpinned_labels["byo_artifact_pinning"] == "unpinned"
            assert "command_setup_requirements" in unpinned_labels["byo_artifact_warning"]
            assert "byo_requirements_digest" not in unpinned_labels
            assert unpinned_labels["arm_config_digest"] != labels["current"]["arm_config_digest"]
        finally:
            import shutil

            shutil.rmtree(unpinned_plan.local_out, ignore_errors=True)

        # In-place wheel byte mutation at the SAME path leaves an already-staged plan frozen to its snapshot
        # (TOCTOU protection), while a subsequent run at the SAME path flips both byo_wheelhouse_digest and arm_config_digest!
        before_wh = labels["current"]["byo_wheelhouse_digest"]
        before_cfg = labels["current"]["arm_config_digest"]
        (fx.wh_v1 / "my_sdk-1.0.0-py3-none-any.whl").write_bytes(b"PK\x03\x04sdk-v1-patched-in-place")
        frozen_labels = harbor_job.build_arm_provenance_labels(a, plans["current"], results.digest)
        assert frozen_labels["byo_wheelhouse_digest"] == before_wh
        assert frozen_labels["arm_config_digest"] == before_cfg
        re_arm = SimpleNamespace(
            name="current",
            run_id=f"{run_id}-replanned",
            model=plans["current"].arm.model,
            variant=plans["current"].arm.variant,
            agent="command",
            command_argv_json=plans["current"].arm.command_argv_json,
            command_setup_requirements=str(fx.lock_v1),
            command_pip_find_links=str(fx.wh_v1),
            command_config_dir=str(fx.cfg_v1),
            command_env_allowlist=(),
            subagents_dir="",
            instructions_file="",
            claude_dropins_dir="",
        )
        replanned = harbor_job.plan_arm(
            a, re_arm, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=len(parsed)
        )
        try:
            after_labels = harbor_job.build_arm_provenance_labels(a, replanned, results.digest)
            assert after_labels["byo_wheelhouse_digest"] != before_wh
            assert after_labels["arm_config_digest"] != before_cfg
        finally:
            import shutil

            shutil.rmtree(replanned.local_out, ignore_errors=True)
            if replanned.wheelhouse_snapshot is not None:
                shutil.rmtree(replanned.wheelhouse_snapshot, ignore_errors=True)

        # Manifest records command_pip_find_links alongside command_config_dir and command_setup_requirements.
        vol = tmp_path / "vol"
        vol.mkdir()
        digests = {name: arms.digest(harbor_job.arm_config(a, pl, results.digest)) for name, pl in plans.items()}
        mpath = arms.write_manifest(vol, run_id, parsed, digests)
        manifest_doc = json.loads(mpath.read_text(encoding="utf-8"))
        by_name = {entry["name"]: entry for entry in manifest_doc["arms"]}
        assert by_name["current"]["command_pip_find_links"] == str(fx.wh_v1)
        assert by_name["sdk-v2"]["command_pip_find_links"] == str(fx.wh_v2)

        # Single-arm non-BYO (claude-code) also gets arm_config_digest without BYO-only keys.
        cc_arm = arms.parse(
            "",
            run_id=f"{run_id}-cc",
            model="anthropic/c.cap_gateway.coding_opus",
            skills=[],
            mcp_servers=[],
            variant="",
            n_concurrent=1,
            variant_pattern=harbor_job.VARIANT,
            agent="claude-code",
        )[0]
        a_cc = _base_args(fx, agent="claude-code")
        cc_plan = harbor_job.plan_arm(
            a_cc, cc_arm, mcp=[], skill_dirs=[], with_tier=True, host="https://ws.example", token_command="echo tok", n_arms=1
        )
        try:
            cc_labels = harbor_job.build_arm_provenance_labels(a_cc, cc_plan, results.digest)
            assert len(cc_labels["arm_config_digest"]) == 64
            assert not any(k.startswith("byo_") for k in cc_labels)
        finally:
            import shutil

            shutil.rmtree(cc_plan.local_out, ignore_errors=True)
    finally:
        import shutil

        for pl in plans.values():
            shutil.rmtree(pl.local_out, ignore_errors=True)


def test_end_to_end_byo_sdk_ab_gate_provenance_interleaving_and_known_notes(monkeypatch, capsys, tmp_path: Path):
    """End-to-end gate.main() on a 2-arm BYO SDK comparison (v1 vs v2, same model, harness_version=None):
    - distinct arm_config_digest -> NOT (A/A)
    - matching labels['comparison'] + staggered rounds -> interleaved=True with exact window/overlap/skew/parity
    - known-not-fixed notes for Gaps 3 & 4 recorded in report['provenance_notes'] and BYO report['reasons']."""
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "s.yaml").write_text("tasks: []\n", encoding="utf-8")
    (tmp_path / "suites" / "s.profile.yaml").write_text('margin: 0.10\nmargin_rationale: "t"\nanchors: []\n', encoding="utf-8")

    model = "anthropic/c.cap_gateway.coding_opus"

    def make_arm(run_id: str, arm_name: str, variant: str | None, digest_hex: str, skew_sec: int, rewards_by_round: dict[int, list[float]], *, pinning: str = "requirements_hashes"):
        v_rows, t_rows = [], []
        for rid, vals in rewards_by_round.items():
            base_start = DAY + timedelta(minutes=(rid - 1) * 10) + timedelta(seconds=skew_sec)
            for ti, rew in enumerate(vals):
                u = {
                    **usage_row(run_id, f"t{ti}__r{rid}", f"t{ti}", rew),
                    "harness": "command",
                    "model": model,
                    "suite": "suites/s.yaml",
                    "started_at": base_start,
                    "finished_at": base_start + timedelta(minutes=2),
                    "recorded_at": base_start + timedelta(minutes=2),
                    "destination_models": ["claude-opus-5-5"],
                }
                v_rows.append(u)
                t_rows.append({
                    **base_trial(run_id, f"t{ti}", model=model),
                    **u,
                    "harness": "command",
                    "harness_version": None,
                    "variant": variant,
                    "round_id": rid,
                    "labels": {
                        "harbor_version": "0.26.0",
                        "comparison": "job-sdk",
                        "arm": arm_name,
                        "arm_config_digest": digest_hex,
                        "byo_wheelhouse_digest": digest_hex,
                        "byo_artifact_pinning": pinning,
                    },
                    "initial_context_tokens": 50,
                    **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
                })
        return v_rows, t_rows

    cur_v, cur_t = make_arm(
        "job-sdk", "current", None, "1" * 64, skew_sec=0,
        rewards_by_round={1: [1.0, 0.0, 1.0, 0.0], 2: [1.0, 1.0, 0.0, 0.0], 3: [1.0, 0.0, 1.0, 0.0]},
    )
    cand_v, cand_t = make_arm(
        "job-sdk-v2", "v2", "arm:v2", "2" * 64, skew_sec=30,
        rewards_by_round={1: [1.0, 1.0, 1.0, 0.0], 2: [1.0, 1.0, 1.0, 0.0], 3: [1.0, 1.0, 1.0, 1.0]},
        pinning="unpinned",
    )
    fake_gate_env(
        monkeypatch,
        {"v": cur_v + cand_v, "t": cur_t + cand_t, "i": [], "q": [], "r": []},
        logged_runs=["job-sdk", "job-sdk-v2"],
    )
    monkeypatch.setattr(
        sys, "argv",
        [
            "gate.py", "--run-id", "job-sdk", "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
            "--integrity-table", "i", "--review-dataset", "q", "--attempts", "3",
            "--code-dir", str(tmp_path), "--print-only",
        ],
    )
    capsys.readouterr()
    gate.main()
    out = capsys.readouterr().out

    # Extract both printed JSON reports (current and candidate v2).
    decoder = json.JSONDecoder()
    reports: list[dict] = []
    pos = 0
    while (idx := out.find("{", pos)) != -1:
        try:
            obj, end = decoder.raw_decode(out, idx)
            if isinstance(obj, dict) and "run_id" in obj and "interleaving" in obj:
                reports.append(obj)
            pos = end
        except ValueError:
            pos = idx + 1
    by_run = {r["run_id"]: r for r in reports}
    assert set(by_run) == {"job-sdk", "job-sdk-v2"}

    # Comparison markdown must NOT label v2 as (A/A).
    assert "| v2 |" in out
    assert "(A/A)" not in out

    # Candidate report has honest same-window proof: 30s skew, 1290/1350 overlap, all 4 tasks balanced.
    il = by_run["job-sdk-v2"]["interleaving"]
    assert il["interleaved"] is True
    assert il["same_comparison"] is True
    assert il["comparison_id"] == "job-sdk"
    assert il["max_round_skew_sec"] == 30.0
    assert il["window_overlap_sec"] == 1290.0
    assert il["window_overlap_ratio"] == pytest.approx(1290.0 / 1350.0, rel=1e-6)
    assert il["per_task_round_parity"] == {"all_tasks_balanced": True, "tasks_checked": 4, "unbalanced_tasks": {}}

    # Gaps 3 & 4 recorded as "known, not fixed" plus unpinned warning on v2.
    v2_notes = by_run["job-sdk-v2"]["provenance_notes"]
    assert any("known, not fixed (BYO harness_version)" in n for n in v2_notes)
    assert any("known, not fixed (sandbox image digest)" in n for n in v2_notes)
    assert any("BYO artifact pinning warning" in n for n in v2_notes)
    assert any("known, not fixed (BYO harness_version)" in r for r in by_run["job-sdk-v2"]["reasons"])
    assert any("known, not fixed (sandbox image digest)" in r for r in by_run["job-sdk-v2"]["reasons"])


def test_summarize_interleaving_disjoint_windows_skew_and_asymmetric_round_parity():
    def row(tid: str, task: str, reward: float, start: datetime, dur_min: int = 2):
        return SimpleNamespace(
            trial_id=tid,
            task_name=task,
            reward=reward,
            reward_valid=True,
            exception_type=None,
            started_at=start,
            finished_at=start + timedelta(minutes=dur_min),
            recorded_at=start + timedelta(minutes=dur_min),
        )

    # 1. Separate non-interleaved runs (disjoint windows, different comparison labels, identical round_ids):
    cand_sep = [row("c1", "t0", 1.0, DAY + timedelta(hours=4)), row("c2", "t0", 1.0, DAY + timedelta(hours=4, minutes=10))]
    base_sep = [row("b1", "t0", 0.0, DAY), row("b2", "t0", 0.0, DAY + timedelta(minutes=10))]
    extra_sep = {
        "c1": SimpleNamespace(round_id=1, labels={"comparison": "job-new"}),
        "c2": SimpleNamespace(round_id=2, labels={"comparison": "job-new"}),
        "b1": SimpleNamespace(round_id=1, labels={"comparison": "job-old"}),
        "b2": SimpleNamespace(round_id=2, labels={"comparison": "job-old"}),
    }
    res_sep = gate.summarize_interleaving(cand_sep, base_sep, extra_sep)
    assert res_sep["interleaved"] is False
    assert res_sep["same_comparison"] is False
    assert res_sep["shared_rounds"] == []
    assert res_sep["per_round_delta"] == {}
    assert res_sep["window_overlap_sec"] == 0.0
    assert res_sep["window_overlap_ratio"] == 0.0
    assert res_sep["max_round_skew_sec"] is None
    assert res_sep["per_task_round_parity"]["all_tasks_balanced"] is False

    # 2. Same comparison, variable per-round skew (12s in round 1, 45s in round 2), asymmetric early stop on t1 (cand stopped after round 2):
    cand_asym = [
        row("c_t0_1", "t0", 1.0, DAY + timedelta(seconds=12)),
        row("c_t1_1", "t1", 1.0, DAY + timedelta(seconds=15)),
        row("c_t0_2", "t0", 1.0, DAY + timedelta(minutes=10, seconds=45)),
        row("c_t1_2", "t1", 0.0, DAY + timedelta(minutes=10, seconds=50)),
        row("c_t0_3", "t0", 1.0, DAY + timedelta(minutes=20, seconds=5)),
    ]
    base_asym = [
        row("b_t0_1", "t0", 0.0, DAY),
        row("b_t1_1", "t1", 0.0, DAY + timedelta(seconds=5)),
        row("b_t0_2", "t0", 0.0, DAY + timedelta(minutes=10)),
        row("b_t1_2", "t1", 1.0, DAY + timedelta(minutes=10, seconds=5)),
        row("b_t0_3", "t0", 0.0, DAY + timedelta(minutes=20)),
        row("b_t1_3", "t1", 1.0, DAY + timedelta(minutes=20, seconds=5)),
    ]
    extra_asym = {
        **{r.trial_id: SimpleNamespace(round_id=int(r.trial_id.rsplit("_", 1)[1]), labels={"comparison": "job-same"}) for r in cand_asym},
        **{r.trial_id: SimpleNamespace(round_id=int(r.trial_id.rsplit("_", 1)[1]), labels={"comparison": "job-same"}) for r in base_asym},
    }
    res_asym = gate.summarize_interleaving(cand_asym, base_asym, extra_asym)
    assert res_asym["interleaved"] is True
    assert res_asym["same_comparison"] is True
    assert res_asym["comparison_id"] == "job-same"
    assert res_asym["max_round_skew_sec"] == 45.0
    assert res_asym["window_overlap_sec"] is not None and res_asym["window_overlap_sec"] > 0
    assert res_asym["per_task_round_parity"] == {
        "all_tasks_balanced": False,
        "tasks_checked": 2,
        "unbalanced_tasks": {"t1": {"candidate_rounds": [1, 2], "baseline_rounds": [1, 2, 3]}},
    }
