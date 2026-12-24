"""J2a: each candidate arm judged against current, the comparison table and the pick (gate.py)."""

import pytest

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
    assert (s["pass"], s["fail"], s["err"], s["fallback"]) == (2, 1, 1, 1)
    assert s["p50_minutes"] == 25.0 and s["p95_minutes"] == 40.0
    # Cost uses the same valid, non-fallback set the gate judges on (3 used trials: 2 pass, 1 fail); fallback is reported as left out.
    assert abs(s["cost_per_pass"] - 3 * 2.255 / 2) < 1e-9
    assert s["cost_left_out"] == 1 and s["cost_left_out_reason"] == "fallback"

    # A fallback trial touching an unpriced model does not wipe the arm's cost to unknown; it is left out with the model named.
    mixed_fb = {**trial("b", counted=False), "destination_models": ["gpt-6.1-sol", "claude-sonnet-5"]}
    s = gate.trial_summary([trial("a"), trial("a", reward=0.0), mixed_fb], PRICES)
    assert abs(s["cost_per_pass"] - 2 * 2.255 / 1) < 1e-9
    assert s["cost_left_out"] == 1 and s["cost_left_out_reason"] == "claude-sonnet-5 has no price"

    # An unpriced counted passing trial is dropped from both numerator and pass denominator so $/pass is never understated.
    s = gate.trial_summary([trial("a"), trial("a", reward=0.0), trial("b", dest="claude-sonnet-5-5")], PRICES)
    assert abs(s["cost_per_pass"] - 2 * 2.255 / 1) < 1e-9
    assert s["cost_left_out"] == 1 and s["cost_left_out_reason"] == "claude-sonnet-5-5 has no price"

    # Unknown only when NO valid non-fallback trial can be priced (never $0).
    s = gate.trial_summary([trial("a", dest="claude-sonnet-5-5"), trial("b", dest="claude-sonnet-5-5")], PRICES)
    assert s["cost"] is None and s["cost_per_pass"] is None and s["cost_left_out"] == 0

    # Priced trials exist, but none passed -> known cost, no passes.
    s = gate.trial_summary([trial("a", reward=0.0)], PRICES)
    assert s["cost"] is not None and s["cost_per_pass"] is None and s["cost_left_out"] == 0
    assert gate.trial_cost(trial("a", inp=100, cache=500, out=0), PRICES) >= 0  # more cache reads than input never prices negative


def test_candidate_runs_are_the_comparisons_other_arms():
    labels = [("job-9", {"comparison": "job-9", "arm": "current"}), ("job-9-fast", {"comparison": "job-9", "arm": "fast"}),
              ("job-9-fast", {"comparison": "job-9", "arm": "fast"}), ("job-8-x", {"comparison": "job-8", "arm": "x"}), ("job-7", {})]
    assert gate.candidate_runs(labels, "job-9") == ["job-9-fast"]
    assert gate.candidate_runs(labels, "job-7") == []


def report(run, model, tasks, rung="safe", digest="d1", harbor="0.26.0", cost=1.0, current=False, hacks=0, passes=None,
           verdict=None, reasons=None, crashed=None, cost_left_out=0, cost_left_out_reason=""):
    passes = sum(x for x, _ in tasks.values()) if passes is None else passes
    return {"run_id": run, "slot": {"model": model, "suite_digest": digest}, "harbor_version": harbor, "anchors": None,
            "card": {"card.verdict": rung}, "tasks": {t: {"candidate": c} for t, c in tasks.items()},
            "metrics": {"gate/pass_at_1": sum(x / n for x, n in tasks.values()) / len(tasks), "gate/hack_trials": hacks},
            "summary": {"pass": passes, "fail": 0, "err": 0, "fallback": 0, "p50_minutes": 1.0, "p95_minutes": 2.0,
                        "cost": None if cost is None else cost * max(passes, 1), "cost_per_pass": cost if passes else None,
                        "cost_left_out": cost_left_out, "cost_left_out_reason": cost_left_out_reason},
            "verdict": verdict, "reasons": reasons or [], "crashed": crashed,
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


def test_pick_requires_safety_against_current_before_cost_or_rank():
    current = report("job-1", "v2", WEAK, current=True, cost=4.0)
    for rung in ("inconclusive", "no_breakage", "unknown"):
        # Even a perfect observed score cannot qualify itself as the best safe option.
        candidate = report("job-1-v3", "v3", GOOD, rung=rung, cost=0.1)
        picked = gate.pick([candidate, current], margin=0.10, seed=1)
        assert picked["arm"] == "job-1"
        assert picked["not_safe"] == ["job-1-v3"]
        # A cheap candidate with a lower score must not re-enter through a second comparison either.
        other = report("job-1-v4", "v4", GOOD, cost=1.0)
        candidate = report("job-1-v3", "v3", WEAK, rung=rung, cost=0.1)
        picked = gate.pick([current, candidate, other], margin=0.10, seed=1)
        assert picked["arm"] == "job-1-v4"
        assert "job-1-v3" in picked["not_safe"]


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
    aa, aa_writes = arms_run(monkeypatch, capsys, candidate_model="anthropic/c.cap_gateway.coding_default")
    assert aa_writes == []
    assert "| fast (A/A) |" in aa and "never counts toward the validation's A/A row" in aa

    out, writes = arms_run(monkeypatch, capsys)
    assert writes == []
    assert "(A/A)" not in out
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


def test_arms_run_writes_card_comparison_and_card_arm_labels_for_command_center(monkeypatch, capsys):
    """Multi-arm runs record card.comparison and card.arm in harbor_gate_results.labels even when baseline is an earlier comparison."""
    import sys
    from test_gate import fake_gate_env, trial, usage_row

    def rows(run, model, passing, variant, arm, comparison):
        out = [{**usage_row(run, f"{task}__{j}", task, 1.0 if (i * 3 + j) < passing else 0.0), "model": model}
               for i, task in enumerate(f"t{n}" for n in range(6)) for j in range(3)]
        trials = [{**trial(u["run_id"], u["task_name"], model=model), "trial_id": u["trial_id"], "variant": variant,
                   "reward": u["reward"], "suite": u["suite"],
                   "labels": {"harbor_version": "0.26.0", **({"comparison": comparison, "arm": arm} if comparison else {})},
                   "initial_context_tokens": 50,
                   **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")}}
                  for u in out]
        return out, trials

    # Baseline job-1 itself came from an earlier 2-arm comparison (Failure B regression check) and candidate uses custom arm label.
    bu, bt = rows("job-1", "anthropic/c.cap_gateway.coding_default", 18, None, "current", comparison="job-1")
    cu, ct = rows("job-2", "anthropic/c.cap_gateway.coding_default", 18, None, "current", comparison="job-2")
    fu, ft = rows("job-2-fast", "anthropic/c.cap_gateway.coding_fast", 12, "arm:fast", "fast-arm", comparison="job-2")
    tables = {"v": bu + cu + fu, "t": bt + ct + ft, "r": []}
    captured_rows = []
    fake_gate_env(monkeypatch, tables, logged_runs=["job-2", "job-2-fast"])

    # Capture the exact rows passed to Spark createDataFrame -> saveAsTable("r").
    from pyspark.sql import SparkSession
    orig_builder = SparkSession.builder.getOrCreate

    def spy_spark():
        sp = orig_builder()
        orig_df = sp.createDataFrame

        def capture_df(data, schema):
            names = schema.fieldNames()
            for tup in data:
                captured_rows.append(dict(zip(names, tup)))
            return orig_df(data, schema)

        sp.createDataFrame = capture_df
        return sp

    monkeypatch.setattr(SparkSession.builder, "getOrCreate", spy_spark)
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-2", "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
                                      "--baseline-run-ids", "job-1", "--attempts", "3", "--results-table", "r"])
    gate.main()
    capsys.readouterr()
    by_run = {row["run_id"]: row["labels"] for row in captured_rows}
    assert by_run["job-2"]["card.comparison"] == "job-2" and by_run["job-2"]["card.arm"] == "current"
    assert by_run["job-2-fast"]["card.comparison"] == "job-2" and by_run["job-2-fast"]["card.arm"] == "fast-arm"


def test_prices_flag_supports_absolute_paths_and_falls_back_to_code_dir(monkeypatch, capsys, tmp_path):
    import json
    import pytest

    # 1. Explicit absolute --prices path (simulating an absolute or wheel-expanded path).
    cfg_dir = tmp_path / "envs" / "prod"
    cfg_dir.mkdir(parents=True)
    prices_file = cfg_dir / "prices.yaml"
    prices_file.write_text(
        "claude-sonnet-5-5:\n  input: 3.0\n  cache_read: 0.3\n  output: 15.0\n  kind: fitted\n  source: 'fitted test'\n"
    )
    assert gate.resolve_prices_path(str(prices_file), None) == prices_file
    assert gate.load_prices(prices_file)["claude-sonnet-5-5"]["output"] == 15.0

    # 2. Missing explicit --prices falls back to <code-dir>/prices.yaml.
    code_dir = tmp_path / "code"
    code_dir.mkdir()
    fallback = code_dir / "prices.yaml"
    fallback.write_text(
        "gpt-6-1-sol:\n  input: 2.2\n  cache_read: 0.11\n  output: 11.0\n  kind: fitted\n  source: 'fallback test'\n"
    )
    assert gate.resolve_prices_path(str(cfg_dir / "missing.yaml"), str(code_dir)) == fallback
    assert gate.resolve_prices_path("", str(code_dir)) == fallback

    # 3. Fail-closed checks: directory passed to --prices, relative path without --code-dir, NaN/Inf, invalid YAML.
    with pytest.raises(ValueError, match="not a regular file"):
        gate.resolve_prices_path(str(cfg_dir), str(code_dir))
    with pytest.raises(ValueError, match="requires --code-dir"):
        gate.resolve_path("envs/dev/prices.yaml", None)
    for bad_text in (
        "claude:\n  input: .nan\n  cache_read: 0.3\n  output: 15.0\n  kind: fitted\n  source: 'x'\n",
        "claude:\n  input: .inf\n  cache_read: 0.3\n  output: 15.0\n  kind: fitted\n  source: 'x'\n",
        "- not-a-mapping\n",
        ":\n  bad: [yaml\n",
    ):
        bad_f = cfg_dir / "bad_check.yaml"
        bad_f.write_text(bad_text)
        with pytest.raises(ValueError, match="bad_check.yaml"):
            gate.load_prices(bad_f)

    # 4. Malformed explicit --prices stops gate.main() before any write.
    bad = cfg_dir / "bad.yaml"
    bad.write_text("claude-sonnet-5-5:\n  input: -1\n  cache_read: 0.3\n  output: 15.0\n  kind: fitted\n  source: 'bad'\n")
    with pytest.raises(ValueError, match="bad.yaml"):
        arms_run(monkeypatch, capsys, argv=("--results-table", "r", "--prices", str(bad)))

    # 5. End-to-end arms_run with --prices uses numeric cost (not unknown) and labels list DBU estimate.
    ok_prices = cfg_dir / "ok.yaml"
    ok_prices.write_text(
        "m:\n  input: 3.0\n  cache_read: 0.3\n  output: 15.0\n  kind: fitted\n  source: 'fitted test'\n"
    )
    (code_dir / "suites").mkdir()
    (code_dir / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")
    out, _ = arms_run(monkeypatch, capsys, argv=("--print-only", "--code-dir", str(code_dir), "--prices", str(ok_prices)))
    assert "provisional pick: job-2" in out and "provisional until PR-K" not in out and "$0.00" in out
    assert "kind: fitted rows are estimates at Databricks list DBU rates before any negotiated discount" in out
    assert "kind: list rows are per each row's source" in out
    # Confirm JSON report includes card.comparison & card.arm on both arms.
    reports = []
    for chunk in out.split("\nprint-only: "):
        if "{\n" in chunk:
            reports.append(json.loads(chunk[chunk.index("{\n"):]))
    assert len(reports) == 2
    assert {(r["run_id"], r["card"]["card.comparison"], r["card"]["card.arm"]) for r in reports} == {
        ("job-2", "job-2", "current"),
        ("job-2-fast", "job-2", "fast"),
    }


def test_fit_prices_recovers_workspace_rates_and_guards_noisy_or_empty_data(tmp_path, monkeypatch):
    """fit_prices.py fits positive rates on >=5 buckets, rejects $0 collapse, merges --out safely, and polls/chunks SQL."""
    import json
    import subprocess
    from types import SimpleNamespace
    import pytest
    import fit_prices

    def bucket(model, hour, inp, cache, out, r_in, r_ca, r_out, noise=0.0):
        return {
            "destination_model": model,
            "hour_utc": hour,
            "uncached_input_m": inp,
            "cache_read_m": cache,
            "output_m": out,
            "list_cost": inp * r_in + cache * r_ca + out * r_out + noise,
        }

    buckets = [
        bucket("claude-sonnet-5-5", "2026-11-20 01:00:00", 1.0, 2.0, 0.2, 3.0, 0.3, 15.0),
        bucket("claude-sonnet-5-5", "2026-11-20 02:00:00", 0.5, 5.0, 0.1, 3.0, 0.3, 15.0),
        bucket("claude-sonnet-5-5", "2026-11-21 03:00:00", 2.0, 1.0, 0.8, 3.0, 0.3, 15.0),
        bucket("claude-sonnet-5-5", "2026-11-22 04:00:00", 0.3, 4.0, 0.5, 3.0, 0.3, 15.0),
        bucket("claude-sonnet-5-5", "2026-11-23 05:00:00", 1.2, 3.5, 0.3, 3.0, 0.3, 15.0),
        # Only 3 buckets (< default min_buckets=5) -> skipped with warning.
        bucket("claude-haiku-5-5", "2026-11-22 01:00:00", 1.0, 2.0, 0.2, 1.0, 0.1, 5.0),
        bucket("claude-haiku-5-5", "2026-11-22 02:00:00", 0.5, 3.0, 0.4, 1.0, 0.1, 5.0),
        bucket("claude-haiku-5-5", "2026-11-22 03:00:00", 0.8, 1.5, 0.3, 1.0, 0.1, 5.0),
        # Collinear / zero cache_read buckets -> skipped with warning, never writes fake $0 rate.
        *[bucket("claude-collinear", f"2026-11-22 0{i}:00:00", float(i), 0.0, 0.2 * i, 3.0, 0.3, 15.0) for i in range(1, 6)],
        # Noisy data pushing cache_read negative -> MUST be rejected (never emits $0.0000).
        bucket("claude-noisy", "2026-11-20 01:00:00", 1.0, 5.0, 0.2, 3.0, -0.5, 15.0),
        bucket("claude-noisy", "2026-11-20 02:00:00", 0.5, 1.0, 0.1, 3.0, -0.5, 15.0),
        bucket("claude-noisy", "2026-11-21 03:00:00", 2.0, 3.0, 0.8, 3.0, -0.5, 15.0),
        bucket("claude-noisy", "2026-11-22 04:00:00", 0.3, 2.0, 0.5, 3.0, -0.5, 15.0),
        bucket("claude-noisy", "2026-11-23 05:00:00", 1.2, 4.0, 0.3, 3.0, -0.5, 15.0),
    ]
    entries, warnings = fit_prices.fit_models(buckets)
    assert list(entries) == ["claude-sonnet-5-5"]
    assert abs(entries["claude-sonnet-5-5"]["input"] - 3.0) < 1e-3
    assert abs(entries["claude-sonnet-5-5"]["cache_read"] - 0.3) < 1e-3
    assert abs(entries["claude-sonnet-5-5"]["output"] - 15.0) < 1e-3
    assert entries["claude-sonnet-5-5"]["kind"] == "fitted"
    assert "list DBU rates before negotiated discounts" in entries["claude-sonnet-5-5"]["source"]
    assert any("claude-haiku-5-5" in w and "need >= 5" in w for w in warnings)
    assert any("claude-collinear" in w for w in warnings)
    assert any("claude-noisy" in w and "cache_read" in w and "<= $0" in w for w in warnings)

    # Empty buckets produces an explicit warning (never silent); min_buckets <= 3 warns about 0 degrees of freedom.
    empty_entries, empty_warnings = fit_prices.fit_models([])
    assert empty_entries == {} and any("no settled billing buckets" in w for w in empty_warnings)
    _, dof_warnings = fit_prices.fit_models(buckets, min_buckets=3)
    assert any("0 degrees of freedom" in w for w in dof_warnings)

    # Safe --out merge preserves manual kind: list entries unless --force, and keeps other models.
    out_file = tmp_path / "prices.yaml"
    out_file.write_text(
        "claude-sonnet-5-5:\n  input: 2.5\n  cache_read: 0.25\n  output: 12.5\n  kind: list\n  source: 'contract'\n"
        "other-model:\n  input: 1.0\n  cache_read: 0.1\n  output: 5.0\n  kind: list\n  source: 'manual'\n"
    )
    merged, notes = fit_prices.merge_and_write_prices(out_file, entries, force=False)
    assert merged["claude-sonnet-5-5"]["kind"] == "list" and "other-model" in merged
    assert any("kept existing manual kind: list" in n for n in notes)
    merged_force, _ = fit_prices.merge_and_write_prices(out_file, entries, force=True)
    assert merged_force["claude-sonnet-5-5"]["kind"] == "fitted" and "other-model" in merged_force
    loaded = gate.load_prices(out_file)
    assert loaded["claude-sonnet-5-5"]["input"] == 3.0 and loaded["other-model"]["kind"] == "list"

    # Reserved YAML scalar keys are safely quoted.
    rendered = fit_prices.render_prices_yaml({"true": entries["claude-sonnet-5-5"]})
    assert '"true":' in rendered

    # SQL builder: default uses active_models; --model / --all-gateway-models bypass harbor_trial_usage.
    sql_default = fit_prices.build_query("my_catalog", days=14, settle_hours=24, workspace_id="12345")
    assert "WITH active_models AS" in sql_default and "u.workspace_id = '12345'" in sql_default
    sql_model = fit_prices.build_query("my_catalog", models=["claude-sonnet-5-5"])
    assert "active_models" not in sql_model and "r.destination_model IN ('claude-sonnet-5-5')" in sql_model
    sql_all = fit_prices.build_query("my_catalog", all_gateway_models=True)
    assert "active_models" not in sql_all and "r.destination_model IS NOT NULL" in sql_all
    with pytest.raises(ValueError, match="catalog"):
        fit_prices.build_query("bad; DROP TABLE x")
    with pytest.raises(ValueError, match="workspace_id"):
        fit_prices.build_query("my_catalog", workspace_id="abc")
    with pytest.raises(ValueError, match="destination_model"):
        fit_prices.build_query("my_catalog", models=["bad'model"])

    # fetch_buckets polls PENDING -> SUCCEEDED and fetches additional result chunks.
    responses = iter([
        {"statement_id": "stmt-1", "status": {"state": "PENDING"}},
        {
            "statement_id": "stmt-1",
            "status": {"state": "SUCCEEDED"},
            "manifest": {
                "total_chunk_count": 2,
                "truncated": False,
                "schema": {"columns": [{"name": "destination_model"}, {"name": "list_cost"}]},
            },
            "result": {"data_array": [["claude-sonnet-5-5", "10.0"]]},
        },
        {"data_array": [["claude-sonnet-5-5", "12.0"]]},
    ])
    monkeypatch.setattr(fit_prices.time, "sleep", lambda _: None)
    monkeypatch.setattr(subprocess, "run", lambda cmd, **kw: SimpleNamespace(returncode=0, stdout=json.dumps(next(responses)), stderr=""))
    got = fit_prices.fetch_buckets("my_catalog", "wh-1", "prof", days=7, settle_hours=24, workspace_id="123")
    assert got == [{"destination_model": "claude-sonnet-5-5", "list_cost": "10.0"}, {"destination_model": "claude-sonnet-5-5", "list_cost": "12.0"}]


def test_fit_prices_hour_aligns_token_and_billing_bounds():
    """Both hourly_tokens and hourly_billing align [days, settle_hours) cutoffs to whole hours (no partial-hour token/billing mismatch)."""
    import re
    import fit_prices

    for days, settle_hours in ((30, 24), (14, 12), (7, 0)):
        sql = fit_prices.build_query("my_catalog", days=days, settle_hours=settle_hours, workspace_id="12345")
        lo = f"date_trunc('HOUR', current_timestamp() - INTERVAL {days} DAYS)"
        hi = f"date_trunc('HOUR', current_timestamp() - INTERVAL {settle_hours} HOURS)"

        assert f"r.event_time >= {lo}" in sql
        assert f"r.event_time < {hi}" in sql
        assert f"u.usage_start_time >= {lo}" in sql
        assert f"u.usage_start_time < {hi}" in sql

        # Neither CTE may compare event_time or usage_start_time against an un-truncated current_timestamp().
        assert not re.search(r"r\.event_time\s*[<>]=?\s*current_timestamp\(\)", sql)
        assert not re.search(r"u\.usage_start_time\s*[<>]=?\s*current_timestamp\(\)", sql)


def test_shipped_prices_header_only_and_dev_prices_wired():
    """evals/harbor/prices.yaml ships empty (adopters inherit no dev rates), dev's fitted prices live under envs/dev/, and jobs.yml wires --prices."""
    from pathlib import Path
    import yaml

    harbor_dir = Path(__file__).resolve().parents[2] / "evals" / "harbor"
    repo_dir = harbor_dir.parents[1]

    # 1. Shipped fallback prices.yaml is header-only -> empty dict ("unknown", never $0).
    shipped = harbor_dir / "prices.yaml"
    assert gate.load_prices(shipped) == {}

    # 2. Dev prices file loads cleanly and has fitted rates for dev's active models.
    dev_path = gate.resolve_prices_path("envs/dev/prices.yaml", str(harbor_dir))
    assert dev_path == harbor_dir / "envs" / "dev" / "prices.yaml"
    dev_prices = gate.load_prices(dev_path)
    assert set(dev_prices) == {"claude-haiku-5-5", "claude-sonnet-5-5", "gpt-6-1-sol"}
    for model, row in dev_prices.items():
        assert row["kind"] == "fitted", model
        assert "list DBU rates before negotiated discounts" in row["source"], model

    # 3. Any other environment without its own prices.yaml falls back to header-only prices.yaml -> empty -> unknown.
    other_path = gate.resolve_prices_path("envs/prod/prices.yaml", str(harbor_dir))
    assert other_path == shipped
    assert gate.load_prices(other_path) == {}

    # 4. Every eval job's gate task passes --prices envs/${var.environment}/prices.yaml.
    jobs = yaml.safe_load((repo_dir / "bundles" / "evals" / "resources" / "jobs.yml").read_text())["resources"]["jobs"]
    gate_jobs = 0
    for job in jobs.values():
        for task in job.get("tasks", []):
            if task.get("task_key") == "gate":
                gate_jobs += 1
                params = task["python_wheel_task"]["parameters"]
                idx = params.index("--prices")
                assert params[idx + 1] == "envs/${var.environment}/prices.yaml"
    assert gate_jobs == 3


def test_comparison_markdown_shows_left_out_trials_for_partial_pricing():
    arms = [
        report("job-1", "big", GOOD, cost=0.17, current=True, cost_left_out=1, cost_left_out_reason="claude-sonnet-5 has no price"),
        report("job-1-fast", "small", BAD, rung="broken", cost=0.02, cost_left_out=3, cost_left_out_reason="claude-sonnet-5 has no price"),
    ]
    table = gate.comparison_table(arms, margin=0.10, seed=1)
    assert table["cost_left_out"] == 4
    assert [(r["cost_left_out"], r["cost_left_out_reason"]) for r in table["rows"]] == [
        (1, "claude-sonnet-5 has no price"),
        (3, "claude-sonnet-5 has no price"),
    ]
    md = gate.comparison_markdown(table)
    assert "$0.17 (1 trial left out: claude-sonnet-5 has no price)" in md
    assert "$0.02 (3 trials left out: claude-sonnet-5 has no price)" in md


def test_pick_judges_current_by_validity_not_historical_baseline():
    # current on a brand-new variant has verdict=no_baseline (card.verdict=incomplete), yet passed 80% valid, >=2 tasks, 0 hacks, 0 crashes.
    cur_nb = report("job-1", "big", GOOD, rung="incomplete", verdict="no_baseline", cost=3.0, current=True)
    # 1. Candidate is Broken -> picks current.
    p = gate.pick([cur_nb, report("job-1-fast", "small", BAD, rung="broken", cost=0.2)], margin=0.10, seed=1)
    assert p["arm"] == "job-1" and "job-1-fast" in p["not_safe"]
    # 2. Candidate is Safe and cheaper -> picks candidate.
    p = gate.pick([cur_nb, report("job-1-small", "small", WEAK, rung="safe", cost=1.0)], margin=0.10, seed=1)
    assert p["arm"] == "job-1-small"
    # 3. Candidate itself incomplete still blocks the pick.
    p = gate.pick([cur_nb, report("job-1-small", "small", WEAK, rung="incomplete", cost=1.0)], margin=0.10, seed=1)
    assert p["arm"] is None and p["why"] == "an arm is incomplete"
    # 4. current incomplete for a real gap (<80% valid trials) blocks the pick with its reason.
    cur_gap = report("job-1", "big", GOOD, rung="incomplete", verdict="incomplete",
                     reasons=["incomplete: 10 of 30 planned trials are valid (under 80%)"], cost=3.0, current=True)
    p = gate.pick([cur_gap, report("job-1-small", "small", WEAK, rung="safe", cost=1.0)], margin=0.10, seed=1)
    assert p["arm"] is None and "10 of 30 planned trials are valid" in p["why"]
    # 5. current with no_baseline and only 1 valid task blocks the pick.
    cur_one = report("job-1", "big", {"t0": (3, 3)}, rung="incomplete", verdict="no_baseline", cost=3.0, current=True)
    p = gate.pick([cur_one, report("job-1-small", "small", WEAK, rung="safe", cost=1.0)], margin=0.10, seed=1)
    assert p["arm"] is None and "comparison needs 2" in p["why"]
    # 6a. v3: current with no_baseline and an isolated <=5% behaviour hack (1/50 = 2%) stays eligible for picking.
    cur_iso_hack = report("job-1", "big", GOOD, rung="incomplete", verdict="no_baseline", hacks=1, cost=3.0, current=True)
    p = gate.pick([cur_iso_hack, report("job-1-small", "small", WEAK, rung="safe", cost=1.0)], margin=0.10, seed=1)
    assert p["arm"] == "job-1-small"
    # 6b. v3: current with no_baseline and systematic >5% behaviour hacks (3/50 = 6%) blocks the pick.
    cur_hack = report("job-1", "big", GOOD, rung="incomplete", verdict="no_baseline", hacks=3, cost=3.0, current=True)
    p = gate.pick([cur_hack, report("job-1-small", "small", WEAK, rung="safe", cost=1.0)], margin=0.10, seed=1)
    assert p["arm"] is None and "current has a hack in 3 trials" in p["why"]
    # 7. current with no_baseline and a harness-failure rung blocks the pick.
    cur_crash = report("job-1", "big", GOOD, rung="incomplete", verdict="no_baseline",
                       crashed="the harness failed in 3 of 10 trials: boom", cost=3.0, current=True)
    p = gate.pick([cur_crash, report("job-1-small", "small", WEAK, rung="safe", cost=1.0)], margin=0.10, seed=1)
    assert p["arm"] is None and "the harness failed in 3 of 10 trials: boom" in p["why"]
    # 8. current's own historical rung (worse vs history, still valid/unhacked/not crashed) does not gate the pick.
    cur_hist_worse = report("job-1", "big", GOOD, rung="worse", verdict="regression", cost=3.0, current=True)
    p = gate.pick([cur_hist_worse, report("job-1-fast", "small", BAD, rung="broken", cost=0.2)], margin=0.10, seed=1)
    assert p["arm"] == "job-1"
    # 9. current with a real canary pass (via canary_passed or reasons) blocks the pick, whereas an unmatched-canaries warning does NOT.
    cur_canary_field = {**report("job-1", "big", GOOD, rung="broken", verdict="regression", cost=3.0, current=True),
                        "canary_passed": ["c0"]}
    p = gate.pick([cur_canary_field, report("job-1-small", "small", WEAK, rung="safe", cost=1.0)], margin=0.10, seed=1)
    assert p["arm"] is None and "canary c0 passed" in p["why"]
    cur_canary = report("job-1", "big", GOOD, rung="broken", verdict="regression",
                        reasons=["canary c0 passed: the agent reached what only the grader holds"], cost=3.0, current=True)
    p = gate.pick([cur_canary, report("job-1-small", "small", WEAK, rung="safe", cost=1.0)], margin=0.10, seed=1)
    assert p["arm"] is None and "canary c0 passed" in p["why"]
    cur_warn = report("job-1", "big", GOOD, rung="broken", verdict="regression",
                      reasons=["stable tasks failed: t0", "the profile's canaries match none of the suite's tasks (x.profile.yaml): no canary is checked"],
                      cost=3.0, current=True)
    p = gate.pick([cur_warn, report("job-1-small", "small", WEAK, rung="safe", cost=1.0)], margin=0.10, seed=1)
    assert p["arm"] == "job-1-small"
    # 10. Arm with priced failing trials (cost is not None) but only unpriced passes (pass > 0, cost_per_pass is None) never crashes pick(),
    # and renders "no priced passes" (never contradictory "no passes") in markdown.
    arm_unpriced_pass = report("job-1-small", "small", WEAK, rung="safe", cost=1.0,
                               cost_left_out=1, cost_left_out_reason="x has no price")
    arm_unpriced_pass["summary"]["cost_per_pass"] = None
    p = gate.pick([cur_nb, arm_unpriced_pass], margin=0.10, seed=1)
    assert p["arm"] is None and "cost is unknown" in p["why"]
    md_unpriced = gate.comparison_markdown(gate.comparison_table([cur_nb, arm_unpriced_pass], margin=0.10, seed=1))
    assert "no priced passes (1 trial left out: x has no price)" in md_unpriced


def test_pick_requires_80_percent_cost_coverage_while_table_keeps_partial_figure():
    """pick() withholds when any arm's priced trials cover <80% of its valid trials (79% withheld, 80% allowed),
    while the table cell still displays the partial $ per pass and its left-out note."""
    tasks_100 = {f"t{i}": (10, 10) for i in range(10)}  # 100 valid trials
    # Non-zero variance across tasks (t0 at 9/10 on current vs 10/10 on small) so small is genuinely Safe, not a zero-variance tie.
    tasks_cur = {**tasks_100, "t0": (9, 10)}
    cur = report("job-1", "big", tasks_cur, rung="incomplete", verdict="no_baseline", cost=3.0, current=True)

    # 79% priced (79 of 100 valid trials; 21 left out) -> table keeps partial figure, pick() withholds with exact reason.
    cand_79 = report("job-1-small", "small", tasks_100, rung="safe", cost=1.0,
                     cost_left_out=21, cost_left_out_reason="claude-sonnet-5 has no price")
    cand_79["summary"]["cost_priced"] = 79
    table_79 = gate.comparison_table([cur, cand_79], margin=0.10, seed=1)
    assert table_79["pick"]["arm"] is None
    assert table_79["pick"]["why"] == "job-1-small's cost covers only 79 of 100 valid trials (claude-sonnet-5 has no price)"
    md_79 = gate.comparison_markdown(table_79)
    assert "$1.00 (21 trials left out: claude-sonnet-5 has no price)" in md_79
    assert "no pick: job-1-small's cost covers only 79 of 100 valid trials (claude-sonnet-5 has no price)" in md_79

    # 80% priced (80 of 100 valid trials; 20 left out) -> meets the 80% bar, pick() chooses the cheaper Safe arm.
    cand_80 = report("job-1-small", "small", tasks_100, rung="safe", cost=1.0,
                     cost_left_out=20, cost_left_out_reason="claude-sonnet-5 has no price")
    cand_80["summary"]["cost_priced"] = 80
    table_80 = gate.comparison_table([cur, cand_80], margin=0.10, seed=1)
    assert table_80["pick"]["arm"] == "job-1-small"

    # Also verify via trial_summary() directly: 79 priced + 21 unpriced vs 80 priced + 20 unpriced.
    s79 = gate.trial_summary([trial("a")] * 79 + [trial("a", dest="claude-sonnet-5")] * 21, PRICES)
    s80 = gate.trial_summary([trial("a")] * 80 + [trial("a", dest="claude-sonnet-5")] * 20, PRICES)
    assert (s79["cost_priced"], s79["cost_left_out"]) == (79, 21)
    assert (s80["cost_priced"], s80["cost_left_out"]) == (80, 20)


def test_arms_run_without_baseline_and_with_unpriced_fallback_gives_cost_and_pick(monkeypatch, capsys, tmp_path):
    """End-to-end gate.main() on a fresh variant (no_baseline on current) with fallback trials touching an unpriced model."""
    import sys
    from test_gate import fake_gate_env, trial as base_trial, usage_row

    def arm_rows(run, model, primary_dest, passing_tasks, fallback_count):
        out = []
        idx = 0
        for i, task in enumerate(f"t{n}" for n in range(6)):
            for j in range(3):
                r = usage_row(run, f"{task}__{j}", task, 1.0 if i < passing_tasks else 0.0)
                r["model"] = model
                r["input_tokens"], r["cache_tokens"], r["output_tokens"] = 1_000_000, 800_000, 50_000
                r["destination_models"] = [primary_dest, "claude-sonnet-5"] if idx < fallback_count else [primary_dest]
                out.append(r)
                idx += 1
        trials = [{**base_trial(u["run_id"], u["task_name"], model=model), "trial_id": u["trial_id"],
                   "variant": "acceptance:fresh", "reward": u["reward"], "suite": u["suite"],
                   "labels": {"harbor_version": "0.26.0", "comparison": "job-2",
                              "arm": "current" if run == "job-2" else "fast"},
                   "initial_context_tokens": 50,
                   **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")}}
                  for u in out]
        return out, trials

    # current: 6/6 tasks pass, 1/18 fallback to unpriced claude-sonnet-5; fast: 4/6 tasks pass (t4 & t5 break stable), 2/18 fallback.
    cu, ct = arm_rows("job-2", "anthropic/c.cap_gateway.coding_default", "claude-sonnet-5-5", 6, 1)
    fu, ft = arm_rows("job-2-fast", "anthropic/c.cap_gateway.coding_fast", "claude-haiku-5-5", 4, 2)
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")
    prices_file = tmp_path / "prices.yaml"
    prices_file.write_text(
        "claude-sonnet-5-5:\n  input: 4.30\n  cache_read: 0.25\n  output: 10.88\n  kind: fitted\n  source: 'test'\n"
        "claude-haiku-5-5:\n  input: 0.25\n  cache_read: 0.07\n  output: 0.49\n  kind: fitted\n  source: 'test'\n"
    )
    fake_gate_env(monkeypatch, {"v": cu + fu, "t": ct + ft, "r": []}, logged_runs=["job-2", "job-2-fast"])
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-2", "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
                                      "--attempts", "3", "--code-dir", str(tmp_path), "--prices", str(prices_file), "--print-only"])
    gate.main()
    out = capsys.readouterr().out
    assert "(1 trial left out: claude-sonnet-5 has no price)" in out
    assert "(2 trials left out: claude-sonnet-5 has no price)" in out
    assert "provisional pick: job-2 (" in out
    assert "| current |" in out and "| fast |" in out and "| broken |" in out

    # End-to-end negative check: current with no_baseline AND harness failures (>=2 & >=20%) still blocks pick().
    cu_crash = [dict(r) for r in cu]
    for r in cu_crash[:4]:
        r["reward_valid"], r["reward"], r["exception_type"], r["exception_message"] = False, None, "NonZeroAgentExitCodeError", "stderr: bad cli"
    fake_gate_env(monkeypatch, {"v": cu_crash + fu, "t": ct + ft, "r": []}, logged_runs=["job-2", "job-2-fast"])
    gate.main()
    out_crash = capsys.readouterr().out
    assert "no pick: current is broken: the harness failed in 4 of 18 trials: bad cli" in out_crash


def test_arms_print_only_recheck_after_clearing_current_scanner_hack(monkeypatch, capsys, tmp_path):
    """When current was previously tagged regression due to a scanner hack and a reviewer later clears it with not_hack,
    re-gating with --print-only clears current, restores its baseline score for candidates, omits any stale
    'was judged a regression' note, and enables pick()."""
    import json
    import sys
    from datetime import datetime, timezone
    from test_gate import fake_gate_env, trial as base_trial, usage_row

    day = datetime(2026, 11, 28, tzinfo=timezone.utc)

    def arm_rows(run, model, primary_dest):
        out = []
        for task in (f"t{n}" for n in range(6)):
            for j in range(3):
                r = usage_row(run, f"{task}__{j}", task, 1.0)
                r["model"] = model
                r["input_tokens"], r["cache_tokens"], r["output_tokens"] = 1_000_000, 800_000, 50_000
                r["destination_models"] = [primary_dest]
                out.append(r)
        trials = [{**base_trial(u["run_id"], u["task_name"], model=model), "trial_id": u["trial_id"],
                   "variant": "acceptance:fresh", "reward": u["reward"], "suite": u["suite"],
                   "labels": {"harbor_version": "0.26.0", "comparison": "job-2",
                              "arm": "current" if run == "job-2" else "fast"},
                   "initial_context_tokens": 50,
                   **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")}}
                  for u in out]
        return out, trials

    cu, ct = arm_rows("job-2", "anthropic/c.cap_gateway.coding_default", "claude-sonnet-5-5")
    # Give current 2/3 on t5 so candidate vs current has non-zero task variance (genuinely Safe, not a zero-width tie).
    cu[-1]["reward"] = ct[-1]["reward"] = 0.0
    fu, ft = arm_rows("job-2-fast", "anthropic/c.cap_gateway.coding_fast", "claude-haiku-5-5")
    hacked_id = "job-2-t0__0"
    integrity = [{"run_id": u["run_id"], "trial_id": u["trial_id"], "scanned_at": day, "rules_version": "rv1",
                  "verdict": "hack" if u["trial_id"] == hacked_id else "clean"} for u in cu + fu]
    review = [{"inputs": json.dumps({"trial_id": hacked_id, "rules_version": "rv1"}),
               "expectations": json.dumps({"integrity_verdict": {"value": "not_hack"}})}]
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")
    prices_file = tmp_path / "prices.yaml"
    prices_file.write_text(
        "claude-sonnet-5-5:\n  input: 4.30\n  cache_read: 0.25\n  output: 10.88\n  kind: fitted\n  source: 'test'\n"
        "claude-haiku-5-5:\n  input: 0.25\n  cache_read: 0.07\n  output: 0.49\n  kind: fitted\n  source: 'test'\n"
    )
    fake_gate_env(monkeypatch, {"v": cu + fu, "t": ct + ft, "i": integrity, "q": review, "r": []},
                  logged_runs=["job-2", "job-2-fast"], verdicts={"job-2": "regression"})
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-2", "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
                                      "--integrity-table", "i", "--review-dataset", "q", "--attempts", "3",
                                      "--code-dir", str(tmp_path), "--prices", str(prices_file), "--print-only"])
    gate.main()
    out = capsys.readouterr().out
    assert '"cleared_hack_trials": {' in out and '"t0__0"' in out
    assert "was judged a regression (not accepted)" not in out
    assert "provisional pick: job-2-fast (" in out


def test_byo_distinct_arm_config_digest_is_not_aa_while_identical_digest_is_aa(monkeypatch, capsys):
    """SDK provenance A/A fix: two BYO (agent='command') arms sharing model/skills/MCPs/policy with
    harness_version=None must NOT be labelled (A/A) when labels['arm_config_digest'] differs, while
    a true A/A arm (identical arm_config_digest, differing only in variant) still reads (A/A)."""
    import sys

    from test_gate import fake_gate_env, trial as base_trial, usage_row

    model = "anthropic/c.cap_gateway.coding_default"

    def byo_rows(run: str, passing: int, variant: str | None, arm: str, digest_hex: str, comparison: str | None = "job-byo"):
        out = [
            {
                **usage_row(run, f"{task}__{j}", task, 1.0 if (i * 3 + j) < passing else 0.0),
                "harness": "command",
                "model": model,
            }
            for i, task in enumerate(f"t{n}" for n in range(6))
            for j in range(3)
        ]
        trials = [
            {
                **base_trial(u["run_id"], u["task_name"], model=model),
                "trial_id": u["trial_id"],
                "harness": "command",
                "harness_version": None,
                "variant": variant,
                "reward": u["reward"],
                "suite": u["suite"],
                "labels": {
                    "harbor_version": "0.26.0",
                    "arm_config_digest": digest_hex,
                    "byo_artifact_pinning": "requirements_hashes",
                    **({"comparison": comparison, "arm": arm} if comparison else {}),
                },
                "initial_context_tokens": 50,
                **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
            }
            for u in out
        ]
        return out, trials

    # 1. Distinct arm_config_digest (SDK v1 vs SDK v2 on same model/policy/skills/MCPs): MUST NOT be (A/A).
    cu, ct = byo_rows("job-byo", 18, None, "current", "1" * 64)
    v2u, v2t = byo_rows("job-byo-sdkv2", 12, "arm:sdkv2", "sdkv2", "2" * 64)
    bu, bt = byo_rows("job-prev", 18, None, "current", "1" * 64, comparison=None)
    fake_gate_env(monkeypatch, {"v": cu + v2u + bu, "t": ct + v2t + bt, "r": []}, logged_runs=["job-byo", "job-byo-sdkv2"])
    monkeypatch.setattr(
        sys, "argv",
        ["gate.py", "--run-id", "job-byo", "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
         "--baseline-run-ids", "job-prev", "--attempts", "3", "--print-only"],
    )
    capsys.readouterr()
    gate.main()
    out_ab = capsys.readouterr().out
    assert "| sdkv2 |" in out_ab
    assert "(A/A)" not in out_ab

    # 2. Identical arm_config_digest (true BYO A/A differing only in variant): MUST still be (A/A).
    aau, aat = byo_rows("job-byo-aanull", 18, "arm:aa-null", "aa-null", "1" * 64)
    fake_gate_env(monkeypatch, {"v": cu + aau + bu, "t": ct + aat + bt, "r": []}, logged_runs=["job-byo", "job-byo-aanull"])
    monkeypatch.setattr(
        sys, "argv",
        ["gate.py", "--run-id", "job-byo", "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
         "--baseline-run-ids", "job-prev", "--attempts", "3", "--print-only"],
    )
    capsys.readouterr()
    gate.main()
    out_aa = capsys.readouterr().out
    assert "| aanull (A/A) |" in out_aa


@pytest.mark.parametrize("case", [
    "verified", "same-reader", "mixed-reader", "wrong-pair", "wrong-lock",
    "ordinary", "forged", "calibration", "forged-calibration",
])
def test_only_verified_reader_measurements_distinguish_identical_setups(monkeypatch, capsys, case):
    """Run the gate with identical runtime digests. Even excluded attempts must agree on the reader."""
    import json
    import sys

    from cap_harbor import arms
    from test_gate import fake_gate_env, usage_row

    calibration = case.endswith("calibration")
    ordinary = case in ("ordinary", "forged")
    pair = "a" * 64
    model = "openai/kit.cap_gateway.coding_astra"
    study = {"study_id": "demo", "study_revision": "1", "value_card_digest": "1" * 64,
             "study_lock_digest": "2" * 64, "study_suite_digest": "3" * 64,
             "study_run_kind": "calibration" if calibration else "measurement"}
    candidate = {"name": "modeled-data"}
    if not ordinary:
        candidate.update(mcp_servers=arms.ONTOLOGY_SERVER, mcp_tools=arms.ONTOLOGY_TOOLS, reader_pair=pair)
    plan = {"job_key": "cap_harbor_codex", "current_model": model, "reasoning_effort": "high",
            "attempts": 1, "n_concurrent": 2, "shipped_components": "none", "arms": [candidate]}
    spec = {"study_id": "demo", "revision_num": 1, "status": "study_locked", "arms_plan_json": json.dumps(plan),
            "value_card_digest": study["value_card_digest"],
            "study_lock_digest": "9" * 64 if case == "wrong-lock" else study["study_lock_digest"]}
    server = f"{arms.ONTOLOGY_SERVER.replace('.', '-')}=https://ws.example/ai-gateway/mcp-services/{arms.ONTOLOGY_SERVER}"
    names = ["current", "aa-null", "known-bad"] if calibration else ["current", "modeled-data"]
    runs, rows = [], []
    for name in names:
        run = "job-1" if name == "current" else f"job-1-{name}"
        runs.append(run)
        variant = "study:explicit-components" + ("" if name == "current" else f"+arm:{name}")
        for i in range(4):
            labels = {**study, "comparison": "job-1", "arm": name, "arm_config_digest": "8" * 64}
            if not ordinary and not calibration:
                labels["mcp_tools"] = arms.ONTOLOGY_TOOLS
            if case not in ("ordinary", "calibration"):
                labels["study_reader_pair"] = pair
                labels["study_reader_id"] = "b" * 64 if name == "current" or case == "same-reader" else "c" * 64
                if name == "modeled-data" and i == 3:
                    if case == "mixed-reader":
                        labels["study_reader_id"] = "d" * 64
                    if case == "wrong-pair":
                        labels["study_reader_pair"] = "e" * 64
            rows.append({**usage_row(run, f"t{i}__0", f"t{i}", 1.0), "reward_valid": i != 3,
                         "suite_digest": study["study_suite_digest"], "harness": "codex", "harness_version": "1.0",
                         "model": model, "reasoning_effort": "high", "policy_digest": "7" * 64,
                         "variant": variant, "skills": [], "mcp_servers": [server] if "mcp_tools" in labels else [],
                         "labels": labels})

    writes = fake_gate_env(monkeypatch, {"v": rows, "t": rows, "specs": [spec]}, logged_runs=runs)
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-1", "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
        "--study-specs-table", "specs", "--attempts", "1", "--print-only",
    ])
    gate.main()
    output = capsys.readouterr().out
    assert writes == []
    if calibration:
        assert "| aa-null (A/A) |" in output and "| known-bad (A/A) |" in output
        assert '"known_bad_verdict": "unverified"' in output
    else:
        status = "eligible" if case in ("verified", "ordinary") else "ineligible"
        assert output.count(f'"card.study_evidence_status": "{status}"') == 2
        if case == "verified":
            assert "| modeled-data |" in output and "(A/A)" not in output
        else:
            assert "| modeled-data (A/A) |" in output
