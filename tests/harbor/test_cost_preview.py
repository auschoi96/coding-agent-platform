"""S1c: pre-run cost and wall-clock preview (cap_harbor/cost_preview.py).

Known-answer fixtures use real observed token and duration figures from dev runs job-332090158466208 (Sonnet 5.5) and
job-781489851297756 (Haiku 5.5) with evals/harbor/envs/dev/prices.yaml.
"""

import json
from pathlib import Path

import pytest

import gate
from cap_harbor import cost_preview as cp
from conftest import HARBOR_DIR

SONNET_SVC = "anthropic/c.cap_gateway.coding_default"
HAIKU_SVC = "anthropic/c.cap_gateway.coding_fast"
SONNET_DEST = "claude-sonnet-5-5"
HAIKU_DEST = "claude-haiku-5-5"
SUITE = "../kit-tests/suites/cap-kit.yaml"

DEV_PRICES = gate.load_prices(HARBOR_DIR / "envs" / "dev" / "prices.yaml")


def row(
    model: str,
    dest: str | list[str],
    inp: int | float,
    cache: int | float | None,
    out: int | float,
    dur: float | None,
    *,
    suite: str = SUITE,
    reward_valid: bool = True,
    reward: float | None = 1.0,
) -> dict:
    return {
        "model": model,
        "suite": suite,
        "destination_models": [dest] if isinstance(dest, str) else list(dest),
        "reward_valid": reward_valid,
        "reward": reward,
        "input_tokens": inp,
        "cache_tokens": cache,
        "output_tokens": out,
        "duration_sec": dur,
    }


# Real observed rows from job-332090158466208 (Sonnet 5.5, 5 rows: median $0.1128 / p75 $0.5065, durations 231..395s)
SONNET_OBS = [
    row(SONNET_SVC, SONNET_DEST, 267_149, 263_038, 1_846, 231.0),   # $0.0691
    row(SONNET_SVC, SONNET_DEST, 376_410, 367_362, 2_775, 385.0),   # $0.1128
    row(SONNET_SVC, SONNET_DEST, 208_361, 200_128, 1_784, 395.0),   # $0.0786
    row(SONNET_SVC, SONNET_DEST, 566_867, 522_301, 23_718, 292.0),  # $0.5117
    row(SONNET_SVC, SONNET_DEST, 394_178, 350_404, 25_429, 303.0),  # $0.5065
]

# Real observed rows from job-781489851297756 (Haiku 5.5: 5 non-fallback rows + 2 fallback rows that must be excluded)
HAIKU_OBS = [
    row(HAIKU_SVC, HAIKU_DEST, 368_425, 355_867, 2_715, 164.0),     # $0.0086
    row(HAIKU_SVC, HAIKU_DEST, 1_226_762, 1_141_062, 89_726, 486.0),  # $0.0789
    row(HAIKU_SVC, HAIKU_DEST, 1_222_257, 1_160_408, 21_263, 280.0),  # $0.0395
    row(HAIKU_SVC, HAIKU_DEST, 1_897_637, 1_817_525, 35_549, 582.0),  # $0.0587
    row(HAIKU_SVC, HAIKU_DEST, 1_689_569, 1_601_886, 39_538, 633.0),  # $0.0601
    # Multi-destination fallback and single-destination fallback to claude-sonnet-5 must be excluded from Haiku history.
    row(HAIKU_SVC, [HAIKU_DEST, "claude-sonnet-5"], 5_000_000, 0, 500_000, 999.0),
    row(HAIKU_SVC, "claude-sonnet-5", 5_000_000, 0, 500_000, 999.0),
]


def test_known_answer_sonnet_from_observed_recalibration_run():
    res = cp.preview(15, 3, SONNET_SVC, DEV_PRICES, SONNET_OBS, suite=SUITE, n_concurrent=8)
    assert res["known"] is True and res["destination_model"] == SONNET_DEST
    assert res["planned_trials"] == 45 and res["sample_trials"] == 5 and res["history_scope"] == "suite"
    # Sorted per-trial costs: [0.0691, 0.0786, 0.1128, 0.5065, 0.5117] -> median=0.1128, p75=0.5065 (index 3 of 5)
    c_sorted = sorted(gate.trial_cost(r, DEV_PRICES) for r in SONNET_OBS)
    assert res["per_trial_median_usd"] == pytest.approx(c_sorted[2], abs=1e-4)
    assert res["per_trial_p75_usd"] == pytest.approx(c_sorted[3], abs=1e-4)
    assert res["estimated_median_usd"] == round(c_sorted[2] * 45, 2)
    assert res["estimated_p75_usd"] == round(c_sorted[3] * 45, 2)
    assert f"${res['estimated_median_usd']:.2f} median / ${res['estimated_p75_usd']:.2f} p75" in res["display"]
    assert res["price_kind"] == "fitted" and "fitted" in res["display"]
    # Timing: sorted durs [231, 292, 303, 385, 395] -> p50=303.0, p75=385.0; ceil(45/8)=6 waves -> 1818s / 2310s (no timeout risk)
    t = res["timing"]
    assert t["known"] is True and t["waves"] == 6 and t["per_trial_median_sec"] == 303.0 and t["per_trial_p75_sec"] == 385.0
    assert t["wall_median_sec"] == 1818.0 and t["wall_p75_sec"] == 2310.0 and t["timeout_risk"] is False


def test_known_answer_haiku_excludes_fallbacks_and_flags_2_worker_timeout_risk():
    # M6 12:22Z lesson: 30 Haiku trials at 2 workers (15 waves * 582s p75 = 8730s > 80% of 7200s) flags timeout_risk=True.
    res = cp.preview(15, 2, HAIKU_SVC, DEV_PRICES, HAIKU_OBS, suite=SUITE, n_concurrent=2, timeout_seconds=7200)
    assert res["known"] is True and res["destination_model"] == HAIKU_DEST
    assert res["sample_trials"] == 5  # 2 fallback rows dropped
    c_sorted = sorted(gate.trial_cost(r, DEV_PRICES) for r in HAIKU_OBS[:5])
    assert res["per_trial_median_usd"] == pytest.approx(c_sorted[2], abs=1e-4)
    assert res["per_trial_p75_usd"] == pytest.approx(c_sorted[3], abs=1e-4)
    assert res["estimated_median_usd"] == round(c_sorted[2] * 30, 2)
    assert res["estimated_p75_usd"] == round(c_sorted[3] * 30, 2)
    # Sorted durs of 5 non-fallback rows: [164, 280, 486, 582, 633] -> p50=486, p75=582; 15 waves -> 7290s / 8730s
    t = res["timing"]
    assert t["waves"] == 15 and t["wall_median_sec"] == 7290.0 and t["wall_p75_sec"] == 8730.0
    assert t["timeout_risk"] is True and "exceeds 80%" in t["reason"]


def test_timeout_risk_uses_p75_not_median_and_even_sample_percentiles():
    # Even sample size (n=4): median averages middle two (200, 900 -> 550), nearest-rank p75 takes 3rd sorted element (index 2 = 900).
    rows = [
        row(SONNET_SVC, SONNET_DEST, 200_000, 0, 1_000, 100.0),
        row(SONNET_SVC, SONNET_DEST, 200_000, 0, 1_000, 200.0),
        row(SONNET_SVC, SONNET_DEST, 200_000, 0, 1_000, 900.0),
        row(SONNET_SVC, SONNET_DEST, 200_000, 0, 1_000, 950.0),
    ]
    # 10 waves @ 1 worker, timeout=10_000s (80% = 8,000s): median=550s -> wall_median=5,500s (<=80%), p75=900s -> wall_p75=9,000s (>80%).
    res = cp.preview(10, 1, SONNET_SVC, DEV_PRICES, rows, n_concurrent=1, timeout_seconds=10_000)
    t = res["timing"]
    assert t["per_trial_median_sec"] == 550.0 and t["per_trial_p75_sec"] == 900.0
    assert t["wall_median_sec"] == 5500.0 and t["wall_p75_sec"] == 9000.0
    assert t["timeout_risk"] is True


def test_unknown_outranks_any_number_on_missing_history_or_unpriced_model_vs_zero_cost():
    # Empty history -> unknown, never $0 or $0.43; waves is still populated on timing dict.
    empty = cp.preview(10, 3, SONNET_SVC, DEV_PRICES, [], n_concurrent=4)
    assert empty["known"] is False and empty["display"] == "unknown"
    assert empty["estimated_median_usd"] is None and empty["estimated_p75_usd"] is None
    assert "insufficient usage history" in empty["reason"]
    assert empty["timing"]["known"] is False and empty["timing"]["waves"] == 8

    # Fewer than min_trials (2 < 3) -> unknown, even when suite is specified and rows are cross-suite (sample_trials reports 2, not 0).
    short = cp.preview(10, 3, SONNET_SVC, DEV_PRICES, SONNET_OBS[:2], suite="suites/other.yaml", min_trials=3)
    assert short["known"] is False and short["display"] == "unknown" and short["sample_trials"] == 2
    assert "2 valid non-fallback trials" in short["reason"]

    # Shipped header-only prices.yaml (empty dict) -> unknown, never $0; timing still computed from history.
    shipped = gate.load_prices(HARBOR_DIR / "prices.yaml")
    assert shipped == {}
    unpriced = cp.preview(10, 3, SONNET_SVC, shipped, SONNET_OBS, n_concurrent=4)
    assert unpriced["known"] is False and unpriced["display"] == "unknown"
    assert unpriced["estimated_median_usd"] is None and unpriced["estimated_p75_usd"] is None
    assert f"{SONNET_DEST} has no price in prices.yaml" in unpriced["reason"]
    assert unpriced["timing"]["known"] is True and unpriced["timing"]["waves"] == 8

    # Zero-cost priced model ($0/M tokens, e.g. self-hosted/free) IS known=$0.00 (distinguished from unpriced).
    free_prices = {SONNET_DEST: {"input": 0.0, "cache_read": 0.0, "output": 0.0, "kind": "list", "source": "internal"}}
    free = cp.preview(5, 1, SONNET_SVC, free_prices, SONNET_OBS)
    assert free["known"] is True and free["estimated_median_usd"] == 0.0 and free["estimated_p75_usd"] == 0.0


def test_invalid_rows_tokens_destinations_and_durations_are_excluded():
    bad_rows = [
        None,
        123,
        "not-a-dict",
        row(SONNET_SVC, SONNET_DEST, 100_000, 0, 1_000, 100.0, reward_valid=False),
        row(SONNET_SVC, SONNET_DEST, 100_000, 0, 1_000, 100.0, reward=None),
        row(SONNET_SVC, SONNET_DEST, 100_000, 0, 1_000, 100.0, reward=float("nan")),
        row(SONNET_SVC, SONNET_DEST, 100_000, 0, 1_000, 100.0, reward=True),
        {**SONNET_OBS[0], "input_tokens": None},
        {**SONNET_OBS[0], "output_tokens": None},
        {**SONNET_OBS[0], "input_tokens": -10},
        {**SONNET_OBS[0], "output_tokens": -1_000_000},
        {**SONNET_OBS[0], "cache_tokens": -5},
        {**SONNET_OBS[0], "input_tokens": float("nan")},
        {**SONNET_OBS[0], "output_tokens": float("inf")},
        {**SONNET_OBS[0], "cache_tokens": float("nan")},
        {**SONNET_OBS[0], "input_tokens": False},
        {**SONNET_OBS[0], "output_tokens": True},
        {**SONNET_OBS[0], "input_tokens": "100000"},
        {**SONNET_OBS[0], "reward_valid": "true"},
        {**SONNET_OBS[0], "destination_models": "a"},
        {**SONNET_OBS[0], "destination_models": {"m": 1}},
        {**SONNET_OBS[0], "destination_models": 123},
        {**SONNET_OBS[0], "destination_models": [SONNET_DEST, None]},
        {**SONNET_OBS[0], "destination_models": "[not-json"},
    ]
    res = cp.preview(5, 2, SONNET_SVC, DEV_PRICES, bad_rows + SONNET_OBS[:2])
    assert res["known"] is False and res["sample_trials"] == 2 and res["display"] == "unknown"

    # JSON-encoded destination_models (Databricks SQL JSON export) and cache_tokens=None (absent/null) are accepted cleanly.
    json_dest_rows = [
        {**SONNET_OBS[0], "destination_models": json.dumps([SONNET_DEST]), "cache_tokens": None},
        {**SONNET_OBS[1], "destination_models": json.dumps([SONNET_DEST]), "cache_tokens": None},
        {**SONNET_OBS[2], "destination_models": json.dumps([SONNET_DEST]), "cache_tokens": None},
    ]
    ok = cp.preview(5, 1, SONNET_SVC, DEV_PRICES, json_dest_rows)
    assert ok["known"] is True and ok["sample_trials"] == 3 and ok["destination_model"] == SONNET_DEST

    # Valid cost rows with bad durations (negative, NaN, bool, inverted timestamps) -> known cost, unknown timing.
    bad_dur_rows = [
        {**SONNET_OBS[0], "duration_sec": -10.0},
        {**SONNET_OBS[1], "duration_sec": float("nan")},
        {**SONNET_OBS[2], "duration_sec": True},
        {**SONNET_OBS[3], "duration_sec": None, "started_at": "2026-11-28T17:10:00Z", "finished_at": "2026-11-28T17:05:00Z"},
    ]
    dur_res = cp.preview(5, 1, SONNET_SVC, DEV_PRICES, bad_dur_rows, n_concurrent=2)
    assert dur_res["known"] is True and dur_res["timing"]["known"] is False and dur_res["timing"]["sample_trials"] == 0


def test_destination_tie_fails_closed_and_suite_primary_beats_older_cross_suite():
    # 3+3 tie -> unknown regardless of row order (never order-dependent).
    tie_a = SONNET_OBS[:3] + [row(SONNET_SVC, HAIKU_DEST, 368_425, 355_867, 2_715, 164.0)] * 3
    tie_b = list(reversed(tie_a))
    for rows in (tie_a, tie_b):
        res = cp.preview(5, 1, SONNET_SVC, DEV_PRICES, rows, n_concurrent=2)
        assert res["known"] is False and res["display"] == "unknown" and res["history_scope"] == "ambiguous"
        assert "tied between" in res["reason"] and HAIKU_DEST in res["reason"] and SONNET_DEST in res["reason"]
        assert res["timing"]["known"] is False and "tied between" in res["timing"]["reason"]

    # Older cross-suite history has 10 rows on HAIKU_DEST, but requested suite has 4 rows on SONNET_DEST -> suite primary wins.
    older_other_suite = [row(SONNET_SVC, HAIKU_DEST, 368_425, 355_867, 2_715, 164.0, suite="suites/old.yaml")] * 10
    current_suite = SONNET_OBS[:4]
    res = cp.preview(5, 1, SONNET_SVC, DEV_PRICES, older_other_suite + current_suite, suite=SUITE)
    assert res["known"] is True and res["destination_model"] == SONNET_DEST and res["history_scope"] == "suite"
    assert res["sample_trials"] == 4


def test_suite_fallback_to_model_all_suites_and_destination_model_lookup():
    res = cp.preview(5, 3, SONNET_SVC, DEV_PRICES, SONNET_OBS, suite="suites/new-customer.yaml")
    assert res["known"] is True and res["history_scope"] == "model_all_suites" and "cross-suite" in res["display"]
    by_dest = cp.preview(5, 3, SONNET_DEST, DEV_PRICES, SONNET_OBS)
    assert by_dest["known"] is True and by_dest["destination_model"] == SONNET_DEST


def test_preview_arms_rounding_slowest_arm_p75_generator_history_and_unknown():
    combined = SONNET_OBS + HAIKU_OBS
    # Generator history is materialized once so all arms see all rows.
    both = cp.preview_arms(
        15, 2, (SONNET_SVC, HAIKU_SVC), DEV_PRICES, (r for r in combined), suite=SUITE, n_concurrent=2, timeout_seconds=7200,
    )
    assert both["known"] is True and both["planned_trials"] == 60
    assert both["timing"]["known"] is True and both["timing"]["slowest_arm"] == HAIKU_SVC and both["timing"]["timeout_risk"] is True

    # Unrounded arm sum: two arms each $0.004 * 1 = $0.004 -> per-arm rounded is $0.00 + $0.00 = $0.00, exact sum is $0.008 -> $0.01.
    unit_prices = {
        SONNET_DEST: {"input": 1.0, "cache_read": 0.0, "output": 0.0, "kind": "list", "source": "unit"},
        HAIKU_DEST: {"input": 1.0, "cache_read": 0.0, "output": 0.0, "kind": "list", "source": "unit"},
    }
    tiny_rows = (
        [row(SONNET_SVC, SONNET_DEST, 4_000, 0, 0, 10.0)] * 3
        + [row(HAIKU_SVC, HAIKU_DEST, 4_000, 0, 0, 10.0)] * 3
    )
    summed = cp.preview_arms(1, 1, [SONNET_SVC, HAIKU_SVC], unit_prices, tiny_rows)
    assert summed["arms"][0]["estimated_median_usd"] == 0.00 and summed["arms"][1]["estimated_median_usd"] == 0.00
    assert summed["estimated_median_usd"] == 0.01 and summed["estimated_p75_usd"] == 0.01

    # Slowest arm chosen by wall_p75_sec (not wall_median_sec): Arm A has higher median (500 vs 200), Arm B has higher p75 (900 vs 600).
    arm_a = [row("arm-a", SONNET_DEST, 10_000, 0, 0, d) for d in (500.0, 500.0, 600.0)]
    arm_b = [row("arm-b", HAIKU_DEST, 10_000, 0, 0, d) for d in (100.0, 200.0, 900.0)]
    slow = cp.preview_arms(2, 1, ["arm-a", "arm-b"], unit_prices, arm_a + arm_b, n_concurrent=1)
    assert slow["timing"]["slowest_arm"] == "arm-b" and slow["timing"]["wall_p75_sec"] == 1800.0

    # Timeout threshold boundary: 80.0% exact is NOT risk, > 80.0% IS risk.
    at_80 = cp.preview(8, 1, SONNET_SVC, DEV_PRICES, [row(SONNET_SVC, SONNET_DEST, 200_000, 0, 1_000, 720.0)] * 3,
                       n_concurrent=1, timeout_seconds=7200)
    assert at_80["timing"]["wall_p75_sec"] == 5760.0 and at_80["timing"]["timeout_risk"] is False
    over_80 = cp.preview(8, 1, SONNET_SVC, DEV_PRICES, [row(SONNET_SVC, SONNET_DEST, 200_000, 0, 1_000, 721.0)] * 3,
                         n_concurrent=1, timeout_seconds=7200)
    assert over_80["timing"]["wall_p75_sec"] == 5768.0 and over_80["timing"]["timeout_risk"] is True

    # If ANY arm is unpriced or lacks history, total cost is unknown ("unknown" outranks any number).
    partial_prices = {SONNET_DEST: DEV_PRICES[SONNET_DEST]}
    mixed = cp.preview_arms(15, 2, [SONNET_SVC, HAIKU_SVC], partial_prices, combined, suite=SUITE, n_concurrent=4)
    assert mixed["known"] is False and mixed["display"] == "unknown"
    assert mixed["estimated_median_usd"] is None and mixed["estimated_p75_usd"] is None
    assert HAIKU_DEST in mixed["reason"] and mixed["arms"][0]["known"] is True and mixed["arms"][1]["known"] is False
    assert mixed["timing"]["known"] is True and mixed["timing"]["slowest_arm"] == HAIKU_SVC

    no_hist_arm = cp.preview_arms(15, 2, [SONNET_SVC, "anthropic/c.cap_gateway.unseen"], DEV_PRICES, combined, n_concurrent=4)
    assert no_hist_arm["known"] is False and no_hist_arm["timing"]["known"] is False and no_hist_arm["timing"]["display"] == "unknown"


def test_suite_task_count_supports_tasks_datasets_and_mixed_suites_and_refuses_bad_yaml(tmp_path):
    # Real repo suites: tasks-only (cap-kit=15), datasets-only (calibrated=10), mixed datasets+tasks (regression=4).
    assert cp.suite_task_count(HARBOR_DIR.parent / "kit-tests" / "suites" / "cap-kit.yaml") == 15
    assert cp.suite_task_count(HARBOR_DIR / "suites" / "calibrated.yaml") == 10
    assert cp.suite_task_count(HARBOR_DIR.parent / "kit-tests" / "suites" / "regression.yaml") == 4

    # Refuses unpinned dataset (missing task_names), YAML anchor, invalid YAML, non-mapping, and empty suite.
    for name, body in [
        ("unpinned.yaml", "datasets:\n  - name: terminal-bench\n    version: '2.0'\n"),
        ("anchor.yaml", "a: &x\n  - foo\ntasks: *x\n"),
        ("broken.yaml", "tasks: [\n"),
        ("list.yaml", "- just-a-list\n"),
        ("empty.yaml", "tasks: []\n"),
    ]:
        p = tmp_path / name
        p.write_text(body)
        with pytest.raises(ValueError):
            cp.suite_task_count(p)


def test_duration_from_iso_timestamps_and_input_validation():
    ts_rows = [
        {**SONNET_OBS[0], "duration_sec": None, "started_at": "2026-11-28T17:00:00Z", "finished_at": "2026-11-28T17:05:00Z"},
        {**SONNET_OBS[1], "duration_sec": None, "started_at": "2026-11-28T17:00:00+00:00", "finished_at": "2026-11-28T17:06:00+00:00"},
        {**SONNET_OBS[2], "duration_sec": None, "started_at": "2026-11-28T17:00:00Z", "finished_at": "2026-11-28T17:07:00Z"},
    ]
    res = cp.preview(4, 1, SONNET_SVC, DEV_PRICES, ts_rows, n_concurrent=2)
    assert res["timing"]["known"] is True and res["timing"]["per_trial_median_sec"] == 360.0 and res["timing"]["per_trial_p75_sec"] == 420.0

    for bad in (
        lambda: cp.preview(0, 1, SONNET_SVC, DEV_PRICES, SONNET_OBS),
        lambda: cp.preview(1, 0, SONNET_SVC, DEV_PRICES, SONNET_OBS),
        lambda: cp.preview(True, 1, SONNET_SVC, DEV_PRICES, SONNET_OBS),
        lambda: cp.preview(1, 1, "", DEV_PRICES, SONNET_OBS),
        lambda: cp.preview(1, 1, SONNET_SVC, DEV_PRICES, SONNET_OBS, n_concurrent=0),
        lambda: cp.preview(1, 1, SONNET_SVC, DEV_PRICES, "not-a-list"),
        lambda: cp.preview_arms(1, 1, [], DEV_PRICES, SONNET_OBS),
        lambda: cp.preview_arms(1, 1, "abc", DEV_PRICES, SONNET_OBS),
    ):
        with pytest.raises(ValueError):
            bad()


def test_cli_from_json_single_multi_arm_and_clean_errors(tmp_path, capsys):
    hist = tmp_path / "hist.json"
    hist.write_text(json.dumps(SONNET_OBS + HAIKU_OBS))

    # Single-arm with real datasets-only suite YAML (calibrated.yaml -> 10 tasks) + dev prices -> JSON output.
    cp.main([
        "--from-json", str(hist),
        "--suite", "suites/calibrated.yaml",
        "--attempts", "3",
        "--model", SONNET_SVC,
        "--prices", "envs/dev/prices.yaml",
        "--code-dir", str(HARBOR_DIR),
        "--n-concurrent", "8",
        "--json",
    ])
    out = json.loads(capsys.readouterr().out)
    assert out["known"] is True and out["tasks"] == 10 and out["planned_trials"] == 30 and out["timing"]["timeout_risk"] is False

    # Multi-arm human-readable text output without --prices (fallback header-only prices.yaml -> unknown cost, known timing).
    cp.main([
        "--from-json", str(hist),
        "--tasks", "15",
        "--attempts", "2",
        "--model", SONNET_SVC,
        "--model", HAIKU_SVC,
        "--code-dir", str(HARBOR_DIR),
        "--n-concurrent", "2",
    ])
    text = capsys.readouterr().out
    assert "Total cost: unknown" in text and "TIMEOUT RISK" in text and HAIKU_SVC in text

    # Clean argparse errors (exit 2, no raw tracebacks) on bad JSON, non-dict items, missing suite, and invalid --attempts.
    bad_json = tmp_path / "bad.json"
    bad_json.write_text("{not-json")
    non_dicts = tmp_path / "non_dicts.json"
    non_dicts.write_text("[1, 2, 3]")
    for argv in (
        ["--from-json", str(tmp_path / "missing.json"), "--tasks", "1", "--attempts", "1", "--model", SONNET_SVC],
        ["--from-json", str(bad_json), "--tasks", "1", "--attempts", "1", "--model", SONNET_SVC],
        ["--from-json", str(non_dicts), "--tasks", "1", "--attempts", "1", "--model", SONNET_SVC],
        ["--from-json", str(hist), "--suite", "suites/does-not-exist.yaml", "--code-dir", str(HARBOR_DIR), "--attempts", "1", "--model", SONNET_SVC],
        ["--from-json", str(hist), "--tasks", "1", "--attempts", "0", "--model", SONNET_SVC],
    ):
        with pytest.raises(SystemExit) as exc:
            cp.main(argv)
        assert exc.value.code == 2
        capsys.readouterr()


def test_shared_cost_preview_cases_fixture_parity():
    """Shared 1-trial generation cost-preview fixture matches cost_preview.preview() (kept equal with S6b TS port)."""
    fixture = json.loads((Path(__file__).parent / "fixtures" / "cost-preview-cases.json").read_text(encoding="utf-8"))
    prices = fixture["prices"]
    assert len(fixture["cases"]) >= 5
    for case in fixture["cases"]:
        res = cp.preview(
            case["tasks"],
            case["attempts"],
            case["model"],
            prices,
            case["history"],
            n_concurrent=case["n_concurrent"],
            rpm_limit=case.get("rpm_limit"),
        )
        exp = case["expected"]
        assert res["known"] is exp["known"], case["name"]
        assert res["sample_trials"] == exp["sample_trials"], case["name"]
        assert res["destination_model"] == exp["destination_model"], case["name"]
        assert res["estimated_median_usd"] == exp["estimated_median_usd"], case["name"]
        assert res["estimated_p75_usd"] == exp["estimated_p75_usd"], case["name"]
        assert exp["display_contains"] in res["display"], (case["name"], res["display"])
        exp_t = exp["timing"]
        assert res["timing"]["known"] is exp_t["known"], case["name"]
        assert res["timing"]["wall_median_sec"] == exp_t["wall_median_sec"], case["name"]
        assert res["timing"]["wall_p75_sec"] == exp_t["wall_p75_sec"], case["name"]
        if "rate_limit" in exp:
            exp_rl = exp["rate_limit"]
            assert res["rate_limit"]["known"] is exp_rl["known"], case["name"]
            assert res["rate_limit"]["rate_limit_risk"] is exp_rl["rate_limit_risk"], case["name"]
            assert res["rate_limit"]["projected_peak_rpm"] == exp_rl["projected_peak_rpm"], case["name"]
            assert res["rate_limit"]["recommended_max_n_concurrent"] == exp_rl["recommended_max_n_concurrent"], case["name"]
            if "sample_trials" in exp_rl:
                assert res["rate_limit"]["sample_trials"] == exp_rl["sample_trials"], case["name"]
            if "display_contains" in exp_rl:
                assert exp_rl["display_contains"] in res["rate_limit"]["display"], (case["name"], res["rate_limit"]["display"])
        else:
            assert res["rate_limit"] is None, case["name"]
        if exp["reason_contains"]:
            assert exp["reason_contains"] in res["reason"], (case["name"], res["reason"])
            assert res["display"] == "unknown", case["name"]
        else:
            assert res["reason"] == "", case["name"]


def _obs_with_requests(rows: list[dict], requests_seq: list[int]) -> list[dict]:
    return [{**r, "requests": req} for r, req in zip(rows, requests_seq, strict=True)]


def test_single_arm_rate_limit_risk_and_status_breakdown_fallback():
    # Per-trial RPMs: 16/2=8, 20/2=10, 24/2=12, 28/2=14 -> median=11.0, p75=12.0 RPM/trial
    # Using status-code breakdown columns (requests_2xx + requests_429) produces identical RPMs.
    hist = [
        {**row(SONNET_SVC, SONNET_DEST, 200_000, 100_000, 10_000, 120.0), "requests_2xx": 15, "requests_429": 1},
        {**row(SONNET_SVC, SONNET_DEST, 200_000, 100_000, 10_000, 120.0), "requests_2xx": 20, "requests_429": 0},
        {**row(SONNET_SVC, SONNET_DEST, 200_000, 100_000, 10_000, 120.0), "requests_2xx": 24, "requests_5xx": 0},
        {**row(SONNET_SVC, SONNET_DEST, 200_000, 100_000, 10_000, 120.0), "requests_2xx": 28},
    ]
    # At n=4 workers, burst=1.5, rpm_limit=120: peak = 4 * 12 * 1.5 = 72.0 <= 96.0 (80% of 120) -> SAFE, rec_max=5
    safe = cp.preview(10, 8, SONNET_SVC, DEV_PRICES, hist, suite=SUITE, n_concurrent=4, rpm_limit=120)
    rl = safe["rate_limit"]
    assert rl["known"] is True and rl["rate_limit_risk"] is False
    assert rl["per_trial_median_rpm"] == 11.0 and rl["per_trial_p75_rpm"] == 12.0
    assert rl["projected_peak_rpm"] == 72.0 and rl["utilization_peak"] == 0.6
    assert rl["recommended_max_n_concurrent"] == 5 and rl["reason"] == ""

    # At n=6 workers, peak = 6 * 12 * 1.5 = 108.0 > 96.0 -> RATE LIMIT RISK with recommended <= 5
    risky = cp.preview(10, 8, SONNET_SVC, DEV_PRICES, hist, suite=SUITE, n_concurrent=6, rpm_limit=120)
    rl2 = risky["rate_limit"]
    assert rl2["known"] is True and rl2["rate_limit_risk"] is True
    assert rl2["projected_peak_rpm"] == 108.0 and rl2["utilization_peak"] == 0.9
    assert rl2["recommended_max_n_concurrent"] == 5
    assert "recommend n_concurrent <= 5" in rl2["reason"]

    # Invalid rpm_limit / burst_factor refused cleanly
    for kwargs in ({"rpm_limit": 0}, {"rpm_limit": -10}, {"rpm_limit": True}, {"rpm_limit": 120, "burst_factor": 0.5}):
        with pytest.raises(ValueError):
            cp.preview(10, 8, SONNET_SVC, DEV_PRICES, hist, suite=SUITE, n_concurrent=4, **kwargs)


def test_multi_arm_rate_limit_and_asymmetric_throttle_risk_and_shared_service():
    # Sonnet: 12 RPM/trial p75; Haiku: 6 RPM/trial p75
    sonnet_hist = _obs_with_requests(
        [row(SONNET_SVC, SONNET_DEST, 200_000, 100_000, 10_000, 120.0) for _ in range(4)],
        [16, 20, 24, 28],
    )
    haiku_hist = _obs_with_requests(
        [row(HAIKU_SVC, HAIKU_DEST, 200_000, 100_000, 10_000, 120.0) for _ in range(4)],
        [8, 10, 12, 14],
    )
    hist = sonnet_hist + haiku_hist

    # 1. Symmetric safe arms (both under 300 RPM cap -> 36% and 18% peak util, max < 50% -> neither risk!)
    sym = cp.preview_arms(
        10, 8, [SONNET_SVC, HAIKU_SVC], DEV_PRICES, hist, suite=SUITE, n_concurrent=6,
        rpm_limits={SONNET_SVC: 300, HAIKU_SVC: 300},
    )
    assert sym["rate_limit"]["known"] is True
    assert sym["rate_limit"]["rate_limit_risk"] is False
    assert sym["rate_limit"]["asymmetric_throttle_risk"] is False

    # 2. Asymmetric arms: Sonnet at 90% of 120 RPM (risk=True) vs Haiku at 45% of 120 RPM (risk=False) -> BOTH flags True!
    asym = cp.preview_arms(
        10, 8, [SONNET_SVC, HAIKU_SVC], DEV_PRICES, hist, suite=SUITE, n_concurrent=6,
        rpm_limits={SONNET_SVC: 120, HAIKU_SVC: 120},
    )
    arl = asym["rate_limit"]
    assert arl["known"] is True
    assert arl["rate_limit_risk"] is True
    assert arl["asymmetric_throttle_risk"] is True
    assert arl["highest_utilization_arm"] == SONNET_SVC
    assert "asymmetric throttle exposure" in arl["reason"]

    # 3. Sub-80% asymmetric spread: Sonnet at 67.5% of 160 RPM vs Haiku at 33.8% of 160 RPM (spread 33.7pp >= 25pp, max >= 50%)
    sub_asym = cp.preview_arms(
        10, 8, [SONNET_SVC, HAIKU_SVC], DEV_PRICES, hist, suite=SUITE, n_concurrent=6,
        rpm_limits={SONNET_SVC: 160, HAIKU_SVC: 160},
    )
    assert sub_asym["rate_limit"]["rate_limit_risk"] is False
    assert sub_asym["rate_limit"]["asymmetric_throttle_risk"] is True

    # 4. Shared service with concurrent_arms=2: each arm alone is 54% of 200 RPM (safe), but 2 concurrent arms = 108% -> risk!
    shared = cp.preview_arms(
        10, 8, [SONNET_SVC, SONNET_SVC], DEV_PRICES, sonnet_hist, suite=SUITE, n_concurrent=6,
        rpm_limits={SONNET_SVC: 200}, concurrent_arms=2,
    )
    srl = shared["rate_limit"]
    assert srl["known"] is True
    assert srl["rate_limit_risk"] is True
    assert srl["asymmetric_throttle_risk"] is False
    assert srl["max_utilization_peak"] == 1.08
    assert srl["min_utilization_peak"] == 1.08
    assert srl["service_aggregates"][SONNET_SVC]["projected_peak_rpm"] == 216.0
    assert "shared service" in srl["reason"]

    # 4b. Verifier MUST 2 repro: ["svc_a", "svc_a", "svc_b"] with concurrent_arms=2:
    # Each svc_a arm alone is 50% (60/120 RPM, safe) -> shared aggregate is 100% (120/120 RPM, rate_limit_risk=True);
    # svc_b is 30% (36/120 RPM, rate_limit_risk=False). Must surface max_utilization_peak=1.0 AND asymmetric_throttle_risk=True!
    svc_a_hist = [
        {**row("svc_a", SONNET_DEST, 200_000, 100_000, 10_000, 60.0), "model_requests": 10.0}
        for _ in range(4)
    ]
    svc_b_hist = [
        {**row("svc_b", HAIKU_DEST, 200_000, 100_000, 10_000, 60.0), "model_requests": 6.0}
        for _ in range(4)
    ]
    mixed_shared = cp.preview_arms(
        10, 8, ["svc_a", "svc_a", "svc_b"], DEV_PRICES, svc_a_hist + svc_b_hist, suite=SUITE, n_concurrent=4,
        rpm_limits={"svc_a": 120, "svc_b": 120}, concurrent_arms=2,
    )
    mrl = mixed_shared["rate_limit"]
    assert mrl["known"] is True
    assert mrl["rate_limit_risk"] is True
    assert mrl["asymmetric_throttle_risk"] is True
    assert mrl["highest_utilization_arm"] == "svc_a"
    assert mrl["max_utilization_peak"] == 1.0
    assert mrl["min_utilization_peak"] == 0.3
    assert mrl["display"] == "100% max peak RPM utilization (svc_a; range 30%..100%, 2 concurrent arms)"
    assert "asymmetric throttle exposure" in mrl["reason"] and "shared service svc_a" in mrl["reason"]

    # 4c. Same ["svc_a", "svc_a", "svc_b"] sequentially (concurrent_arms=1): svc_a stays 50% (safe), spread 20pp < 25pp -> safe & symmetric!
    seq_shared = cp.preview_arms(
        10, 8, ["svc_a", "svc_a", "svc_b"], DEV_PRICES, svc_a_hist + svc_b_hist, suite=SUITE, n_concurrent=4,
        rpm_limits={"svc_a": 120, "svc_b": 120}, concurrent_arms=1,
    )
    assert seq_shared["rate_limit"]["rate_limit_risk"] is False
    assert seq_shared["rate_limit"]["asymmetric_throttle_risk"] is False
    assert seq_shared["rate_limit"]["max_utilization_peak"] == 0.5

    # 5. Missing rpm_limit for one arm fails closed to unknown
    partial = cp.preview_arms(
        10, 8, [SONNET_SVC, HAIKU_SVC], DEV_PRICES, hist, suite=SUITE, n_concurrent=6,
        rpm_limits={SONNET_SVC: 300},
    )
    assert partial["rate_limit"]["known"] is False
    assert partial["rate_limit"]["rate_limit_risk"] is None
    assert partial["rate_limit"]["asymmetric_throttle_risk"] is None
    assert "no rpm_limit configured" in partial["rate_limit"]["reason"]


def test_rate_limit_insufficient_one_and_two_rows_and_harbor_trial_usage_model_requests():
    # Verifier MUST 1 (live harbor_trial_usage schema): 5 real-shaped rows with `model_requests`
    live_rows = [
        {**row(SONNET_SVC, SONNET_DEST, 200_000, 100_000, 10_000, 60.0), "model_requests": mreq}
        for mreq in (3.0, 2.0, 2.0, 3.0, 3.0)
    ]
    live_res = cp.preview(10, 8, SONNET_SVC, DEV_PRICES, live_rows, suite=SUITE, n_concurrent=4, rpm_limit=300)
    assert live_res["rate_limit"]["known"] is True
    assert live_res["rate_limit"]["sample_trials"] == 5
    assert live_res["rate_limit"]["rate_limit_risk"] is False
    assert live_res["rate_limit"]["projected_peak_rpm"] == 18.0

    # Verifier SHOULD 2 (kills H2_M2 `len(rpms) < 1` mutant): 1 or 2 request-rate rows (< min_trials=3) -> unknown!
    for n_req_rows in (1, 2):
        mixed_rows = [
            ({**row(SONNET_SVC, SONNET_DEST, 200_000, 100_000, 10_000, 60.0), "model_requests": 10.0}
             if idx < n_req_rows
             else row(SONNET_SVC, SONNET_DEST, 200_000, 100_000, 10_000, 60.0))
            for idx in range(4)
        ]
        res = cp.preview(10, 8, SONNET_SVC, DEV_PRICES, mixed_rows, suite=SUITE, n_concurrent=4, rpm_limit=120)
        assert res["known"] is True
        assert res["rate_limit"]["known"] is False
        assert res["rate_limit"]["rate_limit_risk"] is None
        assert res["rate_limit"]["sample_trials"] == n_req_rows
        assert "need at least 3" in res["rate_limit"]["reason"]


def test_cli_rate_limit_risk_text_and_json(tmp_path, capsys):
    sonnet_hist = _obs_with_requests(
        [row(SONNET_SVC, SONNET_DEST, 200_000, 100_000, 10_000, 120.0) for _ in range(4)],
        [16, 20, 24, 28],
    )
    haiku_hist = _obs_with_requests(
        [row(HAIKU_SVC, HAIKU_DEST, 200_000, 100_000, 10_000, 120.0) for _ in range(4)],
        [8, 10, 12, 14],
    )
    hist = tmp_path / "hist.json"
    hist.write_text(json.dumps(sonnet_hist + haiku_hist))

    cp.main([
        "--from-json", str(hist),
        "--tasks", "10",
        "--attempts", "8",
        "--model", SONNET_SVC,
        "--model", HAIKU_SVC,
        "--prices", "envs/dev/prices.yaml",
        "--code-dir", str(HARBOR_DIR),
        "--n-concurrent", "6",
        "--rpm-limit", f"{SONNET_SVC}=120",
        "--rpm-limit", f"{HAIKU_SVC}=120",
    ])
    text = capsys.readouterr().out
    assert "RATE LIMIT RISK" in text and "ASYMMETRIC THROTTLE RISK" in text

    cp.main([
        "--from-json", str(hist),
        "--tasks", "10",
        "--attempts", "8",
        "--model", SONNET_SVC,
        "--prices", "envs/dev/prices.yaml",
        "--code-dir", str(HARBOR_DIR),
        "--n-concurrent", "4",
        "--rpm-limit", "120",
        "--json",
    ])
    out = json.loads(capsys.readouterr().out)
    assert out["rate_limit"]["known"] is True and out["rate_limit"]["rate_limit_risk"] is False
