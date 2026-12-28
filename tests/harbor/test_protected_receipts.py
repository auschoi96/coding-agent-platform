"""Public descriptors and synthetic trial evidence only. Reuse the offline Jobs and gate fixtures."""

from copy import deepcopy
from datetime import timedelta
from types import SimpleNamespace as NS

import pytest
from conftest import HARBOR_DIR

import test_pilot_receipt as grader
import test_reader_access as readers
import test_study_pilot as measures
from cap_harbor import known_answer as ka, pilot_receipt as pilot, study_receipts as sr
from cap_harbor import reader_checks, reader_controller as controller, reader_policy as policy, reader_runtime as runtime
from cap_harbor.benchmark_gen import scan_uploaded_task
from cap_harbor.draft_change import compute_harbor_task_checksum
from test_gate import Col, Frame
from test_study_pilot import SPECS, compact, sha, study, trials
from test_study_receipts import _PAIR, _READER_PLAN, _SERVER

case, job_settings, run_gate = grader.case, grader.job_settings, measures.run_gate
METRIC = {"name": "answer_correct", "kind": "gating", "source": "tests"}
EXECUTION = {"kind": "data", "verification": "live_workspace", "harness": "codex"}
RUNS = ["job-3", "job-3-modeled-data"]


def mark(matrix):
    for i, row in enumerate(matrix["rows"]):
        kind = ("integer", "number", "string")[i % 3]
        answer = {"question_id": f"q_{i}", "answer_type": kind, "decimals": 12 if kind == "number" else 0,
                  "source_digest": sha(str(i))}
        row.update(protected_answer=answer, required_metrics=["answer_correct"], report_only_metrics=[],
                   gating_reward_rule="answer_correct == 1")
    return matrix


def reseal(row, matrix, plan, *, metrics=None, execution=None):
    row.update(claims_matrix_json=compact(matrix), arms_plan_json=compact(plan),
               metrics_json=compact([METRIC] if metrics is None else metrics),
               purpose_brief_json=compact({"execution": EXECUTION if execution is None else execution}))
    row["study_lock_digest"] = sha(compact({k: row[k] for k in (
        "value_card_digest", "metrics_json", "claims_matrix_json", "environment_json", "arms_plan_json",
    )}))
    return row["study_lock_digest"]


def test_public_question_map_is_bounded_and_all_or_none():
    with pytest.raises(sr.StudyTableError):
        sr.protected_questions({"measurement_mode": "pilot", "rows": []})
    matrix = {"measurement_mode": "pilot", "rows": [{"task_slug": f"t{i}"} for i in range(26)]}
    assert sr.protected_questions(matrix) == {}
    mark(matrix)
    with pytest.raises(sr.StudyTableError):
        sr.protected_questions(matrix)
    matrix["rows"].pop()
    assert sr.protected_questions(matrix) == {r["task_slug"]: r["protected_answer"] for r in matrix["rows"]}
    matrix["rows"] = matrix["rows"][:1]
    assert list(sr.protected_questions(matrix)) == ["t0"]
    del matrix["measurement_mode"]
    with pytest.raises(sr.StudyTableError):
        sr.protected_questions(matrix)


@pytest.mark.parametrize("change", [
    {"question_id": "q_1"}, {"question_id": "Q"}, {"question_id": "q\n"}, {"question_id": "a" * 65},
    {"question_id": 1}, {"source_digest": "A" * 64}, {"source_digest": "b" * 63}, {"answer_type": "boolean"},
    {"decimals": False}, {"decimals": 0.0}, {"decimals": 1}, {"answer_type": "number", "decimals": 13},
    {"answer_type": "number", "decimals": -1}, {"answer_type": "string", "decimals": 1}, {"extra": None},
])
def test_question_schema_is_closed(change):
    matrix = mark(study().matrix)
    matrix["rows"][0]["protected_answer"].update(change)
    with pytest.raises(sr.StudyTableError):
        sr.protected_questions(matrix)


@pytest.mark.parametrize("change", [
    lambda s: s.matrix["rows"][0].pop("protected_answer"),
    lambda s: s.matrix["rows"][0].update(task_slug=s.matrix["rows"][1]["task_slug"]),
    lambda s: s.matrix.pop("measurement_mode"),
    lambda s: s.plan["arms"][0].pop("reader_pair"),
    lambda s: s.plan["arms"].append({"name": "extra"}),
    lambda s: s.plan.update(current_model="openai/other.cap_gateway.coding_astra"),
    lambda s: s.execution.update(kind="tool"),
    lambda s: s.execution.update(verification="offline"),
    lambda s: s.execution.update(harness="claude-code"),
    lambda s: s.spec.update(environment_json='{"mode":"custom_image"}'),
    lambda s: s.metrics.append({"kind": "side", "name": "extra"}),
    lambda s: s.metrics[0].update(source="collector"),
    lambda s: s.metrics[0].update(name="other"),
    lambda s: s.metrics[0].update(kind="side"),
    lambda s: s.metrics[0].update(command={}),
    lambda s: s.matrix["rows"][0].update(required_metrics=[]),
    lambda s: s.matrix["rows"][0].update(report_only_metrics=["other"]),
    lambda s: s.matrix["rows"][0].update(gating_reward_rule="answer_correct >= 1"),
    lambda s: s.matrix["rows"][0].update(lookup=None),
])
def test_even_resealed_invalid_comparisons_are_refused(change):
    s = study()
    mark(s.matrix)
    s.plan, s.execution, s.metrics = deepcopy(_READER_PLAN), dict(EXECUTION), [dict(METRIC)]
    change(s)
    reseal(s.spec, s.matrix, s.plan, metrics=s.metrics, execution=s.execution)
    with pytest.raises(sr.StudyTableError):
        sr.load_latest_study_spec(NS(table=lambda _: Frame([s.spec])), NS(col=Col), SPECS, s.spec["study_id"])


@pytest.fixture
def installed(case, monkeypatch):
    case.plan = deepcopy(_READER_PLAN)
    profile = readers.setup().profile | {"study_id": "sample", "suite": grader.SUITE,
                                        "grading": {"table_id": "77e0c5f3-192f-49e3-86ed-2cd08008d927"}}
    pair = policy.sha(policy.encode(profile))
    case.plan["arms"][0]["reader_pair"] = pair
    for slug, question in sr.protected_questions(mark(case.matrix)).items():
        path = case.code / "tasks/example" / slug
        task = path / "task.toml"
        task.write_text(f'''artifacts = ["/app"]
{task.read_text()}
[verifier]
environment_mode = "separate"
[metadata]
studio_answer_id = "{question["question_id"]}"
studio_answer_type = "{question["answer_type"]}"
studio_answer_decimals = {question["decimals"]}
studio_answer_source_digest = "{question["source_digest"]}"
''')
        case.checksums[slug] = compute_harbor_task_checksum(path)
    case.suite_digest = case.matrix["sealed_suite_digest"] = sr.pilot_suite_digest(case.checksums.values())
    case.seal()
    case.row.update(owner_user=readers.OWNER, study_locked_by=readers.OWNER)
    case.binding["study_lock_digest"] = reseal(case.row, case.matrix, case.plan)
    case.bind()
    req = case.request = policy.Request("kit", "prod", str(grader.RUN), "sample", 4,
                                        case.binding["study_lock_digest"], pair, preflight=True)
    w = case.workspace
    w.files = readers.Files()
    w.get_workspace_id = lambda: 123
    w.files[req.root + "/profiles/sample.json"] = policy.encode(profile)
    w.files[req.protected_approval] = policy.encode(req.consent(readers.OWNER, protected=True))
    args = NS(catalog="kit", env="prod", ci_id=readers.CI, trial_id=grader.TRIAL, eval_id=grader.EVAL,
              warehouse=profile["warehouse_id"])
    case.control = controller.Controller(w, args)
    case.events = []

    def authorize(workspace, spark, request, job_id, key, owner, params, *, protected, synthetic, restricted, controlled):
        assert protected and synthetic is False and restricted is False and controlled is False
        assert owner == readers.OWNER and request == case.request
        assert key == "cap_known_answer" and job_id == case.job.job_id
        assert params == policy.run_params(case.run)
        case.events.append("verified launch")

    def provision(access, checked):
        assert checked == profile
        case.events.append("open")
        access.lease["items"] = [{"app": r["application_id"]} for r in checked["readers"]]
        access.persist()

    def check(clients, **kwargs):
        assert clients == (readers.LEFT, readers.RIGHT) and kwargs["protected"] == ("private.sales.test",)
        assert kwargs["restricted_sandbox"] is False and kwargs["allow_synthetic_names"] is False
        assert kwargs.get("controlled_query", False) is False
        assert kwargs["group"] == "cap-study-model-123-prod-coding_astra"
        assert not case.results
        case.events.append("checked")

    from cap_harbor import protected_answers

    monkeypatch.setattr(policy, "_latest", lambda *_: case.row)
    monkeypatch.setattr(controller, "_confirm_dispatch", authorize)
    monkeypatch.setattr(controller, "_terminal", lambda *_: False)
    monkeypatch.setattr(controller.Controller, "_prepare", lambda *_: None)
    monkeypatch.setattr(controller.WorkspaceAccess, "provision", provision)
    monkeypatch.setattr(controller.WorkspaceAccess, "release", lambda *_: case.events.append("released"))
    monkeypatch.setattr(controller.grader_access, "acquire", lambda *_: case.events.append("grader"))
    monkeypatch.setattr(controller.grader_access, "release", lambda *_: case.events.append("ungrade"))
    monkeypatch.setattr(runtime, "_clients", lambda *_: ((readers.LEFT, readers.RIGHT), {}))
    monkeypatch.setattr(reader_checks, "check_pair", check)
    monkeypatch.setattr(protected_answers, "pin_reference", lambda *args, **kwargs: case.events.append("pinned") or 3)
    monkeypatch.setattr(runtime.time, "sleep", lambda _: case.control.process())
    return case


@pytest.mark.parametrize("bad", [
    {"reward": 0, "integrity": 0, "metric.answer_correct": 0},
    {"reward": 0, "integrity": 1},
    {"reward": 0, "integrity": 1, "metric.answer_correct": 1},
])
def test_incomplete_or_inconsistent_negatives_cannot_certify_a_protected_grader(installed, bad):
    installed.rewards[("c0", "weak")] = bad
    with pytest.raises(RuntimeError):
        ka.main(installed.argv)
    assert installed.results and not installed.spark.records


def test_grader_only_receipt_checks_the_sealed_reader_pair(installed):
    ka.main(installed.argv)
    receipt, = installed.spark.records
    assert receipt["overall_trust_status"] == "warn" and receipt["gate_cal_run_id"] is None
    assert receipt["study_lock_digest"] == installed.binding["study_lock_digest"]
    assert installed.events == ["verified launch", "open", "grader", "verified launch", "checked", "pinned",
                                "ungrade", "released"]
    installed.request.checked(installed.workspace, grader.RUN)
    assert installed.request.activation not in installed.workspace.files
    assert installed.request.measurement_status not in installed.workspace.files
    installed.access.assert_not_called()


@pytest.mark.parametrize("phase", ["checking", "controls"])
def test_receipt_requires_a_fresh_measurement_window_after_preflight(installed, monkeypatch, phase):
    req, w = installed.request, installed.workspace
    profile = req.profile(w)
    last_start = profile["expires_at"] - profile["minutes"] * 60
    now = last_start - 60
    monkeypatch.setattr(runtime.time, "time", lambda: now)
    module, name = (reader_checks, "check_pair") if phase == "checking" else (ka, "run_known_answer_check")
    original = getattr(module, name)

    def delay(*args, **kwargs):
        nonlocal now
        result = original(*args, **kwargs)
        now = last_start
        return result

    monkeypatch.setattr(module, name, delay)
    with pytest.raises(RuntimeError, match="verified grader"):
        ka.main(installed.argv)
    # Active checks can finish. Publication must not reuse their admission time.
    req.checked(w, grader.RUN)
    assert req.activation not in w.files and installed.results and not installed.spark.records


@pytest.mark.parametrize("fresh_window", [True, False])
def test_reader_failure_is_retryable_only_after_withdrawal(installed, monkeypatch, fresh_window):
    def denied(*args, **kwargs):
        raise reader_checks.ReaderCheckError("membership", "modeled-data")

    req, w = installed.request, installed.workspace
    with monkeypatch.context() as local:
        local.setattr(reader_checks, "check_pair", denied)
        with pytest.raises(policy.ReaderError, match="membership"):
            ka.main(installed.argv)
    assert not installed.results and not installed.spark.records
    installed.control.process()
    assert policy.decode(w.files[req.status]) == dict(req.status_record("blocked", issue="membership"), side="modeled-data")
    assert req.measurement_status not in w.files and req.activation not in w.files
    # The Job service issues a fresh ID for the separately confirmed retry.
    from dataclasses import replace

    retry = grader.RUN + 1
    installed.request = replace(req, run=str(retry))
    installed.run.run_id = retry
    installed.argv = [value.replace(str(grader.RUN), str(retry)) for value in installed.argv]
    w.jobs.get_run = lambda run_id, include_history: installed.run if run_id == retry and include_history else None
    if not fresh_window:
        profile = req.profile(w)
        monkeypatch.setattr(runtime.time, "time", lambda: profile["expires_at"] - profile["minutes"] * 60)
        with pytest.raises(policy.ReaderError, match="timeout"):
            ka.main(installed.argv)
        assert not installed.results and not installed.spark.records
        assert installed.events.count("open") == 1 and installed.request.activation not in w.files
        assert f"{installed.control.queue}/open-{retry}.json" not in w.files
        return
    ka.main(installed.argv)
    req.checked(w, retry)
    receipt, = installed.spark.records
    assert receipt["known_answer_job_run_id"] == retry and installed.events.count("open") == 2


def test_cleanup_attention_never_attributes_a_prior_error_to_the_wrong_reader(installed, monkeypatch):
    def stop(*args, **kwargs):
        raise reader_checks.ReaderCheckError("membership", "current")

    def failed(*args):
        raise policy.ReaderError("cleanup")

    req, files = installed.request, installed.workspace.files
    monkeypatch.setattr(reader_checks, "check_pair", stop)
    with pytest.raises(policy.ReaderError, match="membership"):
        ka.main(installed.argv)
    with monkeypatch.context() as local:
        local.setattr(controller.WorkspaceAccess, "release", failed)
        with pytest.raises(policy.ReaderError, match="cleanup"):
            installed.control.process()
    assert policy.decode(files[req.status]) == req.status_record("attention", issue="cleanup")
    installed.control.process()
    assert policy.decode(files[req.status]) == dict(req.status_record("blocked", issue="membership"), side="current")
    assert not installed.results and not installed.spark.records


def test_delayed_controller_records_the_authenticated_timeout_without_opening_access(installed, monkeypatch):
    req, files = installed.request, installed.workspace.files
    def late(*args, controlled):
        assert controlled is False and not installed.events
        raise policy.ReaderError("timeout")

    monkeypatch.setattr(runtime, "_ready", late)
    with pytest.raises(policy.ReaderError, match="timeout"):
        ka.main(installed.argv)
    assert installed.events == ["verified launch"]
    assert policy.decode(files[req.status]) == req.status_record("blocked", issue="timeout")
    assert not installed.results and not installed.spark.records and req.activation not in files
    assert req.measurement_status not in files


def test_timeout_never_certifies_cleanup_over_an_existing_activation(installed):
    req, w = installed.request, installed.workspace
    w.files[req.activation] = b"{}"
    req.notice(w, "open")
    req.notice(w, "timeout")
    with pytest.raises(policy.ReaderError, match="cleanup"):
        installed.control.process()
    assert req.status not in w.files and req.activation in w.files and installed.events == ["verified launch"]


@pytest.mark.parametrize("change", ["old_approval", "stale_approval", "spent", "latest", "owner"])
def test_unapproved_check_never_opens_a_lease(installed, change):
    req, files = installed.request, installed.workspace.files
    if change == "old_approval":
        del files[req.protected_approval]
        files[req.approval] = policy.encode(req.consent(readers.OWNER))
    elif change == "stale_approval":
        files[req.protected_approval] = policy.encode(req.consent("another", protected=True))
    elif change == "spent":
        files[req.measurement_status] = b"{}"
    elif change == "latest":
        installed.row["revision_num"] += 1
    else:
        installed.row["study_locked_by"] = "another"
    with pytest.raises(RuntimeError):
        ka.main(installed.argv)
    assert not installed.events and not installed.results and not installed.spark.records
    assert req.status not in files and req.activation not in files


@pytest.mark.parametrize("change", ["wrong_run", "cleanup", "ambiguous"])
def test_grader_cannot_publish_without_exact_cleanup(installed, monkeypatch, change):
    run = ka.run_known_answer_check

    def drift(**kwargs):
        report = run(**kwargs)
        req, files = installed.request, installed.workspace.files
        doc = policy.decode(files[req.status])
        doc.update({"wrong_run": {"run": "12"}, "cleanup": {"state": "attention"},
                    "ambiguous": {"issue": "cleanup"}}[change])
        files[req.status] = policy.encode(doc)
        return report

    monkeypatch.setattr(ka, "run_known_answer_check", drift)
    with pytest.raises(RuntimeError, match="verified grader"):
        ka.main(installed.argv)
    assert installed.results and not installed.spark.records


@pytest.mark.parametrize("slug", ["c0", "c1"])
def test_uploaded_answer_digest_does_not_exempt_other_values(installed, slug):
    template = HARBOR_DIR / "task-template/from-session"
    task = installed.code / "tasks/example" / slug
    path = task / "task.toml"
    raw = path.read_text()
    hit = "task.toml: potential secret detected (Hex High Entropy String)"
    assert scan_uploaded_task(task, template, code_dir=HARBOR_DIR) == []
    path.write_text(raw.replace("studio_answer_source_digest", "studio_answer_source"))
    assert hit in scan_uploaded_task(task, template, code_dir=HARBOR_DIR)
    path.write_text(raw + f'other_value = "{sha("unrelated " + slug)}"\n')
    assert hit in scan_uploaded_task(task, template, code_dir=HARBOR_DIR)


@pytest.mark.parametrize("change", ["id", "type", "decimals", "source", "legacy", "both", "missing", "lookup", "extra",
                                    "ordinary", "roster"])
def test_task_markers_must_match_before_checksums_can_certify_them(installed, change):
    questions = sr.protected_questions(installed.matrix)
    path = installed.code / "tasks/example/c0/task.toml"
    raw = path.read_text()
    if change == "ordinary":
        questions = None
    elif change == "roster":
        questions["extra"] = questions["c0"]
    else:
        path.write_text({
            "id": raw.replace("q_0", "q_1"), "type": raw.replace("integer", "number"),
            "decimals": raw.replace("decimals = 0", "decimals = false"),
            "source": raw.replace(sha("0"), sha("1")), "missing": raw.partition("[metadata]")[0],
            "legacy": raw.replace("studio_answer_source_digest", "studio_answer_source"),
            "both": raw + f'studio_answer_source = "{sha("0")}"\n',
            "lookup": raw + 'studio_lookup_metric = "other"\n', "extra": raw + 'studio_answer_extra = "other"\n',
        }[change])
    with pytest.raises(ValueError, match="Unverified pilot"):
        pilot._installed(NS(suite=installed.matrix["suite_name"]), questions=questions)


def test_protected_receipt_refuses_ordinary_ontology_scope(installed):
    installed.bind(ontology_access="tools")
    grader.refused_before_grading(installed)


@pytest.mark.parametrize("change", ["question", "integrity"])
def test_metadata_and_control_evidence_must_still_match_when_controls_finish(installed, monkeypatch, change):
    run = ka.run_known_answer_check

    def drift(**kwargs):
        report = run(**kwargs)
        if change == "question":
            path = installed.code / "tasks/example/c0/task.toml"
            path.write_text(path.read_text().replace("q_0", "q_1"))
        else:
            item = next(i for i in report["results"] if i["kind"] == "weak")
            trial = installed.volume / "_known_answer/_runs" / report["check_id"] / item["run_id"] / "batch/trial"
            (trial / "verifier/reward.json").write_text(compact({"reward": 0, "integrity": 0, "metric.answer_correct": 0}))
        return report

    monkeypatch.setattr(ka, "run_known_answer_check", drift)
    with pytest.raises(RuntimeError, match="verified grader"):
        ka.main(installed.argv)
    assert installed.results and not installed.spark.records


def comparison(attempts=1):
    s = study("modeled-data", attempts=attempts)
    s.plan = dict(_READER_PLAN, attempts=attempts)
    s.receipt["study_lock_digest"] = s.labels["study_lock_digest"] = reseal(s.spec, mark(s.matrix), s.plan)
    rows = trials(s)
    for row in rows:
        current = row["run_id"] == RUNS[0]
        row.update(harness="codex", model=s.plan["current_model"], reasoning_effort="high", harness_version="1.0",
                   variant="study:explicit-components" + ("" if current else "+arm:modeled-data"), skills=[],
                   policy_digest=sha("policy"), mcp_servers=[_SERVER],
                   rewards={"reward": row["reward"], "metric.answer_correct": row["reward"]})
        row["labels"].update(study_reader_pair=_PAIR, study_reader_id=sha(row["run_id"]), protected_grade="verified", reference_version="3",
                             arm_config_digest=sha("setup"), mcp_tools=s.plan["arms"][0]["mcp_tools"])
    return s, rows


@pytest.mark.parametrize("attempts", [1, 2])
def test_only_descriptive_results_for_both_verified_readers(run_gate, attempts):
    s, rows = comparison(attempts)
    reports, saved, comparisons = run_gate(s, rows)
    assert [r["run_id"] for r in saved] == RUNS
    assert saved[1]["labels"]["card.verdict"] == "inconclusive" and saved[1]["baseline_run_ids"] == RUNS[:1]
    assert all(r["labels"]["card.study_evidence_status"] == "eligible" and r["labels"]["card.better"] == "false"
               and r["labels"]["card.study_measurement_mode"] == "pilot" for r in saved)
    assert comparisons and all(c["pick"]["arm"] is None for c in comparisons)
    assert all(r["study_digest_check"]["status"] == "match" for r in reports.values())


def test_reader_pin_and_revision_are_bound_even_before_trials():
    s, rows = comparison()
    spark = NS(table=lambda name: Frame([s.spec] if name == SPECS else rows))
    spec = sr.load_latest_study_spec(spark, NS(col=Col), SPECS, s.spec["study_id"])
    labels = dict(s.labels, study_measurement_mode="pilot")
    assert sr.measurement_runner_diffs(spark, NS(col=Col), "t", RUNS, spec, labels) == []
    params = dict(study_id=s.spec["study_id"], latest_spec=spec, observed_revision=3, observed_run_kind="measurement",
                  observed_attempts=1, observed_candidate_arms=["modeled-data"], observed_suite_digest=spec["sealed_suite_digest"],
                  actual_suite_digest=spec["sealed_suite_digest"], observed_study_lock_digest=s.spec["study_lock_digest"],
                  observed_value_card_digest=s.spec["value_card_digest"])
    assert sr.verify_study_digests(**params)["status"] == "match"
    for change in ({"study_id": "other"}, {"observed_revision": " 3"}, {"observed_run_kind": "calibration"},
                   {"observed_candidate_arms": ["current", "modeled-data"]}):
        assert sr.verify_study_digests(**(params | change))["status"] == "mismatch"
    spec["arms_plan"]["native_arms"][0]["reader_pair"] = sha("changed")
    assert sr.verify_study_digests(**params)["status"] == "mismatch"
    s.spec["claims_matrix_json"] += " "
    with pytest.raises(sr.StudyTableError):
        sr.load_latest_study_spec(spark, NS(col=Col), SPECS, s.spec["study_id"])


def test_same_reader_cannot_supply_both_arms(run_gate):
    s, rows = comparison()
    for row in rows:
        row["labels"]["study_reader_id"] = sha("shared")
    with pytest.raises(sr.StudyTableError):
        run_gate(s, rows)


def test_same_lock_reused_at_a_later_revision_needs_a_fresh_receipt(run_gate):
    s, rows = comparison()
    s.tables[SPECS].append(dict(s.spec, revision_num=2))
    s.spec["created_at"] = s.receipt["recorded_at"] + timedelta(seconds=1)
    with pytest.raises(sr.StudyTableError, match="known-answer"):
        run_gate(s, rows)
    s.receipt["recorded_at"] += timedelta(seconds=2)
    _, saved, _ = run_gate(s, rows)
    assert len(saved) == 2


def test_excluded_retry_needs_provenance_but_no_score(run_gate):
    s, rows = comparison()
    excluded = dict(deepcopy(rows[0]), trial_id="retry", reward_valid=False, reward=None, rewards={})
    del excluded["labels"]["protected_grade"]
    del excluded["labels"]["reference_version"]
    rows.append(excluded)
    _, saved, _ = run_gate(s, rows)
    assert [r["valid_trials"] for r in saved] == [len(s.checksums)] * 2
    excluded["labels"]["study_reader_id"] = sha("different")
    with pytest.raises(sr.StudyTableError):
        run_gate(s, rows)


def test_ordinary_pilot_and_unmarked_study_never_accept_grade_labels(run_gate):
    s = study()
    rows = trials(s)
    rows[-1]["labels"]["protected_grade"] = "verified"
    with pytest.raises(sr.StudyTableError):
        run_gate(s, rows)
    ordinary = NS(table=lambda _: Frame(rows))
    assert "unexpected protected_grade" in sr.measurement_runner_diffs(ordinary, NS(col=Col), "t", RUNS[:1], None, {})


@pytest.mark.parametrize("index", [0, -1])
@pytest.mark.parametrize("change", [
    lambda r: r["labels"].pop("protected_grade"),
    lambda r: r["labels"].update(protected_grade="pending"),
    lambda r: r["labels"].pop("reference_version"),
    lambda r: r["labels"].update(reference_version="4"),
    lambda r: r["labels"].update(study_revision="4"),
    lambda r: r["labels"].update(study_reader_pair=sha("other")),
    lambda r: r["labels"].update(study_reader_id=sha("other")),
    lambda r: r.update(round_id=None),
    lambda r: r["rewards"].update({"metric.extra": 1}),
    lambda r: r["rewards"].update({"metric.answer_correct": 1 - r["reward"]}),
])
def test_drift_on_either_reader_blocks_the_whole_measurement(run_gate, index, change):
    s, rows = comparison(2)
    change(rows[index])
    with pytest.raises(sr.StudyTableError):
        run_gate(s, rows)


def test_an_unmarked_reader_still_requires_full_confirmation_and_rejects_grade_labels():
    s, rows = comparison()
    for row in s.matrix["rows"]:
        del row["protected_answer"]
    reseal(s.spec, s.matrix, s.plan)
    with pytest.raises(sr.StudyTableError):
        sr._pilot_spec(s.spec)
    del s.matrix["measurement_mode"]
    for row in rows:
        del row["labels"]["study_measurement_mode"]
    s.spec["claims_matrix_json"] = compact(s.matrix)
    spark = NS(table=lambda name: Frame([s.spec] if name == SPECS else rows))
    spec = sr.load_latest_study_spec(spark, NS(col=Col), SPECS, s.spec["study_id"])
    assert "measurement_mode" not in spec
    with pytest.raises(sr.StudyTableError):
        sr.require_pilot_receipt(spark, NS(col=Col), "cal", spec)
    assert sr.measurement_runner_diffs(spark, NS(col=Col), "t", RUNS, spec, s.labels)
    for row in rows:
        del row["labels"]["protected_grade"]
    assert sr.measurement_runner_diffs(spark, NS(col=Col), "t", RUNS, spec, s.labels) == []
