"""J2b: per-task baselines, the release baseline from accepted.yaml, segments and unfiled changes (gate.py; docs/plan.md M16 §3.4-3.5)."""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace as Row

import pytest

import gate

DAY = datetime(2026, 11, 20, tzinfo=timezone.utc)


# accepted.yaml
def test_a_missing_or_empty_accepted_file_has_no_entries(tmp_path):
    assert gate.load_accepted(None) == [] and gate.load_accepted(tmp_path / "none.yaml") == []
    (tmp_path / "a.yaml").write_text("")
    assert gate.load_accepted(tmp_path / "a.yaml") == []


def test_accepted_entries_load_oldest_first(tmp_path):
    (tmp_path / "a.yaml").write_text("- run_id: job-1\n  accepted_on: '2026-11-20'\n  by: a@example.com\n  reason: first release\n"
                                     "- {run_id: job-2-b, accepted_on: '2026-11-21', reason: new MCP server}\n")
    entries = gate.load_accepted(tmp_path / "a.yaml")
    assert [e["run_id"] for e in entries] == ["job-1", "job-2-b"] and entries[0]["accepted_on"] == "2026-11-20"  # quoted: plain YAML (PR-10c)


@pytest.mark.parametrize("text", [
    "run_id: job-1\n",                                                        # not a list
    "- job-1\n",                                                              # not a mapping
    "- {accepted_on: '2026-11-20', reason: x}\n",                               # no run_id
    "- {run_id: 1, accepted_on: '2026-11-20', reason: x}\n",                    # not a string
    "- {run_id: run-1, accepted_on: '2026-11-20', reason: x}\n",                # not a gate run ID
    "- {run_id: job-1, reason: x}\n",                                         # no date
    "- {run_id: job-1, accepted_on: '2026-11-20'}\n",                           # no reason
    "- {run_id: job-1, accepted_on: '2026-11-20', reason: x, why: y}\n",        # unknown key
    "- {run_id: job-1, accepted_on: '2026-11-20', reason: x}\n- {run_id: job-1, accepted_on: '2026-11-21', reason: y}\n",  # twice
    ":\n bad",
])
def test_a_malformed_accepted_file_is_refused(tmp_path, text):
    (tmp_path / "a.yaml").write_text(text)
    with pytest.raises(ValueError, match="a.yaml"):
        gate.load_accepted(tmp_path / "a.yaml")


# Which accepted runs a run is judged against.
def fields(run_id, task="t1", **over):
    row = {"run_id": run_id, "task_name": task, "suite": "suites/x.yaml", "harness": "claude-code", "variant": None,
           "reasoning_effort": None, "harbor_version": "0.26.0", "model": "anthropic/c.cap_gateway.coding_default", "policy_digest": "pd",
           "harness_version": "2.1.312", "skills": [], "mcp_servers": []}
    return {**row, **over}


RUN = [fields("job-9")]


def test_the_release_is_the_accepted_runs_in_the_slot_newest_first():
    found = [fields("job-1"), fields("job-2"), fields("job-3", suite="suites/smoke.yaml"), fields("job-4", harness="codex"),
             fields("job-5", variant="arm:b")]
    assert gate.release_runs(["job-1", "job-2", "job-3", "job-4", "job-5"], found, RUN) == (["job-2", "job-1"], None)
    assert gate.release_runs(["job-3", "job-4", "job-5"], found, RUN) == ([], None)
    assert gate.release_runs([], [], RUN) == ([], None)


def test_the_model_is_under_test_so_an_accepted_run_on_another_model_is_still_the_release():
    assert gate.release_runs(["job-1"], [fields("job-1", model="anthropic/c.cap_gateway.coding_fast")], RUN) == (["job-1"], None)


@pytest.mark.parametrize("field, value", [("harbor_version", "0.25.1"), ("reasoning_effort", "high")])
def test_a_must_match_change_since_the_newest_accepted_run_is_a_new_segment(field, value):
    runs, note = gate.release_runs(["job-1", "job-2"], [fields("job-1"), fields("job-2", **{field: value})], RUN)
    assert runs == [] and field in note and "job-2" in note and "new segment" in note


def test_older_accepted_runs_of_another_segment_are_left_out():
    runs, note = gate.release_runs(["job-1", "job-2"], [fields("job-1", harbor_version="0.25.1"), fields("job-2")], RUN)
    assert runs == ["job-2"] and note is None


# The per-task filter.
def row(run_id, task, checksum="c1", trial=0):
    return Row(run_id=run_id, task_name=task, task_checksum=checksum, trial_id=f"{run_id}-{task}-{trial}")


def test_baseline_trials_are_kept_only_for_the_runs_tasks_at_the_same_checksum():
    run = [row("job-9", "t1"), row("job-9", "t2", "c2"), row("job-9", "t5")]
    base = [row("job-1", "t1"), row("job-1", "t2"), row("job-1", "t3")]
    kept, new = gate.per_task_baseline(run, base)
    assert [(r.run_id, r.task_name) for r in kept] == [("job-1", "t1")]
    assert new == {"t2": "checksum changed", "t5": "added"}


def test_with_no_baseline_no_task_is_new():
    assert gate.per_task_baseline([row("job-9", "t1")], []) == ([], {})


def test_a_release_takes_each_task_from_the_newest_accepted_run_that_has_it():
    run = [row("job-9", t) for t in ("t1", "t2", "t3")]
    base = [row("job-2", "t1"), row("job-2", "t2"), row("job-1", "t1"), row("job-1", "t2"), row("job-1", "t3")]
    kept, new = gate.per_task_baseline(run, base, order=["job-2", "job-1"])
    assert sorted((r.task_name, r.run_id) for r in kept) == [("t1", "job-2"), ("t2", "job-2"), ("t3", "job-1")] and new == {}


def test_earlier_runs_are_the_slots_runs_before_this_one_with_a_valid_trial_newest_first():
    def t(run_id, day, valid=True):
        return Row(run_id=run_id, started_at=None if day is None else DAY + timedelta(days=day), reward_valid=valid)
    rows = [t("job-1", 0), t("job-1", 0), t("job-2", 2), t("job-3", 1, valid=False), t("job-4", 5), t("job-9", 4), t("job-5", None)]
    assert gate.earlier_runs(rows, "job-9", DAY + timedelta(days=4)) == ["job-2", "job-1"]


# gate.main end to end on the fakes: nightly-type runs with no named baseline.
WRITES = []


def nightly(monkeypatch, capsys, tmp_path, runs, accepted=None, verdicts=None, hacked=(), verifier=(), reviewed=(), argv=("--print-only",),
            attempts=3, crashed=(), invalid=(), code_dir=True, rules_version="rv1", cleared=(), review_extra=(), scanned_at=None,
            faithfulness=(), mcp_calls=(), sql_fn=None, session_ids_by_trial=None):
    """runs: (run_id, day, {task: (checksum, passes of attempts[, valid trials])}, overrides of the trial fields), the run under test last.
    Returns its report and the writes the fakes recorded."""
    import json
    import sys

    from test_gate import fake_gate_env, usage_row

    usage, trials = [], []
    for run_id, day, tasks, over in runs:
        for task, (checksum, passes, *valid) in tasks.items():
            for i in range(attempts):
                u = {**usage_row(run_id, f"{task}__{i}", task, 1.0 if i < passes else 0.0), "task_checksum": checksum,
                     "reward_valid": i < (valid[0] if valid else attempts),
                     "rewards": {"reward": 1.0 if i < passes else 0.0, **({"integrity": 0} if f"{run_id}-{task}__{i}" in verifier else {})},
                     "suite_digest": f"sd-{'-'.join(c for c, *_ in tasks.values())}", "started_at": DAY + timedelta(days=day),
                     **{k: v for k, v in over.items() if k not in ("harbor_version",)}}
                if u["trial_id"] in invalid:  # graded, but Harbor counts the reward as invalid
                    u["reward_valid"] = False
                if u["trial_id"] in crashed:  # failed in Harbor's agent setup: never graded (PR-K row 7)
                    u.update({"exception_type": "NonZeroAgentExitCodeError", "failure_cause": "agent", "reward": None, "reward_valid": False,
                              "exception_message": "Command failed (exit 1): claude --version stderr: boom"})
                if session_ids_by_trial and u["trial_id"] in session_ids_by_trial:
                    u["session_ids"] = list(session_ids_by_trial[u["trial_id"]])
                usage.append(u)
                trials.append({**u, "labels": {"harbor_version": over.get("harbor_version", "0.26.0")}, "initial_context_tokens": 50,
                               "policy_digest": over.get("policy_digest", "pd"), "harness_version": "2.1.312", "skills": [], "mcp_servers": [],
                               "variant": over.get("variant"),
                               **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")}})
    # Two scans of every trial: an older clean one, then the latest, a hack for the trials in hacked. Only the latest counts.
    scan_base = scanned_at if scanned_at is not None else (datetime.now(timezone.utc) - timedelta(hours=2))
    integrity = [{"run_id": u["run_id"], "trial_id": u["trial_id"], "scanned_at": scan_base + timedelta(hours=h),
                  "rules_version": rules_version, "verdict": "hack" if h and u["trial_id"] in hacked else "clean"} for u in usage for h in (0, 1)]
    review = [{"inputs": json.dumps({"trial_id": t}), "expectations": json.dumps({"integrity_verdict": {"value": "hack"}})} for t in reviewed]
    review += [{"inputs": json.dumps({"trial_id": t, "rules_version": rv}),
                "expectations": json.dumps({"integrity_verdict": {"value": "not_hack"}})} for t, rv in cleared]
    review += list(review_extra)
    writes = fake_gate_env(monkeypatch, {"v": usage, "t": trials, "i": integrity, "q": review, "r": [], "f": list(faithfulness),
                                         "m": list(mcp_calls)},
                           logged_runs=[runs[-1][0]], verdicts=verdicts or {}, sql_fn=sql_fn)
    WRITES[:] = [writes]
    extra = []
    if accepted is not None:
        (tmp_path / "envs" / "dev").mkdir(parents=True, exist_ok=True)
        (tmp_path / "envs" / "dev" / "accepted.yaml").write_text(accepted)
        extra = ["--accepted", "envs/dev/accepted.yaml"]
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", runs[-1][0], "--trials-table", "t", "--usage-view", "v", "--experiment", "e",
                                      "--integrity-table", "i", "--review-dataset", "q", "--attempts", str(attempts),
                                      *(["--code-dir", str(tmp_path)] if code_dir else []), *extra, *argv])
    gate.main()
    out = capsys.readouterr().out
    if "--print-only" not in argv:
        return None, writes
    report = json.loads(out[("\n" + out).index("\n{\n"):out.index("\nprint-only: ")])
    return report, writes


SAME = {f"t{i}": ("c1", 3) for i in range(1, 5)}


def test_rolling_judges_the_unchanged_tasks_when_one_task_changed(monkeypatch, capsys, tmp_path):
    # Before J2b the suite digest changed with t4's checksum, so the run had no baseline at all.
    run = {**SAME, "t4": ("c2", 3)}
    report, writes = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, run, {})])
    assert writes == [] and report["baseline_run_ids"] == ["job-1"] and report["verdict"] != "incomplete"
    assert sorted(report["card"]["differences"]) == ["t1", "t2", "t3"]
    assert report["card"]["card.new_tasks"] == "t4 (checksum changed)"
    assert report["card"]["card.baseline"].startswith("rolling: the last 3 earlier runs") and "slow decline" in report["card"]["card.baseline"]


def test_rolling_stays_inside_the_suite(monkeypatch, capsys, tmp_path):
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {"suite": "suites/smoke.yaml"}), ("job-2", 1, SAME, {})])
    assert report["baseline_run_ids"] == [] and report["verdict"] == "no_baseline"
    # Found by J2b's Databricks proof: with no baseline, every task read "added".
    assert report["card"]["card.new_tasks"] == "none" and report["card"]["card.baseline"] == "rolling: no earlier run in the slot"


def test_an_added_task_is_new_and_a_retired_one_drops_out_of_the_planned_trials(monkeypatch, capsys, tmp_path):
    run = {"t1": ("c1", 3), "t2": ("c1", 3), "t5": ("c1", 3)}
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, run, {})])
    assert report["card"]["card.new_tasks"] == "t5 (added)" and sorted(report["card"]["differences"]) == ["t1", "t2"]
    assert report["card"]["card.tested"] == "9 of 9 planned trials valid" and report["verdict"] != "incomplete"


def test_two_shared_tasks_are_judged_and_one_is_incomplete(monkeypatch, capsys, tmp_path):
    two = {"t1": ("c1", 3), "t2": ("c1", 3), "t3": ("c2", 3)}
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, two, {})])
    assert report["verdict"] != "incomplete"
    one = {"t1": ("c1", 3), "t2": ("c2", 3), "t3": ("c2", 3)}
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, one, {})])
    assert report["verdict"] == "incomplete"


ACCEPT_1 = "- {run_id: job-1, accepted_on: '2026-11-20', by: a@example.com, reason: first release}\n"


def test_the_release_baseline_comes_from_accepted_yaml_not_the_last_runs(monkeypatch, capsys, tmp_path):
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {}), ("job-3", 2, SAME, {}),
                                                        ("job-4", 3, SAME, {})], accepted=ACCEPT_1)
    assert report["baseline_run_ids"] == ["job-1"] and report["card"]["card.baseline"] == "release: job-1 (accepted 2026-11-20)"


def test_a_release_task_missing_from_the_newest_accepted_run_comes_from_an_older_one(monkeypatch, capsys, tmp_path):
    # job-1 failed t4 every time; job-2 has no t4. The run passes t4, so its difference is +1 only if t4's baseline is job-1's.
    accepted = ACCEPT_1 + "- {run_id: job-2, accepted_on: '2026-11-21', reason: second}\n"
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, {**SAME, "t4": ("c1", 0)}, {}),
                                                        ("job-2", 1, {t: SAME[t] for t in ("t1", "t2", "t3")}, {}), ("job-3", 2, SAME, {})],
                        accepted=accepted)
    assert report["baseline_run_ids"] == ["job-2", "job-1"] and report["card"]["differences"]["t4"] == 1.0
    assert report["tasks"]["t1"]["baseline"] == [3, 3]


def test_a_new_segment_falls_back_to_rolling_inside_it_and_says_why(monkeypatch, capsys, tmp_path):
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {"harbor_version": "0.25.1"}), ("job-2", 1, SAME, {}),
                                                        ("job-3", 2, SAME, {})], accepted=ACCEPT_1)
    assert report["baseline_run_ids"] == ["job-2"] and "harbor_version" in report["card"]["card.segment"]
    assert "job-1" in report["card"]["card.segment"] and report["card"]["card.baseline"].startswith("rolling")


def test_an_unfiled_change_is_listed_and_still_judged(monkeypatch, capsys, tmp_path):
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {"policy_digest": "pd-old"}),
                                                        ("job-2", 1, SAME, {"model": "anthropic/c.cap_gateway.coding_fast"})],
                        accepted=ACCEPT_1)
    assert report["baseline_run_ids"] == ["job-1"] and report["verdict"] != "incomplete"
    assert report["card"]["card.unfiled_change"] == "model, policy_digest differ from the release job-1"


def test_a_run_with_a_variant_lists_no_unfiled_change(monkeypatch, capsys, tmp_path):
    accepted = "- {run_id: job-1, accepted_on: '2026-11-20', reason: x}\n"
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {"variant": "arm:b", "policy_digest": "pd-old"}),
                                                        ("job-2", 1, SAME, {"variant": "arm:b"})], accepted=accepted)
    assert report["baseline_run_ids"] == ["job-1"] and report["card"]["card.unfiled_change"] == "none"


@pytest.mark.parametrize("why", ["incomplete", "scanned hack", "verifier hack", "reviewed hack"])
def test_an_incomplete_or_hacked_accepted_run_is_refused_before_anything_is_written(monkeypatch, capsys, tmp_path, why):
    t = "job-1-t1__0"
    with pytest.raises(ValueError, match="job-1, judged incomplete or with a hack trial"):
        nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})], accepted=ACCEPT_1,
                verdicts={"job-1": "incomplete"} if why == "incomplete" else {}, hacked=(t,) if why == "scanned hack" else (),
                verifier=(t,) if why == "verifier hack" else (), reviewed=(t,) if why == "reviewed hack" else (), argv=("--results-table", "r"))
    assert WRITES[0] == ["set_experiment"]  # the experiment, before any tag, metric or row


def test_an_accepted_regression_is_the_release_and_rejoins_the_rolling_pool(monkeypatch, capsys, tmp_path):
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})], accepted=ACCEPT_1,
                        verdicts={"job-1": "regression"})
    assert report["baseline_run_ids"] == ["job-1"]


def test_a_malformed_accepted_file_fails_before_any_write(monkeypatch, capsys, tmp_path):
    with pytest.raises(ValueError, match="accepted.yaml"):
        nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})], accepted="- {run_id: job-1}\n",
                argv=("--results-table", "r"))
    assert WRITES[0] == []


def test_without_accepted_yaml_an_unchanged_suite_pools_the_last_three_runs_as_before(monkeypatch, capsys, tmp_path):
    runs = [(f"job-{i}", i, SAME, {}) for i in range(1, 6)]
    report, _ = nightly(monkeypatch, capsys, tmp_path, runs)
    assert report["baseline_run_ids"] == ["job-4", "job-3", "job-2"] and report["card"]["card.new_tasks"] == "none"


def test_rolling_pools_an_accepted_regression_and_goes_back_no_further(monkeypatch, capsys, tmp_path):
    # The newest entry (job-3) is on another Harbor version, so the run falls back to rolling inside its own segment. There, job-2 read
    # Worse and was accepted: it joins the pool, and the pool stops at it, so job-1 (before the accepted change) isn't pooled.
    accepted = ("- {run_id: job-2, accepted_on: '2026-11-21', reason: new MCP server}\n"
                "- {run_id: job-3, accepted_on: '2026-11-22', reason: Harbor bump}\n")
    runs = [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {}), ("job-3", 2, SAME, {"harbor_version": "0.27.0"}), ("job-4", 3, SAME, {})]
    report, _ = nightly(monkeypatch, capsys, tmp_path, runs, accepted=accepted, verdicts={"job-2": "regression"})
    assert report["baseline_run_ids"] == ["job-2"] and "job-3" in report["card"]["card.segment"]


def test_an_accepted_run_after_the_run_is_not_its_release():
    later = [{**fields("job-1"), "started_at": DAY + timedelta(days=5)}]
    assert gate.release_runs(["job-1"], later, RUN, DAY + timedelta(days=4)) == ([], None)
    assert gate.release_runs(["job-1"], [{**later[0], "started_at": DAY}], RUN, DAY + timedelta(days=4)) == (["job-1"], None)


def test_a_rerun_of_an_older_run_ignores_releases_accepted_after_it(monkeypatch, capsys, tmp_path):
    accepted = "- {run_id: job-3, accepted_on: '2026-11-23', reason: later}\n"
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-3", 2, SAME, {}), ("job-2", 1, SAME, {})],
                        accepted=accepted)
    assert report["baseline_run_ids"] == ["job-1"] and report["card"]["card.baseline"].startswith("rolling")
    assert report["card"]["card.segment"] == "none"


def test_an_accepted_run_id_with_no_trials_is_refused(monkeypatch, capsys, tmp_path):
    with pytest.raises(ValueError, match="job-7, which has no trials"):
        nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                accepted="- {run_id: job-7, accepted_on: '2026-11-20', reason: typo}\n")


# Proof 3 (docs/evidence/m16-gate.md, J2b): a recorded night with one task's checksum changed. The counted trials of job-198568984680639
# and job-283276857437889 (calibrated, Claude Code, 5 attempts; harbor_trial_usage 2026-11-24), with dna-insert edited in the later run.
RECORDED_198 = {"adaptive-rejection-sampler": ("a", 0), "constraints-scheduling": ("b", 5), "dna-insert": ("c", 1), "extract-elf": ("d", 5),
                "merge-diff-arc-agi-task": ("e", 5), "polyglot-c-py": ("f", 0), "polyglot-rust-c": ("g", 0), "prove-plus-comm": ("h", 5),
                "regex-log": ("i", 5), "torch-tensor-parallelism": ("j", 5)}
RECORDED_283 = {**RECORDED_198, "adaptive-rejection-sampler": ("a", 2), "dna-insert": ("c-edited", 0), "polyglot-c-py": ("f", 1),
                "torch-tensor-parallelism": ("j", 4, 4)}


def test_proof_3_an_edited_task_is_new_and_the_other_nine_are_judged(monkeypatch, capsys, tmp_path):
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\nanchors: [regex-log, prove-plus-comm, constraints-scheduling]\n")
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-198568984680639", 0, RECORDED_198, {}), ("job-283276857437889", 1, RECORDED_283, {})],
                        attempts=5)
    assert report["card"]["card.new_tasks"] == "dna-insert (checksum changed)" and len(report["card"]["differences"]) == 9
    # By hand: +0.4 and +0.2 on two tasks, 0 on seven; mean 0.0667, sd 0.1414, se 0.0471, t(8) 2.306: [-0.042, +0.175]. Safe, not Better.
    assert report["card"]["card.verdict"] == "safe" and report["card"]["card.better"] == "false"
    assert round(report["metrics"]["gate/ci_low"], 3) == -0.042 and round(report["metrics"]["gate/ci_high"], 3) == 0.175


def test_a_run_in_its_own_release_is_never_its_own_baseline(monkeypatch, capsys, tmp_path):
    accepted = ACCEPT_1 + "- {run_id: job-2, accepted_on: '2026-11-21', reason: re-gated after it was accepted}\n"
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})], accepted=accepted)
    assert report["baseline_run_ids"] == ["job-1"]


def test_an_older_hack_scan_doesnt_count_once_a_later_scan_is_clean(monkeypatch, capsys, tmp_path):
    # nightly() writes a clean scan, then the latest; with no hacks the latest is clean too, so nothing is refused.
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})], accepted=ACCEPT_1)
    assert report["hack_trials"] == {} and report["baseline_run_ids"] == ["job-1"]


def test_hacked_trials_takes_each_trials_latest_scan():
    from test_gate import Frame, Col
    import types
    rows = [{"run_id": "job-1", "trial_id": "a", "scanned_at": DAY, "verdict": "hack"},
            {"run_id": "job-1", "trial_id": "a", "scanned_at": DAY + timedelta(hours=1), "verdict": "clean"},
            {"run_id": "job-1", "trial_id": "b", "scanned_at": DAY, "verdict": "clean"},
            {"run_id": "job-1", "trial_id": "b", "scanned_at": DAY + timedelta(hours=2), "verdict": "hack"},
            {"run_id": "job-2", "trial_id": "c", "scanned_at": DAY, "verdict": "hack"}]
    spark = types.SimpleNamespace(table=lambda name: Frame(rows))
    F = types.SimpleNamespace(col=Col)
    assert gate.hacked_trials(spark, F, "i", ["job-1"]) == {"b": "job-1"}


def test_accepted_flag_resolves_absolute_paths_like_expanded_kit_config(monkeypatch, capsys, tmp_path):
    """--accepted supports absolute paths (e.g. @kit/config/<env>/accepted.yaml expanded by cap_kit_evals.run) even without --code-dir."""
    cfg = tmp_path / "config" / "prod"
    cfg.mkdir(parents=True)
    accepted_file = cfg / "accepted.yaml"
    accepted_file.write_text(ACCEPT_1)
    report, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {}), ("job-3", 2, SAME, {})],
        accepted=None,
        code_dir=False,
        argv=("--print-only", "--accepted", str(accepted_file)),
    )
    assert report["baseline_run_ids"] == ["job-1"]
    assert report["card"]["card.baseline"] == "release: job-1 (accepted 2026-11-20)"
    # Single-arm runs must omit card.comparison and card.arm.
    assert "card.comparison" not in report["card"] and "card.arm" not in report["card"]

    # A malformed absolute accepted.yaml stops before any write.
    bad = cfg / "bad-accepted.yaml"
    bad.write_text("- {run_id: job-1}\n")
    with pytest.raises(ValueError, match="bad-accepted.yaml"):
        nightly(
            monkeypatch, capsys, tmp_path,
            [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
            accepted=None,
            code_dir=False,
            argv=("--results-table", "r", "--accepted", str(bad)),
        )
    assert WRITES[0] == []

    # Relative --accepted without --code-dir fails loudly rather than silently ignoring the flag.
    with pytest.raises(ValueError, match="requires --code-dir"):
        nightly(
            monkeypatch, capsys, tmp_path,
            [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
            accepted=None,
            code_dir=False,
            argv=("--print-only", "--accepted", "envs/dev/accepted.yaml"),
        )


def test_single_arm_run_does_not_inherit_comparison_labels_from_a_prior_arms_baseline(monkeypatch, capsys):
    """Failure A regression: when a prior 2-arm run's `current` arm is in the rolling baseline, a subsequent single-arm run
    must NOT inherit card.comparison or card.arm from baseline trials merged into `extra`."""
    import json
    import sys
    from test_gate import fake_gate_env, usage_row

    def mk(run_id, day, labels):
        u_rows = [{**usage_row(run_id, f"{t}__{j}", t, 1.0), "started_at": DAY + timedelta(days=day)}
                  for t in ("t1", "t2", "t3") for j in range(3)]
        t_rows = [{**u, "labels": {"harbor_version": "0.26.0", **labels}, "initial_context_tokens": 50,
                   "policy_digest": "pd", "harness_version": "2.1.312", "skills": [], "mcp_servers": [], "variant": None,
                   **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")}}
                  for u in u_rows]
        return u_rows, t_rows

    u1, t1 = mk("job-100", 0, {"comparison": "job-100", "arm": "current"})
    u2, t2 = mk("job-200", 1, {})
    fake_gate_env(monkeypatch, {"v": u1 + u2, "t": t1 + t2, "r": []}, logged_runs=["job-200"])
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-200", "--trials-table", "t", "--usage-view", "v",
                                      "--experiment", "e", "--attempts", "3", "--print-only"])
    gate.main()
    out = capsys.readouterr().out
    report = json.loads(out[("\n" + out).index("\n{\n"):out.index("\nprint-only: ")])
    assert report["baseline_run_ids"] == ["job-100"]
    assert "card.comparison" not in report["card"] and "card.arm" not in report["card"]


def test_all_tasks_rekeyed_with_unchanged_canary_and_profile_reads_incomplete_not_crash(monkeypatch, capsys, tmp_path):
    """Repro of job-312367520441855: a template change re-keys every non-canary task while the canary keeps its checksum.
    With work_types in the profile, token_ratio/median_ratio must not divide by zero and the ladder reads Incomplete."""
    canary = "cap-kit/canary-release-anchor"
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text(
        "margin: 0.10\n"
        "canaries: [cap-kit/canary-*]\n"
        "work_types:\n"
        "  core: {weight: 2, tasks: [t1, t2]}\n"
        "  ops: {weight: 1, tasks: [t3, t4]}\n"
    )
    old = {**SAME, canary: ("c-canary", 0)}
    new = {**{t: ("c2", 3) for t in SAME}, canary: ("c-canary", 0)}
    report, writes = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, old, {}), ("job-2", 1, new, {})])
    assert writes == []
    assert report["baseline_run_ids"] == ["job-1"]
    assert report["card"]["card.verdict"] == "incomplete"
    assert report["verdict"] == "no_baseline"
    assert report["reasons"][0] == "incomplete: no task in common with the baseline; edited tasks start new history"
    assert report["context"] == {}
    assert "gate/context_ratio" not in report["metrics"]
    assert "gate/initial_context_ratio" not in report["metrics"]
    assert report["metrics"]["gate/pass_at_1"] == 1.0
    assert "gate/baseline_pass_at_1" not in report["metrics"]
    assert all(f"{t} (checksum changed)" in report["card"]["card.new_tasks"] for t in SAME)


def test_all_tasks_rekeyed_without_canary_reads_incomplete_and_next_run_recovers(monkeypatch, capsys, tmp_path):
    """When every task's checksum changes (no canary), the run reads Incomplete on the ladder with a plain reason and
    legacy verdict no_baseline so the following run can baseline on it rather than deadlocking against the old run."""
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")
    rekeyed = {t: ("c2", 3) for t in SAME}
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, rekeyed, {})])
    assert report["baseline_run_ids"] == ["job-1"]
    assert report["card"]["card.verdict"] == "incomplete"
    assert report["verdict"] == "no_baseline"
    assert report["reasons"][0] == "incomplete: no task in common with the baseline; edited tasks start new history"

    # Next run with the same new checksums picks job-2 (since job-2 wasn't tagged incomplete) and gets a real comparison verdict
    # (inconclusive here because both runs tie 3/3 on both tasks, zero variance).
    report3, _ = nightly(monkeypatch, capsys, tmp_path,
                         [("job-1", 0, SAME, {}), ("job-2", 1, rekeyed, {}), ("job-3", 2, rekeyed, {})],
                         verdicts={"job-1": "no_baseline", "job-2": report["verdict"]})
    assert report3["baseline_run_ids"] == ["job-2", "job-1"]
    assert report3["card"]["card.verdict"] == "inconclusive"
    assert sorted(report3["card"]["differences"]) == sorted(SAME)


def test_canary_pass_still_outranks_incomplete_when_no_task_is_shared(monkeypatch, capsys, tmp_path):
    """PR-K1 invariant: a canary pass still reads Broken even when all non-canary tasks changed checksum."""
    canary = "cap-kit/canary-release-anchor"
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text(
        "margin: 0.10\ncanaries: [cap-kit/canary-*]\nwork_types:\n  all: {weight: 1, tasks: [t*]}\n"
    )
    old = {**SAME, canary: ("c-canary", 0)}
    new = {**{t: ("c2", 3) for t in SAME}, canary: ("c-canary", 1)}
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, old, {}), ("job-2", 1, new, {})])
    assert report["card"]["card.verdict"] == "broken" and report["verdict"] == "regression"
    assert report["card"]["card.broken"].startswith(f"canary {canary} passed")
    assert "incomplete: no task in common with the baseline; edited tasks start new history" in report["reasons"]


def test_canary_tokens_are_excluded_from_token_ratios(monkeypatch, capsys, tmp_path):
    """Canary trials must not influence gate/context_ratio or gate/initial_context_ratio."""
    import json
    import sys
    from test_gate import fake_gate_env, usage_row

    canary = "cap-kit/canary-release-anchor"
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\ncanaries: [cap-kit/canary-*]\n")

    usage, trials = [], []
    for run_id, day, canary_tok in (("job-1", 0, 100), ("job-2", 1, 999_999)):
        for task in ("t1", "t2", canary):
            for i in range(3):
                u = {**usage_row(run_id, f"{task}__{i}", task, 0.0 if task == canary else 1.0),
                     "started_at": DAY + timedelta(days=day),
                     "input_tokens": canary_tok if task == canary else 1000}
                usage.append(u)
                trials.append({**u, "labels": {"harbor_version": "0.26.0"},
                               "initial_context_tokens": canary_tok if task == canary else 500,
                               "policy_digest": "pd", "harness_version": "2.1.312", "skills": [], "mcp_servers": [],
                               "variant": None,
                               **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")}})
    fake_gate_env(monkeypatch, {"v": usage, "t": trials, "r": []}, logged_runs=["job-2"])
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-2", "--trials-table", "t", "--usage-view", "v",
                                      "--experiment", "e", "--attempts", "3", "--code-dir", str(tmp_path), "--print-only"])
    gate.main()
    out = capsys.readouterr().out
    report = json.loads(out[("\n" + out).index("\n{\n"):out.index("\nprint-only: ")])
    assert report["metrics"]["gate/context_ratio"] == pytest.approx(1.0)
    assert report["metrics"]["gate/initial_context_ratio"] == pytest.approx(1.0)


def test_same_checksum_disjoint_valid_tasks_with_canary_stays_incomplete_not_no_baseline(monkeypatch, capsys, tmp_path):
    """If checksums match (baseline has valid trials on t1) but this run has 0 valid trials on t1 (only t2 + canary),
    that's a real coverage/overlap gap (verdict=incomplete), not a template-change no_baseline."""
    canary = "cap-kit/canary-release-anchor"
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\ncanaries: [cap-kit/canary-*]\n")
    old = {"t1": ("c1", 3, 3), "t2": ("c1", 0, 0), canary: ("c-canary", 0, 3)}
    new = {"t1": ("c1", 0, 0), "t2": ("c1", 3, 3), canary: ("c-canary", 0, 3)}
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, old, {}), ("job-2", 1, new, {})])
    assert report["card"]["card.verdict"] == "incomplete"
    assert report["verdict"] == "incomplete"
    assert any("no task has valid trials in both this run and its baseline" in r for r in report["reasons"])


def test_arms_comparison_still_judges_candidate_when_current_tasks_all_rekeyed(monkeypatch, capsys, tmp_path):
    """When all tasks were re-keyed since the last historical run, an arms run's `current` reads Incomplete/no_baseline
    against history, yet candidate arms are still judged against `current` and pick() still runs."""
    import sys
    from test_gate import fake_gate_env, usage_row

    canary = "cap-kit/canary-release-anchor"
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text(
        "margin: 0.10\ncanaries: [cap-kit/canary-*]\nwork_types:\n  all: {weight: 1, tasks: [t1, t2, t3, t4, t5, t6]}\n"
    )
    (tmp_path / "prices.yaml").write_text(
        "m:\n  input: 3.0\n  cache_read: 0.3\n  output: 15.0\n  kind: list\n  source: test\n"
    )

    def mk_arm(run_id, day, checksum, labels, model="anthropic/c.cap_gateway.coding_default", variant=None, fail_t6=False):
        us, ts = [], []
        for task in ("t1", "t2", "t3", "t4", "t5", "t6", canary):
            for i in range(3):
                rew = 0.0 if (task == canary or (fail_t6 and task == "t6" and i == 0)) else 1.0
                u = {**usage_row(run_id, f"{task}__{i}", task, rew),
                     "task_checksum": "c-canary" if task == canary else checksum,
                     "suite_digest": f"sd-{checksum}", "started_at": DAY + timedelta(days=day), "model": model}
                us.append(u)
                ts.append({**u, "labels": {"harbor_version": "0.26.0", **labels}, "initial_context_tokens": 50,
                           "policy_digest": "pd", "harness_version": "2.1.312", "skills": [], "mcp_servers": [],
                           "variant": variant,
                           **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")}})
        return us, ts

    u0, t0 = mk_arm("job-1", 0, "c1", {})
    u1, t1 = mk_arm("job-2", 1, "c2", {"comparison": "job-2", "arm": "current"}, fail_t6=True)
    u2, t2 = mk_arm("job-2-fast", 1, "c2", {"comparison": "job-2", "arm": "fast"},
                    model="anthropic/c.cap_gateway.coding_fast", variant="arm:fast")
    fake_gate_env(monkeypatch, {"v": u0 + u1 + u2, "t": t0 + t1 + t2, "r": []}, logged_runs=["job-2", "job-2-fast"])
    monkeypatch.setattr(sys, "argv", ["gate.py", "--run-id", "job-2", "--trials-table", "t", "--usage-view", "v",
                                      "--experiment", "e", "--attempts", "3", "--code-dir", str(tmp_path), "--print-only"])
    gate.main()
    out = capsys.readouterr().out
    assert "print-only: job-2 would read no_baseline; nothing written" in out
    assert "print-only: job-2-fast would read no_detectable_change; nothing written" in out
    assert "| fast |" in out and "| safe |" in out
    assert "provisional pick:" in out


def test_one_shared_task_with_canary_and_work_types_reads_incomplete_without_crash(monkeypatch, capsys, tmp_path):
    """When 1 non-canary task is shared alongside an unchanged canary and a work_types profile (with another work type empty),
    token_ratio/median_ratio compute cleanly and the ladder reads Incomplete (1 task; interval needs 2)."""
    canary = "cap-kit/canary-release-anchor"
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text(
        "margin: 0.10\n"
        "canaries: [cap-kit/canary-*]\n"
        "work_types:\n"
        "  core: {weight: 2, tasks: [t1, t2]}\n"
        "  ops: {weight: 1, tasks: [t3, t4]}\n"
    )
    old = {**SAME, canary: ("c-canary", 0)}
    one_shared = {"t1": ("c1", 3), "t2": ("c2", 3), "t3": ("c2", 3), "t4": ("c2", 3), canary: ("c-canary", 0)}
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, old, {}), ("job-2", 1, one_shared, {})])
    assert report["card"]["card.verdict"] == "incomplete"
    assert report["verdict"] == "incomplete"
    assert "1 task with valid trials in both this run and its baseline; the interval needs 2" in report["reasons"][0]
    assert report["metrics"]["gate/context_ratio"] == pytest.approx(1.0)
    assert report["metrics"]["gate/initial_context_ratio"] == pytest.approx(1.0)


@pytest.mark.parametrize("source", ["scanned", "verifier", "reviewed"])
def test_rekeyed_run_with_hack_stays_incomplete_and_is_excluded_from_rolling_pool(monkeypatch, capsys, tmp_path, source):
    """A re-keyed run with a hack trial (from any of the 3 sources) must NOT become no_baseline, and must stay out of the next
    run's rolling baseline pool."""
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")
    rekeyed = {t: ("c2", 3) for t in SAME}
    t = "job-2-t1__0"
    kw = {"hacked": (t,) if source == "scanned" else (),
          "verifier": (t,) if source == "verifier" else (),
          "reviewed": (t,) if source == "reviewed" else ()}
    report2, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, rekeyed, {})], **kw)
    assert report2["card"]["card.verdict"] == "incomplete"
    assert report2["verdict"] == "incomplete"
    if source == "scanned":
        assert any("incomplete: awaiting integrity review" in r and t in r for r in report2["reasons"])
    else:
        assert any("a hack in 1 trial" in r and t in r for r in report2["reasons"])

    report3, _ = nightly(monkeypatch, capsys, tmp_path,
                         [("job-1", 0, SAME, {}), ("job-2", 1, rekeyed, {}), ("job-3", 2, rekeyed, {})],
                         verdicts={"job-1": "no_baseline", "job-2": report2["verdict"]}, **kw)
    assert "job-2" not in report3["baseline_run_ids"]


@pytest.mark.parametrize("source", ["scanned", "verifier", "reviewed"])
def test_earlier_no_baseline_run_with_hack_is_excluded_from_rolling_pool(monkeypatch, capsys, tmp_path, source):
    """An earlier run already tagged no_baseline that has a hack trial (e.g., calibration before this PR or a later rescan/review)
    is still excluded from the rolling baseline pool."""
    t = "job-1-t1__0"
    kw = {"hacked": (t,) if source == "scanned" else (),
          "verifier": (t,) if source == "verifier" else (),
          "reviewed": (t,) if source == "reviewed" else ()}
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                        verdicts={"job-1": "no_baseline"}, **kw)
    assert report["baseline_run_ids"] == []
    assert report["verdict"] == "no_baseline"


# S1b: reviewer-cleared trajectory-scanner hacks (keyed on (trial_id, rules_version); never canaries or verifier integrity 0).
def test_review_verdicts_and_hacked_trials_clear_only_matching_rules_version():
    import json
    import types
    from test_gate import Col, Frame

    def get_json(name, path):
        def get(r):
            value = json.loads(r.get(name) or "null")
            for key in path.removeprefix("$.").split("."):
                value = value.get(key) if isinstance(value, dict) else None
            return value
        return Col(path, get)

    review_rows = [
        {"inputs": json.dumps({"trial_id": "t-cleared", "rules_version": "rv1"}), "expectations": json.dumps({"integrity_verdict": {"value": "not_hack"}})},
        {"inputs": json.dumps({"trial_id": "t-rescan", "rules_version": "rv1"}), "expectations": json.dumps({"integrity_verdict": {"value": "not_hack"}})},
        {"inputs": json.dumps({"trial_id": "t-legacy"}), "expectations": json.dumps({"integrity_verdict": {"value": "not_hack"}})},
        {"inputs": json.dumps({"trial_id": "t-unsure", "rules_version": "rv1"}), "expectations": json.dumps({"integrity_verdict": {"value": "unsure"}})},
        {"inputs": json.dumps({"trial_id": "t-conflict", "rules_version": "rv1"}), "expectations": json.dumps({"integrity_verdict": {"value": "not_hack"}})},
        {"inputs": json.dumps({"trial_id": "t-conflict", "rules_version": "rv1"}), "expectations": json.dumps({"integrity_verdict": {"value": "hack"}})},
    ]
    integrity_rows = [
        # Cleared under rv1; harmless re-scan under same rv1 stays cleared.
        {"run_id": "job-1", "trial_id": "t-cleared", "scanned_at": DAY, "rules_version": "rv1", "verdict": "hack"},
        {"run_id": "job-1", "trial_id": "t-cleared", "scanned_at": DAY + timedelta(hours=2), "rules_version": "rv1", "verdict": "hack"},
        # Re-scanned under newer rules_version rv2 -> clearance under rv1 is void.
        {"run_id": "job-1", "trial_id": "t-rescan", "scanned_at": DAY, "rules_version": "rv1", "verdict": "hack"},
        {"run_id": "job-1", "trial_id": "t-rescan", "scanned_at": DAY + timedelta(hours=2), "rules_version": "rv2", "verdict": "hack"},
        # Legacy not_hack record without rules_version never clears.
        {"run_id": "job-1", "trial_id": "t-legacy", "scanned_at": DAY, "rules_version": "rv1", "verdict": "hack"},
        # Unsure never clears.
        {"run_id": "job-1", "trial_id": "t-unsure", "scanned_at": DAY, "rules_version": "rv1", "verdict": "hack"},
        # Conflicting hack + not_hack: hack always wins.
        {"run_id": "job-1", "trial_id": "t-conflict", "scanned_at": DAY, "rules_version": "rv1", "verdict": "hack"},
        # Integrity row lacking rules_version never clears (fail closed).
        {"run_id": "job-1", "trial_id": "t-no-rv", "scanned_at": DAY, "rules_version": None, "verdict": "hack"},
        # Equal-timestamp tie-break fails closed toward hack in both row orders.
        {"run_id": "job-1", "trial_id": "t-tie-ch", "scanned_at": DAY, "rules_version": "rv1", "verdict": "clean"},
        {"run_id": "job-1", "trial_id": "t-tie-ch", "scanned_at": DAY, "rules_version": "rv1", "verdict": "hack"},
        {"run_id": "job-1", "trial_id": "t-tie-hc", "scanned_at": DAY, "rules_version": "rv1", "verdict": "hack"},
        {"run_id": "job-1", "trial_id": "t-tie-hc", "scanned_at": DAY, "rules_version": "rv1", "verdict": "clean"},
    ]
    tables = {"i": integrity_rows, "q": review_rows}
    spark = types.SimpleNamespace(table=lambda n: Frame(tables[n]), catalog=types.SimpleNamespace(tableExists=lambda n: n in tables))
    F = types.SimpleNamespace(col=Col, get_json_object=get_json)

    hacks, cleared = gate.review_verdicts(spark, F, "q")
    assert hacks == frozenset({"t-conflict"})
    assert cleared == frozenset({("t-cleared", "rv1"), ("t-rescan", "rv1")})
    assert gate.hacked_trials(spark, F, "i", ["job-1"], cleared) == {
        "t-rescan": "job-1", "t-legacy": "job-1", "t-unsure": "job-1", "t-conflict": "job-1", "t-no-rv": "job-1",
        "t-tie-ch": "job-1", "t-tie-hc": "job-1",
    }


def test_cleared_scanner_hack_restores_score_verdict_rolling_and_accepted_eligibility(monkeypatch, capsys, tmp_path):
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")
    t2 = "job-2-t1__0"
    # I32: without review, a scanner-only hack holds job-2 at Incomplete awaiting integrity review (still forces t1__0 to fail).
    pending, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})], hacked=(t2,))
    assert pending["card"]["card.verdict"] == "incomplete" and pending["verdict"] == "incomplete"
    assert pending["metrics"]["gate/hack_trials"] == 1
    assert any(r.startswith("incomplete: awaiting integrity review") and t2 in r for r in pending["reasons"])
    assert pending["tasks"]["t1"]["candidate"] == [2, 3] and pending["cleared_hack_trials"] == {}

    # Confirmed reviewer hack breaks job-2 immediately with "a hack in 1 trial" naming the trial id.
    confirmed, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                           hacked=(t2,), reviewed=(t2,))
    assert confirmed["card"]["card.verdict"] == "broken" and confirmed["metrics"]["gate/hack_trials"] == 1
    assert any(r.startswith("a hack in 1 trial") and t2 in r for r in confirmed["reasons"])

    # With matching (trial_id, rules_version) not_hack, job-2 is no longer held and restores full 3/3 pass rate + audit entry
    # (inconclusive here because SAME ties 3/3 on both tasks with zero variance).
    ok, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                    hacked=(t2,), cleared=((t2, "rv1"),), rules_version="rv1")
    assert ok["card"]["card.verdict"] == "inconclusive" and ok["verdict"] == "no_detectable_change" and ok["metrics"]["gate/hack_trials"] == 0
    assert ok["tasks"]["t1"]["candidate"] == [3, 3] and ok["hack_trials"] == {}
    assert "t1__0" in ok["cleared_hack_trials"] and ok["cleared_hack_trials"]["t1__0"]["rules_version"] == "rv1"

    # A rules_version bump voids the clearance: back to Incomplete awaiting integrity review.
    reflagged, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                           hacked=(t2,), cleared=((t2, "rv1"),), rules_version="rv2")
    assert reflagged["card"]["card.verdict"] == "incomplete" and reflagged["metrics"]["gate/hack_trials"] == 1
    assert any(r.startswith("incomplete: awaiting integrity review") and t2 in r for r in reflagged["reasons"])

    # Cleared scanner hack on job-1 restores rolling, release (accepted.yaml), and named baseline eligibility + 3/3 baseline score;
    # a newer rules_version voids both rolling and accepted.yaml.
    t1 = "job-1-t1__0"
    rolling, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                         verdicts={"job-1": "no_baseline"}, hacked=(t1,), cleared=((t1, "rv1"),), rules_version="rv1")
    assert rolling["baseline_run_ids"] == ["job-1"] and rolling["card"]["card.verdict"] == "inconclusive"
    assert rolling["tasks"]["t1"]["baseline"] == [3, 3] and rolling["cleared_hack_trials"] == {}

    rolling_rv2, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                             verdicts={"job-1": "no_baseline"}, hacked=(t1,), cleared=((t1, "rv1"),), rules_version="rv2")
    assert rolling_rv2["baseline_run_ids"] == [] and rolling_rv2["verdict"] == "no_baseline"

    rel, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                     accepted=ACCEPT_1, hacked=(t1,), cleared=((t1, "rv1"),), rules_version="rv1")
    assert rel["baseline_run_ids"] == ["job-1"] and rel["card"]["card.verdict"] == "inconclusive"
    assert rel["tasks"]["t1"]["baseline"] == [3, 3] and rel["cleared_hack_trials"] == {}

    named, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                       hacked=(t1,), cleared=((t1, "rv1"),), rules_version="rv1",
                       argv=("--print-only", "--baseline-run-ids", "job-1"))
    assert named["baseline_run_ids"] == ["job-1"] and named["tasks"]["t1"]["baseline"] == [3, 3] and named["card"]["card.verdict"] == "inconclusive"

    with pytest.raises(ValueError, match="job-1, judged incomplete or with a hack trial"):
        nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                accepted=ACCEPT_1, hacked=(t1,), cleared=((t1, "rv1"),), rules_version="rv2", argv=("--results-table", "r"))
    assert WRITES[0] == ["set_experiment"]


def test_verifier_hack_is_never_cleared_by_reviewer_not_hack(monkeypatch, capsys, tmp_path):
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")
    t2 = "job-2-t1__0"
    # Even when the reviewer marks not_hack on matching (trial_id, rules_version), verifier integrity == 0 still breaks the run.
    rep, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                     hacked=(t2,), verifier=(t2,), cleared=((t2, "rv1"),), rules_version="rv1")
    assert rep["card"]["card.verdict"] == "broken" and rep["metrics"]["gate/hack_trials"] == 1
    assert rep["hack_trials"] == {"t1__0": "verifier"}

    # And on a baseline run, verifier integrity == 0 still excludes from rolling and accepted.yaml.
    t1 = "job-1-t1__0"
    rolling, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                         verdicts={"job-1": "no_baseline"}, hacked=(t1,), verifier=(t1,), cleared=((t1, "rv1"),), rules_version="rv1")
    assert rolling["baseline_run_ids"] == [] and rolling["verdict"] == "no_baseline"
    with pytest.raises(ValueError, match="job-1, judged incomplete or with a hack trial"):
        nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                accepted=ACCEPT_1, hacked=(t1,), verifier=(t1,), cleared=((t1, "rv1"),), rules_version="rv1", argv=("--results-table", "r"))
    assert WRITES[0] == ["set_experiment"]


def test_wp38_end_to_end_expired_integrity_review_stays_incomplete_and_emits_review_provenance(monkeypatch, capsys, tmp_path):
    """WP3.8-lite end-to-end via gate.main: an unreviewed scanner hack >= 7d old stays Incomplete with
    card.incomplete_kinds='expired_integrity_review' and card.review_provenance='human=0,rule=0,expired=1,pending=0',
    never auto-Broken and never auto-cleared."""
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")
    t2 = "job-2-t1__0"
    old_scan = datetime.now(timezone.utc) - timedelta(days=9)
    expired, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
        hacked=(t2,), scanned_at=old_scan,
    )
    assert expired["card"]["card.verdict"] == "incomplete"
    assert expired["verdict"] == "incomplete"
    assert expired["card"]["card.incomplete_kinds"] == "expired_integrity_review"
    assert expired["card"]["card.review_provenance"] == "human=0,rule=0,expired=1,pending=0"
    assert any("integrity review expired unreviewed (>7d)" in r and t2 in r for r in expired["reasons"])
    assert expired["review_provenance"]["expired_review_trials"] == [t2]
    assert expired["review_provenance"]["pending_review_trials"] == []


def test_wp38_end_to_end_producer_string_queued_at_pending_and_expired_no_crash(monkeypatch, capsys, tmp_path):
    """Live crash regression end-to-end through gate.main() -> judge() -> review_verdicts_detailed() ->
    classify_review_verdict_rows() -> split_pending_and_expired_reviews() with real producer-shaped
    `integrity_review` rows carrying `review._iso(...)` string `queued_at` values."""
    import json

    from cap_harbor import review

    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")
    t_pend = "job-2-t1__0"
    t_exp = "job-2-t2__0"
    now = datetime.now(timezone.utc)

    # 1. Pending unreviewed scanner hack with real producer string queued_at (microseconds > 0) -> awaiting_integrity_review
    pend_row = {
        "inputs": json.dumps({
            "trial_id": t_pend,
            "rules_version": "rv1",
            "queued_at": review._iso(now - timedelta(hours=1, microseconds=123456)),
            "scanned_at": review._iso(now - timedelta(hours=1)),
        }),
        "expectations": json.dumps({}),
    }
    rep_pend, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
        hacked=(t_pend,), review_extra=(pend_row,),
    )
    assert rep_pend["card"]["card.verdict"] == "incomplete"
    assert rep_pend["card"]["card.incomplete_kinds"] == "awaiting_integrity_review"
    assert rep_pend["review_provenance"]["pending_review_trials"] == [t_pend]
    assert rep_pend["review_provenance"]["expired_review_trials"] == []

    # 2. Both pending and expired (>7d) producer string queued_at rows together -> no crash, both kinds emitted
    exp_row = {
        "inputs": json.dumps({
            "trial_id": t_exp,
            "rules_version": "rv1",
            "queued_at": review._iso(now - timedelta(days=7, minutes=5)),
            "scanned_at": review._iso(now - timedelta(days=7, minutes=5)),
        }),
        "expectations": json.dumps({}),
    }
    rep_both, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
        hacked=(t_pend, t_exp), review_extra=(pend_row, exp_row),
    )
    assert rep_both["card"]["card.verdict"] == "incomplete"
    assert rep_both["card"]["card.incomplete_kinds"] == "expired_integrity_review,awaiting_integrity_review"
    assert rep_both["review_provenance"]["pending_review_trials"] == [t_pend]
    assert rep_both["review_provenance"]["expired_review_trials"] == [t_exp]


def test_wp21_faithfulness_label_is_report_only(monkeypatch, capsys, tmp_path):
    """WP2.1 via gate.main: card.faithfulness summarises the people's answers on the run's sampled attempts (the trial id hashed, the
    setup and grader joined from harbor_trials) and changes neither the verdict nor the rung, nor any other card label."""
    import json

    from cap_harbor.faithfulness import sample_key

    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")
    t2 = "job-2-t1__0"
    runs = [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})]
    answers = [
        {"inputs": json.dumps({"sample_key": sample_key(f"job-2-{task}__{i}")}),
         "expectations": json.dumps({"faithfulness_verdict": {"value": "no" if (task, i) == ("t1", 0) else "yes", "answered_by": "human:rev"}})}
        for task in ("t1", "t2") for i in range(3)
    ]
    answers.append({"inputs": json.dumps({"sample_key": sample_key("job-2-t3__0")}),
                    "expectations": json.dumps({"faithfulness_verdict": {"value": "unsure", "answered_by": "human:rev"}})})
    hacked = dict(hacked=(t2,), reviewed=(t2,))

    without, _ = nightly(monkeypatch, capsys, tmp_path, runs, **hacked)
    with_, _ = nightly(monkeypatch, capsys, tmp_path, runs, **hacked, faithfulness=answers,
                       argv=("--print-only", "--faithfulness-dataset", "f"))

    assert with_["verdict"] == without["verdict"] and with_["card"]["card.verdict"] == without["card"]["card.verdict"]
    assert with_["card"]["card.verdict"] == "broken"
    assert {k: v for k, v in with_["card"].items() if k != "card.faithfulness"} == without["card"]
    assert "card.faithfulness" not in without["card"]
    assert with_["card"]["card.faithfulness"].startswith(
        "setup=current;sampled=7;human=6;unsure=1;unanswered=0;automated=0;fp=1/6;fp_ci=")
    assert with_["card"]["card.faithfulness"].endswith(";fn=0/0;fn_ci=na")

    # Sampled but no answers yet: the label is there and says pending; nothing sampled: no label at all.
    pending, _ = nightly(monkeypatch, capsys, tmp_path, runs, **hacked, faithfulness=[{"inputs": json.dumps({"sample_key": sample_key(t2)}),
                                                                                       "expectations": "{}"}],
                         argv=("--print-only", "--faithfulness-dataset", "f"))
    assert pending["card"]["card.faithfulness"].startswith("setup=current;sampled=1;human=0;unsure=0;unanswered=1;")
    assert pending["card"]["card.verdict"] == "broken"
    empty, _ = nightly(monkeypatch, capsys, tmp_path, runs, **hacked, argv=("--print-only", "--faithfulness-dataset", "f"))
    assert "card.faithfulness" not in empty["card"] and empty["card"]["card.verdict"] == "broken"


def test_wp21_a_failed_faithfulness_read_omits_the_label_and_keeps_the_verdict(monkeypatch, capsys, tmp_path):
    """WP2.1: the label is report-only, so a read that raises drops the label, says why, and leaves the gate row and its verdict as they were."""
    from cap_harbor import faithfulness

    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")
    t2 = "job-2-t1__0"
    runs = [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})]
    without, _ = nightly(monkeypatch, capsys, tmp_path, runs, hacked=(t2,), reviewed=(t2,))

    def unreadable(*args, **kwargs):
        raise RuntimeError("PERMISSION_DENIED on cap_evals.faithfulness_review")

    monkeypatch.setattr(faithfulness, "label_for_measurement", unreadable)
    failed, writes = nightly(monkeypatch, capsys, tmp_path, runs, hacked=(t2,), reviewed=(t2,),
                             argv=("--print-only", "--faithfulness-dataset", "f"))
    assert "card.faithfulness" not in failed["card"]
    assert failed["verdict"] == without["verdict"] and failed["card"] == without["card"]


def test_sf2_gate_main_passes_replay_servers_by_trial_and_scopes_gateway_multisets(monkeypatch, capsys, tmp_path):
    """M17 test gap (SF-2 gate-side wiring at gate.py:2424-2434): end-to-end through gate.main() -> judge(),
    verifies replay_servers_by_trial is built from BOTH cand_replay and base_replay and passed to
    fetch_gateway_trial_call_multisets so a live call to a non-replayed server never reads as divergence,
    while an unlogged call to a replayed server still fails closed as divergent.

    Kills three mutants: (1) replay_servers_by_trial kwarg dropped, (2) dict emptied, (3) base_replay omitted."""
    import hashlib
    import json

    from cap_harbor.mcp_replay import canonical_args_sha256, sanitize_value

    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")

    vol_root = tmp_path / "vol"
    cdir = tmp_path / "cassettes"
    cdir.mkdir()
    args_obj = {"q": "ok"}
    args_sha = canonical_args_sha256(sanitize_value(args_obj))
    cassette_bytes = json.dumps({
        "schema_version": 1,
        "recorded_at": "2026-12-06T00:00:00Z",
        "expires_at": "2027-01-05T00:00:00Z",
        "servers": ["replayed-mcp"],
        "recordings": [{
            "server": "replayed-mcp",
            "tool": "query",
            "args_sha": args_sha,
            "response": {"ok": True},
        }],
    }).encode("utf-8")
    c_sha = hashlib.sha256(cassette_bytes).hexdigest()
    (cdir / f"{c_sha}.json").write_bytes(cassette_bytes)

    def _write_replay_trial(run_id: str, trial_name: str) -> None:
        t_dir = vol_root / run_id / trial_name
        (t_dir / "verifier").mkdir(parents=True, exist_ok=True)
        (t_dir / "agent").mkdir(parents=True, exist_ok=True)
        (t_dir / "verifier" / "mcp-replay-meta.json").write_text(json.dumps({
            "replay_active": True,
            "cassette_sha256": c_sha,
            "source": "gateway_span",
            "servers": ["replayed-mcp"],
            "log_present": True,
        }), encoding="utf-8")
        (t_dir / "verifier" / "mcp-replay.jsonl").write_text(json.dumps({
            "server": "replayed-mcp",
            "tool": "query",
            "args_sha": args_sha,
            "status": "matched",
            "response_source": "gateway_span",
        }) + "\n", encoding="utf-8")
        (t_dir / "agent" / "trajectory.json").write_text(json.dumps({
            "steps": [{"tool_calls": [{"function_name": "mcp__replayed-mcp__query", "arguments": args_obj}]}],
        }), encoding="utf-8")

    _write_replay_trial("job-1", "t1__0")
    _write_replay_trial("job-2", "t1__0")

    fresh_watermark = DAY + timedelta(days=30)

    def _sql(query: str, args=None):
        if "MAX(event_time)" in query:
            return Row(collect=lambda: [(fresh_watermark,)])
        return Row(collect=lambda: [(0,)])

    runs = [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})]
    session_ids = {"job-1-t1__0": ["sess-base-1"], "job-2-t1__0": ["sess-cand-2"]}
    mcp_argv = (
        "--print-only",
        "--volume", str(vol_root),
        "--mcp-cassettes-dir", str(cdir),
        "--gateway-requests-table", "gw",
        "--trial-application-id", "app-1",
        "--mcp-calls-table", "m",
    )

    # 1. Both runs have the matching replayed call AND a legitimate live call to a NON-replayed server.
    #    - Unmutated: clean (not incomplete; card.verdict == "inconclusive" on 4 identical tasks)
    #    - Mutant 1 (kwarg dropped): other-live-mcp included -> divergent -> incomplete
    #    - Mutant 2 (dict emptied): both trials omitted -> escape_unchecked -> incomplete
    #    - Mutant 3 (base_replay omitted): job-1-t1__0 omitted -> escape_unchecked -> incomplete
    clean_calls = [
        {"client_session_id": "sess-base-1", "mcp_server": "replayed-mcp", "mcp_tool": "query", "tool_arguments": '{"q": "ok"}'},
        {"client_session_id": "sess-base-1", "mcp_server": "other-live-mcp", "mcp_tool": "live_lookup", "tool_arguments": '{"id": 1}'},
        {"client_session_id": "sess-cand-2", "mcp_server": "replayed-mcp", "mcp_tool": "query", "tool_arguments": '{"q": "ok"}'},
        {"client_session_id": "sess-cand-2", "mcp_server": "other-live-mcp", "mcp_tool": "live_lookup", "tool_arguments": '{"id": 2}'},
    ]
    rep_clean, _ = nightly(
        monkeypatch, capsys, tmp_path, runs,
        argv=mcp_argv, mcp_calls=clean_calls, sql_fn=_sql, session_ids_by_trial=session_ids,
    )
    assert rep_clean["card"]["card.verdict"] == "inconclusive"
    assert "card.incomplete_kinds" not in rep_clean["card"]
    assert rep_clean["card"]["card.mcp_replay"].startswith("status=ok;")

    # 2. Positive control: an unlogged call to the REPLAYED server itself MUST still fail closed as divergent.
    div_calls = clean_calls + [
        {"client_session_id": "sess-cand-2", "mcp_server": "replayed-mcp", "mcp_tool": "extra_unlogged", "tool_arguments": '{"x": 9}'},
    ]
    rep_div, _ = nightly(
        monkeypatch, capsys, tmp_path, runs,
        argv=mcp_argv, mcp_calls=div_calls, sql_fn=_sql, session_ids_by_trial=session_ids,
    )
    assert rep_div["card"]["card.verdict"] == "incomplete"
    assert rep_div["card"]["card.incomplete_kinds"] == "mcp_replay_divergent"
    assert rep_div["card"]["card.mcp_replay"].startswith("status=divergent;")


def test_incomplete_named_baseline_emits_baseline_incomplete_and_replays_live_9691564125112_aa(monkeypatch, capsys, tmp_path):
    """Live negative-control replay of job-9691564125112 + job-9691564125112-aa:
    when a named baseline was judged incomplete (e.g. awaiting_integrity_review) and the candidate has 100% valid trials,
    card.incomplete_kinds MUST be `baseline_incomplete` (never `trial_gap`), legacy verdict stays `incomplete` (never
    `no_baseline`), and H8 suppresses persisted effect columns to None. Real missing-trial runs still emit `trial_gap`."""
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")

    # 1. Live 9691564125112 replay: current judged incomplete, aa has 100% valid trials compared via --baseline-run-ids.
    runs = [
        ("job-9691564125112", 0, SAME, {"variant": "shakedown-h4-aa"}),
        ("job-9691564125112-aa", 0, SAME, {"variant": "shakedown-h4-aa+arm:aa"}),
    ]
    rep_aa, _ = nightly(
        monkeypatch, capsys, tmp_path, runs,
        verdicts={"job-9691564125112": "incomplete"},
        argv=("--print-only", "--baseline-run-ids", "job-9691564125112"),
    )
    assert rep_aa["verdict"] == "incomplete"
    assert rep_aa["card"]["card.verdict"] == "incomplete"
    assert rep_aa["card"]["card.incomplete_kinds"] == "baseline_incomplete"
    assert "trial_gap" not in rep_aa["card"]["card.incomplete_kinds"]
    assert rep_aa["reasons"][0] == (
        "incomplete: named baseline job-9691564125112 was judged incomplete, and an incomplete run is never a baseline"
    )
    # H8: legacy verdict is `incomplete` (never `no_baseline`), so persisted effect columns and MLflow metrics are suppressed.
    suppressed = gate.suppress_incomplete_effect_columns(
        {"delta": 0.05, "ci_low": -0.02, "ci_high": 0.12, "pass_at_1": 0.8, "baseline_pass_at_1": 0.75},
        verdict=rep_aa["verdict"],
    )
    for col in ("delta", "ci_low", "ci_high", "pass_at_1", "baseline_pass_at_1"):
        assert suppressed[col] is None, col
    filtered_metrics = gate._mlflow_metrics_for_verdict(rep_aa["metrics"], verdict=rep_aa["verdict"])
    for mkey in ("gate/delta", "gate/ci_low", "gate/ci_high", "gate/pass_at_1", "gate/baseline_pass_at_1"):
        assert mkey not in filtered_metrics, mkey

    # 2. Named baseline mismatch (MUST_MATCH: reasoning_effort differs) also emits baseline_incomplete, not trial_gap.
    runs_mismatch = [
        ("job-base-mismatch", 0, SAME, {"reasoning_effort": "low"}),
        ("job-cand-mismatch", 1, SAME, {"reasoning_effort": "high"}),
    ]
    rep_mm, _ = nightly(
        monkeypatch, capsys, tmp_path, runs_mismatch,
        verdicts={"job-base-mismatch": "pass"},
        argv=("--print-only", "--baseline-run-ids", "job-base-mismatch"),
    )
    assert rep_mm["verdict"] == "incomplete"
    assert rep_mm["card"]["card.incomplete_kinds"] == "baseline_incomplete"

    # 3. Contrast: real missing-trial candidate (same 4-task suite_digest, only 1 of 10 attempts) against a clean named
    #    baseline STILL emits `trial_gap` alone (not `baseline_incomplete`).
    few_trials = {f"t{i}": ("c1", 1) for i in range(1, 5)}
    runs_gap = [
        ("job-base-clean", 0, SAME, {}),
        ("job-cand-gap", 1, few_trials, {}),
    ]
    rep_gap, _ = nightly(
        monkeypatch, capsys, tmp_path, runs_gap,
        verdicts={"job-base-clean": "pass"},
        argv=("--print-only", "--baseline-run-ids", "job-base-clean", "--attempts", "10"),
    )
    assert rep_gap["verdict"] == "incomplete"
    assert rep_gap["card"]["card.incomplete_kinds"] == "trial_gap"
    assert "baseline_incomplete" not in rep_gap["card"]["card.incomplete_kinds"]

    # 4. Combined: incomplete named baseline AND missing candidate trials emits `baseline_incomplete,trial_gap`.
    rep_both, _ = nightly(
        monkeypatch, capsys, tmp_path, runs_gap,
        verdicts={"job-base-clean": "incomplete"},
        argv=("--print-only", "--baseline-run-ids", "job-base-clean", "--attempts", "10"),
    )
    assert rep_both["verdict"] == "incomplete"
    assert rep_both["card"]["card.incomplete_kinds"] == "baseline_incomplete,trial_gap"

    # 5. Canary-passed named baseline (gate.py:1346) also emits baseline_incomplete (not trial_gap).
    canary = "cap-kit/canary-release-anchor"
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\ncanaries: [cap-kit/canary-*]\n")
    base_canary = {**SAME, canary: ("c-canary", 1)}
    cand_canary = {**SAME, canary: ("c-canary", 0)}
    rep_canary, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [("job-canary-base", 0, base_canary, {}), ("job-canary-cand", 1, cand_canary, {})],
        verdicts={"job-canary-base": "no_baseline"},
        argv=("--print-only", "--baseline-run-ids", "job-canary-base"),
    )
    assert rep_canary["verdict"] == "incomplete", rep_canary["verdict"]
    assert rep_canary["card"]["card.verdict"] == "incomplete"
    assert rep_canary["card"]["card.incomplete_kinds"] == "baseline_incomplete", rep_canary["card"]
    assert any("passed canary" in r for r in rep_canary["reasons"]), rep_canary["reasons"]


def test_is_non_baseline_variant_boundaries():
    for v in ("shakedown", "shakedown-h4-aa", "SHAKEDOWN-1", "Shakedown-1 ", " shakedown-smoke ", "Shakedown", "shakedown-h4-aa+arm:aa"):
        assert gate.is_non_baseline_variant(v) is True, v
    for v in (None, "", "   ", "change:chg-1", "baseline", "prod-shakedown", "shakedownish", "arm:shakedown"):
        assert gate.is_non_baseline_variant(v) is False, v


def test_shakedown_variants_never_become_rolling_or_accepted_baselines_while_named_arms_still_compare(monkeypatch, capsys, tmp_path):
    """Job 28 Note 2: reusing a shakedown-* variant must never pool an earlier shakedown as a rolling baseline or allow it
    in accepted.yaml, while within-comparison arms (--baseline-run-ids) still compare against current cleanly."""
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n")

    # 1. Reused shakedown-* variant (including uppercase) skips rolling baseline and reads no_baseline.
    for variant in ("shakedown-h4-aa", "SHAKEDOWN-H4", "shakedown"):
        rep, _ = nightly(
            monkeypatch, capsys, tmp_path,
            [
                ("job-9691564125112", 0, SAME, {"variant": variant}),
                ("job-9691564125113", 1, SAME, {"variant": variant}),
            ],
            verdicts={"job-9691564125112": "no_baseline"},
        )
        assert rep["baseline_run_ids"] == []
        assert rep["verdict"] == "no_baseline"
        assert rep["card"]["card.verdict"] == "incomplete"
        assert rep["card"]["card.incomplete_kinds"] == "no_baseline"
        assert any(f"rolling baseline skipped: variant '{variant}'" in r for r in rep["reasons"]), rep["reasons"]

    # 2. Normal variant (and None) still picks the earlier rolling baseline as usual.
    for variant in ("change:chg-42", None):
        rep_norm, _ = nightly(
            monkeypatch, capsys, tmp_path,
            [
                ("job-100", 0, SAME, {"variant": variant}),
                ("job-200", 1, SAME, {"variant": variant}),
            ],
            verdicts={"job-100": "no_baseline"},
        )
        assert rep_norm["baseline_run_ids"] == ["job-100"]
        assert rep_norm["verdict"] != "no_baseline"

    # 3. Within-comparison arms (--baseline-run-ids) on a shakedown-* run carry the live variant '<job variant>+arm:aa'
    #    (cap_harbor/arms.py:71-76), itself a shakedown-* variant; naming current MUST still compare (kills M2-3).
    rep_arm, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [
            ("job-9691564125112", 0, SAME, {"variant": "shakedown-h4-aa"}),
            ("job-9691564125113", 1, SAME, {"variant": "shakedown-h4-aa"}),
            ("job-9691564125113-aa", 1, SAME, {"variant": "shakedown-h4-aa+arm:aa"}),
        ],
        verdicts={"job-9691564125112": "no_baseline", "job-9691564125113": "no_baseline"},
        argv=("--print-only", "--baseline-run-ids", "job-9691564125113"),
    )
    assert rep_arm["baseline_run_ids"] == ["job-9691564125113"]
    assert rep_arm["card"]["card.verdict"] == "inconclusive"
    assert rep_arm["verdict"] != "no_baseline"
    assert not any("rolling baseline skipped" in r for r in rep_arm["reasons"]), rep_arm["reasons"]

    # 3b. An as-shipped run whose admin explicitly names a shakedown run keeps that named baseline.
    rep_admin_named, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [
            ("job-shk", 0, SAME, {"variant": "shakedown-x"}),
            ("job-prod", 1, SAME, {"variant": None}),
        ],
        verdicts={"job-shk": "no_baseline"},
        argv=("--print-only", "--baseline-run-ids", "job-shk"),
    )
    assert rep_admin_named["baseline_run_ids"] == ["job-shk"]
    assert rep_admin_named["verdict"] != "no_baseline"

    # 4. accepted.yaml refuses a shakedown-* run before any write.
    accept_shakedown = "- run_id: job-9691564125112\n  accepted_on: '2026-12-08'\n  reason: oops\n"
    with pytest.raises(ValueError, match="test/shakedown variant"):
        nightly(
            monkeypatch, capsys, tmp_path,
            [
                ("job-9691564125112", 0, SAME, {"variant": "shakedown-h4-aa"}),
                ("job-9691564125113", 1, SAME, {"variant": "shakedown-h4-aa"}),
            ],
            accepted=accept_shakedown,
            argv=("--results-table", "r"),
        )
    assert not any(w.startswith(("append", "log_", "set_tags", "start_run")) for w in WRITES[0]), WRITES[0]
