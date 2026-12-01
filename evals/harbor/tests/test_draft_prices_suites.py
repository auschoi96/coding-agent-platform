"""Unit, security, fresh-install, and TS-parity tests for `edit_prices` (I-6) and `edit_eval_suite` (I-7)."""

from __future__ import annotations

import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path

import pytest
import yaml

HARBOR_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = HARBOR_ROOT.parent.parent
if str(HARBOR_ROOT) not in sys.path:
    sys.path.insert(0, str(HARBOR_ROOT))

import gate  # noqa: E402
from cap_harbor import cost_preview, draft_change, plain_yaml  # noqa: E402

CHANGES_PY_SRC = REPO_ROOT / "ops" / "cap_kit_ops" / "changes.py"
TS_INPUT_EDITS = REPO_ROOT / "bundles" / "admin" / "app" / "server" / "input-edits.ts"
ENV = "dev"
COMMIT_SHA = "b" * 40


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_release_zip(releases_vol: Path, *, extra_paths: list[str] | None = None) -> str:
    changes_bytes = CHANGES_PY_SRC.read_bytes()
    commit_bytes = f"{COMMIT_SHA}\n".encode("utf-8")
    entries: list[tuple[str, str, bytes]] = [
        ("COMMIT", "100644", commit_bytes),
        ("ops/cap_kit_ops/changes.py", "100644", changes_bytes),
    ]
    for rel in extra_paths or []:
        entries.append((rel, "100644", b"# placeholder\n"))
    entries.sort(key=lambda item: item[0])

    manifest_text = "".join(f"{mode} {_sha256(data)} {path}\n" for path, mode, data in entries)
    manifest_bytes = manifest_text.encode("utf-8")
    base_release = _sha256(manifest_bytes)

    rel_dir = releases_vol / base_release
    rel_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(rel_dir / "cap-kit-test.zip", "w") as zf:
        zf.writestr("MANIFEST", manifest_bytes)
        for path, _mode, data in entries:
            zf.writestr(path, data)
    return base_release


def _make_v0_config(releases_vol: Path, env: str = ENV) -> None:
    cfg = releases_vol / "config" / env
    cfg.mkdir(parents=True, exist_ok=True)
    (cfg / "kit.yaml").write_bytes(b'catalog: "test_cat"\n')
    (cfg / "coding-agent-config.json").write_bytes(b'{"version": 1}\n')
    (cfg / "kill-switch.json").write_bytes(b'{"killed": []}\n')
    (cfg / "client.json").write_bytes(b'{"claude_code_version": "1.0.0"}\n')


def _make_installed_inputs(
    inputs_vol: Path,
    *,
    env: str = ENV,
    extra_files: dict[str, bytes] | None = None,
) -> str:
    tmp_tree = inputs_vol / "_staging_tmp"
    cfg = tmp_tree / "config" / env
    cfg.mkdir(parents=True, exist_ok=True)
    files: dict[str, bytes] = {
        f"config/{env}/kit.yaml": b'catalog: "test_cat"\n',
        f"config/{env}/coding-agent-config.json": b'{"version": 1}\n',
        f"config/{env}/kill-switch.json": b'{"killed": []}\n',
        f"config/{env}/client.json": b'{"claude_code_version": "1.0.0"}\n',
    }
    for rel, data in (extra_files or {}).items():
        files[rel] = data
    for rel, data in files.items():
        p = tmp_tree / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)

    manifest_lines = [f"100644 {_sha256(files[p])} {p}\n" for p in sorted(files)]
    manifest_bytes = "".join(manifest_lines).encode("utf-8")
    digest = _sha256(manifest_bytes)

    dest = inputs_vol / env / digest
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_tree.rename(dest)
    (dest / "INPUTS").write_bytes(manifest_bytes)
    return digest


def test_fresh_install_no_data_edit_prices_and_edit_eval_suite(tmp_path: Path) -> None:
    """Fresh install (v0, empty installed_digest, no prices.yaml, zero own-work suites) drafts both cleanly."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    inputs_vol.mkdir()
    changes_vol.mkdir()

    base_release = _make_release_zip(releases_vol, extra_paths=["evals/harbor/tasks/cap-fix-median/task.toml"])
    _make_v0_config(releases_vol)

    # 1. edit_prices on v0 fresh install (no prices.yaml yet)
    price_res = draft_change.draft_change(
        action="edit_prices",
        env=ENV,
        change_id="fresh-prices-1",
        base_release=base_release,
        installed_digest="",
        note="Initial workspace pricing",
        by="admin@example.com",
        edits_json=json.dumps([
            {
                "op": "set_price",
                "model": "claude-sonnet-5-5",
                "input_per_1m_usd": 3.0,
                "output_per_1m_usd": 15.0,
                "cache_read_per_1m_usd": 0.3,
                "kind": "list",
                "source": "contracted workspace rate",
            }
        ]),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
    )
    assert price_res["ok"] is True
    assert price_res["action"] == "edit_prices"
    prices_file = changes_vol / "fresh-prices-1" / "files" / "evals" / "harbor" / "envs" / ENV / "prices.yaml"
    assert prices_file.is_file()
    raw_prices = prices_file.read_text(encoding="utf-8")
    assert plain_yaml.problems(raw_prices) == []
    loaded_prices = gate.load_prices(prices_file)
    assert loaded_prices["claude-sonnet-5-5"]["input"] == 3.0
    assert loaded_prices["claude-sonnet-5-5"]["output"] == 15.0

    # 2. edit_eval_suite on v0 fresh install (zero own-work suites yet)
    suite_res = draft_change.draft_change(
        action="edit_eval_suite",
        env=ENV,
        change_id="fresh-suite-1",
        base_release=base_release,
        installed_digest="",
        note="Initial own-work suite",
        by="admin@example.com",
        edits_json=json.dumps({
            "suite_name": "own-work-smoke",
            "suite": {
                "tasks": [{"path": "tasks/cap-fix-median"}],
                "environment": {"force_build": True},
            },
            "profile": {
                "work_types": {"general": {"weight": 1, "tasks": ["cap-fix-median"]}},
                "anchors": ["cap-fix-median"],
                "margin": 0.1,
                "kind": "capability",
            },
        }),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
    )
    assert suite_res["ok"] is True
    assert suite_res["action"] == "edit_eval_suite"
    suite_file = changes_vol / "fresh-suite-1" / "files" / "evals" / "harbor" / "envs" / ENV / "suites" / "own-work-smoke.yaml"
    profile_file = (
        changes_vol / "fresh-suite-1" / "files" / "evals" / "harbor" / "envs" / ENV / "suites" / "own-work-smoke.profile.yaml"
    )
    assert suite_file.is_file()
    assert profile_file.is_file()
    assert plain_yaml.problems(suite_file.read_text(encoding="utf-8")) == []
    assert plain_yaml.problems(profile_file.read_text(encoding="utf-8")) == []
    loaded_profile = gate.load_profile(profile_file)
    assert loaded_profile["margin"] == 0.1
    assert loaded_profile["anchors"] == ["cap-fix-median"]


def test_edit_prices_remove_reverts_to_unknown_never_zero(tmp_path: Path) -> None:
    """End-to-end: removing the last price via remove_price leaves prices.yaml empty ({}) and gates cost to 'unknown' (never $0)."""
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    changes_vol.mkdir()

    base_release = _make_release_zip(releases_vol)
    existing_prices = (
        "claude-sonnet-5-5:\n"
        "  input: 3.0\n"
        "  cache_read: 0.3\n"
        "  output: 15.0\n"
        "  kind: list\n"
        '  source: "contracted"\n'
    ).encode("utf-8")
    digest = _make_installed_inputs(inputs_vol, extra_files={f"evals/harbor/envs/{ENV}/prices.yaml": existing_prices})

    installed_prices_file = inputs_vol / ENV / digest / "evals" / "harbor" / "envs" / ENV / "prices.yaml"
    before_prices = gate.load_prices(installed_prices_file)
    history = [
        {
            "model": "test_cat.cap_gateway.coding_default",
            "suite": "suites/calibrated.yaml",
            "destination_models": ["claude-sonnet-5-5"],
            "reward_valid": True,
            "reward": 1.0,
            "input_tokens": 100_000,
            "cache_tokens": 20_000,
            "output_tokens": 10_000,
            "duration_sec": 45.0,
        }
        for _ in range(3)
    ]
    before_preview = cost_preview.preview(
        tasks=5,
        attempts=1,
        model="test_cat.cap_gateway.coding_default",
        prices=before_prices,
        history=history,
    )
    assert before_preview["known"] is True
    assert before_preview["estimated_median_usd"] is not None and before_preview["estimated_median_usd"] > 0
    assert gate.trial_cost(history[0], before_prices) is not None

    res = draft_change.draft_change(
        action="edit_prices",
        env=ENV,
        change_id="remove-price-1",
        base_release=base_release,
        installed_digest=digest,
        edits_json=json.dumps([{"op": "remove_price", "model": "claude-sonnet-5-5"}]),
        releases_volume=releases_vol,
        inputs_volume=inputs_vol,
        changes_volume=changes_vol,
    )
    assert res["ok"] is True
    prices_file = changes_vol / "remove-price-1" / "files" / "evals" / "harbor" / "envs" / ENV / "prices.yaml"
    after_prices = gate.load_prices(prices_file)
    assert after_prices == {}
    assert yaml.safe_load(prices_file.read_text(encoding="utf-8")) == {}

    # Gate cost calculation path with empty mapping -> "unknown" / None, NEVER $0 / $0.00!
    after_preview = cost_preview.preview(
        tasks=5,
        attempts=1,
        model="test_cat.cap_gateway.coding_default",
        prices=after_prices,
        history=history,
    )
    assert after_preview["known"] is False
    assert after_preview["display"] == "unknown"
    assert "$0" not in after_preview["display"]
    assert after_preview["estimated_median_usd"] is None
    assert after_preview["estimated_p75_usd"] is None
    assert after_preview["per_trial_median_usd"] is None
    assert "claude-sonnet-5-5 has no price in prices.yaml" in after_preview["reason"]

    assert gate.trial_cost(history[0], after_prices) is None
    summary = gate.trial_summary([{**r, "minutes": 0.75} for r in history], after_prices)
    assert summary["cost"] is None
    assert summary["cost_per_pass"] is None


def test_survivor_p5_p6_p7_p9_prices_bounds_and_absent_remove(tmp_path: Path) -> None:
    """Explicit unit tests killing P5 (kind required), P6 (source required), P7 (absent remove_price refused), and P9 (op-count cap)."""
    # P5: kind is required and must be 'fitted' or 'list' (no silent default to 'list').
    for kind_val in ("fitted", "list"):
        parsed = draft_change._parse_edit_prices_payload(
            json.dumps([
                {
                    "op": "set_price",
                    "model": "claude-sonnet-5-5",
                    "input_per_1m_usd": 3.0,
                    "output_per_1m_usd": 15.0,
                    "kind": kind_val,
                    "source": "contracted",
                }
            ])
        )
        assert parsed[0]["kind"] == kind_val

    for bad_kind_entry in [
        {"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "source": "x"},
        {"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": None, "source": "x"},
        {"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": "", "source": "x"},
        {"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": "vendor", "source": "x"},
        {"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": 123, "source": "x"},
    ]:
        with pytest.raises(ValueError, match=r"kind"):
            draft_change._parse_edit_prices_payload(json.dumps([bad_kind_entry]))

    # P6: source is required and cannot be missing or blank.
    for bad_source_entry in [
        {"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": "list"},
        {"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": "list", "source": None},
        {"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": "list", "source": ""},
        {"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": "list", "source": "   "},
    ]:
        with pytest.raises(ValueError, match=r"source"):
            draft_change._parse_edit_prices_payload(json.dumps([bad_source_entry]))

    # P9: op-count cap enforced (50 allowed, 51 refused well under MAX_EDITS_BYTES).
    ops_50 = [{"op": "remove_price", "model": f"m-{i}"} for i in range(draft_change.MAX_EDITS_OPS)]
    assert len(draft_change._parse_edit_prices_payload(json.dumps(ops_50))) == draft_change.MAX_EDITS_OPS
    ops_51 = [{"op": "remove_price", "model": f"m-{i}"} for i in range(draft_change.MAX_EDITS_OPS + 1)]
    assert len(json.dumps(ops_51).encode("utf-8")) < draft_change.MAX_EDITS_BYTES
    with pytest.raises(ValueError, match=r"exceeds 50 operations"):
        draft_change._parse_edit_prices_payload(json.dumps(ops_51))

    # P7: remove_price on an absent model is refused (both standalone and combined with a valid set_price, never a silent no-op).
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    changes_vol.mkdir()
    base_release = _make_release_zip(releases_vol)
    digest = _make_installed_inputs(inputs_vol)

    for cid, ops_payload in [
        ("absent-rm-1", [{"op": "remove_price", "model": "absent-model"}]),
        (
            "absent-rm-2",
            [
                {
                    "op": "set_price",
                    "model": "claude-sonnet-5-5",
                    "input_per_1m_usd": 3.0,
                    "output_per_1m_usd": 15.0,
                    "kind": "list",
                    "source": "contracted",
                },
                {"op": "remove_price", "model": "absent-model"},
            ],
        ),
    ]:
        with pytest.raises(ValueError, match=r"not in prices\.yaml"):
            draft_change.draft_change(
                action="edit_prices",
                env=ENV,
                change_id=cid,
                base_release=base_release,
                installed_digest=digest,
                edits_json=json.dumps(ops_payload),
                releases_volume=releases_vol,
                inputs_volume=inputs_vol,
                changes_volume=changes_vol,
            )


def test_survivor_p12_p13_t1_t7_margin_bounds_and_gate_weakening_warnings(tmp_path: Path) -> None:
    """Explicit unit tests killing P12, P13, T1, T7, margin >= 0.001 floor, and all 3 gate-weakening cases vs tightening."""
    # P13: lower bound <= 0 refused as non-positive (> 0).
    for non_pos in (0, 0.0, -0.01, -1):
        with pytest.raises(ValueError, match=r"profile\.margin must be a positive number \(> 0\)"):
            draft_change._parse_edit_eval_suite_payload(
                json.dumps({"suite_name": "ok-suite", "profile": {"margin": non_pos}})
            )

    # Margin floor < 0.001 refused so Python and TS float formatting can never diverge on tiny floats.
    for tiny in (1e-9, 0.00001, 0.000999):
        with pytest.raises(ValueError, match=r"between 0\.001 \(inclusive\) and 1 \(exclusive\)"):
            draft_change._parse_edit_eval_suite_payload(
                json.dumps({"suite_name": "ok-suite", "profile": {"margin": tiny}})
            )

    # P12 & T1: upper bound >= 1 refused (exact boundary 1 / 1.0 tested).
    for ge_one in (1, 1.0, 1.0001, 2.0):
        with pytest.raises(ValueError, match=r"between 0\.001 \(inclusive\) and 1 \(exclusive\)"):
            draft_change._parse_edit_eval_suite_payload(
                json.dumps({"suite_name": "ok-suite", "profile": {"margin": ge_one}})
            )

    # T7: valid margin in [0.001, 1) is preserved and never silently dropped.
    for valid_m in (0.001, 0.01, 0.1, 0.99):
        parsed = draft_change._parse_edit_eval_suite_payload(
            json.dumps({"suite_name": "ok-suite", "profile": {"margin": valid_m}})
        )
        assert parsed["profile"] is not None
        assert parsed["profile"]["margin"] == valid_m

    # Gate-weakening detection: raising margin, removing margin, changing kind -> regression, vs tightening/lowering margin.
    releases_vol = tmp_path / "releases"
    inputs_vol = tmp_path / "inputs"
    changes_vol = tmp_path / "changes"
    changes_vol.mkdir()
    base_release = _make_release_zip(releases_vol)
    old_profile_bytes = b'margin: 0.05\nkind: "capability"\nanchors:\n  - "cap-fix-median"\n'
    digest = _make_installed_inputs(
        inputs_vol,
        extra_files={f"evals/harbor/envs/{ENV}/suites/own-work.profile.yaml": old_profile_bytes},
    )
    rel_changes = draft_change._load_verified_changes_module(
        draft_change._extract_verified_release(releases_vol, base_release, tmp_path / "verified_rel")
    )
    installed_dir = inputs_vol / ENV / digest
    applied_tree = rel_changes.read_tree(installed_dir, ENV, (installed_dir / "INPUTS").read_bytes())

    def _draft_profile(cid: str, profile_obj: dict) -> tuple[dict, list[str]]:
        res = draft_change.draft_change(
            action="edit_eval_suite",
            env=ENV,
            change_id=cid,
            base_release=base_release,
            installed_digest=digest,
            edits_json=json.dumps({"suite_name": "own-work", "profile": profile_obj}),
            releases_volume=releases_vol,
            inputs_volume=inputs_vol,
            changes_volume=changes_vol,
        )
        chg = rel_changes.load_change(changes_vol / cid, ENV)
        new_tree = rel_changes.apply_change(applied_tree, base_release, chg, base_release, set(), env=ENV)
        rep = rel_changes.report(applied_tree, new_tree, ENV, load_yaml=yaml.safe_load)
        rep_stdlib = rel_changes.report(applied_tree, new_tree, ENV, load_yaml=None)
        assert rep == rep_stdlib
        return res, rep

    # (a) Raising margin (looser gate): 0.05 -> 0.1
    res_raise, rep_raise = _draft_profile("weaken-raise", {"margin": 0.1, "kind": "capability"})
    assert res_raise["gate_weakening_warnings"] == ["This weakens the gate: margin 0.05 → 0.1"]
    assert any("[This weakens the gate: margin 0.05 → 0.1]" in line for line in rep_raise), rep_raise

    # (b) Removing margin: 0.05 -> none
    res_remove, rep_remove = _draft_profile("weaken-remove", {"anchors": ["cap-fix-median"], "kind": "capability"})
    assert res_remove["gate_weakening_warnings"] == ["This weakens the gate: margin 0.05 → none"]
    assert any("[This weakens the gate: margin 0.05 → none]" in line for line in rep_remove), rep_remove

    # (c) Changing kind to regression: capability -> regression
    expected_reg_warn = (
        "This weakens the gate: kind capability → regression — "
        "Safe and Better can't be shown; regression suites only catch Worse and Broken"
    )
    res_reg, rep_reg = _draft_profile("weaken-regression", {"margin": 0.05, "kind": "regression"})
    assert res_reg["gate_weakening_warnings"] == [expected_reg_warn]
    assert any(f"[{expected_reg_warn}]" in line for line in rep_reg), rep_reg

    # Non-weakening: lowering margin 0.05 -> 0.02 (tighter gate) MUST NOT emit "This weakens the gate"
    res_lower, rep_lower = _draft_profile("tighten-lower", {"margin": 0.02, "kind": "capability"})
    assert res_lower["gate_weakening_warnings"] == []
    assert all("This weakens the gate" not in line for line in rep_lower), rep_lower


def test_edit_prices_legacy_malformed_entries_raise_value_error_not_key_error(tmp_path: Path) -> None:
    """Legacy/malformed existing prices.yaml entries missing required keys raise ValueError (never KeyError/TypeError)."""
    releases_vol = tmp_path / "releases"
    base_release = _make_release_zip(releases_vol)

    for idx, bad_existing in enumerate([
        b'legacy-model:\n  input: 3.0\n  cache_read: 0.3\n  output: 15.0\n  source: "old"\n',  # missing kind
        b'legacy-model:\n  input: 3.0\n  output: 15.0\n  kind: "list"\n  source: "old"\n',     # missing cache_read
        b'legacy-model:\n  input: 3.0\n  cache_read: 0.3\n  kind: "list"\n  source: "old"\n',  # missing output
        b'legacy-model: "not-a-dict"\n',                                                        # non-mapping entry
        b'legacy-model:\n  input: 3.0\n  cache_read: 0.3\n  output: 0.0\n  kind: "list"\n  source: "old"\n',  # $0 output
    ]):
        sub = tmp_path / f"case-{idx}"
        inputs_vol = sub / "inputs"
        changes_vol = sub / "changes"
        changes_vol.mkdir(parents=True)
        digest = _make_installed_inputs(inputs_vol, extra_files={f"evals/harbor/envs/{ENV}/prices.yaml": bad_existing})
        with pytest.raises(ValueError, match=r"prices\.yaml"):
            draft_change.draft_change(
                action="edit_prices",
                env=ENV,
                change_id=f"legacy-bad-{idx}",
                base_release=base_release,
                installed_digest=digest,
                edits_json=json.dumps([
                    {
                        "op": "set_price",
                        "model": "claude-sonnet-5-5",
                        "input_per_1m_usd": 3.0,
                        "output_per_1m_usd": 15.0,
                        "kind": "list",
                        "source": "contracted",
                    }
                ]),
                releases_volume=releases_vol,
                inputs_volume=inputs_vol,
                changes_volume=changes_vol,
            )


@pytest.mark.parametrize(
    "bad_payload,msg_re",
    [
        ("[]", r"non-empty JSON array"),
        (json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": 0, "output_per_1m_usd": 1, "kind": "list", "source": "x"}]), r"input_per_1m_usd must be a positive number"),
        (json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": -1, "output_per_1m_usd": 1, "kind": "list", "source": "x"}]), r"input_per_1m_usd must be a positive number"),
        (json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": 3.0, "output_per_1m_usd": 0, "kind": "list", "source": "x"}]), r"output_per_1m_usd must be a positive number"),
        (json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": 3.0, "output_per_1m_usd": 0.0, "kind": "list", "source": "x"}]), r"output_per_1m_usd must be a positive number"),
        (json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": 3.0, "output_per_1m_usd": -1.5, "kind": "list", "source": "x"}]), r"output_per_1m_usd must be a positive number"),
        (json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 1, "cache_read_per_1m_usd": -0.1, "kind": "list", "source": "x"}]), r"non-negative"),
        (json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": True, "output_per_1m_usd": 1, "kind": "list", "source": "x"}]), r"finite number"),
        (json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": "1.0", "output_per_1m_usd": 1, "kind": "list", "source": "x"}]), r"finite number"),
        ('[{"op":"set_price","model":"m1","input_per_1m_usd":NaN,"output_per_1m_usd":1,"kind":"list","source":"x"}]', r"NaN|finite|JSON"),
        (json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": "list", "source": "x", "extra": 1}]), r"unknown keys"),
        (json.dumps([{"op": "set_price", "model": "m\u200b1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": "list", "source": "x"}]), r"U\+200B"),
        (json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": "list", "source": "x\U000f0001"}]), r"U\+F0001"),
        (json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": "list", "source": "x\U000e0001"}]), r"U\+E0001"),
        (json.dumps([{"op": "set_price", "model": "m1", "input_per_1m_usd": 1, "output_per_1m_usd": 2, "kind": "list", "source": "x\U000e0010"}]), r"U\+E0010"),
        (json.dumps([{"op": "remove_price", "model": "m1", "extra": 1}]), r"unknown keys"),
    ],
)
def test_edit_prices_rejects_invalid_and_invisible_inputs(bad_payload: str, msg_re: str) -> None:
    with pytest.raises(ValueError, match=msg_re):
        draft_change._parse_edit_prices_payload(bad_payload)


@pytest.mark.parametrize(
    "bad_payload,msg_re",
    [
        (json.dumps({"suite_name": "bad.name", "suite": {"tasks": [{"path": "tasks/cap-fix-median"}]}}), r"suite_name"),
        (json.dumps({"suite_name": "../escape", "suite": {"tasks": [{"path": "tasks/cap-fix-median"}]}}), r"suite_name"),
        (json.dumps({"suite_name": "ok-suite"}), r"at least one"),
        (json.dumps({"suite_name": "ok-suite", "suite": {"tasks": [{"path": "tasks/cap-fix-median"}], "user_agent": {}}}), r"disallowed keys"),
        (json.dumps({"suite_name": "ok-suite", "suite": {"tasks": [{"path": "./tasks/cap-fix-median"}]}}), r"shortest relative path"),
        (json.dumps({"suite_name": "ok-suite", "suite": {"tasks": [{"path": "../other/task"}]}}), r"outside allowed task folders"),
        (json.dumps({"suite_name": "ok-suite", "suite": {"tasks": [{"path": "tasks/cap-fix-median", "name": "org/pkg"}]}}), r"exactly one"),
        (json.dumps({"suite_name": "ok-suite", "suite": {"tasks": [{"name": "org/pkg\u200b"}]}}), r"U\+200B"),
        (json.dumps({"suite_name": "ok-suite", "profile": {"work_types": {"unassigned": {"weight": 1, "tasks": ["a"]}}}}), r"reserved"),
        (json.dumps({"suite_name": "ok-suite", "profile": {"margin": 1.5}}), r"between 0\.001 \(inclusive\) and 1 \(exclusive\)"),
        (json.dumps({"suite_name": "ok-suite", "profile": {"margin": 0.0001}}), r"between 0\.001 \(inclusive\) and 1 \(exclusive\)"),
        (json.dumps({"suite_name": "ok-suite", "profile": {"kind": "smoke"}}), r"profile\.kind must be 'capability' or 'regression'"),
        (json.dumps({"suite_name": "ok-suite", "profile": {"kind": "invalid"}}), r"profile\.kind must be 'capability' or 'regression'"),
        (json.dumps({"suite_name": "ok-suite", "profile": {"kind": ""}}), r"profile\.kind must be 'capability' or 'regression'"),
        (json.dumps({"suite_name": "ok-suite", "profile": {"kind": 123}}), r"profile\.kind must be 'capability' or 'regression'"),
        (json.dumps({"suite_name": "ok-suite", "profile": {"kind": None}}), r"profile\.kind must be 'capability' or 'regression'"),
        (json.dumps({"suite_name": "ok-suite", "profile": {"anchors": ["a\x85b"]}}), r"U\+0085"),
        (json.dumps({"suite_name": "ok-suite", "profile": {"anchors": ["a\ue000b"]}}), r"U\+E000"),
    ],
)
def test_edit_eval_suite_rejects_invalid_and_invisible_inputs(bad_payload: str, msg_re: str) -> None:
    with pytest.raises(ValueError, match=msg_re):
        draft_change._parse_edit_eval_suite_payload(bad_payload)


def test_python_ts_parity_for_prices_and_suites() -> None:
    """Keep Python draft_change.py regexes/roots aligned with TypeScript input-edits.ts."""
    ts_src = TS_INPUT_EDITS.read_text(encoding="utf-8")

    for name, py_re in [
        ("PRICE_MODEL_KEY_RE", draft_change.PRICE_MODEL_KEY_RE),
        ("SUITE_NAME_RE", draft_change.SUITE_NAME_RE),
        ("EVAL_HUB_NAME_RE", draft_change.EVAL_HUB_NAME_RE),
        ("EVAL_REGISTRY_NAME_RE", draft_change.EVAL_REGISTRY_NAME_RE),
    ]:
        m = re.search(rf"export const {name} = /\^(.+?)\$/;", ts_src)
        assert m is not None, f"missing {name} in input-edits.ts"
        ts_pattern = "^" + m.group(1).replace(r"\/", "/") + "$"
        assert py_re.pattern == ts_pattern, f"{name} mismatch: py={py_re.pattern!r} ts={ts_pattern!r}"

    assert "EVAL_TASK_ROOTS = ['evals/harbor/tasks/', 'evals/kit-tests/tasks/']" in ts_src
    assert f"MIN_PROFILE_MARGIN = {draft_change.MIN_PROFILE_MARGIN};" in ts_src
    assert draft_change.GATE_WEAKENING_REGRESSION_NOTE in ts_src
