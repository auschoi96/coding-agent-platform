"""J2a: each candidate arm judged against current, the comparison table and the pick (gate.py)."""

import gate

PRICES = {"gpt-6.1-sol": {"input": 2.20, "cache_read": 0.11, "output": 11.00, "source": "fitted, m15-calibration.md", "kind": "measured"}}


def trial(task, reward=1.0, valid=True, minutes=10.0, dest="gpt-6.1-sol", inp=1_000_000, cache=500_000, out=100_000):
    return {"task_name": task, "reward": reward, "reward_valid": valid, "minutes": minutes, "destination_models": [dest] if dest else [],
            "input_tokens": inp, "cache_tokens": cache, "output_tokens": out}


def test_price_by_token_type_and_unknown_is_none():
    # 0.5M uncached input at 2.20, 0.5M cache reads at 0.11, 0.1M output at 11.00: 1.10 + 0.055 + 1.10.
    assert abs(gate.trial_cost(trial("a"), PRICES) - 2.255) < 1e-9
    assert gate.trial_cost(trial("a", dest="claude-sonnet-5-5"), PRICES) is None
    assert gate.trial_cost(trial("a", dest=None), PRICES) is None
    assert gate.trial_cost(trial("a", dest="gpt-6.1-sol", inp=None), PRICES) is None


def test_trial_summary_counts_times_and_cost_per_pass():
    ts = [trial("a"), trial("a", reward=0.0, minutes=20), trial("b", valid=False, minutes=30), trial("b", minutes=40)]
    s = gate.trial_summary(ts, PRICES)
    assert (s["pass"], s["fail"], s["err"]) == (2, 1, 1)
    assert s["p50_minutes"] == 25.0 and s["p95_minutes"] == 40.0
    assert abs(s["cost_per_pass"] - 4 * 2.255 / 2) < 1e-9
    s = gate.trial_summary([trial("a"), trial("a", dest="claude-sonnet-5-5")], PRICES)
    assert s["cost_per_pass"] is None  # one unknown price makes the arm's cost unknown, never a partial sum


def test_candidate_runs_are_the_comparisons_other_arms():
    labels = [("job-9", {"comparison": "job-9", "arm": "current"}), ("job-9-fast", {"comparison": "job-9", "arm": "fast"}),
              ("job-9-fast", {"comparison": "job-9", "arm": "fast"}), ("job-8-x", {"comparison": "job-8", "arm": "x"}), ("job-7", {})]
    assert gate.candidate_runs(labels, "job-9") == ["job-9-fast"]
    assert gate.candidate_runs(labels, "job-7") == []


def report(run, model, tasks, rung="safe", digest="d1", harbor="0.26.0", cost=1.0, current=False):
    return {"run_id": run, "slot": {"model": model, "suite_digest": digest}, "harbor_version": harbor,
            "card": {"card.verdict": rung}, "tasks": {t: {"candidate": c} for t, c in tasks.items()},
            "metrics": {"gate/pass_at_1": sum(x / n for x, n in tasks.values()) / len(tasks)},
            "summary": {"pass": 1, "fail": 0, "err": 0, "p50_minutes": 1.0, "p95_minutes": 2.0, "cost_per_pass": cost},
            "current": current}


GOOD = {f"t{i}": (5, 5) for i in range(10)}
WEAK = {**{f"t{i}": (5, 5) for i in range(9)}, "t9": (4, 5)}
BAD = {f"t{i}": (2, 5) for i in range(10)}


def test_pick_is_the_cheapest_arm_safe_against_the_best():
    arms = [report("job-1", "big", GOOD, cost=3.0, current=True), report("job-1-small", "small", WEAK, cost=1.0),
            report("job-1-tiny", "tiny", BAD, rung="worse", cost=0.2)]
    p = gate.pick(arms, margin=0.10, seed=1)
    assert p["arm"] == "job-1-small" and p["provisional"]
    assert "job-1-tiny" in p["not_safe"]


def test_no_pick_without_a_margin_an_unknown_cost_an_incomplete_arm_or_mixed_suites():
    base = [report("job-1", "big", GOOD, cost=3.0, current=True), report("job-1-small", "small", WEAK, cost=1.0)]
    assert gate.pick(base, margin=None, seed=1)["arm"] is None
    assert gate.pick([base[0], {**base[1], "summary": {**base[1]["summary"], "cost_per_pass": None}}], margin=0.10, seed=1)["arm"] is None
    assert gate.pick([base[0], report("job-1-small", "small", WEAK, rung="incomplete")], margin=0.10, seed=1)["arm"] is None
    assert gate.pick([base[0], report("job-1-small", "small", WEAK, digest="d2")], margin=0.10, seed=1)["arm"] is None
    assert gate.pick([base[0], report("job-1-small", "small", WEAK, harbor="0.25.0")], margin=0.10, seed=1)["arm"] is None
    assert gate.pick(base[:1], margin=0.10, seed=1)["arm"] is None  # one arm: nothing to compare


def test_comparison_table_lists_every_arm_current_first():
    arms = [report("job-1-small", "small", WEAK, cost=1.0), report("job-1", "big", GOOD, cost=None, current=True)]
    table = gate.comparison_table(arms, margin=0.10, seed=1)
    assert [r["arm"] for r in table["rows"]] == ["current", "small"]
    assert table["rows"][0]["cost_per_pass"] is None and table["rows"][1]["cost_per_pass"] == 1.0
    md = gate.comparison_markdown(table)
    assert "| current | big |" in md and "unknown" in md and "provisional pick" not in md  # an unknown cost means no pick
    assert table["pick"]["arm"] is None


def test_an_arms_run_judges_each_candidate_against_current_and_prints_the_table(monkeypatch, capsys):
    import sys

    from test_gate import fake_gate_env, trial, usage_row

    def rows(run, model, passing, variant, arm, comparison="job-2"):
        out = []
        for i, task in enumerate(f"t{n}" for n in range(6)):
            for j in range(3):
                u = {**usage_row(run, f"{task}__{j}", task, 1.0 if (i * 3 + j) < passing else 0.0), "model": model}
                out.append(u)
        trials = [{**trial(u["run_id"], u["task_name"], model=model), "trial_id": u["trial_id"], "variant": variant,
                   "labels": {"harbor_version": "0.26.0", **({"comparison": comparison, "arm": arm} if comparison else {})},
                   "initial_context_tokens": 50,
                   **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")}}
                  for u in out]
        return out, trials
    cu, ct = rows("job-2", "anthropic/c.cap_gateway.coding_default", 18, None, "current")
    fu, ft = rows("job-2-fast", "anthropic/c.cap_gateway.coding_fast", 12, "arm:fast", "fast")
    bu, bt = rows("job-1", "anthropic/c.cap_gateway.coding_default", 18, None, None, comparison=None)
    writes = fake_gate_env(monkeypatch, {"v": cu + fu + bu, "t": ct + ft + bt}, logged_runs=["job-2", "job-2-fast"])
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-2", "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
                                      "--baseline-run-ids", "job-1", "--print-only", "--attempts", "3"])
    gate.main()
    out = capsys.readouterr().out
    assert writes == []
    assert "print-only: job-2 would read" in out and "print-only: job-2-fast would read" in out
    assert "compared with job-2" in out or '"baseline_run_ids": [\n    "job-2"\n  ]' in out
    assert "| Arm | Model | PASS / FAIL / ERR |" in out and "| current | anthropic/c.cap_gateway.coding_default | 18 / 0 / 0 |" in out
    assert "| fast | anthropic/c.cap_gateway.coding_fast | 12 / 6 / 0 |" in out and "vs current" in out
    assert "vs baseline job-1 |" in out  # current's delta names the runs it was compared with
