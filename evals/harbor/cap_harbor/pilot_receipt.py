"""Grader-only evidence for a newly sealed Studio pilot.

The running Job authenticates its own inputs and recorded controls. The
broker must independently verify its completed run and signed launch before
any measurement. No agent-control verdict or promotion is produced here.
"""

from __future__ import annotations

import json
import os
import re
import tomllib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from databricks.sdk import WorkspaceClient
from databricks.sdk.service import jobs

from cap_harbor import known_answer as ka, reader_policy as policy, study_receipts as receipts
from cap_harbor.adopt_benchmark import _read_task_name
from cap_harbor.draft_change import compute_harbor_task_checksum

_SCRIPT = "evals/harbor/cap_harbor/known_answer.py"
_CODE = Path(__file__).resolve().parents[1]
_KEYS = {"study_id", "study_revision", "value_card_digest", "study_lock_digest", "study_suite_digest"}
_DEFAULTS = {"suite": "", "check_id": "", "suite_digest": "", "dry_run": "false", "ontology_access": "",
             "diagnose_lookup": "", "sandbox_check": "", "study_pilot": ""}
_WHEEL_KEYS = ("suite", "check_id", "job_run_id", "suite_digest", "dry_run", "ontology_access",
               "diagnose_lookup", "sandbox_check", "study_pilot")


def _require(ok):
    if not ok:
        raise ValueError("Unverified pilot")


@dataclass(frozen=True, repr=False)
class Pilot:
    workspace: Any
    spark: Any
    catalog: str
    argv: tuple[str, ...]
    run: tuple[int, int, int]
    binding: dict
    checksums: dict[str, str]
    questions: dict | None = None
    plan: dict | None = None


def _live(w, a, catalog, argv):
    """Match the original running wheel task and effective parameters to this process."""
    run = policy.live_run(w, a.job_run_id)
    _require(type(run.run_id) is int and run.trigger == jobs.TriggerType.ONE_TIME and run.attempt_number in (None, 0)
             and run.original_attempt_run_id in (None, run.run_id) and not run.has_more and not run.next_page_token
             and not (run.overriding_parameters and run.overriding_parameters.as_dict())
             and not (run.trigger_info and run.trigger_info.as_dict()) and not run.schedule
             and len(run.repair_history or []) <= 1
             and all(h.type == jobs.RepairHistoryItemType.ORIGINAL for h in run.repair_history or []))
    task, = run.tasks
    state = task.status.state if task.status else None
    legacy = task.state.life_cycle_state if task.state else None
    _require(task.task_key == "known_answer_check" and type(task.run_id) is int and task.run_id > 0
             and type(task.attempt_number) is int and task.attempt_number == 0
             and (state or legacy) and state in (None, jobs.RunLifecycleStateV2State.RUNNING)
             and legacy in (None, jobs.RunLifeCycleState.RUNNING))
    if run.repair_history:
        _require(not run.repair_history[0].task_run_ids or run.repair_history[0].task_run_ids == [task.run_id])
    listed, = w.jobs.list(name=ka.EXPECTED_JOB_NAME)
    job = w.jobs.get(job_id=run.job_id)
    settings = job.settings
    _require(listed.job_id == job.job_id == run.job_id and settings.name == ka.EXPECTED_JOB_NAME
             and not job.has_more and not job.next_page_token and settings.max_concurrent_runs == 1
             and job.run_as_user_name == w.current_user.me().user_name == a.eval_application_id)
    if settings.run_as:
        _require(settings.run_as.service_principal_name == a.eval_application_id
                 and not settings.run_as.user_name and not settings.run_as.group_name)
    _require(len(settings.parameters) == len(_DEFAULTS) and {p.name: p.default for p in settings.parameters} == _DEFAULTS)
    values = dict(_DEFAULTS, suite=a.suite, ontology_access=a.ontology_access, study_pilot=a.study_pilot)
    _require(policy.run_params(run) == values)
    configured, = settings.tasks
    _require(configured.task_key == task.task_key and configured.disable_auto_optimization is True
             and task.disable_auto_optimization is not False
             and all(t.max_retries in (None, 0) and not t.retry_on_timeout for t in (configured, task)))

    def parameters(code_dir, *, resolve):
        params = ["--code-dir", code_dir, "--volume", f"/Volumes/{catalog}/cap_evals/harbor_runs"]
        for key in _WHEEL_KEYS:
            if resolve:
                value = a.job_run_id if key == "job_run_id" else values[key]
            else:
                value = "{{job.run_id}}" if key == "job_run_id" else "{{job.parameters." + key + "}}"
            params.append("--" + key.replace("_", "-") + "=" + value)
        return params + ["--eval-application-id", a.eval_application_id, "--environment", a.environment,
                         "--image-schema", f"{catalog}.cap_images", "--trial-secret", a.trial_secret,
                         "--trial-client-id", a.trial_client_id]

    template = [_SCRIPT, *parameters("@kit/evals/harbor", resolve=False)]
    resolved = [_SCRIPT, *parameters("@kit/evals/harbor", resolve=True)]
    for item in (configured, task):
        wheel = item.python_wheel_task
        _require(wheel.package_name == "cap_kit_evals" and wheel.entry_point == "run" and not wheel.named_parameters
                 and (wheel.parameters == template or (item is task and wheel.parameters == resolved)))
    _require(list(argv) == parameters(a.code_dir, resolve=True))
    if task.resolved_values and task.resolved_values.python_wheel_task:
        actual = task.resolved_values.python_wheel_task
        _require(not actual.named_parameters and actual.parameters == resolved)
    return run.job_id, run.run_id, task.run_id


def _study(spark, a, catalog, binding, checksums=None):
    # Keep the exact stored canonical JSON strings in the lock, including
    # decimal formatting. A second row at the latest revision is ambiguous.
    rows = spark.sql(
        f"""SELECT study_id, revision_num, status, purpose_brief_json, value_card_json, value_card_digest, study_lock_digest,
                   metrics_json, claims_matrix_json, environment_json, arms_plan_json
            FROM `{catalog}`.cap_evals.study_specs_v1 WHERE study_id = :id ORDER BY revision_num DESC LIMIT 2""",
        args={"id": binding["study_id"]},
    ).collect()
    _require(rows and (len(rows) == 1 or rows[0]["revision_num"] > rows[1]["revision_num"]))
    row = rows[0]
    # Use the same seal, fixed-suite, attempt and arm checks as measurement.
    # This Job has no measurement trials or gate verdicts to supply.
    spec = receipts._pilot_spec(row, catalog + ".cap_evals.study_specs_v1")
    _require(row["study_id"] == binding["study_id"] and row["status"] == "study_locked"
             and type(row["revision_num"]) is int and row["revision_num"] == binding["study_revision"]
             and row["value_card_digest"] == binding["value_card_digest"]
             and row["study_lock_digest"] == binding["study_lock_digest"]
             and policy.decode(row["claims_matrix_json"])["suite_name"] == a.suite
             and spec["sealed_suite_digest"] == binding["study_suite_digest"])
    plan = policy.decode(row["arms_plan_json"])
    _require(receipts.pilot_setup_digest(plan["arms"], a.ontology_access) == spec["pilot_setup_digest"])
    questions = spec.get("protected_questions")
    if checksums is None:
        checksums = _installed(a, questions=questions)
    _require(spec["task_slugs"] == sorted(checksums)
             and receipts.pilot_suite_digest(checksums.values()) == spec["sealed_suite_digest"])
    return checksums, questions, plan


def _installed(a, report=None, *, questions=None):
    from cap_harbor.benchmark_gen import _uses_studio_observation_pair

    tasks, _ = ka.resolve_suite_tasks(_CODE, a.suite, require_all=True)
    checksums = {}
    index = 0
    for slug, path in tasks:
        repo = path.parent.name
        _require(policy.STUDY.fullmatch(repo) and policy.STUDY.fullmatch(slug) and slug not in checksums
                 and path == _CODE / "tasks" / repo / slug and _read_task_name(path) == f"{repo}/{slug}")
        metadata = tomllib.loads((path / "task.toml").read_text(encoding="utf-8")).get("metadata", {})
        _require(isinstance(metadata, dict))
        markers = {k: v for k, v in metadata.items() if k.startswith("studio_answer_")}
        if questions:
            question = questions.get(slug)
            _require(question and not any(k.startswith("studio_lookup_") for k in metadata)
                     and type(markers.get("studio_answer_decimals")) is int and markers == {
                         "studio_answer_id": question["question_id"], "studio_answer_type": question["answer_type"],
                         "studio_answer_decimals": question["decimals"], "studio_answer_source_digest": question["source_digest"],
                     })
        else:
            _require(not markers)
        checksums[slug] = compute_harbor_task_checksum(path)
        if report is None:
            continue
        # A report can only certify the exact pre-run controls. In particular
        # no reference, no-op or applicable counterexample may be dropped.
        observations = _uses_studio_observation_pair(path, _CODE)
        for case in ka.generate_task_cases(slug, path)[0]:
            item = report["results"][index]
            _require(item["run_id"] == ka._case_run_id(report["check_id"], index, case)
                     and item["task"] == slug and item["kind"] == case.kind
                     and item["expected"] == case.expected and item["agent"] == case.agent
                     and item.get("studio_observations", False) is observations
                     and item.get("protected_question", False) is bool(questions)
                     and type(item["reward"]) in (float, int) and 0 <= item["reward"] <= 1)
            directory = Path(a.volume) / "_known_answer" / "_runs" / report["check_id"] / item["run_id"]
            result, = directory.glob("*/*/result.json")
            _require(not result.is_symlink() and result.resolve().is_relative_to(directory.resolve()))
            if case.kind == "reference":
                _require(ka._read_harbor_checksum_from_run(directory) == checksums[slug])
            index += 1
    _require(report is None or index == len(report["results"]))
    _require(checksums and len(set(checksums.values())) == len(checksums) and (not questions or questions.keys() == checksums.keys()))
    return checksums


def prepare(a, argv) -> Pilot:
    """Reject mixed modes and all overrides before any probe, grader or write."""
    try:
        _require(a.dry_run == "false" and a.check_id == a.suite_digest == a.sandbox_check == a.diagnose_lookup == ""
                 and a.model == "anthropic/unused" and a.trial_secret and policy.ID.fullmatch(a.job_run_id)
                 and int(a.job_run_id) < 2**53 and policy.is_uuid(a.eval_application_id) and policy.is_uuid(a.trial_client_id)
                 and a.eval_application_id != a.trial_client_id and len(a.study_pilot) <= 1024)
        binding = policy.decode(a.study_pilot)
        _require(set(binding) == _KEYS and json.dumps(binding, separators=(",", ":")) == a.study_pilot
                 and receipts.STUDY_ID_RE.fullmatch(binding["study_id"]) and type(binding["study_revision"]) is int
                 and binding["study_revision"] > 0 and all(receipts.DIGEST_HEX_RE.fullmatch(binding[k])
                                                         for k in _KEYS if k.endswith("_digest")))
        suite = policy.SUITE.fullmatch(a.suite)
        volume = re.fullmatch(r"/Volumes/([a-zA-Z_0-9]{1,255})/cap_evals/harbor_runs", a.volume)
        _require(suite and suite[1] == a.environment and volume and Path(a.code_dir).resolve() == _CODE
                 and os.getenv("DATABRICKS_RUNTIME_VERSION"))
        catalog = volume[1]
        w = WorkspaceClient(auth_type="runtime")
        run = _live(w, a, catalog, argv)
        from pyspark.sql import SparkSession

        spark = SparkSession.builder.getOrCreate()
        checksums, questions, plan = _study(spark, a, catalog, binding)
        return Pilot(w, spark, catalog, tuple(argv), run, binding, checksums, questions, plan)
    except Exception:
        pass
    raise RuntimeError("Could not verify the sealed pilot and known-answer Job.") from None


def _record(pilot, a, report):
    from pyspark.sql import functions as F

    def verify(run_id):
        return (run_id == pilot.run[1] and _live(pilot.workspace, a, pilot.catalog, pilot.argv) == pilot.run, "pilot")

    binding = pilot.binding
    run_id = pilot.run[1]
    digest = binding["study_suite_digest"]
    root = Path(a.volume) / "_known_answer"
    _require(report["suite"] == a.suite and report["suite_digest"] == digest
             and report["check_id"] == f"job-{run_id}" and type(report["job_run_id"]) is int
             and report["job_run_id"] == run_id)
    _, saved = ka.load_label_for_suite(root, digest, verify_job_run=verify)
    _require(saved and saved == {k: v for k, v in report.items() if k != "report_path"})
    summary = ka.summarize_known_answer(saved["results"], saved["excluded"], suite_digest=digest)
    _require(all(saved[k] == v for k, v in summary.items()) and not summary["errors"] and not summary["fp"]
             and ka.calibration_precheck(saved)["state"] == "eligible")
    _require(_installed(a, saved, questions=pilot.questions) == pilot.checksums)
    receipt = receipts.build_calibration_receipt(
        calibration_id=f"pilot-{run_id}", study_id=binding["study_id"], study_lock_digest=binding["study_lock_digest"],
        value_card_digest=binding["value_card_digest"], suite_digest=digest, digest_status="match",
        known_answer_report=saved, gate_cal_run_id=None, aa_verdict=None, known_bad_verdict=None,
        known_good_verdict=None, recorded_by=a.eval_application_id,
    )
    _require(receipt["overall_trust_status"] == "warn" and receipt["known_answer_reference_pass"] == 1
             and receipt["known_answer_nop_pass"] == 0 and 0 <= receipt["known_answer_fp_upper_bound"] <= 0.25)
    _study(pilot.spark, a, pilot.catalog, binding, pilot.checksums)
    _require(verify(run_id)[0])
    if pilot.questions:
        from cap_harbor import reader_runtime

        # The controls can take time. Recheck the exact approval and withdrawal
        # at publication, including the absence of the run's activation.
        req, profile = reader_runtime.preflight_binding(pilot, a)
        req.checked(pilot.workspace, run_id, **policy.reader_flags(profile))
        _require(policy.read(pilot.workspace, req.activation, optional=True) is None)
    _require(receipts.append_calibration_receipt(pilot.spark, F, pilot.catalog + ".cap_evals.study_calibration_v1", receipt))


def record(pilot, a, report):
    try:
        return _record(pilot, a, report)
    except Exception:
        pass
    raise RuntimeError("The pilot needs a verified grader result for every sealed case. No measurement is authorized.") from None
