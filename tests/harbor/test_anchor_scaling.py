"""H6 (E1.5) tests: anchor failure threshold scaled with k, deterministic A/A simulation grid,
baseline anchor re-certification audit, and plan_guard parity."""

from __future__ import annotations

import hashlib
import json
import math
import random
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone

import gate
from cap_harbor import plan_suite as ps
from test_gate import fake_gate_env, usage_row

DAY = datetime(2026, 12, 1, tzinfo=timezone.utc)


def _derive_seed(*parts: object) -> int:
    h = hashlib.sha256("|".join(str(p) for p in parts).encode("utf-8")).digest()
    return int.from_bytes(h[:8], "big")


def _binom_draw(rng: random.Random, n: int, p: float) -> int:
    return sum(1 for _ in range(n) if rng.random() < p)


def test_h6_anchor_fail_threshold_scales_with_k_and_controls_binomial_tail():
    """Exact threshold values and Binomial upper-tail bound <= 1% at p = 0.95 for every n >= 2."""
    expected = {1: 1, 2: 2, 3: 2, 4: 3, 5: 3, 6: 3, 8: 3, 10: 4, 15: 4, 20: 5, 30: 6}
    prev = 0
    for n in range(1, 31):
        f = gate.anchor_fail_threshold(n)
        assert f >= prev, f"non-monotonic at n={n}: {f} < {prev}"
        prev = f
        if n in expected:
            assert f == expected[n], f"n={n}: expected {expected[n]}, got {f}"
        if n >= 2:
            tail = sum(math.comb(n, i) * (0.05**i) * (0.95 ** (n - i)) for i in range(f, n + 1))
            assert tail <= gate.ANCHOR_MAX_FALSE_ALARM + 1e-12, f"n={n}, f={f}: tail={tail}"
            if f > gate.STABLE_FAILS:
                prev_tail = sum(math.comb(n, i) * (0.05**i) * (0.95 ** (n - i)) for i in range(f - 1, n + 1))
                assert prev_tail > gate.ANCHOR_MAX_FALSE_ALARM, f"n={n}, f={f} not minimal"

    # At k=20, 4 failures no longer false-flag Broken; 5 failures do.
    base20 = {"a": (20, 20)}
    assert gate.stable_failures({"a": (16, 20)}, base20, anchors={"a"}) == []
    assert gate.stable_failures({"a": (15, 20)}, base20, anchors={"a"}) == ["a"]
    # At k=10, 3 failures no longer false-flag Broken; 4 failures do.
    base15 = {"a": (15, 15)}
    assert gate.stable_failures({"a": (7, 10)}, base15, anchors={"a"}) == []
    assert gate.stable_failures({"a": (6, 10)}, base15, anchors={"a"}) == ["a"]


def test_h6_simulation_grid_aa_false_broken_bounded_and_real_breaks_caught():
    """Deterministic simulation grid (k in 5, 10, 20; 3 anchors; p in 0.95, 0.976):
    unchanged setup stays <= 2% false Broken across all k (vs ~6% at k=5 and ~23%-60% at k=20 on Z1),
    while a genuinely broken anchor (p=0.20 or p=0.0) is caught >= 90% at k=5 and >= 99% at k=10, 20."""
    n_anchors = 3
    anchors = {f"anchor_{j}" for j in range(n_anchors)}
    base = {t: (20, 20) for t in anchors}
    runs = 1500

    def sampled_failures(rng, k, probabilities, draws):
        # Count identical three-anchor draws within each cell. Keep the task names, draw order and multiplicities.
        samples = Counter(
            tuple((task, (_binom_draw(rng, k, p), k)) for task, p in probabilities.items())
            for _ in range(draws)
        )
        for sample, count in samples.items():
            yield gate.stable_failures(dict(sample), base, anchors=anchors), count

    for p_null in (0.95, 0.976):
        for k in (5, 10, 20):
            rng = random.Random(_derive_seed("h6_null", p_null, k))
            null = sampled_failures(rng, k, dict.fromkeys(anchors, p_null), runs)
            broken = sum(count for failed, count in null if failed)
            rate = broken / runs
            assert rate <= 0.02, f"A/A false Broken too high at p={p_null}, k={k}: {rate:.4f}"

    # Detection power when 1 of 3 anchors truly breaks (p drops to 0.20 or 0.0).
    for k, min_power in ((5, 0.90), (10, 0.99), (20, 0.99)):
        rng = random.Random(_derive_seed("h6_power", k))
        power = sampled_failures(rng, k, {"anchor_0": 0.20, "anchor_1": 0.976, "anchor_2": 0.976}, 1000)
        caught = sum(count for failed, count in power if "anchor_0" in failed)
        assert caught / 1000 >= min_power, f"Broken anchor power too low at k={k}: {caught / 1000:.3f}"


def test_h6_anchor_certification_audit_and_recertification_notices(monkeypatch, tmp_path, capsys):
    """Explicit profile anchors are audited against the baseline: failed_in_baseline anchors do not trigger Broken
    and emit a plain re-certification notice; under_certified (< 15 trials) anchors emit a plain notice too."""
    cert = gate.evaluate_anchor_certification(
        {"anc_ok", "anc_thin", "anc_failed", "anc_missing"},
        {
            "anc_ok": (15, 15),
            "anc_thin": (5, 5),
            "anc_failed": (14, 15),
        },
    )
    assert cert == {
        "cert_min": 15,
        "certified": ["anc_ok"],
        "under_certified": ["anc_thin"],
        "failed_in_baseline": ["anc_failed"],
        "missing_from_baseline": ["anc_missing"],
    }
    assert gate.evaluate_anchor_certification(None, {"a": (15, 15)}) is None

    # End-to-end gate.main() run with 1 failed-in-baseline anchor and 1 under-certified anchor (5/5 baseline).
    usage_rows = []
    trial_rows = []
    tasks = ["anc_failed", "anc_thin", "t2", "t3", "t4"]
    for run_id, day_off in (("job-base", 0), ("job-cand", 1)):
        for t in tasks:
            for a in range(5):
                # anc_failed fails once in baseline (4/5) and fails 3/5 in candidate -> must NOT trigger Broken!
                if run_id == "job-base" and t == "anc_failed" and a == 0:
                    rew = 0.0
                elif run_id == "job-cand" and t == "anc_failed" and a < 3:
                    rew = 0.0
                else:
                    rew = 1.0
                u = {
                    **usage_row(run_id, f"{t}__{a}", t, rew),
                    "started_at": DAY + timedelta(days=day_off),
                    "finished_at": DAY + timedelta(days=day_off),
                    "recorded_at": DAY + timedelta(days=day_off),
                    "destination_models": ["claude-sonnet-5-5"],
                }
                usage_rows.append(u)
                trial_rows.append({
                    **u,
                    "labels": {"harbor_version": "0.26.0"},
                    "initial_context_tokens": 50,
                    "policy_digest": "pd",
                    "harness_version": "2.1.312",
                    "skills": [],
                    "mcp_servers": [],
                    "variant": None,
                    **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
                })

    code_dir = tmp_path / "code"
    (code_dir / "suites").mkdir(parents=True)
    (code_dir / "suites" / "x.yaml").write_text("tasks: []\n", encoding="utf-8")
    (code_dir / "suites" / "x.profile.yaml").write_text(
        'margin: 0.10\nmargin_rationale: "H6 test"\nanchors: [anc_failed, anc_thin]\n',
        encoding="utf-8",
    )
    fake_gate_env(
        monkeypatch,
        {"v": usage_rows, "t": trial_rows, "i": [], "q": [], "r": []},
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
            "--attempts", "5",
            "--code-dir", str(code_dir),
            "--print-only",
        ],
    )
    capsys.readouterr()
    gate.main()
    out = capsys.readouterr().out
    rep = json.loads(out[: out.rindex("}") + 1])
    assert rep["stable_tasks_broken"] == []
    assert rep["card"]["card.verdict"] != "broken"
    assert rep["anchor_certification"]["failed_in_baseline"] == ["anc_failed"]
    assert rep["anchor_certification"]["under_certified"] == ["anc_thin"]
    assert any("anc_failed failed in baseline and need re-certification" in r for r in rep["reasons"])
    assert any("anc_thin have fewer than 15 clean baseline trials" in r for r in rep["reasons"])


def test_h6_plan_guard_matches_scaled_stable_failures_at_k5_and_k20():
    """plan_suite._anchor_delta_at_p uses gate.anchor_fail_threshold(k) so planner and gate stay aligned."""
    for k in (5, 10, 20):
        f_min = gate.anchor_fail_threshold(k)
        p, d = 0.95, 0.25
        q = p - d
        expected = (p**k) * sum(math.comb(k, j) * (q**j) * ((1.0 - q) ** (k - j)) for j in range(k - f_min + 1))
        assert abs(ps._anchor_delta_at_p(p, d, k) - expected) < 1e-12
