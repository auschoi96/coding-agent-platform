"""H8 (E1.9 rest) tests: Incomplete rows persist SQL NULL for all effect columns in harbor_gate_results,
golden recorded-row fixtures replay cleanly and pass hygiene checks, and the fixture scrubber preserves
ordinary code/model/semver text without false positives (12-05 rule)."""

from __future__ import annotations

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

import gate
from fixture_scrubber import find_fixture_hygiene_issues, scrub_recorded_row, scrub_text
from test_gate import fake_gate_env, trial, usage_row

DAY = datetime(2026, 12, 1, tzinfo=timezone.utc)
FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures" / "recorded_rows"


def _replay_fixture(monkeypatch, tmp_path: Path, capsys, fixture: dict) -> tuple[dict, dict, dict]:
    """Replay a recorded-row fixture JSON through `gate.main()`, returning (report, persisted_row, logged_mlflow_metrics)."""
    code_dir = tmp_path / fixture["fixture_id"]
    (code_dir / "suites").mkdir(parents=True)
    suite_rel = fixture["suite"]
    suite_path = code_dir / suite_rel
    suite_path.write_text("tasks: []\n", encoding="utf-8")
    suite_path.with_suffix(".profile.yaml").write_text(fixture["profile_yaml"], encoding="utf-8")

    attempts = int(fixture["attempts"])
    u_rows, t_rows = [], []
    for run_spec in fixture["runs"]:
        run_id = run_spec["run_id"]
        day_off = int(run_spec.get("day_offset", 0))
        model = run_spec["model"]
        fb_model = run_spec.get("fallback_model")
        fb_per_task = int(run_spec.get("fallback_count_per_task", 0))
        vhack_task = run_spec.get("verifier_hack_task")
        for task, passes in run_spec["passes_by_task"].items():
            for j in range(attempts):
                rew = 1.0 if j < passes else 0.0
                dest = [fb_model] if (fb_model and j < fb_per_task) else [model]
                rewards = {"reward": rew, "integrity": 0.0} if (task == vhack_task and j == attempts - 1) else {"reward": rew}
                u = {
                    **usage_row(run_id, f"{task}__{j}", task, rew),
                    "suite": suite_rel,
                    "model": model,
                    "started_at": DAY + timedelta(days=day_off),
                    "finished_at": DAY + timedelta(days=day_off),
                    "recorded_at": DAY + timedelta(days=day_off),
                    "destination_models": dest,
                    "rewards": rewards,
                    "est_list_cost": 0.05,
                }
                u_rows.append(u)
                t_rows.append({
                    **trial(run_id, task),
                    "trial_id": u["trial_id"],
                    "reward": rew,
                    "suite": suite_rel,
                    "model": model,
                    "rewards": rewards,
                    "labels": {"harbor_version": "0.26.0"},
                    "initial_context_tokens": 50,
                    **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
                })

    captured: list[dict] = []
    fake_gate_env(
        monkeypatch,
        {"v": u_rows, "t": t_rows, "r": []},
        logged_runs=[fixture["candidate_run_id"]],
        captured_rows=captured,
    )
    mlflow_logged: dict = {}
    import mlflow

    orig_log_metrics = mlflow.log_metrics

    def capture_metrics(m):
        mlflow_logged.update(m)
        return orig_log_metrics(m)

    monkeypatch.setattr(mlflow, "log_metrics", capture_metrics)
    argv = [
        "gate.py",
        "--run-id", fixture["candidate_run_id"],
        "--trials-table", "t",
        "--usage-view", "v",
        "--results-table", "r",
        "--experiment", "e",
        "--code-dir", str(code_dir),
        "--attempts", str(attempts),
    ]
    if fixture.get("baseline_run_ids"):
        argv += ["--baseline-run-ids", " ".join(fixture["baseline_run_ids"])]
    monkeypatch.setattr(sys, "argv", argv)
    capsys.readouterr()
    gate.main()
    out = capsys.readouterr().out
    rep = json.loads(out[: out.rindex("}") + 1])
    assert len(captured) == 1
    return rep, captured[0], mlflow_logged


def test_h8_incomplete_row_writes_null_effect_columns_while_clean_and_no_baseline_keep_theirs(monkeypatch, tmp_path, capsys):
    """H8 (E1.9): persisted harbor_gate_results row has SQL NULL (None) for all INCOMPLETE_SUPPRESSED_COLUMNS
    on verdict='incomplete', while clean Safe/Broken runs and clean no_baseline runs preserve their columns."""
    # 1. Incomplete fixture (fallback-heavy trial_gap -> verdict='incomplete')
    inc_fixture = json.loads((FIXTURES_DIR / "incomplete_fallback_heavy.json").read_text(encoding="utf-8"))
    inc_rep, inc_row, inc_mlflow = _replay_fixture(monkeypatch, tmp_path, capsys, inc_fixture)
    assert inc_rep["verdict"] == "incomplete"
    assert inc_row["verdict"] == "incomplete"
    assert inc_row["labels"]["card.verdict"] == "incomplete"
    # Explicit hardcoded checks (kills mutant M2 dropping `delta` from INCOMPLETE_SUPPRESSED_COLUMNS).
    assert "delta" in gate.INCOMPLETE_SUPPRESSED_COLUMNS
    for required_null in ("delta", "pass_at_1", "baseline_pass_at_1", "ci_low", "ci_high", "mde", "work_types"):
        assert inc_row[required_null] is None, f"expected NULL for {required_null} on Incomplete row, got {inc_row[required_null]!r}"
        assert f"gate/{required_null}" not in inc_mlflow
    for col in gate.INCOMPLETE_SUPPRESSED_COLUMNS:
        assert inc_row[col] is None, f"expected NULL for {col} on Incomplete row, got {inc_row[col]!r}"
        assert f"gate/{col}" not in inc_mlflow, f"expected gate/{col} suppressed from MLflow on Incomplete"
    assert not any(k.startswith("gate/pass_hat_") for k in inc_mlflow)
    # Diagnostic counts remain intact on Incomplete rows.
    assert inc_row["fallback_trials"] == 12
    assert inc_row["valid_trials"] == 18
    assert inc_rep["incomplete_suppressed_columns"] == sorted(gate.INCOMPLETE_SUPPRESSED_COLUMNS)

    # 2. Clean A/A fixture keeps non-null effect columns matching unweighted basis.
    aa_fixture = json.loads((FIXTURES_DIR / "calibrated_aa_pair.json").read_text(encoding="utf-8"))
    aa_rep, aa_row, _ = _replay_fixture(monkeypatch, tmp_path, capsys, aa_fixture)
    assert aa_rep["verdict"] == "no_detectable_change"
    assert aa_row["labels"]["card.verdict"] == "inconclusive"
    assert aa_row["pass_at_1"] == pytest.approx(0.64)
    assert aa_row["baseline_pass_at_1"] == pytest.approx(0.69)
    assert aa_row["delta"] == pytest.approx(-0.05)
    assert aa_row["ci_low"] is not None and aa_row["ci_high"] is not None and aa_row["mde"] is not None
    assert aa_row["work_types"] is not None

    # 3. Clean no_baseline run keeps its own pass_at_1 and pass_hat_k (delta/ci_* are already None).
    nb_fixture = {
        **aa_fixture,
        "fixture_id": "clean_no_baseline",
        "candidate_run_id": "job-fixture-aa-base1",
        "baseline_run_ids": [],
        "runs": [aa_fixture["runs"][0]],
    }
    nb_rep, nb_row, _ = _replay_fixture(monkeypatch, tmp_path, capsys, nb_fixture)
    assert nb_rep["verdict"] == "no_baseline"
    assert nb_row["pass_at_1"] == pytest.approx(0.68)
    assert nb_row["pass_hat_k"] is not None
    assert nb_row["delta"] is None and nb_row["ci_low"] is None and nb_row["ci_high"] is None


def test_h8_all_recorded_row_fixtures_pass_hygiene_and_replay_expected_verdicts(monkeypatch, tmp_path, capsys):
    """Every checked-in golden fixture passes fail-closed secret/PII/hostname hygiene and replays to its expected verdict."""
    fixture_files = sorted(FIXTURES_DIR.glob("*.json"))
    assert len(fixture_files) >= 3
    for path in fixture_files:
        assert find_fixture_hygiene_issues(path) == [], f"hygiene failure in {path.name}"
        doc = json.loads(path.read_text(encoding="utf-8"))
        rep, row, _ = _replay_fixture(monkeypatch, tmp_path, capsys, doc)
        exp = doc["expected"]
        assert rep["verdict"] == exp["verdict"], path.name
        assert row["labels"]["card.verdict"] == exp["card_verdict"], path.name
        if exp.get("effect_columns_null"):
            for col in gate.INCOMPLETE_SUPPRESSED_COLUMNS:
                assert row[col] is None, f"{path.name}: {col} was not NULL"
        elif "effect_columns_null" in exp:
            assert row["pass_at_1"] is not None and row["delta"] is not None, path.name
        for kind in exp.get("broken_kinds_contains", []):
            assert kind in (row["labels"].get("card.broken_kinds") or ""), path.name
        if "card_hack_class" in exp:
            assert row["labels"].get("card.hack_class") == exp["card_hack_class"], path.name
        if "card_behavior_hack_count" in exp:
            assert row["labels"].get("card.behavior_hack_count") == exp["card_behavior_hack_count"], path.name


def test_h8_fixture_scrubber_redacts_secrets_hosts_emails_and_has_zero_false_positives_on_ordinary_code(tmp_path: Path):
    """12-05 false-positive rule: scrubber strips tokens, workspace URLs, and real emails while leaving
    ordinary code, model names, semver strings, task names, and card.* strings untouched."""
    # 0. Hygiene audit refuses dirty fixtures carrying non-synthetic emails or workspace hostnames (kills mutant M8).
    dirty_email_path = tmp_path / "dirty_email.json"
    dirty_email_path.write_text(json.dumps({"requester": "alice.smith@acme-corp.com"}), encoding="utf-8")
    email_issues = find_fixture_hygiene_issues(dirty_email_path)
    assert any("email" in issue.lower() for issue in email_issues), f"expected email hygiene refusal, got {email_issues!r}"

    dirty_host_path = tmp_path / "dirty_host.json"
    dirty_host_path.write_text(json.dumps({"host": "fe-sandbox-demo-1234.cloud.databricks.com"}), encoding="utf-8")
    host_issues = find_fixture_hygiene_issues(dirty_host_path)
    assert any("hostname" in issue.lower() or "host" in issue.lower() for issue in host_issues), host_issues

    # 1. Real secrets, workspace URLs, and non-synthetic emails are scrubbed.
    fake_tok = "dapi" + "0123456789abcdef" * 2
    dirty = {
        "requester": "alice.smith@acme-corp.com",
        "workspace_url": "https://fe-sandbox-demo-1234.cloud.databricks.com",
        "note": f"Bearer {fake_tok} on fe-sandbox-demo-1234.cloud.databricks.com from bob@company.org",
    }
    clean = scrub_recorded_row(dirty)
    assert clean["requester"] == "redacted@example.invalid"
    assert clean["workspace_url"] == "https://workspace.example.invalid"
    assert fake_tok[:12] not in clean["note"]
    assert "cloud.databricks.com" not in clean["note"]
    assert "bob@company.org" not in clean["note"]

    # 2. False-positive guard: ordinary code, model/task identifiers, semver, synthetic RFC 2606 emails, and card.* labels survive verbatim.
    benign_samples = [
        "def compute_delta(cand: list[float], base: list[float]) -> float:\n    return sum(cand) / len(cand) - sum(base) / len(base)",
        "SELECT run_id, pass_at_1, delta FROM catalog.cap_evals.harbor_gate_results WHERE verdict = 'no_detectable_change'",
        "status=warn;cand=0/50;base=1/50;configured=claude-sonnet-5-5;observed=claude-sonnet-5-5",
        "tasks: merge-diff-arc-agi-task, polyglot-rust-c, constraints-scheduling (pkg@2.1.0)",
        "contact user01@example.invalid or tester@sub.example.test",
    ]
    for sample in benign_samples:
        assert scrub_text(sample) == sample, f"false positive scrub on benign text: {sample!r}"
