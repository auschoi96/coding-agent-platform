"""J2a: each candidate arm judged against current, the comparison table and the pick (gate.py)."""

import gate

PRICES = {"gpt-6.1-sol": {"input": 2.20, "cache_read": 0.11, "output": 11.00, "source": "fitted, m15-calibration.md", "kind": "fitted"}}


def trial(task, reward=1.0, valid=True, minutes=10.0, dest="gpt-6.1-sol", inp=1_000_000, cache=500_000, out=100_000, counted=True):
    return {"task_name": task, "reward": reward, "reward_valid": valid, "minutes": minutes, "destination_models": [dest] if dest else [],
            "input_tokens": inp, "cache_tokens": cache, "output_tokens": out, "counted": counted}


def test_price_by_token_type_and_unknown_is_none():
    # 0.5M uncached input at 2.20, 0.5M cache reads at 0.11, 0.1M output at 11.00: 1.10 + 0.055 + 1.10.
    assert abs(gate.trial_cost(trial("a"), PRICES) - 2.255) < 1e-9
    assert gate.trial_cost(trial("a", dest="claude-sonnet-5-5"), PRICES) is None
    assert gate.trial_cost(trial("a", dest=None), PRICES) is None
    assert gate.trial_cost(trial("a", dest="gpt-6.1-sol", inp=None), PRICES) is None


def test_trial_summary_counts_times_and_cost_per_pass():
    ts = [trial("a"), trial("a", reward=0.0, minutes=20), trial("b", valid=False, minutes=30), trial("b", minutes=40),
          trial("b", minutes=None, counted=False)]
    s = gate.trial_summary(ts, PRICES)
    assert (s["pass"], s["fail"], s["err"], s["fallback"]) == (2, 1, 1, 1)  # a fallback trial isn't a pass, but its spend counts
    assert s["p50_minutes"] == 25.0 and s["p95_minutes"] == 40.0
    assert abs(s["cost_per_pass"] - 5 * 2.255 / 2) < 1e-9
    s = gate.trial_summary([trial("a"), trial("a", dest="claude-sonnet-5-5")], PRICES)
    assert s["cost_per_pass"] is None and s["cost"] is None  # one unknown price makes the arm's cost unknown, never a partial sum
    s = gate.trial_summary([trial("a", reward=0.0)], PRICES)
    assert s["cost"] is not None and s["cost_per_pass"] is None  # known cost, no passes
    assert gate.trial_cost(trial("a", inp=100, cache=500, out=0), PRICES) >= 0  # more cache reads than input never prices negative


def test_candidate_runs_are_the_comparisons_other_arms():
    labels = [("job-9", {"comparison": "job-9", "arm": "current"}), ("job-9-fast", {"comparison": "job-9", "arm": "fast"}),
              ("job-9-fast", {"comparison": "job-9", "arm": "fast"}), ("job-8-x", {"comparison": "job-8", "arm": "x"}), ("job-7", {})]
    assert gate.candidate_runs(labels, "job-9") == ["job-9-fast"]
    assert gate.candidate_runs(labels, "job-7") == []


def report(run, model, tasks, rung="safe", digest="d1", harbor="0.26.0", cost=1.0, current=False, hacks=0, passes=None):
    passes = sum(x for x, _ in tasks.values()) if passes is None else passes
    return {"run_id": run, "slot": {"model": model, "suite_digest": digest}, "harbor_version": harbor, "anchors": None,
            "card": {"card.verdict": rung}, "tasks": {t: {"candidate": c} for t, c in tasks.items()},
            "metrics": {"gate/pass_at_1": sum(x / n for x, n in tasks.values()) / len(tasks), "gate/hack_trials": hacks},
            "summary": {"pass": passes, "fail": 0, "err": 0, "fallback": 0, "p50_minutes": 1.0, "p95_minutes": 2.0,
                        "cost": None if cost is None else cost * max(passes, 1), "cost_per_pass": cost if passes else None},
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
    assert gate.pick([base[0], report("job-1-small", "small", WEAK, cost=None)], margin=0.10, seed=1)["arm"] is None
    assert gate.pick([base[0], report("job-1-small", "small", WEAK, rung="incomplete")], margin=0.10, seed=1)["arm"] is None
    assert gate.pick([base[0], report("job-1-small", "small", WEAK, digest="d2")], margin=0.10, seed=1)["arm"] is None
    assert gate.pick([base[0], report("job-1-small", "small", WEAK, harbor="0.25.0")], margin=0.10, seed=1)["arm"] is None
    assert gate.pick(base[:1], margin=0.10, seed=1)["arm"] is None  # one arm: nothing to compare


def test_the_pick_never_names_a_broken_worse_hacked_or_passless_arm():
    # The cheapest arm is Broken on its own card: it's never the pick, nor the best, even with the highest pass@1.
    arms = [report("job-1", "big", WEAK, cost=3.0, current=True), report("job-1-hacked", "x", GOOD, rung="broken", cost=0.1, hacks=2)]
    p = gate.pick(arms, margin=0.10, seed=1)
    assert p["arm"] == "job-1" and "job-1-hacked" in p["not_safe"]
    nothing = {f"t{i}": (0, 5) for i in range(10)}
    arms = [report("job-1", "big", GOOD, cost=3.0, current=True), report("job-1-none", "x", nothing, rung="safe", cost=0.1)]
    p = gate.pick(arms, margin=0.10, seed=1)
    assert p["arm"] == "job-1" and "job-1-none" in p["not_safe"]
    # Every arm passed nothing: no pick (and no crash on two unknown costs per pass).
    p = gate.pick([report("job-1", "big", nothing, current=True), report("job-1-b", "x", nothing)], margin=0.10, seed=1)
    assert p["arm"] is None and "passed nothing" in p["why"]


def test_comparison_table_lists_every_arm_current_first():
    arms = [report("job-1-small", "small", WEAK, cost=1.0), report("job-1", "big", GOOD, cost=None, current=True)]
    table = gate.comparison_table(arms, margin=0.10, seed=1)
    assert [r["arm"] for r in table["rows"]] == ["current", "small"]
    assert table["rows"][0]["cost_per_pass"] is None and table["rows"][1]["cost_per_pass"] == 1.0
    md = gate.comparison_markdown(table)
    assert "| current | big |" in md and "unknown" in md and "provisional pick" not in md  # an unknown cost means no pick
    assert table["pick"]["arm"] is None
    nothing = {f"t{i}": (0, 5) for i in range(10)}
    md = gate.comparison_markdown(gate.comparison_table([report("job-1", "big", GOOD, current=True),
                                                         {**report("job-1-a", "big", nothing), "aa": True}], margin=0.10, seed=1,
                                                        skipped={"job-1-b": "no MLflow run"}))
    assert "| a (A/A) | big |" in md and "no passes" in md and "not judged: job-1-b (no MLflow run)" in md


def arms_run(monkeypatch, capsys, logged=("job-2", "job-2-fast"), argv=("--print-only",), attempts="3",
             candidate_model="anthropic/c.cap_gateway.coding_fast"):
    """gate.main on a two-arm run: job-2 (current, coding_default, 18 of 18 passing) and its candidate job-2-fast (coding_fast, 12 of
    18), with current named against job-1. Returns the output and the writes the fakes recorded."""
    import sys

    from test_gate import fake_gate_env, trial, usage_row

    def rows(run, model, passing, variant, arm, comparison="job-2"):
        out = [{**usage_row(run, f"{task}__{j}", task, 1.0 if (i * 3 + j) < passing else 0.0), "model": model}
               for i, task in enumerate(f"t{n}" for n in range(6)) for j in range(3)]
        trials = [{**trial(u["run_id"], u["task_name"], model=model), "trial_id": u["trial_id"], "variant": variant,
                   "reward": u["reward"], "suite": u["suite"],
                   "labels": {"harbor_version": "0.26.0", **({"comparison": comparison, "arm": arm} if comparison else {})},
                   "initial_context_tokens": 50,
                   **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")}}
                  for u in out]
        return out, trials
    cu, ct = rows("job-2", "anthropic/c.cap_gateway.coding_default", 18, None, "current")
    fu, ft = rows("job-2-fast", candidate_model, 12, "arm:fast", "fast")
    bu, bt = rows("job-1", "anthropic/c.cap_gateway.coding_default", 18, None, None, comparison=None)
    writes = fake_gate_env(monkeypatch, {"v": cu + fu + bu, "t": ct + ft + bt, "r": []}, logged_runs=list(logged))
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-2", "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
                                      "--baseline-run-ids", "job-1", "--attempts", attempts, *argv])
    gate.main()
    return capsys.readouterr().out, writes


def test_an_arms_run_judges_each_candidate_against_current_and_prints_the_table(monkeypatch, capsys):
    out, writes = arms_run(monkeypatch, capsys)
    assert writes == []
    assert "print-only: job-2 would read" in out and "print-only: job-2-fast would read" in out
    assert '"baseline_run_ids": [\n    "job-2"\n  ]' in out  # the candidate is judged against current
    assert "| Arm | Model | PASS / FAIL / ERR |" in out and "| current | anthropic/c.cap_gateway.coding_default | 18 / 0 / 0 |" in out
    assert "| fast | anthropic/c.cap_gateway.coding_fast | 12 / 6 / 0 |" in out and "vs current" in out
    assert "vs baseline job-1 |" in out  # current's delta names the runs it was compared with


def test_an_arms_run_writes_a_row_and_tags_per_arm_and_the_table_on_both(monkeypatch, capsys):
    out, writes = arms_run(monkeypatch, capsys, argv=("--results-table", "r"))
    assert writes.count("saveAsTable r") == 2 and writes.count("set_tags") == 2 and writes.count("log_dict") == 4
    assert writes.count("log_text") == 2 and "start_run mlflow-job-2" in writes and "start_run mlflow-job-2-fast" in writes


def test_a_candidate_of_an_incomplete_current_is_incomplete_in_print_only_too(monkeypatch, capsys):
    # 5 attempts planned, 3 ran: current measured too little, so it's incomplete, and a candidate judged against it is too.
    out, writes = arms_run(monkeypatch, capsys, attempts="5")
    assert writes == [] and "print-only: job-2 would read incomplete" in out and "print-only: job-2-fast would read incomplete" in out
    assert "named baseline job-2 was judged incomplete" in out


def test_a_candidate_error_other_than_not_judged_fails_the_task(monkeypatch, capsys):
    import pytest
    # Only NotJudged (raised before anything is written for the arm) is listed as "not judged"; any other error, such as a write
    # failing after the arm's MLflow tags, stops the task so a half-written arm is never reported as skipped.
    judge = gate.judge

    def failing(a, *rest):
        if a.run_id == "job-2-fast":
            raise RuntimeError("the candidate's write failed")
        return judge(a, *rest)
    monkeypatch.setattr(gate, "judge", failing)
    with pytest.raises(RuntimeError, match="the candidate's write failed"):
        arms_run(monkeypatch, capsys, argv=("--results-table", "r"))
    assert issubclass(gate.NotJudged, RuntimeError)


def test_an_arm_that_changes_nothing_under_test_is_labelled_aa(monkeypatch, capsys):
    out, _ = arms_run(monkeypatch, capsys, candidate_model="anthropic/c.cap_gateway.coding_default")
    assert "| fast (A/A) |" in out and "never counts toward the validation's A/A row" in out
    out, _ = arms_run(monkeypatch, capsys)
    assert "(A/A)" not in out


def test_a_candidate_without_an_mlflow_run_is_listed_and_current_stands(monkeypatch, capsys):
    out, writes = arms_run(monkeypatch, capsys, logged=("job-2",), argv=("--results-table", "r"))
    assert writes.count("saveAsTable r") == 1  # current's row only
    assert "not judged: job-2-fast (job-2-fast has no MLflow run" in out


def test_a_candidate_judged_against_a_current_whose_canary_passed_is_incomplete(monkeypatch, capsys, tmp_path):
    # PR-K1: a run whose canary passed is never anyone's baseline, its own arms' included. t5 is the canary: current (and job-1)
    # pass it; the candidate (12 of 18, t0-t3) doesn't, so it's Incomplete against current, and current reads Broken on its pass.
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("canaries: [t5]\n")
    out, writes = arms_run(monkeypatch, capsys, argv=("--print-only", "--code-dir", str(tmp_path)))
    assert writes == [] and "print-only: job-2 would read regression" in out and "print-only: job-2-fast would read incomplete" in out
    assert "named baseline job-2 passed canary t5" in out
