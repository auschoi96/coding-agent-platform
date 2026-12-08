"""E6 (Suite Planner): golden tests G1-G12 and all §4 refuse/warn rules from planner-spec-v1.1.md.

Stage 2 calls the installed gate functions directly (gate.differences, gate.stable_failures,
gate.suite_informativeness, gate.ladder) — never a re-implementation. Seeds and B are pinned here.
"""

from __future__ import annotations

import json
import functools
import math
from pathlib import Path
from types import SimpleNamespace

import gate
import pytest
import yaml
from cap_harbor import plan_suite as ps
from conftest import REPO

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
    """H6-aligned guard sizing: with scaled anchor_fail_threshold(k) (3/5 at k=5, 5/20 at k=20),
    U(0.95, 1) conditioned on 5/5 at d=0.15, detect=0.80 yields a=45 (FA ~ 1.0%) at k=5 and a=10 (FA ~ 0.18%) at k=20;
    at d=0.10, k=5 requires more anchors while staying well under max_false_alarm=0.05."""
    g8 = ps.plan_guard(drop=0.15, detect=0.80, max_false_alarm=0.05, k=5, pool_mixture=ps.POOL_WL93)
    assert g8["a"] == 45
    assert abs(g8["detection_at_a"] - 0.802) <= 0.025
    assert g8["false_alarm_at_a"] <= 0.02

    g8_k20 = ps.plan_guard(drop=0.15, detect=0.80, max_false_alarm=0.05, k=20, pool_mixture=ps.POOL_WL93)
    assert g8_k20["a"] == 10
    assert abs(g8_k20["detection_at_a"] - 0.820) <= 0.025
    assert g8_k20["false_alarm_at_a"] <= 0.01

    g9 = ps.plan_guard(drop=0.10, detect=0.80, max_false_alarm=0.05, k=5, pool_mixture=ps.POOL_WL93)
    assert g9["a"] > g8["a"]
    assert g9["detection_at_a"] >= 0.80
    # When max_false_alarm is tighter than false_alarm_at_a, trade-off warning is emitted and a is never silently cut.
    g9_tight = ps.plan_guard(drop=0.10, detect=0.80, max_false_alarm=0.005, k=5, pool_mixture=ps.POOL_WL93)
    assert g9_tight["a"] == g9["a"]
    assert any("trade-off" in w for w in g9_tight["warnings"])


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


# Blocker 3: DECIDE sized from a calibration run's own counts (cap-plan-suite), with no hand-typed counts file.

RUN_TABLE = "cat.cap_evals.harbor_trials"
INTEGRITY_TABLE = "cat.cap_evals.harbor_integrity"
REVIEW_TABLE = "cat.cap_evals.integrity_review"
OWN_SUITE = "envs/dev/suites/own-work.yaml"


def _cal_row(run: str, trial: str, task: str, reward, *, valid: bool = True, dest=None, exc=None, suite: str = OWN_SUITE):
    return SimpleNamespace(
        run_id=run, trial_id=trial, task_name=task, reward=reward, reward_valid=valid, destination_models=dest,
        exception_type=exc, suite=suite,
    )


CAL_ROWS = [
    _cal_row("job-1", "t1", "a", 1.0, dest=["m1"]),
    _cal_row("job-1", "t2", "a", 0.0, dest=["m1"]),
    _cal_row("job-1", "t3", "a", 1.0, dest=["m1"]),  # hacked: a failure
    _cal_row("job-1", "t4", "a", None, valid=False),  # no valid reward: not counted
    _cal_row("job-1", "t5", "a", 1.0, dest=["m2"]),  # fallback model: not counted
    _cal_row("job-1", "t6", "b", 0.0, valid=False, exc="NonZeroAgentExitCodeError", dest=["m1"]),  # harness failure: a failure
    _cal_row("job-1", "t7", "canary-x", 1.0, dest=["m1"]),  # canary: left out
    _cal_row("job-1", "t8", "c", 1.0, dest=["m1"]),  # reviewer hack: a failure
]


def _own_suite_profile(code: Path) -> Path:
    suites = code / "envs" / "dev" / "suites"
    suites.mkdir(parents=True)
    (suites / "own-work.profile.yaml").write_text(
        'anchors: []\nmargin: 0.10\nmargin_rationale: "test"\ncanaries:\n- "canary-*"\n', encoding="utf-8",
    )
    return code


def test_calibration_counts_follow_gate_counting_rules(tmp_path: Path):
    code = _own_suite_profile(tmp_path / "harbor")
    got = ps.calibration_counts_from_rows(
        CAL_ROWS, run_id="job-1", suite_name="own-work", code_dir=str(code), hacked=frozenset({"t3", "t8"}),
    )
    assert got["counts"] == [(1, 3), (0, 1), (0, 1)]
    assert got["tasks"] == 3
    assert got["canary_tasks"] == ["canary-x"]
    assert got["trials"] == 8 and got["counted_trials"] == 6 and got["excluded_trials"] == 2
    assert got["hacked_trials"] == 2
    assert got["suite"] == OWN_SUITE


def test_calibration_refuses_another_suite_no_trials_and_a_bad_run_id(tmp_path: Path):
    code = _own_suite_profile(tmp_path / "harbor")
    other = [_cal_row("job-1", "t1", "a", 1.0, dest=["m1"], suite="envs/dev/suites/other.yaml")]
    with pytest.raises(ValueError, match="calibrate the value suite's own run"):
        ps.calibration_counts_from_rows(other, run_id="job-1", suite_name="own-work", code_dir=str(code))
    with pytest.raises(ValueError, match="no trials"):
        ps.calibration_counts_from_rows([], run_id="job-1", suite_name="own-work", code_dir=str(code))
    with pytest.raises(ValueError, match="invalid run_id"):
        ps.calibration_counts_from_rows(CAL_ROWS, run_id="1", suite_name="own-work", code_dir=str(code))


class _Col:
    def __init__(self, name: str) -> None:
        self.name = name

    def __eq__(self, other):  # type: ignore[override]
        return ("eq", self.name, other)


class _FakeFunctions:
    @staticmethod
    def col(name: str) -> _Col:
        return _Col(name)


class _FakeTable:
    def __init__(self, rows: list) -> None:
        self._rows = rows

    def where(self, expr):
        op, name, value = expr
        assert op == "eq"
        return _FakeTable([r for r in self._rows if getattr(r, name) == value])

    def collect(self) -> list:
        return list(self._rows)


class _FakeSpark:
    def __init__(self, tables: dict[str, list]) -> None:
        self._tables = tables

    def table(self, name: str) -> _FakeTable:
        return _FakeTable(self._tables[name])


def test_calibration_read_takes_only_the_runs_rows_and_both_kinds_of_hack(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    import gate

    code = _own_suite_profile(tmp_path / "harbor")
    other_run = [_cal_row("job-2", "t9", "a", 1.0, dest=["m1"])]
    spark = _FakeSpark({RUN_TABLE: CAL_ROWS + other_run})
    monkeypatch.setattr(gate, "review_verdicts", lambda spark, F, dataset: (frozenset({"t8"}), frozenset()))
    monkeypatch.setattr(gate, "hacked_trials", lambda spark, F, table, run_ids, cleared=frozenset(): {"t3": run_ids[0]})
    got = ps.calibration_counts_from_run(
        spark, _FakeFunctions, run_id="job-1", suite_name="own-work", trials_table=RUN_TABLE, integrity_table=INTEGRITY_TABLE,
        review_dataset=REVIEW_TABLE, code_dir=str(code),
    )
    assert got["trials"] == 8
    assert got["counts"] == [(1, 3), (0, 1), (0, 1)]


def _cli_run_argv(vol: Path, code: Path, sample: Path, out: Path, *extra: str) -> list[str]:
    return [
        "--job", "decide", "--run-id", "job-1", "--suite-name", "own-work",
        "--trials-table", RUN_TABLE, "--integrity-table", INTEGRITY_TABLE, "--review-dataset", REVIEW_TABLE,
        "--code-dir", str(code), "--volume-root", str(vol), "--sample-manifest", str(sample),
        "--target-gain", "0.05", "--margin", "0.08", "--margin-rationale", "Pre-registered 8-point value bound.",
        "--out", str(out), *extra,
    ]


def _cli_fixture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import gate

    vol = tmp_path / "benchmark_sessions"
    vol.mkdir()
    code = _own_suite_profile(tmp_path / "harbor")
    sample = vol / "value_exports" / "own-work" / "ranked_manifest.json"
    sample.parent.mkdir(parents=True)
    sample.write_text(json.dumps({"seed": "2026-12-03-seed", "draw_count": 1, "selection_rule": "uniform_without_replacement_by_rank"}))
    monkeypatch.setattr(gate, "review_verdicts", lambda spark, F, dataset: (frozenset({"t8"}), frozenset()))
    monkeypatch.setattr(gate, "hacked_trials", lambda spark, F, table, run_ids, cleared=frozenset(): {"t3": run_ids[0]})
    monkeypatch.setattr(ps, "_spark_and_functions", lambda: (_FakeSpark({RUN_TABLE: CAL_ROWS}), _FakeFunctions))
    seen: dict = {}

    def fake_plan(**kwargs):
        seen.update(kwargs)
        return {"job": "decide", "preview_only": False, "n": 20, "profile_fields": {"margin": 0.08, "suite_role": "value"}}

    monkeypatch.setattr(ps, "plan_decide", fake_plan)
    return vol, code, sample, seen


def test_cli_run_id_writes_the_plan_once_under_the_volume(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    vol, code, sample, seen = _cli_fixture(tmp_path, monkeypatch)
    out = vol / "value_plans" / "own-work" / "job-1.json"
    ps.main(_cli_run_argv(vol, code, sample, out))
    assert seen["calibration_counts"] == [(1, 3), (0, 1), (0, 1)]
    assert seen["sample_manifest"]["seed"] == "2026-12-03-seed"
    plan = json.loads(out.read_text(encoding="utf-8"))
    assert plan["suite_name"] == "own-work"
    assert plan["calibration"]["run_id"] == "job-1" and plan["calibration"]["hacked_trials"] == 2
    assert plan["profile_fields"]["suite_role"] == "value"
    with pytest.raises(FileExistsError):
        ps.main(_cli_run_argv(vol, code, sample, out))


def test_cli_refuses_an_out_path_outside_the_volume_and_a_stand_in_out(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    vol, code, sample, _ = _cli_fixture(tmp_path, monkeypatch)
    with pytest.raises(ValueError, match="out"):
        ps.main(_cli_run_argv(vol, code, sample, tmp_path / "elsewhere.json"))
    assert not (tmp_path / "elsewhere.json").exists()
    with pytest.raises(SystemExit):
        ps.main(["--job", "decide", "--pool", "WL93", "--target-gain", "0.05", "--out", str(vol / "plan.json")])


def test_cli_run_id_needs_its_inputs_and_a_margin_rationale(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    vol, code, sample, _ = _cli_fixture(tmp_path, monkeypatch)
    argv = _cli_run_argv(vol, code, sample, vol / "value_plans" / "p.json")
    no_rationale = [*argv[: argv.index("--margin-rationale")], *argv[argv.index("--margin-rationale") + 2:]]
    with pytest.raises(SystemExit):
        ps.main(no_rationale)
    empty_rationale = [*argv[: argv.index("--margin-rationale") + 1], "", *argv[argv.index("--margin-rationale") + 2:]]
    with pytest.raises(SystemExit):
        ps.main(empty_rationale)


def test_jobs_yml_cap_plan_suite_runs_as_the_eval_sp_on_the_harbor_env_and_passes_each_parameter() -> None:
    jobs = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))["resources"]["jobs"]
    job = jobs["cap_plan_suite"]
    assert job["run_as"]["service_principal_name"] == "${var.eval_application_id}"
    # No per-Job permissions: test_session_intake pins the exact runner-permission list, and cap-plan-suite isn't on it yet.
    assert "permissions" not in job
    assert "schedule" not in job
    task = job["tasks"][0]
    assert task["environment_key"] == "harbor"
    args = task["python_wheel_task"]["parameters"]
    assert args[0] == "evals/harbor/cap_harbor/plan_suite.py" and args[1:3] == ["--job", "decide"]
    assert "--trials-table=${var.catalog}.cap_evals.harbor_trial_usage" in args
    flags = {
        "run_id": "--run-id", "suite_name": "--suite-name", "sample_manifest_path": "--sample-manifest", "pool": "--pool",
        "target_gain": "--target-gain", "margin": "--margin", "margin_rationale": "--margin-rationale", "power": "--power",
        "k": "--k", "sample_seed": "--sample-seed", "frame_start": "--frame-start", "frame_end": "--frame-end",
        "value_plan_path": "--out",
    }
    assert {p["name"] for p in job["parameters"]} == set(flags)
    for name, flag in flags.items():
        assert f"{flag}={{{{job.parameters.{name}}}}}" in args, name
    assert "{{secrets/" not in json.dumps(job)
    assert not any(bad in p["name"] for p in job["parameters"] for bad in ("secret", "token", "password"))
# WP0.6: the plan record. Synthetic only: a 20-task calibration and the WL93 stand-in pool, with small pilot and bootstrap sizes.
WP06_CAL = [5] * 14 + [3] * 3 + [1] * 2 + [0]
WP06_START, WP06_END = "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z"
WP06_MANIFEST = {
    "seed": "seed-wp06", "draw_count": 1, "selection_rule": "uniform_without_replacement_by_rank",
    "window_start": WP06_START, "window_end": WP06_END, "pre_registration_digest": "0" * 64,
}
WP06_ARGS = dict(
    target_gain=0.05, margin=0.10, margin_rationale="Pre-registered 10-point bound.", power=0.80, alpha=0.05, k=5,
    B=200, pilot_draws=5000, seed=PINNED_SEED + 40,
)


# The two sizing runs are shared by the tests below; none of them mutates a result (the ones that edit a record deep-copy it first).
@functools.cache
def _wp06_preview():
    return ps.plan_decide(
        pool_mixture=ps.POOL_WL93, sample_seed="seed-wp06", frame_start=WP06_START, frame_end=WP06_END, **WP06_ARGS
    )


@functools.cache
def _wp06_launch():
    return ps.plan_decide(calibration_counts=WP06_CAL, sample_manifest=WP06_MANIFEST, **WP06_ARGS)


def _job_argv(job: dict, values: dict[str, str]) -> list[str]:
    """cap-plan-suite's argv as the Job builds it: its parameters filled in, without the script path."""
    import re

    args = job["tasks"][0]["python_wheel_task"]["parameters"][1:]
    return [re.sub(r"\{\{job\.parameters\.(\w+)\}\}", lambda m: values[m.group(1)], arg) for arg in args]


def test_b1_the_job_path_pre_registers_the_draw_the_step_9_plan_is_checked_against(monkeypatch, capsys, tmp_path: Path) -> None:
    """B1: step 1 (the Job, stand-in pool) and step 9 (real counts) must pin one draw. The Job passes the draw's seed and window, so the
    digest step 1 pre-registers is the one step 9's plan record carries and the value adopt checks. Without them the digest differs."""
    from cap_harbor import adopt_benchmark as ab

    monkeypatch.setattr(ps, "DEFAULT_PILOT_DRAWS", 5000)
    monkeypatch.setattr(ps, "DEFAULT_STAGE2_B", 200)
    job = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))["resources"]["jobs"]["cap_plan_suite"]
    step1_values = {
        "run_id": "", "suite_name": "", "sample_manifest_path": "", "pool": "WL93", "target_gain": "0.05", "margin": "0.10",
        "margin_rationale": "Pre-registered 10-point bound.", "power": "0.80", "k": "5", "value_plan_path": "",
        "sample_seed": "seed-wp06", "frame_start": WP06_START, "frame_end": WP06_END,
    }
    ps.main(_job_argv(job, step1_values))
    step1 = json.loads(capsys.readouterr().out)
    assert step1["preview_only"] is True

    manifest = {**WP06_MANIFEST, "pre_registration_digest": step1["pre_registration_digest"]}
    step9 = ps.plan_decide(
        calibration_counts=WP06_CAL, sample_manifest=manifest, sample_seed="seed-wp06", frame_start=WP06_START, frame_end=WP06_END,
        target_gain=0.05, margin=0.10, margin_rationale="Pre-registered 10-point bound.", power=0.80, alpha=0.05, k=5,
        B=200, pilot_draws=5000, seed=PINNED_SEED,
    )
    assert step9["pre_registration_digest"] == step1["pre_registration_digest"] == step9["plan_record"]["draw_hash"]
    assert ps.check_draw_against_record(step9["plan_record"], manifest, pre_registration_digest=step1["pre_registration_digest"]) == []
    export = tmp_path / "ranked_manifest.json"
    export.write_text(json.dumps({"suite_name": "org-val", "sample_manifest": manifest}), encoding="utf-8")
    plan = tmp_path / "plan.json"
    plan.write_text(json.dumps({"job": "decide", "preview_only": False, "suite_name": "org-val", "profile_fields": step9["profile_fields"]}),
                    encoding="utf-8")
    adopted = ab._resolve_value_profile_inputs(export, plan, "org-val")
    assert adopted["plan_record"] == step9["plan_record"] and adopted["pre_registration_digest"] == step1["pre_registration_digest"]

    ps.main(_job_argv(job, {**step1_values, "sample_seed": "", "frame_start": "", "frame_end": ""}))
    without_the_window = json.loads(capsys.readouterr().out)
    assert without_the_window["pre_registration_digest"] != step1["pre_registration_digest"]


def test_wp06_draw_hash_is_fixed_by_the_preview_and_survives_real_counts():
    """The draw row stores the preview's digest; the launch plan made from real counts must carry the same draw hash (the old digest
    included theta_w, so it changed with the counts). Only the sizing differs, and the launch hash covers it."""
    pre = _wp06_preview()
    launch = _wp06_launch()
    pre_rec, launch_rec = pre["plan_record"], launch["plan_record"]
    assert pre["pre_registration_digest"] == pre_rec["draw_hash"] == launch["pre_registration_digest"] == launch_rec["draw_hash"]
    assert pre_rec["launch_hash"] != launch_rec["launch_hash"]
    assert pre_rec["from_stand_in_pool"] is True and launch_rec["from_stand_in_pool"] is False
    assert launch_rec["planned_tasks"] == launch["n"] and launch_rec["calibration_tasks"] == len(WP06_CAL)
    assert ps.is_launchable(launch_rec) and not ps.is_launchable(pre_rec)
    assert launch_rec["sample_seed"] == "seed-wp06"
    assert launch_rec["frame"] == {"field": "started_at", "requester_type": "USER", "start": WP06_START, "end": WP06_END}
    # A stand-in preview carries no launch record into a profile; the launch plan does.
    assert "plan_record" not in pre["profile_fields"] and launch["profile_fields"]["plan_record"] == launch_rec
    assert ps.verify_plan_record(pre_rec) == [] and ps.verify_plan_record(launch_rec) == []


def test_wp06_draw_hash_covers_the_preregistered_fields_and_launch_hash_adds_the_sizing():
    import copy

    base = _wp06_launch()["plan_record"]
    for field, value in (("margin", 0.12), ("claim", "safe"), ("attempts", 6), ("sample_seed", "other"), ("sizing_seed", 1),
                         ("judge_version", "judge-v2"), ("margin_rationale", "another reason")):
        edited = copy.deepcopy(base)
        edited[field] = value
        assert ps.plan_draw_hash(edited) != base["draw_hash"], field
    for field, value in (("planned_tasks", base["planned_tasks"] + 1), ("detection_chance", 0.5),
                         ("from_stand_in_pool", True), ("detection_curve", [{"tasks": 16, "chance": 0.1}])):
        edited = copy.deepcopy(base)
        edited[field] = value
        assert ps.plan_draw_hash(edited) == base["draw_hash"], field
        assert ps.plan_launch_hash(edited) != base["launch_hash"], field


def test_wp06_verify_plan_record_catches_an_edited_record():
    import copy

    base = _wp06_launch()["plan_record"]
    assert ps.verify_plan_record(base) == []
    edited = copy.deepcopy(base)
    edited["margin"] = 0.12
    assert any("draw_hash" in p for p in ps.verify_plan_record(edited))
    sized = copy.deepcopy(base)
    sized["detection_chance"] = 0.99
    assert ps.verify_plan_record(sized) == ["launch_hash does not match the record"]
    assert ps.verify_plan_record("not a record") == ["the plan record is not a mapping"]
    wrong_frame = copy.deepcopy(base)
    wrong_frame["frame"]["field"] = "last_request_at"
    assert any("frame is not" in p for p in ps.verify_plan_record(wrong_frame))


def test_wp06_check_launch_record_is_ok_short_or_mismatch_and_none_without_a_record():
    rec = _wp06_launch()["plan_record"]
    planned = rec["planned_tasks"]
    run = dict(measure="pass_rate", claim="better", margin=0.10, attempts=5, sample_seed="seed-wp06",
               window_start=WP06_START, window_end=WP06_END)
    ok = ps.check_launch_record(rec, achieved_tasks=planned, **run)
    assert ok == {"plan_check": f"ok:{planned}/{planned}", "mismatch": []}
    short = ps.check_launch_record(rec, achieved_tasks=planned - 5, **run)
    assert short == {"plan_check": f"short:{planned - 5}/{planned}", "mismatch": []}
    assert ps.check_launch_record(rec, achieved_tasks=planned, **{**run, "claim": "safe"})["plan_check"] == "mismatch:claim"
    assert ps.check_launch_record(rec, achieved_tasks=planned, **{**run, "measure": "mean"})["plan_check"] == "mismatch:measure"
    # Several at once come out in the fixed order, and a run with fewer tasks still reports the mismatch, not the shortfall.
    drifted = {**run, "margin": 0.2, "attempts": "3", "sample_seed": "other", "window_end": "2026-12-03T00:00:00Z"}
    assert ps.check_launch_record(rec, achieved_tasks=planned - 5, **drifted)["plan_check"] == (
        "mismatch:margin,attempts,seed,frame"
    )
    assert ps.check_launch_record(rec, achieved_tasks=planned, **{**run, "attempts": None})["mismatch"] == ["attempts"]
    assert ps.check_launch_record(None, achieved_tasks=3, **run) == {"plan_check": "none", "mismatch": []}


def test_wp06_a_run_without_a_pre_registered_claim_is_unplanned_and_outranks_every_other_label():
    """v3.7: a run of a suite with a plan record but no pre-registered claim (a calibration, self-vs-self or a direct run-now) is not a
    planned measurement. `unplanned` wins over mismatch and short, and the claim is not compared, so it names no `claim` mismatch."""
    rec = _wp06_launch()["plan_record"]
    planned = rec["planned_tasks"]
    run = dict(measure="pass_rate", claim=None, margin=0.10, attempts=5, sample_seed="seed-wp06",
               window_start=WP06_START, window_end=WP06_END)
    assert ps.check_launch_record(rec, achieved_tasks=planned, **run) == {"plan_check": "unplanned", "mismatch": []}
    assert ps.check_launch_record(rec, achieved_tasks=planned - 5, **run)["plan_check"] == "unplanned"
    assert ps.check_launch_record(rec, achieved_tasks=planned, **{**run, "claim": ""})["plan_check"] == "unplanned"
    drifted = ps.check_launch_record(rec, achieved_tasks=planned - 5, **{**run, "margin": 0.2, "sample_seed": "other"})
    assert drifted == {"plan_check": "unplanned", "mismatch": ["margin", "seed"]}



def test_wp06_sample_seed_and_frame_must_agree_with_the_manifest_and_come_in_pairs():
    with pytest.raises(ValueError, match="differs from the sample manifest's seed"):
        ps.plan_decide(calibration_counts=WP06_CAL, sample_manifest=WP06_MANIFEST, sample_seed="other", **WP06_ARGS)
    with pytest.raises(ValueError, match="differs from the sample manifest's"):
        ps.plan_decide(calibration_counts=WP06_CAL, sample_manifest=WP06_MANIFEST,
                       frame_start=WP06_START, frame_end="2026-12-03T00:00:00Z", **WP06_ARGS)
    with pytest.raises(ValueError, match="needs both a start and an end"):
        ps.plan_decide(pool_mixture=ps.POOL_WL93, frame_start=WP06_START, **WP06_ARGS)


def test_wp06_check_draw_against_record_refuses_a_draw_made_under_another_plan():
    rec = _wp06_launch()["plan_record"]
    digest = rec["draw_hash"]
    matching = {**WP06_MANIFEST, "pre_registration_digest": digest}
    assert ps.check_draw_against_record(rec, matching, pre_registration_digest=digest) == []
    other_draw = {**matching, "pre_registration_digest": "1" * 64}
    assert any("different plan" in p for p in ps.check_draw_against_record(rec, other_draw, pre_registration_digest=digest))
    no_digest = {k: v for k, v in matching.items() if k != "pre_registration_digest"}
    assert any("no pre_registration_digest" in p for p in ps.check_draw_against_record(rec, no_digest, pre_registration_digest=digest))
    other_seed = {**matching, "seed": "seed-other"}
    assert any("seed" in p for p in ps.check_draw_against_record(rec, other_seed, pre_registration_digest=digest))
    other_window = {**matching, "window_end": "2026-12-03T00:00:00Z"}
    assert any("window" in p for p in ps.check_draw_against_record(rec, other_window, pre_registration_digest=digest))


def test_wp06_plan_record_loads_through_the_gate_and_a_tampered_one_is_refused(tmp_path: Path):
    import copy

    import gate

    launch = _wp06_launch()
    path = tmp_path / "value.profile.yaml"
    loaded = ps.write_profile_yaml(launch["profile_fields"], path)
    assert loaded["plan_record"] == launch["plan_record"]
    tampered = copy.deepcopy(launch["profile_fields"])
    tampered["plan_record"]["planned_tasks"] = tampered["plan_record"]["planned_tasks"] - 1
    with pytest.raises(ValueError, match="plan_record: launch_hash does not match"):
        ps.write_profile_yaml(tampered, tmp_path / "tampered.profile.yaml")
    assert gate.load_profile(path)["plan_record"] == launch["plan_record"]


def test_wp06_plan_safe_emits_a_safe_claim_record_with_the_same_draw_hash():
    """Value adoption needs a plan record, so a Safe-claim value suite needs one too. Its draw hash is fixed by the same
    pre-registered fields, and its profile carries no target gain (the claim is no drop past the margin)."""
    args = dict(margin=0.10, margin_rationale="Pre-registered 10-point bound.", power=0.80, alpha=0.05, k=5, B=200,
                pilot_draws=5000, seed=PINNED_SEED + 41)
    pre = ps.plan_safe(pool_mixture=ps.POOL_WL93, sample_seed="seed-wp06", frame_start=WP06_START, frame_end=WP06_END, **args)
    launch = ps.plan_safe(calibration_counts=WP06_CAL, sample_manifest=WP06_MANIFEST, **args)
    rec = launch["plan_record"]
    assert pre["pre_registration_digest"] == rec["draw_hash"] == launch["pre_registration_digest"]
    assert rec["claim"] == "safe" and rec["effect"]["target_gain"] is None
    assert rec["frame"] == {"field": "started_at", "requester_type": "USER", "start": WP06_START, "end": WP06_END}
    assert ps.verify_plan_record(rec) == []
    assert ps.is_launchable(rec) and not ps.is_launchable(pre["plan_record"])
    assert launch["profile_fields"]["plan_record"] == rec and "target_gain" not in launch["profile_fields"]
    assert ps.check_launch_record(rec, achieved_tasks=rec["planned_tasks"], measure="pass_rate", claim="safe", margin=0.10,
                                  attempts=5, sample_seed="seed-wp06", window_start=WP06_START, window_end=WP06_END)["plan_check"] == (
        f"ok:{rec['planned_tasks']}/{rec['planned_tasks']}")


def test_t5_calibration_rows_without_destination_models_raise_clear_usage_view_error(tmp_path: Path):
    """Fix #1: cap_evals.harbor_trials has no destination_models column (only cap_evals.harbor_trial_usage does).
    Passing Row-like objects lacking destination_models fails with a clear ValueError instead of an AttributeError,
    while gate.primary_models handles missing destination_models defensively."""
    from types import SimpleNamespace

    import gate

    code = _own_suite_profile(tmp_path / "harbor")
    trials_table_row = SimpleNamespace(
        run_id="job-1",
        trial_id="t1",
        task_name="task-a",
        suite="envs/dev/suites/own-work.yaml",
        reward=1.0,
        reward_valid=True,
        exception_type=None,
    )
    assert not hasattr(trials_table_row, "destination_models")
    assert gate.primary_models([trials_table_row]) == {}
    with pytest.raises(ValueError, match="harbor_trial_usage"):
        ps.calibration_counts_from_rows([trials_table_row], run_id="job-1", suite_name="own-work", code_dir=str(code))


def test_t5_optional_numeric_flags_accept_empty_and_whitespace_defaults():
    """Fix #2: cap-plan-suite passes default empty strings like --target-gain=; optional numeric flags parse them as None."""
    p = ps.build_parser()
    ns = p.parse_args([
        "--job", "decide",
        "--pool=WL93",
        "--target-gain=",
        "--c=   ",
        "--budget-trials-per-arm=",
        "--margin=0.10",
        "--power=0.80",
        "--k=5",
    ])
    assert ns.target_gain is None
    assert ns.c is None
    assert ns.budget_trials_per_arm is None
    ns_vals = p.parse_args(["--job", "decide", "--target-gain=0.05", "--c=0.4", "--budget-trials-per-arm=500"])
    assert ns_vals.target_gain == pytest.approx(0.05)
    assert ns_vals.c == pytest.approx(0.4)
    assert ns_vals.budget_trials_per_arm == 500


def test_t5_stand_in_preview_record_is_not_launchable_in_check_launch_and_adopt(tmp_path: Path):
    """Fix #3: a stand-in preview plan_record (from_stand_in_pool=True, planned_tasks=None) must produce
    mismatch:record on claimed runs (never ok:<n>/None), stay unplanned without a claim, and be refused by
    check_draw_against_record / adopt_benchmark even when preview_only is omitted."""
    from cap_harbor import adopt_benchmark

    preview = _wp06_preview()
    stand_in_rec = preview["plan_record"]
    assert ps.verify_plan_record(stand_in_rec) == []
    assert not ps.is_launchable(stand_in_rec)

    claimed = ps.check_launch_record(
        stand_in_rec,
        measure="pass_rate",
        claim="better",
        margin=0.10,
        attempts=5,
        sample_seed="seed-wp06",
        window_start=WP06_START,
        window_end=WP06_END,
        achieved_tasks=10,
    )
    assert claimed["plan_check"] == "mismatch:record"
    assert "record" in claimed["mismatch"]
    assert "None" not in claimed["plan_check"]

    unclaimed = ps.check_launch_record(
        stand_in_rec,
        measure="pass_rate",
        claim=None,
        margin=0.10,
        attempts=5,
        sample_seed="seed-wp06",
        window_start=WP06_START,
        window_end=WP06_END,
        achieved_tasks=10,
    )
    assert unclaimed["plan_check"] == "unplanned"

    digest = stand_in_rec["draw_hash"]
    manifest = {**WP06_MANIFEST, "pre_registration_digest": digest}
    problems = ps.check_draw_against_record(stand_in_rec, manifest, pre_registration_digest=digest)
    assert any("not launchable" in msg for msg in problems)

    export_path = tmp_path / "ranked_manifest.json"
    export_path.write_text(json.dumps({"suite_name": "org-val", "sample_manifest": manifest}), encoding="utf-8")
    plan_path = tmp_path / "crafted_plan.json"
    plan_path.write_text(
        json.dumps({
            "job": "decide",
            "suite_name": "org-val",
            "profile_fields": {
                "margin": 0.10,
                "margin_rationale": "Pre-registered 10-point bound.",
                "target_gain": 0.05,
                "power": 0.80,
                "pre_registration_digest": digest,
                "anchors": [],
                "plan_record": stand_in_rec,
            },
        }),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="not launchable"):
        adopt_benchmark._resolve_value_profile_inputs(export_path, plan_path, "org-val")


def test_wp03_skip_signflip_exact_equivalence_for_better_and_broken_and_not_safe(monkeypatch):
    """WP0.3: skipping signflip_p is bit-identical for Better and Broken counts across random runs,
    zero signflip_p calls occur in mode='better'/'broken', and mode='safe' keeps signflip_p because
    one-sided p < 0.05 can flip a negative-delta draw inside [-margin, 0] from Safe to Worse."""
    import random

    rng = random.Random(20261206)
    for trial in range(150):
        n = rng.choice((10, 14, 20))
        base = {f"t{i}": (rng.randint(0, 5), 5) for i in range(n)}
        cand = {f"t{i}": (rng.randint(0, 5), 5) for i in range(n)}
        d = gate.differences(cand, base)
        anchors = set() if trial % 2 == 0 else None
        st = gate.stable_failures(cand, base, anchors=anchors)
        info = gate.suite_informativeness(cand, base)
        c_full = gate.ladder(
            gaps=[], has_baseline=True, hack_trials=0, stable_broken=st, d=d, seed=trial,
            margin=0.10, informativeness=info, compute_p_when_nonnegative=False, skip_signflip=False,
        )
        c_skip = gate.ladder(
            gaps=[], has_baseline=True, hack_trials=0, stable_broken=st, d=d, seed=trial,
            margin=0.10, informativeness=info, compute_p_when_nonnegative=False, skip_signflip=True,
        )
        assert (c_full["rung"] == "safe" and c_full["better"]) == (c_skip["rung"] == "safe" and c_skip["better"])
        assert (c_full["rung"] == "broken") == (c_skip["rung"] == "broken")

    # Explicit Safe counterexamples where full ladder returns Worse while skip_signflip=True would wrongly return Safe:
    # (a) margin=0.10, n=40: 1 task +0.4, 9 tasks -0.2, 30 tasks 0.0 (exact signflip_p=47/1024=0.0459 < 0.05, ci=[-0.070, +0.00015]).
    # (b) margin=0.20, n=22 (4c N-2 sturdy case): 1 task +0.8, 14 tasks -0.2, 7 tasks 0.0
    #     (exact signflip_p=0.04492 < 0.05, delta=-0.0909, ci=[-0.1885, +0.0067] — well clear of both -0.20 and 0.0).
    for margin_val, d_safe_edge, min_ci_high in (
        (0.10, {f"t{i}": (0.4 if i == 0 else (-0.2 if i <= 9 else 0.0)) for i in range(40)}, 0.0),
        (0.20, {f"t{i}": (0.8 if i == 0 else (-0.2 if i <= 14 else 0.0)) for i in range(22)}, 0.006),
    ):
        c_safe_full = gate.ladder(
            gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d=d_safe_edge, seed=1,
            margin=margin_val, compute_p_when_nonnegative=False, skip_signflip=False,
        )
        c_safe_skip = gate.ladder(
            gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d=d_safe_edge, seed=1,
            margin=margin_val, compute_p_when_nonnegative=False, skip_signflip=True,
        )
        assert c_safe_full["stats"]["ci_low"] >= -margin_val and c_safe_full["stats"]["ci_high"] >= min_ci_high
        assert c_safe_full["signflip_p"] < 0.05
        assert c_safe_full["rung"] == "worse"
        assert c_safe_skip["rung"] == "safe"

    # Verify _eval_gate_at_grid skips signflip_p for mode='better'/'broken' and calls it for mode='safe'.
    calls = {"n": 0}
    orig_sf = gate.signflip_p

    def _counting_sf(vals, seed):
        calls["n"] += 1
        return orig_sf(vals, seed)

    monkeypatch.setattr(gate, "signflip_p", _counting_sf)
    cal = ps._normalize_calibration_counts([5] * 10 + [3] * 10 + [1] * 6)
    ps._eval_gate_at_grid([12], k=5, B=30, margin=0.10, seed=1, cal_counts=cal, pool_mixture=None, q_fn=None, mode="better")
    assert calls["n"] == 0
    ps._eval_gate_at_grid([12], k=5, B=30, margin=0.10, seed=1, cal_counts=cal, pool_mixture=None, q_fn=None, mode="broken")
    assert calls["n"] == 0
    ps._eval_gate_at_grid([12], k=5, B=30, margin=0.10, seed=1, cal_counts=cal, pool_mixture=None, q_fn=None, mode="safe")
    assert calls["n"] > 0


def test_wp03_46_counts_fixed_seed_matches_exact_and_finishes_under_30s(monkeypatch):
    """WP0.3 done-when: sizing from 46 pass counts returns the exact same n, curve, and null_false_better
    on a fixed seed as full sign-flip, finishes in under 30s at default B=2000, and stand-in output is flagged."""
    import time

    counts_46 = [5] * 26 + [4] * 6 + [3] * 4 + [2] * 3 + [1] * 3 + [0] * 4
    manifest = {
        "seed": "wp03-seed-46",
        "draw_count": 46,
        "selection_rule": "uniform_without_replacement_by_rank",
        "window_start": WP06_START,
        "window_end": WP06_END,
    }
    common = dict(
        calibration_counts=counts_46,
        sample_manifest=manifest,
        target_gain=0.05,
        margin=0.10,
        margin_rationale="Pre-registered 10-point bound.",
        k=5,
        seed=PINNED_SEED,
    )

    # 1. Fixed-seed exact equivalence vs unskipped sign-flip at B=20 (today's unskipped path runs ~100x slower at B=2000).
    fast_20 = ps.plan_decide(**common, B=20)
    orig_ladder = gate.ladder

    def _force_signflip_ladder(*args, **kwargs):
        kwargs["skip_signflip"] = False
        return orig_ladder(*args, **kwargs)

    monkeypatch.setattr(gate, "ladder", _force_signflip_ladder)
    exact_20 = ps.plan_decide(**common, B=20)
    monkeypatch.setattr(gate, "ladder", orig_ladder)
    assert fast_20["n"] == exact_20["n"]
    assert fast_20["curve"] == exact_20["curve"]
    assert fast_20["null_false_better"] == exact_20["null_false_better"]
    assert fast_20["plan_record"] == exact_20["plan_record"]

    # 2. Full default B=2000 on 46 counts makes zero signflip_p calls (wall-clock <30s assertion gated behind
    #    CAP_ENFORCE_WP03_TIMING=1 per 4c N-1 so loaded CI runners never flake).
    import os

    sf_calls = {"n": 0}
    orig_sf = gate.signflip_p

    def _fail_if_called(vals, seed):
        sf_calls["n"] += 1
        return orig_sf(vals, seed)

    monkeypatch.setattr(gate, "signflip_p", _fail_if_called)
    t0 = time.perf_counter()
    full = ps.plan_decide(**common, B=ps.DEFAULT_STAGE2_B)
    elapsed = time.perf_counter() - t0
    assert sf_calls["n"] == 0
    if os.environ.get("CAP_ENFORCE_WP03_TIMING") == "1":
        assert elapsed < 30.0, f"WP0.3 46-count sizing took {elapsed:.2f}s (limit 30s)"
    assert full["reached"] is True and isinstance(full["n"], int) and full["n"] >= 2
    assert full["preview_only"] is False and ps.is_launchable(full["plan_record"])

    # 3. Stand-in pool output remains flagged preview_only with a warning and non-launchable plan_record.
    stand_in = ps.plan_decide(
        pool_mixture=ps.POOL_WL93, target_gain=0.05, margin=0.10, margin_rationale="Pre-registered 10-point bound.",
        B=200, pilot_draws=5000, seed=PINNED_SEED,
    )
    assert stand_in["preview_only"] is True
    assert any("stand-in" in w for w in stand_in["warnings"])
    assert not ps.is_launchable(stand_in["plan_record"])
