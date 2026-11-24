"""PR-K0, from PR-K row 7: a harness that fails is the harness's failure, not a run that measured too little (gate.py; plan.md §3.2,
"the agent-caused crash rate rises"). Row 7's run: every trial NonZeroAgentExitCodeError in Harbor's agent setup, never graded."""

from test_gate_baselines import SAME, nightly

STDERR = ("Command failed (exit 1): set -euo pipefail; ... && claude --version stdout: Setting up Claude Code... stderr: "
          "/etc/claude-code/managed-settings.d/99-x.json: Managed settings document could not be parsed as a JSON object")
CRASH = {"exception_type": "NonZeroAgentExitCodeError", "failure_cause": "agent", "reward": None, "reward_valid": False,
         "exception_message": STDERR}


def test_a_harness_that_fails_in_every_trial_reads_broken_not_incomplete(monkeypatch, capsys, tmp_path):
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, CRASH)])
    c = report["card"]
    assert c["card.verdict"] == "broken" and report["verdict"] == "regression"
    assert c["card.broken"].startswith("the harness failed in 12 of 12 trials (its baseline: 0 of 12)")
    assert "Managed settings document could not be parsed" in c["card.broken"]
    assert c["card.tested"] == "12 of 12 planned trials valid" and report["excluded_trials"] == {}
    assert len(report["crashed_trials"]) == 12


def test_a_crash_counts_as_a_failure_but_one_alone_isnt_broken(monkeypatch, capsys, tmp_path):
    # One trial of job-2 crashes; the rest pass. It's a failed trial of its task, not an excluded one, and one crash isn't a rate.
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
                        crashed={"job-2-t1__0"})
    c = report["card"]
    assert "the harness failed" not in c["card.broken"] and report["tasks"]["t1"]["candidate"] == [2, 3]
    assert report["excluded_trials"] == {} and report["crashed_trials"] == ["t1__0"]


def test_a_crash_rate_no_higher_than_the_baselines_isnt_broken(monkeypatch, capsys, tmp_path):
    # 4 of 12 in both: a third of the trials, over CRASH_RISE on its own, but no rise against the baseline.
    both = {f"{run}-{t}__0" for run in ("job-1", "job-2") for t in SAME}
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})], crashed=both)
    assert "the harness failed" not in report["card"]["card.broken"] and len(report["crashed_trials"]) == 4


def test_one_crash_is_never_a_rate(monkeypatch, capsys, tmp_path):
    # 1 attempt per task: 1 crash of 4 trials is 25%, over CRASH_RISE, but one trial isn't a rate (CRASH_MIN).
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})], crashed={"job-2-t1__0"},
                        attempts=1)
    assert "the harness failed" not in report["card"]["card.broken"] and report["crashed_trials"] == ["t1__0"]


def test_other_ungraded_trials_are_still_excluded(monkeypatch, capsys, tmp_path):
    sandbox = {"exception_type": "SandboxBuildFailedError", "failure_cause": "infra", "reward": None, "reward_valid": False}
    report, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, sandbox)])
    assert report["card"]["card.verdict"] == "incomplete" and len(report["excluded_trials"]) == 12 and report["crashed_trials"] == []
