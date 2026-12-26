"""Offline Studio pilot isolation with real gate, study bindings and synthetic Spark / MLflow."""

import hashlib
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

import gate
import harbor_job
from cap_harbor import draft_change, pilot_receipt, study_receipts as receipts
from test_gate import fake_gate_env, usage_row

SUITE = "envs/prod/suites/checks.yaml"
MODEL = "anthropic/c.cap_gateway.coding_default"
WHEN = datetime(2026, 11, 20, tzinfo=timezone.utc)
SPECS = "kit.cap_evals.study_specs_v1"
CAL = "kit.cap_evals.study_calibration_v1"
WRITER = "11111111-1111-4111-8111-111111111111"


def compact(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def sha(value):
    return hashlib.sha256(value.encode()).hexdigest()


def study(*names, attempts=1, checksums=None, **plan_overrides):
    checksums = checksums or {f"case-{i}": sha(str(i)) for i in range(8)}
    suite_digest = sha("\n".join(sorted(checksums.values())))
    matrix = {"suite_name": SUITE, "sealed_suite_digest": suite_digest, "measurement_mode": "pilot",
              "rows": [{"task_slug": slug} for slug in checksums]}
    plan = {"job_key": "cap_harbor_regression", "attempts": attempts, "current_model": MODEL,
            "arms": [{"name": name, "kind": "harness"} for name in names], **plan_overrides}
    if not names:
        plan["baseline_only"] = True
    card = compact({"planned_attempts": attempts, "claims": [{"estimand": "fixed_suite"}]})
    payload = {"value_card_digest": sha(card), "metrics_json": '[{"name":"accuracy"}]',
               "environment_json": '{"mode":"default_ubuntu"}', "claims_matrix_json": compact(matrix),
               "arms_plan_json": compact(plan)}
    identity = {"study_id": "first", "value_card_digest": sha(card), "study_lock_digest": sha(compact(payload))}
    spec = {"status": "study_locked", "revision_num": 3, "value_card_json": card, **identity, **payload}
    labels = {**identity, "study_revision": "3", "study_run_kind": "measurement", "study_suite_digest": suite_digest}
    receipt = {**identity, "calibration_id": "pilot-85", "known_answer_job_run_id": 85, "suite_digest": suite_digest,
               "known_answer_reference_pass": 1.0, "known_answer_nop_pass": 0.0, "known_answer_fp_upper_bound": 0.25,
               "gate_cal_run_id": None, "aa_verdict": None, "known_bad_verdict": None, "known_good_verdict": None,
               "overall_trust_status": "warn", "recorded_at": WHEN, "recorded_by": WRITER}
    return SimpleNamespace(plan=plan, spec=spec, labels=labels, matrix=matrix, receipt=receipt, checksums=checksums,
                           tables={SPECS: [spec], CAL: [receipt], "i": [], "q": [], "r": []})


def trials(case, day=3, *, ordinary=False):
    rows = []
    comparison = f"job-{day}"
    for index, name in enumerate(["current", *(arm["name"] for arm in case.plan["arms"])]):
        run = f"{comparison}-{name}" if index else comparison
        labels = {"arm": name, "comparison": comparison, "harbor_version": "0.26.0", "arm_config_digest": sha(name)}
        if not ordinary:
            labels.update(case.labels, study_measurement_mode="pilot")
        for i, (slug, checksum) in enumerate(case.checksums.items()):
            for k in range(case.plan["attempts"]):
                reward = float(i < (index + 1) * 3)
                row = usage_row(run, f"{slug}__{k}", "demo/" + slug, reward)
                row.update(suite=SUITE, suite_digest=case.labels["study_suite_digest"], task_checksum=checksum,
                           started_at=WHEN + timedelta(days=day), finished_at=WHEN + timedelta(days=day, minutes=1),
                           recorded_at=WHEN + timedelta(days=day, minutes=2), variant=f"arm:{name}" if index else None,
                           labels=labels.copy(), rewards={"reward": reward, "metric.accuracy": reward},
                           round_id=k + 1 if index or case.plan["arms"] or case.plan["attempts"] > 1 else None)
                rows.append(row)
    return rows


@pytest.fixture
def run_gate(tmp_path, monkeypatch):
    profile = (tmp_path / SUITE).with_suffix(".profile.yaml")
    profile.parent.mkdir(parents=True)
    profile.write_text("margin: 0.1\nanchors: []\n")
    real_judge = gate.judge

    def run(case, rows, *, run_id="job-3", named="", accepted="", args=()):
        reports, saved, comparisons = {}, [], []

        def capture(a, *rest):
            result = real_judge(a, *rest)
            if not getattr(a, "pair_probe", False):
                reports[a.run_id] = result
            return result

        monkeypatch.setattr(gate, "judge", capture)
        case.tables.update(t=rows, v=rows)
        writes = fake_gate_env(monkeypatch, case.tables, {r["run_id"] for r in rows}, captured_rows=saved)
        monkeypatch.setattr(sys.modules["mlflow"], "log_dict",
                            lambda obj, name: comparisons.append(obj) if name == "gate/comparison.json" else None)
        argv = ["gate.py", "--run-id", run_id, "--trials-table", "t", "--usage-view", "v", "--results-table", "r",
                "--integrity-table", "i", "--review-dataset", "q", "--study-specs-table", SPECS,
                "--study-calibration-table", CAL, "--attempts", str(case.plan["attempts"]), "--experiment", "e",
                "--eval-application-id", WRITER, "--code-dir", str(tmp_path), "--wait-minutes", "0",
                "--baseline-run-ids", named, *args]
        if accepted:
            path = tmp_path / "accepted.yaml"
            path.write_text(f"- {{run_id: {accepted}, accepted_on: '2026-11-20', reason: earlier}}\n")
            argv.extend(["--accepted", str(path)])
        monkeypatch.setattr(sys, "argv", argv)
        try:
            gate.main()
        except receipts.StudyTableError:
            assert not writes
            raise
        assert len(saved) == len(reports) == writes.count("saveAsTable r")
        assert all(w == "saveAsTable r" for w in writes if w.startswith("saveAsTable "))
        return reports, saved, comparisons

    return run


@pytest.mark.parametrize("attempts", [1, 2])
def test_first_measurement_is_scored_without_a_release_or_rolling_reference(run_gate, attempts):
    case = study(attempts=attempts)
    rows = trials(case, 1, ordinary=True) + trials(case)
    for accepted in ("", "job-1"):
        reports, (saved,), tables = run_gate(case, rows, accepted=accepted)
        assert not tables
        assert saved["verdict"] == "no_baseline" and saved["baseline_run_ids"] == []
        assert saved["pass_at_1"] == 3 / 8 and saved["valid_trials"] == 8 * attempts
        assert saved["labels"]["card.study_measurement_mode"] == "pilot"
        assert saved["labels"]["card.study_run_kind"] == "measurement"
        assert saved["labels"]["card.study_evidence_status"] == "eligible"
        assert saved["labels"]["card.better"] == "false"
        assert reports["job-3"]["study_digest_check"]["known_answer_job_run_id"] == 85
        metric, = reports["job-3"]["metric_cis"]
        assert metric["labels"]["study_measurement_mode"] == "pilot"
        assert metric["arm_mean"] == 3 / 8 and metric["baseline_trials"] == 0


def test_pair_and_other_comparisons_are_descriptive_only(run_gate):
    case = study("one", "two", attempts=2, report_pair={"reference": "one", "candidate": "two"})
    reports, saved, tables = run_gate(case, trials(case))
    assert len(saved) == len(tables) == 3
    assert all(t["pick"]["arm"] is None and "pilot" in t["pick"]["why"] for t in tables)
    assert not any(row["aa"] for row in tables[0]["rows"])
    for arm in saved[1:]:
        assert arm["labels"]["card.verdict"] == "inconclusive" and arm["labels"]["card.better"] == "false"
        assert arm["baseline_run_ids"] == ["job-3"] and arm["labels"]["card.study_measurement_mode"] == "pilot"
        assert arm["delta"] == arm["pass_at_1"] - saved[0]["pass_at_1"]
    pair = json.loads(saved[1]["labels"]["card.study_pair"])
    assert saved[1]["labels"]["card.study_pair"] == saved[2]["labels"]["card.study_pair"]
    assert pair["verdict"] == "inconclusive" and pair["delta"] == 0.25 and pair["metrics"][0]["delta"] == 0.25
    assert reports["job-3-two"]["metrics"]["gate/pass_at_1"] == 1.0


def test_native_pilot_preserves_the_control_and_candidate_pins(run_gate):
    setup = {"name": "sdk", "runtime_image": "kit.cap_images.runtime@sha256:" + sha("image"), "sdk_package": "demo==1.2"}
    case = study("sdk", shipped_components="none", arms=[setup])
    rows = trials(case)
    for row in rows:
        current = row["labels"]["arm"] == "current"
        row["variant"] = "study:explicit-components" + ("" if current else "+arm:sdk")
        if current:
            row["labels"]["absent_sdk_package"] = setup["sdk_package"]
        else:
            row["labels"].update(runtime_image=setup["runtime_image"], sdk_package=setup["sdk_package"])
    _, saved, _ = run_gate(case, rows)
    assert saved[1]["labels"]["card.verdict"] == "inconclusive"
    for index, pin in [(0, "absent_sdk_package"), (-1, "runtime_image")]:
        previous = rows[index]["labels"][pin]
        rows[index]["labels"][pin] = "changed"
        with pytest.raises(receipts.StudyTableError, match="pilot"):
            run_gate(case, rows)
        rows[index]["labels"][pin] = previous


def test_mutable_suite_report_cannot_replace_the_receipted_job(run_gate, monkeypatch):
    from cap_harbor import known_answer

    case = study()
    monkeypatch.setattr(known_answer, "load_label_for_suite", lambda *_a, **_kw: ("different", {"job_run_id": 90}))
    reports, (saved,), _ = run_gate(case, trials(case), args=("--known-answer-dir", "synthetic"))
    assert saved["labels"]["card.known_answer"] == "none"
    assert reports["job-3"]["known_answer"] is None
    assert reports["job-3"]["study_digest_check"]["known_answer_job_run_id"] == 85


@pytest.mark.parametrize("defect", [
    {"study_id": "other"}, {"value_card_digest": "1" * 64}, {"study_lock_digest": "2" * 64}, {"suite_digest": "3" * 64},
    {"overall_trust_status": "pass"}, {"overall_trust_status": "fail"}, {"calibration_id": "pilot-085"},
    {"known_answer_job_run_id": "85"}, {"known_answer_job_run_id": True}, {"known_answer_job_run_id": 86},
    {"known_answer_job_run_id": 2**53, "calibration_id": f"pilot-{2**53}"}, {"recorded_at": None},
    {"known_answer_job_run_id": 0, "calibration_id": "pilot-0"}, {"known_answer_job_run_id": None},
    {"gate_cal_run_id": "job-85"}, {"aa_verdict": "safe"}, {"known_bad_verdict": "worse"},
    {"known_good_verdict": ""}, {"known_answer_reference_pass": 0.9}, {"known_answer_reference_pass": True},
    {"known_answer_nop_pass": None}, {"known_answer_nop_pass": 0.001}, {"known_answer_fp_upper_bound": 0.2501},
    {"known_answer_fp_upper_bound": -0.01}, {"known_answer_fp_upper_bound": float("nan")},
    {"known_answer_fp_upper_bound": None}, {"recorded_by": "other"},
])
def test_no_partial_grader_or_full_gate_receipt_can_replace_a_verified_pilot(run_gate, defect):
    case = study()
    case.receipt.update(defect)
    with pytest.raises(receipts.StudyTableError, match="known-answer"):
        run_gate(case, trials(case))


@pytest.mark.parametrize("defect", ["missing", "tied", "newer-failure", "duplicate", "incomplete"])
def test_latest_receipt_is_unambiguous_and_fail_closed(run_gate, defect):
    case = study()
    other = dict(case.receipt, calibration_id="pilot-87", known_answer_job_run_id=87)
    if defect == "missing":
        case.tables[CAL].clear()
    elif defect == "incomplete":
        del case.receipt["aa_verdict"]
    else:
        if defect == "newer-failure":
            other.update(recorded_at=WHEN + timedelta(seconds=1), overall_trust_status="fail")
        if defect == "duplicate":
            other.update(case.receipt, recorded_at=WHEN + timedelta(seconds=1))
        case.tables[CAL].append(other)
    with pytest.raises(receipts.StudyTableError, match="known-answer"):
        run_gate(case, trials(case))


@pytest.mark.parametrize("defect", [
    "missing-marker", "reader", "pin", "suite", "checksum", "arm", "missing-task", "extra-attempt", "lock", "setup",
    "mixed-study", "missing-arm", "renamed-task", "round", "missing-revision", "digest", "calibration", "excluded",
])
def test_invalid_sibling_prevents_even_first_gate_write(run_gate, defect):
    case = study("other")
    rows = trials(case)
    last = rows[-1]
    if defect == "missing-marker":
        del last["labels"]["study_measurement_mode"]
    elif defect == "missing-arm":
        rows = [r for r in rows if r["run_id"] == "job-3"]
    elif defect == "missing-task":
        rows.pop()
    elif defect == "extra-attempt":
        rows.append({**last, "trial_id": "extra"})
    elif defect == "excluded":
        rows.append({**last, "trial_id": "excluded", "reward_valid": False, "labels": {**last["labels"], "study_id": "other"}})
    elif defect in ("suite", "checksum", "setup", "renamed-task", "round"):
        field = {"suite": "suite", "checksum": "task_checksum", "setup": "variant", "renamed-task": "task_name", "round": "round_id"}
        last[field[defect]] = 3 if defect == "round" else sha("changed")
    else:
        key = {"reader": "study_reader_id", "pin": "mcp_tools", "arm": "arm", "lock": "study_lock_digest",
               "mixed-study": "study_id", "missing-revision": "study_revision", "digest": "study_suite_digest",
               "calibration": "study_run_kind"}[defect]
        last["labels"][key] = "calibration" if defect == "calibration" else ""
    with pytest.raises(receipts.StudyTableError, match="pilot"):
        run_gate(case, rows)



@pytest.mark.parametrize("args", [
    ["--study-id", "other"], ["--study-revision", "2"], ["--study-run-kind", "calibration"],
    ["--study-suite-digest", "1" * 64], ["--attempts", "2"], ["--attempts", ""], ["--change-ref", "42"],
])
def test_cli_overrides_cannot_reclassify_pilot_trials(run_gate, args):
    case = study()
    with pytest.raises(receipts.StudyTableError, match="pilot"):
        run_gate(case, trials(case), args=args)


def test_no_pilot_comparison_can_write_an_unmarked_current(run_gate):
    case = study("one")
    rows = trials(case)
    for row in rows:
        if row["run_id"] == "job-3":
            row["labels"] = {"comparison": "job-3", "arm": "current"}
    with pytest.raises(receipts.StudyTableError, match="pilot"):
        run_gate(case, rows)


def test_round_coverage_allows_an_excluded_retry_and_preserves_an_early_stop(run_gate):
    case = study("one", attempts=2)
    rows = trials(case)
    rows.append({**rows[-1], "trial_id": "excluded", "reward_valid": False})
    _, saved, _ = run_gate(case, rows)
    assert saved[1]["valid_trials"] == 16
    rows = [r for r in rows if r["run_id"] == "job-3" or r["round_id"] == 1]
    with pytest.raises(receipts.StudyTableError, match="pilot"):
        run_gate(case, rows)
    for r in rows:
        if r["run_id"] != "job-3":
            r["labels"]["early_stop_reason"] = "early_stop_fallback_exhaustion"
    _, saved, _ = run_gate(case, rows)
    assert saved[1]["verdict"] == "incomplete" and saved[1]["pass_at_1"] is None
    assert "early_stop_fallback_exhaustion" in saved[1]["labels"]["card.incomplete_kinds"]
    assert saved[1]["labels"]["card.study_measurement_mode"] == "pilot"


@pytest.mark.parametrize("defect", ["unknown", "stale", "draft", "tie", "shipped", "no_digest", "three", "reader", "control"])
def test_only_newly_sealed_supported_studies_can_enter_pilot(run_gate, defect):
    case = study("aa-null" if defect == "control" else "one", attempts=3 if defect == "three" else 1)
    if defect == "unknown":
        case.matrix["measurement_mode"] = "full"
    elif defect == "draft":
        case.spec["status"] = "draft"
    elif defect == "shipped":
        case.matrix["suite_name"] = "suites/checks.yaml"
    elif defect == "reader":
        case.plan["arms"][0]["reader_pair"] = sha("isolated")
    elif defect == "tie":
        case.tables[SPECS].append(dict(case.spec))
    elif defect == "no_digest":
        del case.matrix["sealed_suite_digest"]
    case.spec.update(claims_matrix_json=compact(case.matrix), arms_plan_json=compact(case.plan))
    payload = {k: case.spec[k] for k in ("value_card_digest", "metrics_json", "claims_matrix_json", "environment_json", "arms_plan_json")}
    if defect == "stale":
        case.spec["metrics_json"] = "[]"
    for obj in (case.spec, case.receipt, case.labels):
        obj["study_lock_digest"] = sha(compact(payload))
    with pytest.raises(receipts.StudyTableError, match="pilot"):
        run_gate(case, trials(case))


def test_unmarked_study_keeps_ordinary_scoring_and_rejects_a_forged_pilot_label(run_gate):
    case = study("one", "two")
    del case.matrix["measurement_mode"]
    case.spec["claims_matrix_json"] = compact(case.matrix)
    payload = {k: case.spec[k] for k in ("value_card_digest", "metrics_json", "claims_matrix_json", "environment_json", "arms_plan_json")}
    case.spec["study_lock_digest"] = case.labels["study_lock_digest"] = sha(compact(payload))
    case.tables.pop(CAL)
    rows = trials(case)
    with pytest.raises(receipts.StudyTableError, match="pilot"):
        run_gate(case, rows)
    for row in rows:
        del row["labels"]["study_measurement_mode"]
    reports, saved, _ = run_gate(case, rows)
    assert all("card.study_measurement_mode" not in r["labels"] for r in saved)
    assert all("study_measurement_mode" not in report["metric_cis"][0]["labels"] for report in reports.values())
    assert saved[1]["labels"]["card.verdict"] == "safe" and saved[1]["labels"]["card.better"] == "false"
    assert saved[2]["labels"]["card.verdict"] == "safe" and saved[2]["labels"]["card.better"] == "true"


def test_partial_off_slot_and_ungated_pilot_runs_never_enter_rolling_history(run_gate):
    case = study()
    regular = [r for day in (1, 2, 3, 7) for r in trials(case, day, ordinary=True)]
    off_slot = trials(case, 5, ordinary=True)
    off_slot[-1].update(variant="elsewhere")
    off_slot[-1]["labels"]["study_measurement_mode"] = "pilot"
    partial = trials(case, 6, ordinary=True)
    partial[-1].update(reward_valid=False)
    partial[-1]["labels"]["study_measurement_mode"] = ""
    rows = regular + trials(case, 4) + off_slot + partial
    _, (saved,), _ = run_gate(case, rows, run_id="job-7")
    assert saved["baseline_run_ids"] == ["job-3", "job-2", "job-1"]
    with pytest.raises(ValueError, match="accepted.yaml.*pilot"):
        run_gate(case, rows, run_id="job-7", accepted="job-4")


@pytest.mark.parametrize("target,named", [
    ("job-3", "job-1"), ("job-3", "job-2"), ("job-4", "job-1 job-2"), ("job-4", "job-3-one"),
    ("job-3-one", "job-3"), ("job-3-one", "job-2-one"),
])
def test_named_baselines_refuse_the_whole_list_in_both_directions(run_gate, target, named):
    case = study("one")
    rows = trials(case, 1, ordinary=True) + trials(case, 2) + trials(case) + trials(case, 4, ordinary=True)
    reports, _, _ = run_gate(case, rows, run_id=target, named=named)
    report = reports[target]
    assert report["verdict"] == "incomplete"
    assert report["baseline_run_ids"] == [] and report["card"]["differences"] == {}
    assert report["card"]["card.incomplete_kinds"] == "baseline_incomplete"
    assert all(r["baseline_trials"] == 0 for r in report["metric_cis"])


@pytest.mark.parametrize("trial_marker", [False, True])
def test_draft_promotion_refuses_either_trial_or_gate_evidence(monkeypatch, tmp_path, trial_marker):
    case = study()
    history = [{"run_id": "job-3", "gated_at": WHEN, "verdict": "no_baseline",
                "labels": {} if trial_marker else {"card.study_measurement_mode": "pilot"}}]
    case.tables.update(t=trials(case, ordinary=not trial_marker), r=history)
    fake_gate_env(monkeypatch, case.tables, ["job-3"])
    with pytest.raises(ValueError, match="pilot"):
        draft_change._verify_baseline_eligibility({"job-3"}, trials_table="t", integrity_table="i", review_dataset="q",
                                                  gate_results_table="r", code_dir=str(tmp_path))


@pytest.mark.parametrize("issue,rung", [
    ({"canary_passed": ["canary"]}, "broken"), ({"sandbox_void_trials": ["x"]}, "broken"),
    ({"hack_trials": 2}, "broken"), ({"stable_broken": ["critical"]}, "broken"), ({"crashed": "crash"}, "broken"),
    ({"pending_review_trials": ["x"]}, "incomplete"), ({"gaps": ["trial gap"]}, "incomplete"),
    ({"early_stop_reason": "early_stop_fallback_exhaustion"}, "incomplete"),
])
def test_pilot_never_overrides_integrity_and_coverage_rungs(issue, rung):
    params = dict(gaps=[], has_baseline=True, hack_trials=0, stable_broken=[], d={"a": 0.9, "b": 0.8}, seed=1, margin=0.1)
    assert gate.ladder(**params)["better"]
    params.update(issue)
    result = gate.ladder(**params, descriptive=True)
    assert result == gate.ladder(**params)
    assert result["rung"] == rung and not result["better"]


def installed(tmp_path, monkeypatch, *names):
    task = tmp_path / "tasks/demo/case"
    task.mkdir(parents=True)
    (task / "task.toml").write_text('[task]\nname = "demo/case"\n')
    (tmp_path / SUITE).parent.mkdir(parents=True)
    (tmp_path / SUITE).write_text("tasks:\n  - path: tasks/demo/case\n")
    case = study(*names, checksums={"case": draft_change.compute_harbor_task_checksum(task)})
    monkeypatch.setattr(pilot_receipt, "_CODE", tmp_path)
    monkeypatch.syspath_prepend(str(tmp_path))
    fake_gate_env(monkeypatch, case.tables, [])
    args = SimpleNamespace(suite=SUITE, agent="claude-code", model=MODEL, code_dir=str(tmp_path),
                           results_table="kit.cap_evals.harbor_trials", arms=compact([{"name": n} for n in names]) if names else "",
                           shipped_components="config", n_concurrent=2, attempts=1, variant="", dataset="", task_path="",
                           include="", skills="", mcp_servers="", subagents_dir="", agent_kwarg=[], ontology_access="",
                           pre_registered_claim="", measurement_group="", **case.labels)
    arms = [SimpleNamespace(name=n, reader_pair="") for n in ("current", *names)]
    return case, args, arms


@pytest.mark.parametrize("names", [(), ("one",), ("one", "two")])
def test_runner_derives_the_trial_marker_only_from_the_seal_and_exact_installation(tmp_path, monkeypatch, names):
    from cap_harbor import results
    from test_harbor_job_golden import DEVELOPER, FakeWorkspace
    from test_results_rows import result, write

    case, args, arms = installed(tmp_path, monkeypatch, *names)
    volume = tmp_path / "volume"
    volume.mkdir()
    argv = ["--run-id", "job-3", "--suite", SUITE, "--model", MODEL, "--code-dir", str(tmp_path), "--volume", str(volume),
            "--trial-secret", "synthetic", "--trial-client-id", "app-trial", "--developer-settings", str(DEVELOPER),
            "--attempts", "1", "--n-concurrent", "2", "--shipped-components", "config", "--arms", args.arms,
            "--results-table", args.results_table, *(f"--{k.replace('_', '-')}={v}" for k, v in case.labels.items())]
    monkeypatch.setattr(harbor_job, "WorkspaceClient", lambda: pytest.fail("unverified pilot reached the workspace"))
    case.tables[CAL].clear()
    with pytest.raises(receipts.StudyTableError, match="known-answer"):
        harbor_job.main(argv)
    case.tables[CAL].append(case.receipt)
    saved = []

    def run(plans, *_args, **_kwargs):
        for plan in plans:
            root = volume / plan.arm.run_id
            checksum = case.checksums["case"]
            write(root / "round-01/case__1", result("case__1", "demo/case", checksum, reward=1.0, harness=args.agent))
            write(root / "excluded-round-01/case__1", result("case__1", "demo/case", checksum, exc="SandboxBuildFailedError",
                                                            harness=args.agent))
        return {plan.arm.name: harbor_job.ArmOutcome() for plan in plans}

    def append(_spark, table, rows, *, fresh):
        assert fresh and table == args.results_table
        saved.append(rows)
        return len(rows)

    monkeypatch.setattr(harbor_job, "WorkspaceClient", FakeWorkspace)
    monkeypatch.setattr(harbor_job, "Config", SimpleNamespace)
    monkeypatch.setattr(harbor_job, "Path", lambda p: tmp_path / "scratch" if str(p) == "/tmp/harbor-jobs" else Path(p))
    monkeypatch.setattr(harbor_job, "resolve_configured_routing", lambda *_: {})
    monkeypatch.setattr(harbor_job, "published_components", lambda *_: ([], []))
    monkeypatch.setattr(harbor_job, "run_arms", run)
    monkeypatch.setattr(harbor_job, "run_interleaved_arms", run)
    monkeypatch.setattr(results, "append", append)
    assert harbor_job.main(argv) == 0 and len(saved) == len(arms)
    for arm, rows in zip(arms, saved, strict=True):
        assert len(rows) == 2 and all(r["labels"]["study_measurement_mode"] == "pilot" for r in rows)
        assert all(r["labels"]["arm"] == arm.name and r["labels"]["comparison"] == "job-3" for r in rows)
        card = gate.launch_card_labels([SimpleNamespace(**r) for r in rows], {})
        assert card["card.study_measurement_mode"] == "pilot" and card["card.study_run_kind"] == "measurement"
        assert "study_measurement_mode" not in card
        del rows[-1]["labels"]["study_measurement_mode"]
        with pytest.raises(ValueError, match="measurement mode"):
            gate.launch_card_labels([SimpleNamespace(**r) for r in rows], {})
    (tmp_path / "tasks/demo/case/instruction.md").write_text("changed")
    with pytest.raises(ValueError, match="installed"):
        harbor_job.bind_study_pilot(args, arms, case.labels)
    assert "study_measurement_mode" not in case.labels


@pytest.mark.parametrize("defect", ["receipt", "suite", "attempts", "arm", "calibration", "reader", "variant", "model",
                                    "pre_registered_claim", "measurement_group", "ontology_access"])
def test_runner_blocks_unsupported_pilots_before_spend(tmp_path, monkeypatch, defect):
    case, args, arms = installed(tmp_path, monkeypatch, "one")
    if defect == "receipt":
        case.tables[CAL].clear()
    elif defect == "attempts":
        args.attempts = 2
    elif defect == "calibration":
        case.labels["study_run_kind"] = "calibration"
    elif defect == "reader":
        arms[-1].reader_pair = sha("reader")
    elif defect == "arm":
        args.arms = '[{"name":"one","model":"changed"}]'
    else:
        setattr(args, defect, "envs/prod/suites/other.yaml")
    with pytest.raises((ValueError, receipts.StudyTableError), match="pilot"):
        harbor_job.bind_study_pilot(args, arms, case.labels)
    assert "study_measurement_mode" not in case.labels
