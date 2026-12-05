"""E6 (Suite Planner): golden tests G1-G12 and all §4 refuse/warn rules from planner-spec-v1.1.md.

Stage 2 calls the installed gate functions directly (gate.differences, gate.stable_failures,
gate.suite_informativeness, gate.ladder) — never a re-implementation. Seeds and B are pinned here.
"""

from __future__ import annotations

import math
from pathlib import Path

import gate
import pytest
from cap_harbor import plan_suite as ps

PINNED_SEED = 20261203
B_STD = 2000
B_TIGHT = 4000
B_NULL = 10_000


def test_g1_and_g7_decide_wl93_and_stage1_closed_form():
    """G1 + G7: WL93, additive_clipped c=0.20, sd=0.10, k=5, power=0.80, alpha=0.05.
    Expected: theta_W = 0.0355 (+/-0.001), sigma_d = 0.109, rho = 0.326 (+/-0.006),
    Stage 1 n0 = 74 (exact), Stage 2 n80 in 60..64, G5 P(Better) at n=16 = 11.6% (+/-2.2%)."""
    res = ps.plan_decide(
        pool_mixture=ps.POOL_WL93,
        effect_shape="additive_clipped",
        c=0.20,
        sd=0.10,
        k=5,
        power=0.80,
        alpha=0.05,
        margin=0.10,
        margin_rationale="Pre-registered 10-point bound.",
        B=B_TIGHT,
        seed=PINNED_SEED + 100,
    )
    assert abs(res["theta_w"] - 0.0355) <= 0.001
    assert abs(res["sigma_d"] - 0.109) <= 0.003
    assert abs(res["rho"] - 0.326) <= 0.006
    # G7: exact Stage 1 formula ceil((z_0.975 + z_0.80) / rho)^2 = 74 at rho=0.326.
    z_sum = ps._norm_ppf(0.975) + ps._norm_ppf(0.80)
    assert math.ceil((z_sum / 0.326) ** 2) == 74
    assert 72 <= res["n_stage1_upper"] <= 76
    assert res["n_stage1_label"] == "upper estimate (Stage 1)"
    # G1 Stage 2 n80: 60..64
    assert 60 <= res["n"] <= 64, f"G1 n80={res['n']} curve={res['curve']}"
    assert res["n_ci_95"][0] is not None and res["n_ci_95"][1] is not None
    assert res["n_ci_95"][0] <= res["n"] <= res["n_ci_95"][1]
    # G5: P(Better) at n=16 = 11.6% (+/- 2.2%)
    assert abs(res["p_better_at_16"] - 0.116) <= 0.022, f"G5 p_at_16={res['p_better_at_16']}"


def test_g2_decide_allceil():
    """G2: ALLCEIL (1.0 U(0.95, 1.0)), c=0.20, sd=0.10 -> rho ~ 0.314, n80 in 64..71."""
    res = ps.plan_decide(
        pool_mixture=ps.POOL_ALLCEIL,
        effect_shape="additive_clipped",
        c=0.20,
        sd=0.10,
        k=5,
        power=0.80,
        alpha=0.05,
        margin=0.10,
        margin_rationale="Pre-registered 10-point bound.",
        B=B_STD,
        seed=PINNED_SEED + 2,
    )
    assert abs(res["rho"] - 0.314) <= 0.008
    assert 64 <= res["n"] <= 71, f"G2 n80={res['n']} curve={res['curve']}"


def test_g3_decide_wl93_ceil_exact_1():
    """G3: WL93 with ceiling U(1, 1), c=0.20, sd=0.10 -> theta_W = 0.0131 (+/-0.001), n80 in 290..325."""
    res = ps.plan_decide(
        pool_mixture=ps.POOL_WL93_CEIL1,
        effect_shape="additive_clipped",
        c=0.20,
        sd=0.10,
        k=5,
        power=0.80,
        alpha=0.05,
        margin=0.10,
        margin_rationale="Pre-registered 10-point bound.",
        B=B_TIGHT,
        seed=PINNED_SEED + 300,
    )
    assert abs(res["theta_w"] - 0.0131) <= 0.001
    assert 290 <= res["n"] <= 325, f"G3 n80={res['n']} curve={res['curve']}"


def test_g4_decide_m2():
    """G4: M2 (0.60 / 0.30 / 0.10), c=0.20, sd=0.10 -> n80 in 29..32."""
    res = ps.plan_decide(
        pool_mixture=ps.POOL_M2,
        effect_shape="additive_clipped",
        c=0.20,
        sd=0.10,
        k=5,
        power=0.80,
        alpha=0.05,
        margin=0.10,
        margin_rationale="Pre-registered 10-point bound.",
        B=B_STD,
        seed=PINNED_SEED + 4,
    )
    assert 29 <= res["n"] <= 32, f"G4 n80={res['n']} curve={res['curve']}"


def test_g6_null_false_better_wl93_n16():
    """G6: null, WL93, n=16, anchors: [] -> false Better = 1.5% (+/- 0.6%) at B=10,000."""
    curve = ps._eval_gate_at_grid(
        [16],
        k=5,
        B=B_NULL,
        margin=0.10,
        seed=PINNED_SEED + 6,
        cal_counts=None,
        pool_mixture=ps.POOL_WL93,
        q_fn=None,
        anchors_mode="empty",
        mode="better",
    )
    assert abs(curve[16] - 0.015) <= 0.006, f"G6 false_better={curve[16]}"


def test_g8_and_g9_guard_anchors_conditioned_5_of_5():
    """G8: U(0.95, 1) conditioned on 5/5, d=0.15, detect=0.80 -> a=8 exact, detection ~ 80.6% (+/-2.5%), FA ~ 4.7% (+/-1%).
    G9: same, d=0.10, detect=0.80 -> a in 15..16."""
    g8 = ps.plan_guard(drop=0.15, detect=0.80, max_false_alarm=0.05, k=5, pool_mixture=ps.POOL_WL93)
    assert g8["a"] == 8
    assert abs(g8["detection_at_a"] - 0.806) <= 0.025
    assert abs(g8["false_alarm_at_a"] - 0.047) <= 0.010

    g9 = ps.plan_guard(drop=0.10, detect=0.80, max_false_alarm=0.05, k=5, pool_mixture=ps.POOL_WL93)
    assert g9["a"] in (15, 16)
    # Trade-off warning emitted when false alarm exceeds max_false_alarm, never silently cutting a!
    assert any("trade-off" in w for w in g9["warnings"])


def test_g10_and_g11_safe_null_random_16_full_ladder():
    """planner-spec-v1.1.md (259799e5) re-pins under Q-4 pooled boundary-tie gate:
    G10: SAFE, null, random-16, WL93, margin=0.10 -> P(Safe or Better) = 88.8% (+/-1.6%).
    G11: SAFE, null, random-16, MX, margin=0.10 -> P(Safe or Better) = 63.5% (+/-1.6%)."""
    g10 = ps.plan_safe(
        margin=0.10,
        margin_rationale="Pre-registered 10-point non-inferiority bound.",
        pool_mixture=ps.POOL_WL93,
        k=5,
        eval_at_n=16,
        B=B_TIGHT,
        seed=PINNED_SEED + 10,
    )
    assert abs(g10["p_safe_or_better"] - 0.888) <= 0.016, f"G10={g10['p_safe_or_better']}"

    g11 = ps.plan_safe(
        margin=0.10,
        margin_rationale="Pre-registered 10-point non-inferiority bound.",
        pool_mixture=ps.POOL_MX,
        k=5,
        eval_at_n=16,
        B=B_TIGHT,
        seed=PINNED_SEED + 11,
    )
    assert abs(g11["p_safe_or_better"] - 0.635) <= 0.016, f"G11={g11['p_safe_or_better']}"

    # §4 warning row (planner-spec-v1.1.md 259799e5): n*k < ceil(ln(0.025)/ln(1-margin)) warns.
    assert ps.min_boundary_tie_attempts(0.10) == 36
    assert ps.min_boundary_tie_attempts(0.05) == 72
    small_10 = ps.plan_safe(
        margin=0.10, margin_rationale="10pp bound", pool_mixture=ps.POOL_WL93, k=5, eval_at_n=6, B=200, pilot_draws=2000
    )
    assert any("cannot read Safe" in w and "36" in w for w in small_10["warnings"])
    ok_10 = ps.plan_safe(
        margin=0.10, margin_rationale="10pp bound", pool_mixture=ps.POOL_WL93, k=5, eval_at_n=8, B=200, pilot_draws=2000
    )
    assert not any("cannot read Safe" in w for w in ok_10["warnings"])
    small_05 = ps.plan_safe(
        margin=0.05, margin_rationale="5pp bound", pool_mixture=ps.POOL_WL93, k=5, eval_at_n=14, B=200, pilot_draws=2000
    )
    assert any("cannot read Safe" in w and "72" in w for w in small_05["warnings"])


def test_e6_signflip_meet_in_the_middle_and_fast_sim_exact_equivalence():
    """Meet-in-the-middle signflip_p is bit-identical to 2^m enumeration, and compute_p_when_nonnegative=False
    produces identical ladder rung and better verdicts across random runs."""
    import random

    rng = random.Random(99)
    for m in range(1, 13):
        vals = [rng.choice([-0.6, -0.4, -0.2, 0.2, 0.4, 0.6]) for _ in range(m)]
        mags = [abs(x) for x in vals]
        obs = sum(vals)
        brute = sum(
            1 for mask in range(1 << m) if sum(-v if (mask >> i) & 1 else v for i, v in enumerate(mags)) <= obs + 1e-12
        ) / (1 << m)
        assert gate.signflip_p(vals, seed=0) == brute

    for trial in range(100):
        base = {f"t{i}": (rng.randint(0, 5), 5) for i in range(12)}
        cand = {f"t{i}": (rng.randint(0, 5), 5) for i in range(12)}
        d = gate.differences(cand, base)
        st = gate.stable_failures(cand, base, anchors=set())
        info = gate.suite_informativeness(cand, base)
        c_full = gate.ladder(gaps=[], has_baseline=True, hack_trials=0, stable_broken=st, d=d, seed=trial, margin=0.10, informativeness=info)
        c_fast = gate.ladder(
            gaps=[], has_baseline=True, hack_trials=0, stable_broken=st, d=d, seed=trial, margin=0.10,
            informativeness=info, compute_p_when_nonnegative=False,
        )
        assert (c_full["rung"], c_full["better"]) == (c_fast["rung"], c_fast["better"])


def test_g12_refuses_missing_anchors_and_all_section_4_refuse_warn_rules(tmp_path: Path):
    """G12 + all §4 refuse/warn rules + planner profile loads cleanly through gate.load_profile."""
    # G12: missing anchors key on DECIDE or DIAGNOSE is refused.
    with pytest.raises(ValueError, match="anchors"):
        ps.plan_decide(
            pool_mixture=ps.POOL_WL93, target_gain=0.03, margin=0.10, anchors_specified=False, B=200, pilot_draws=2000
        )
    with pytest.raises(ValueError, match="anchors"):
        ps.plan_diagnose(anchors_specified=False)

    # §4 rule 1: no margin refused.
    with pytest.raises(ValueError, match="margin"):
        ps.plan_decide(pool_mixture=ps.POOL_WL93, target_gain=0.03, margin=None, B=200, pilot_draws=2000)

    # §4 rule 2: SAFE with empty margin_rationale refused.
    with pytest.raises(ValueError, match="margin_rationale"):
        ps.plan_safe(margin=0.10, margin_rationale="   ", pool_mixture=ps.POOL_WL93, eval_at_n=16, B=200, pilot_draws=2000)

    # §4 rule 4: DECIDE on tuned/filtered suite refused.
    with pytest.raises(ValueError, match="tuned or filtered"):
        ps.plan_decide(pool_mixture=ps.POOL_WL93, target_gain=0.03, suite_tuned_or_filtered=True, B=200, pilot_draws=2000)

    # §4 rule 5 + v1.1 change 3: <16 calibrated tasks or missing sample_manifest refused without allow_preview.
    with pytest.raises(ValueError, match="at least 16"):
        ps.plan_decide(calibration_counts=[5] * 10, target_gain=0.03, B=200, pilot_draws=2000)
    with pytest.raises(ValueError, match="sample_manifest"):
        ps.plan_decide(calibration_counts=[5] * 20, target_gain=0.03, B=200, pilot_draws=2000)

    # Labelled preview allowed when allow_preview=True, and 16..27 tasks + k!=5 + >10% invalid + tight budget warn.
    manifest = {"seed": "2026-12-03", "draw_count": 1, "selection_rule": "uniform_without_replacement_by_rank"}
    cal_20 = [5] * 14 + [3] * 3 + [1] * 2 + [0]
    res = ps.plan_decide(
        calibration_counts=cal_20,
        sample_manifest=manifest,
        target_gain_per_task=0.20,
        k=3,
        budget_trials_per_arm=30,
        invalid_trial_share=0.15,
        margin=0.10,
        margin_rationale="Pre-registered 10-point value bound.",
        pilot_draws=5000,
        B=200,
        seed=PINNED_SEED + 12,
    )
    joined_warnings = " | ".join(res["warnings"])
    assert "wide n interval" in joined_warnings
    assert "k=3" in joined_warnings
    assert "invalid-trial share" in joined_warnings
    assert "exceeds budget" in joined_warnings
    assert "repeats with probability" in joined_warnings
    assert res["target_gain_per_task"] == 0.20 and res["theta_w"] > 0

    # Anchor < 15 clean trials warns.
    guard_warn = ps.plan_guard(anchor_records=[(5, 5), (5, 5)], drop=0.15, detect=0.80)
    assert any("fewer than 15 clean trials" in w for w in guard_warn["warnings"])

    # Planner-written profile loads cleanly through gate.load_profile and is plain YAML.
    prof_path = tmp_path / "value.profile.yaml"
    loaded = ps.write_profile_yaml(res["profile_fields"], prof_path)
    assert loaded["anchors"] == []
    assert loaded["suite_role"] == "value"
    assert loaded["margin"] == 0.10
    assert loaded["pre_registration_digest"] == res["pre_registration_digest"]
    assert gate.load_profile(prof_path) == loaded


def test_write_profile_quotes_all_string_scalars_for_all_16_hex_digest_prefixes(tmp_path: Path):
    """WP0.1: write_profile_yaml reuses draft_change.dump_plain_yaml so all 16 hex prefixes 0-9a-f pass
    plain_yaml.problems and gate.load_profile."""
    from cap_harbor import plain_yaml

    for first_char in "0123456789abcdef":
        digest = first_char + "849702cd8f821cdc215599b46bb07c7a31e134f263aaa7986f16ac849a72695"
        assert len(digest) == 64
        profile_fields = {
            "anchors": [],
            "margin": 0.10,
            "margin_rationale": "Pre-registered 10-point bound.",
            "target_gain": 0.05,
            "power": 0.80,
            "suite_role": "value",
            "pre_registration_digest": digest,
            "sample_manifest": {
                "seed": f"{first_char}1234-seed",
                "draw_count": 1,
                "selection_rule": "uniform_without_replacement_by_rank",
                "window_start": "2026-12-01T00:00:00Z",
                "window_end": "2026-12-04T00:00:00Z",
                "eligible_population_digest": digest,
            },
        }
        p = tmp_path / f"prof-{first_char}.profile.yaml"
        loaded = ps.write_profile_yaml(profile_fields, p)
        raw = p.read_text(encoding="utf-8")
        assert plain_yaml.problems(raw) == []
        assert f'pre_registration_digest: "{digest}"' in raw
        assert loaded["pre_registration_digest"] == digest
        assert gate.load_profile(p) == loaded


def test_standin_pool_sets_preview_only_and_refusal_messages_drop_stale_broken_rates():
    """WP0.3: stand-in named pools always set preview_only=True with a warning; anchors refusal messages drop stale rates."""
    res_d = ps.plan_decide(pool_mixture=ps.POOL_WL93, target_gain=0.05, margin=0.10, pilot_draws=2000, B=60)
    assert res_d["preview_only"] is True
    assert any("stand-in pool mixture" in w for w in res_d["warnings"])

    res_s = ps.plan_safe(
        margin=0.10, margin_rationale="10pp bound", pool_mixture=ps.POOL_WL93, eval_at_n=16, pilot_draws=2000, B=60
    )
    assert res_s["preview_only"] is True
    assert any("stand-in pool mixture" in w for w in res_s["warnings"])

    with pytest.raises(ValueError) as exc_d:
        ps.plan_decide(pool_mixture=ps.POOL_WL93, target_gain=0.05, margin=0.10, anchors_specified=False, pilot_draws=500, B=20)
    assert "27-55%" not in str(exc_d.value)

    with pytest.raises(ValueError) as exc_diag:
        ps.plan_diagnose(anchors_specified=False)
    assert "46-51%" not in str(exc_diag.value)


def test_quickstart_decide_command_end_to_end_through_write_profile_plain_yaml_and_gate(
    tmp_path: Path, capsys, monkeypatch: pytest.MonkeyPatch
):
    """Fix 1A+1B: exact docs/quickstart.md:779-780 decide shape produces a digit-leading digest;
    without --sample-manifest it is refused, and with --sample-manifest it writes valid plain YAML -> gate.load_profile."""
    import json

    from cap_harbor import plain_yaml

    monkeypatch.setattr(ps, "DEFAULT_STAGE2_B", 80)
    monkeypatch.setattr(ps, "DEFAULT_PILOT_DRAWS", 5000)

    manifest_file = tmp_path / "ranked_manifest.json"
    manifest_file.write_text(
        json.dumps({
            "suite_name": "org-value",
            "sample_manifest": {
                "seed": "2026-12-03-seed",
                "draw_count": 1,
                "selection_rule": "uniform_without_replacement_by_rank",
                "window_start": "2026-12-01T00:00:00Z",
                "window_end": "2026-12-04T00:00:00Z",
            },
        }),
        encoding="utf-8",
    )

    # Exact quickstart shape WITHOUT sample_manifest MUST be refused when writing a suite_role=value profile.
    unseeded_path = tmp_path / "unseeded.profile.yaml"
    with pytest.raises(ValueError, match="sample_manifest"):
        ps.main([
            "--job", "decide", "--pool", "WL93", "--target-gain", "0.05",
            "--margin", "0.10", "--power", "0.80", "--k", "5",
            "--write-profile", str(unseeded_path),
        ])
    assert not unseeded_path.exists()

    # Same quickstart shape WITH --sample-manifest writes valid plain YAML even when pre_registration_digest starts with 0-9.
    out_path = tmp_path / "quickstart.profile.yaml"
    ps.main([
        "--job", "decide", "--pool", "WL93", "--target-gain", "0.05",
        "--margin", "0.10", "--power", "0.80", "--k", "5",
        "--sample-manifest", str(manifest_file),
        "--write-profile", str(out_path),
    ])
    stdout_doc = json.loads(capsys.readouterr().out)
    assert out_path.is_file()
    raw = out_path.read_text(encoding="utf-8")
    assert plain_yaml.problems(raw) == []
    loaded = gate.load_profile(out_path)
    assert loaded["suite_role"] == "value"
    assert loaded["margin"] == 0.10
    assert loaded["pre_registration_digest"] == stdout_doc["pre_registration_digest"]
    assert loaded["sample_manifest"]["seed"] == "2026-12-03-seed"


def test_write_profile_supports_guard_and_safe_and_refuses_unseeded_safe_value(
    tmp_path: Path, capsys, monkeypatch: pytest.MonkeyPatch
):
    """Fix 1C: plan_guard and plan_safe emit profile_fields so --write-profile writes valid guard and seeded-safe profiles."""
    import json

    from cap_harbor import plain_yaml

    monkeypatch.setattr(ps, "DEFAULT_STAGE2_B", 80)
    monkeypatch.setattr(ps, "DEFAULT_PILOT_DRAWS", 5000)

    # 1. --job guard --write-profile writes a valid guard profile (passes plain_yaml + gate.load_profile).
    guard_path = tmp_path / "guard.profile.yaml"
    ps.main([
        "--job", "guard", "--pool", "WL93", "--drop", "0.15", "--detect", "0.80",
        "--margin", "0.10", "--margin-rationale", "Guard 10-point bound.",
        "--write-profile", str(guard_path),
    ])
    guard_out = json.loads(capsys.readouterr().out)
    assert guard_path.is_file()
    assert plain_yaml.problems(guard_path.read_text(encoding="utf-8")) == []
    guard_loaded = gate.load_profile(guard_path)
    assert guard_loaded["suite_role"] == "guard"
    assert guard_loaded["margin"] == 0.10
    assert guard_loaded["pre_registration_digest"] == guard_out["pre_registration_digest"]

    # 2. --job safe --write-profile WITHOUT --sample-manifest is refused (never writes unseeded suite_role=value).
    safe_unseeded = tmp_path / "safe-unseeded.profile.yaml"
    with pytest.raises(ValueError, match="sample_manifest"):
        ps.main([
            "--job", "safe", "--pool", "WL93", "--margin", "0.10",
            "--margin-rationale", "10-point safe bound.",
            "--write-profile", str(safe_unseeded),
        ])
    assert not safe_unseeded.exists()

    # 3. --job safe --write-profile WITH --sample-manifest writes a valid value profile.
    manifest_file = tmp_path / "manifest.yaml"
    manifest_file.write_text(
        'seed: "0123-safe-seed"\ndraw_count: 1\nselection_rule: "uniform_without_replacement_by_rank"\n',
        encoding="utf-8",
    )
    safe_path = tmp_path / "safe.profile.yaml"
    ps.main([
        "--job", "safe", "--pool", "WL93", "--margin", "0.10",
        "--margin-rationale", "10-point safe bound.",
        "--sample-manifest", str(manifest_file),
        "--write-profile", str(safe_path),
    ])
    safe_out = json.loads(capsys.readouterr().out)
    assert safe_path.is_file()
    assert plain_yaml.problems(safe_path.read_text(encoding="utf-8")) == []
    safe_loaded = gate.load_profile(safe_path)
    assert safe_loaded["suite_role"] == "value"
    assert safe_loaded["anchors"] == []
    assert safe_loaded["pre_registration_digest"] == safe_out["pre_registration_digest"]
    assert safe_loaded["sample_manifest"]["seed"] == "0123-safe-seed"


def test_cli_calibration_counts_accepts_json_and_plain_yaml_and_rejects_invalid(
    tmp_path: Path, capsys, monkeypatch: pytest.MonkeyPatch
):
    """Fix 3: CLI exposes --calibration-counts (JSON and plain YAML) for decide/guard/safe and validates fail-closed."""
    import json

    monkeypatch.setattr(ps, "DEFAULT_STAGE2_B", 80)
    monkeypatch.setattr(ps, "DEFAULT_PILOT_DRAWS", 5000)

    # 1. Plain YAML list of [passes, total] pairs for --job guard.
    guard_cal = tmp_path / "guard_cal.yaml"
    guard_cal.write_text(
        "k_c: 5\ncounts:\n  - [5, 5]\n  - [5, 5]\n  - [15, 15]\n",
        encoding="utf-8",
    )
    ps.main(["--job", "guard", "--calibration-counts", str(guard_cal), "--drop", "0.15"])
    guard_doc = json.loads(capsys.readouterr().out)
    assert guard_doc["mode"] == "per_anchor_records"
    assert guard_doc["a"] == 3

    # 2. JSON integer list + sample_manifest for --job decide.
    cal_json = tmp_path / "cal.json"
    cal_json.write_text(json.dumps([5] * 14 + [3] * 3 + [1] * 2 + [0]), encoding="utf-8")
    manifest_json = tmp_path / "manifest.json"
    manifest_json.write_text(
        json.dumps({"seed": "9876-seed", "draw_count": 1, "selection_rule": "uniform_without_replacement_by_rank"}),
        encoding="utf-8",
    )
    prof = tmp_path / "cal-decide.profile.yaml"
    ps.main([
        "--job", "decide",
        "--calibration-counts", str(cal_json),
        "--k-c", "5",
        "--sample-manifest", str(manifest_json),
        "--target-gain", "0.05",
        "--margin", "0.10",
        "--write-profile", str(prof),
    ])
    decide_doc = json.loads(capsys.readouterr().out)
    assert decide_doc["job"] == "decide"
    assert decide_doc["preview_only"] is False
    assert prof.is_file()
    assert gate.load_profile(prof)["suite_role"] == "value"

    # 3. Fail-closed on invalid calibration counts (bool, passes > total, non-plain YAML anchor, symlink).
    bad_bool = tmp_path / "bad_bool.json"
    bad_bool.write_text("[true, 5]", encoding="utf-8")
    with pytest.raises(ValueError, match="bool"):
        ps.load_calibration_counts_file(bad_bool)

    bad_range = tmp_path / "bad_range.json"
    bad_range.write_text("[[6, 5]]", encoding="utf-8")
    with pytest.raises(ValueError, match="0 <= passes <= total"):
        ps.load_calibration_counts_file(bad_range)

    bad_yaml = tmp_path / "bad_anchor.yaml"
    bad_yaml.write_text("counts: &a\n  - 5\n", encoding="utf-8")
    with pytest.raises(ValueError, match="not plain YAML"):
        ps.load_calibration_counts_file(bad_yaml)

    sym = tmp_path / "sym.json"
    sym.symlink_to(cal_json)
    with pytest.raises(ValueError, match="symlink"):
        ps.load_calibration_counts_file(sym)
