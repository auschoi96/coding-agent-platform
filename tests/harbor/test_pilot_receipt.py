"""Offline pilot contract against synthetic Jobs metadata, files and Spark. No hosted work."""

import hashlib
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest
import yaml
from databricks.sdk.service import jobs

from cap_harbor import arms, benchmark_gen, known_answer as ka, ontology_access, pilot_receipt as pilot, study_receipts
from cap_harbor.draft_change import compute_harbor_task_checksum
from conftest import REPO

EVAL = "11111111-1111-4111-8111-111111111111"
TRIAL = "22222222-2222-4222-8222-222222222222"
VOLUME = "/Volumes/kit/cap_evals/harbor_runs"
SUITE = "envs/prod/suites/reused.yaml"
RUN = 7812345678901234
TABLE = "kit.cap_evals.study_calibration_v1"
PRIVATE = "private-synthetic-detail"


def compact(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def _task(code, slug):
    path = code / "tasks" / "example" / slug
    for folder in ("solution", "environment", "tests"):
        (path / folder).mkdir(parents=True)
    (path / "task.toml").write_text(f'[task]\nname = "example/{slug}"\n')
    (path / "solution/solve.sh").write_text(f"echo original-{slug}\n")
    (path / "solution/weak.sh").write_text(f"echo weak-{slug}\n")
    (path / "tests/test.sh").write_text("synthetic\n")
    (path / "environment/Dockerfile").write_text("FROM ubuntu:24.04\n")
    (path / "instruction.md").write_text("Synthetic case\n")
    return compute_harbor_task_checksum(path)


class Predicate(dict):
    def __and__(self, other):
        return Predicate(self | other)


class Column:
    def __init__(self, key):
        self.key = key

    def __eq__(self, value):
        return Predicate({self.key: value})


class Spark:
    """Run the real schema and duplicate checks against an isolated append sink."""

    def __init__(self):
        self.records = []
        self.revisions = []
        self.schema = NS(fieldNames=lambda: list(study_receipts.STUDY_CALIBRATION_COLUMNS))
        self.reads = 0

    def sql(self, statement, args):
        assert "FROM `kit`.cap_evals.study_specs_v1" in statement
        assert "WHERE study_id = :id ORDER BY revision_num DESC LIMIT 2" in statement
        self.reads += 1
        return NS(collect=lambda: [r for r in self.revisions if r["study_id"] == args["id"]][:2])

    def table(self, name):
        assert name == TABLE
        return self

    def where(self, condition):
        return NS(collect=lambda: [r for r in self.records if all(r[k] == v for k, v in condition.items())])

    def createDataFrame(self, rows, schema):
        assert schema is self.schema
        row, = rows

        def mode(how):
            assert how == "append"

            def save(table):
                assert table == TABLE
                self.records.append(dict(zip(schema.fieldNames(), row, strict=True)))

            return NS(saveAsTable=save)

        return NS(write=NS(mode=mode))


@pytest.fixture(scope="module")
def job_settings():
    source = (REPO / "bundles/evals/resources/jobs.yml").read_text()
    for variable, value in {"environment": "prod", "catalog": "kit", "eval_application_id": EVAL,
                            "trial_application_id": TRIAL, "trial_secret": "kit.cap_secrets.synthetic"}.items():
        source = source.replace("$" + "{var." + variable + "}", value)
    return yaml.safe_load(source)["resources"]["jobs"]["cap_known_answer"]


class Fixture:
    def __init__(self, tmp_path, settings):
        self.code = tmp_path / "harbor"
        self.volume = tmp_path / "runs"
        self.checksums = {f"c{i}": _task(self.code, f"c{i}") for i in range(7)}
        self.suite_digest = digest("\n".join(sorted(self.checksums.values())))
        self.suite = self.code / SUITE
        self.suite.parent.mkdir(parents=True)
        self.suite.write_text("tasks:\n" + "".join(f"  - path: tasks/example/{s}\n" for s in self.checksums))
        self.matrix = {"suite_name": SUITE, "measurement_mode": "pilot", "sealed_suite_digest": self.suite_digest,
                       "rows": [{"task_slug": s} for s in self.checksums]}
        self.plan = {"job_key": "cap_harbor_codex", "attempts": 1, "baseline_only": True, "arms": [], "n_concurrent": 2}
        self.spark = Spark()
        self.workspace = NS(config=NS(auth_type="runtime", host="https://example.invalid"),
                            current_user=NS(me=lambda: NS(user_name=EVAL)),
                            jobs=NS(get_run=self.get_run, get=self.get_job, list=lambda name: [NS(job_id=21)]))
        self.job = jobs.Job.from_dict({"job_id": 21, "run_as_user_name": EVAL, "settings": settings})
        self.configured, = self.job.settings.tasks
        self.task = jobs.RunTask.from_dict({**settings["tasks"][0], "run_id": 22, "attempt_number": 0,
                                          "status": {"state": "RUNNING"}})
        self.run = jobs.Run(run_id=RUN, job_id=21, run_type=jobs.RunType.JOB_RUN, trigger=jobs.TriggerType.ONE_TIME,
                            tasks=[self.task], attempt_number=0, status=jobs.RunStatus(state=jobs.RunLifecycleStateV2State.RUNNING))
        self.seal()
        self.results = []
        self.rewards = {}
        self.access = Mock()

    def seal(self, *, card_overrides=None, **params):
        card = compact({"planned_attempts": self.plan["attempts"], "claims": [{"estimand": "fixed_suite"}],
                        **(card_overrides or {})})
        payload = {"value_card_digest": digest(card), "metrics_json": "[]", "claims_matrix_json": compact(self.matrix),
                   "environment_json": '{"mode":"default_ubuntu"}', "arms_plan_json": compact(self.plan)}
        self.row = {"study_id": "sample", "revision_num": 4, "status": "study_locked", "value_card_json": card,
                    "purpose_brief_json": None,
                    **payload, "study_lock_digest": digest(compact(payload))}
        self.spark.revisions = [self.row]
        # Same wire order as shared/study-calibration.ts pilotJobParameter.
        self.binding = {"study_id": "sample", "study_revision": 4, "study_lock_digest": self.row["study_lock_digest"],
                        "value_card_digest": digest(card), "study_suite_digest": self.suite_digest}
        self.bind(**params)

    def bind(self, **params):
        values = {p.name: p.default for p in self.job.settings.parameters}
        values.update({"suite": SUITE, "study_pilot": json.dumps(self.binding, separators=(",", ":")), **params})
        self.run.job_parameters = [jobs.JobParameter(name=k, value=v, default="") for k, v in values.items()]
        self.argv = []
        for flag in self.configured.python_wheel_task.parameters[1:]:
            actual = flag.replace("@kit/evals/harbor", str(self.code)).replace("{{job.run_id}}", str(RUN))
            for name, value in values.items():
                actual = actual.replace("{{job.parameters." + name + "}}", value)
            self.argv.append(actual)

    def get_run(self, run_id, *, include_history):
        assert run_id == RUN and include_history is True
        return self.run

    def get_job(self, job_id):
        assert job_id == 21
        return self.job

    def runner(self, cmd, cwd):
        def value(name):
            return cmd[cmd.index("--" + name) + 1]

        run = value("run-id")
        slug, kind = run.split("-")[-2:]
        self.results.append((slug, kind))
        trial = Path(value("volume")) / run / "batch/trial"
        (trial / "verifier").mkdir(parents=True)
        (trial / "result.json").write_text(compact({"task_checksum": self.checksums[slug]}))
        reward = self.rewards.get((slug, kind), int(kind == "reference"))
        if isinstance(reward, dict):
            (trial / "verifier/reward.json").write_text(compact(reward))
        elif any("protected_answer" in r for r in self.matrix["rows"]) and reward is not None:
            (trial / "verifier/reward.json").write_text(compact({
                "reward": reward, "integrity": 1, "metric.answer_correct": reward,
            }))
        elif reward is not None:
            (trial / "verifier/reward.txt").write_text(str(reward))
        return subprocess.CompletedProcess(cmd, 0, "", "")


@pytest.fixture
def case(tmp_path, monkeypatch, job_settings):
    f = Fixture(tmp_path, deepcopy(job_settings))
    monkeypatch.setenv("DATABRICKS_RUNTIME_VERSION", "synthetic")
    monkeypatch.setattr(sys, "path", sys.path.copy())
    monkeypatch.setattr(pilot, "_CODE", f.code)
    monkeypatch.setattr(pilot, "WorkspaceClient", lambda **kw: f.workspace)
    mock = NS(SparkSession=NS(builder=NS(getOrCreate=lambda: f.spark)), functions=NS(col=Column))
    monkeypatch.setitem(sys.modules, "pyspark.sql", mock)
    monkeypatch.setattr(ka, "_check_ontology_access", f.access)
    monkeypatch.setattr(ka, "_default_runner", f.runner)
    monkeypatch.setattr(benchmark_gen, "_proof_case_pool", lambda ref, workers: ThreadPoolExecutor(workers))
    for module in (ka, pilot):
        monkeypatch.setattr(module, "Path", lambda p: f.volume if p == VOLUME else Path(p))
    return f


@pytest.mark.parametrize("harness,attempts,comparison", [
    ("cap_harbor_codex", 1, False), ("cap_harbor_regression", 2, True),
])
def test_real_bundle_to_verified_grader_only_append(case, harness, attempts, comparison, capsys):
    case.plan.update(job_key=harness, attempts=attempts)
    if comparison:
        del case.plan["baseline_only"]
        case.plan["arms"] = [{"name": "paired-a"}, {"name": "paired-b"}]
        case.plan["report_pair"] = {"reference": "paired-a", "candidate": "paired-b"}
    case.seal()
    if comparison:
        resolved = [case.configured.python_wheel_task.parameters[0], *case.argv]
        resolved[2] = "@kit/evals/harbor"
        case.task.python_wheel_task.parameters = resolved
        case.task.resolved_values = jobs.ResolvedValues(
            python_wheel_task=jobs.ResolvedPythonWheelTaskValues(parameters=resolved))
    ka.main(case.argv)
    row, = case.spark.records
    assert set(row) == set(study_receipts.STUDY_CALIBRATION_COLUMNS)
    assert row["known_answer_job_run_id"] == RUN and row["calibration_id"] == f"pilot-{RUN}"
    assert row["overall_trust_status"] == "warn" and row["recorded_by"] == EVAL
    assert all(row[key] is None for key in ("gate_cal_run_id", "aa_verdict", "known_bad_verdict", "known_good_verdict"))
    assert row["known_answer_reference_pass"] == 1 and row["known_answer_nop_pass"] == 0
    assert row["known_answer_fp_upper_bound"] == pytest.approx(1 - 0.025 ** (1 / 14))
    assert row["suite_digest"] == case.suite_digest
    assert all(row[k] == case.binding[k] for k in ("study_id", "study_lock_digest", "value_card_digest"))
    spec = {**case.row, **study_receipts._pilot_spec(case.row)}
    assert study_receipts.require_pilot_receipt(case.spark, NS(col=Column), TABLE, spec, EVAL) == RUN
    assert case.spark.reads >= 2 and len(case.results) == 21
    case.access.assert_not_called()
    assert json.loads(capsys.readouterr().out.splitlines()[-1])["calibration_precheck_v1"]["state"] == "eligible"


def refused_before_grading(case):
    with pytest.raises(RuntimeError, match="sealed pilot") as exc:
        ka.main(case.argv)
    assert exc.value.__context__ is None and PRIVATE not in str(exc.value)
    assert not case.results and not case.spark.records and not case.volume.exists()
    case.access.assert_not_called()


@pytest.mark.parametrize("value", [
    " ", "[]", "null", "{" + PRIVATE, '{"study_id":"a","study_id":"a"}',
    "x" * 1025,
])
def test_bad_pilot_input_never_falls_through_to_regular_grading(case, value):
    case.bind(study_pilot=value)
    refused_before_grading(case)


@pytest.mark.parametrize("change", [
    {"study_id": "../sample"}, {"study_id": "another"}, {"study_revision": True},
    {"study_revision": "4"}, {"study_revision": 4.0}, {"study_revision": 0}, {"study_revision": 3},
    {"study_lock_digest": "a" * 64}, {"study_suite_digest": "0" * 64}, {"value_card_digest": "f" * 64},
    {"value_card_digest": "A" * 64}, {"extra": True},
])
def test_exact_digest_and_revision_packet_only(case, change):
    case.binding.update(change)
    case.bind()
    refused_before_grading(case)


@pytest.mark.parametrize("params", [
    {"dry_run": "true"}, {"dry_run": "no"}, {"check_id": "other"}, {"suite_digest": "a" * 64},
    {"sandbox_check": "readers-v1"}, {"diagnose_lookup": "1" * 64}, {"ontology_access": "tools"},
    {"suite": "suites/smoke.yaml"}, {"suite": "envs/dev/suites/reused.yaml"}, {"suite": "envs/prod/suites/other.yaml"},
])
def test_no_overrides_or_mixed_operations(case, params):
    case.bind(**params)
    refused_before_grading(case)


@pytest.mark.parametrize("change", [
    lambda f: f.matrix.pop("measurement_mode"),
    lambda f: f.matrix.update(measurement_mode="full"),
    lambda f: f.matrix.pop("sealed_suite_digest"),
    lambda f: f.matrix.update(sealed_suite_digest="e" * 64),
    lambda f: f.matrix.update(suite_name="envs/prod/suites/renamed.yaml"),
    lambda f: f.matrix["rows"].pop(),
    lambda f: f.matrix["rows"][0].update(task_slug="c1"),
    lambda f: f.plan.update(attempts=3),
    lambda f: f.plan.update(attempts=True),
    lambda f: f.plan.update(job_key="other"),
    lambda f: f.plan.update(reader_pair="d" * 64),
    lambda f: f.plan.update(baseline_only=False, arms=[{"name": "modeled-data", "reader_pair": "c" * 64}]),
    lambda f: f.plan.update(arms=[{"name": "unexpected"}]),
    lambda f: f.plan.update(baseline_only=False, arms=[{"name": "aa-null"}]),
    lambda f: f.plan.update(baseline_only=False, arms=[{"name": "known-bad"}]),
    lambda f: f.plan.update(baseline_only=False, arms=[{"name": "other"}, {"name": "other"}]),
])
def test_valid_lock_never_converts_a_full_or_unsupported_study_to_pilot(case, change):
    change(case)
    case.seal()
    refused_before_grading(case)


@pytest.mark.parametrize("overrides", [
    {"planned_attempts": 2}, {"planned_attempts": True}, {"claims": []}, {"claims": [{"estimand": "population"}]},
])
def test_card_must_be_fixed_suite_and_match_the_sealed_attempt_count(case, overrides):
    case.seal(card_overrides=overrides)
    refused_before_grading(case)


@pytest.mark.parametrize("change", [
    lambda f: f.spark.revisions.clear(),
    lambda f: f.spark.revisions.append(f.row.copy()),
    lambda f: f.row.update(status="draft"),
    lambda f: f.row.update(status="archived"),
    lambda f: f.row.update(purpose_brief_json='{"execution":{"kind":"data","verification":"live_workspace"}}'),
    lambda f: f.row.update(value_card_json="{}"),
    lambda f: f.row.update(metrics_json='[{"name":"other"}]'),
    lambda f: f.row.update(environment_json="{}"),
    lambda f: f.row.update(arms_plan_json="{}"),
    lambda f: f.row.update(claims_matrix_json="{}"),
    lambda f: (f.code / "tasks/example/c0/instruction.md").write_text("changed"),
    lambda f: (f.code / "tasks/example/c0/task.toml").write_text('[task]\nname="example/other"\n'),
    lambda f: f.suite.write_text("tasks:\n  - path: tasks/example/c0\n"),
    lambda f: f.suite.with_suffix(".profile.yaml").write_text("canaries: ['example/c0']\n"),
])
def test_corrupted_or_ambiguous_study_or_changed_installation_is_refused(case, change):
    change(case)
    refused_before_grading(case)


@pytest.mark.parametrize("change", [
    lambda f: setattr(f.workspace.config, "auth_type", "oauth-m2m"),
    lambda f: setattr(f.workspace.current_user, "me", lambda: NS(user_name=TRIAL)),
    lambda f: setattr(f.run, "run_type", jobs.RunType.SUBMIT_RUN),
    lambda f: setattr(f.run, "job_run_id", 998),
    lambda f: setattr(f.run, "trigger", jobs.TriggerType.RETRY),
    lambda f: setattr(f.run, "attempt_number", 1),
    lambda f: setattr(f.run, "original_attempt_run_id", 123),
    lambda f: setattr(f.run, "repair_history", [jobs.RepairHistoryItem(type=jobs.RepairHistoryItemType.REPAIR)]),
    lambda f: setattr(f.run, "overriding_parameters", jobs.RunParameters(python_params=["other"])),
    lambda f: setattr(f.run.status, "state", jobs.RunLifecycleStateV2State.TERMINATING),
    lambda f: setattr(f.task, "attempt_number", 1),
    lambda f: setattr(f.task, "retry_on_timeout", True),
    lambda f: setattr(f.task, "resolved_values", jobs.ResolvedValues(
        python_wheel_task=jobs.ResolvedPythonWheelTaskValues(parameters=["--suite=other"]))),
    lambda f: setattr(f.task, "task_key", "other"),
    lambda f: setattr(f.task.status, "state", jobs.RunLifecycleStateV2State.TERMINATED),
    lambda f: setattr(f.task.python_wheel_task, "package_name", "other"),
    lambda f: f.run.tasks.append(f.task),
    lambda f: setattr(f.job.settings, "name", "other"),
    lambda f: setattr(f.job, "run_as_user_name", TRIAL),
    lambda f: setattr(f.job.settings, "run_as", jobs.JobRunAs(user_name="person@example.invalid")),
    lambda f: setattr(f.workspace.jobs, "list", lambda **kw: [NS(job_id=21), NS(job_id=22)]),
    lambda f: setattr(f.configured, "max_retries", 1),
    lambda f: setattr(f.configured.python_wheel_task, "entry_point", "different"),
    lambda f: f.configured.python_wheel_task.parameters.append("--check-id=other"),
    lambda f: f.configured.python_wheel_task.parameters.remove("--study-pilot={{job.parameters.study_pilot}}"),
    lambda f: f.run.job_parameters.append(f.run.job_parameters[0]),
    lambda f: setattr(next(p for p in f.run.job_parameters if p.name == "study_pilot"), "value", "{}"),
    lambda f: setattr(next(p for p in f.run.job_parameters if p.name == "suite"), "value", "envs/prod/suites/other.yaml"),
    lambda f: f.argv.extend(["--suite", SUITE]),
    lambda f: f.argv.extend(["--image-schema", "other.cap_images"]),
    lambda f: f.argv.extend(["--code-dir", "/unverified"]),
    lambda f: f.argv.extend(["--volume", "/Volumes/other/cap_evals/harbor_runs"]),
    lambda f: f.argv.extend(["--trial-client-id", EVAL]),
    lambda f: f.argv.extend(["--eval-application-id", TRIAL]),
    lambda f: f.argv.extend(["--environment", "dev"]),
])
def test_pilot_requires_the_live_original_deployed_job_and_exact_arguments(case, change):
    change(case)
    refused_before_grading(case)


@pytest.mark.parametrize("kind,reward", [
    ("reference", 0), ("reference", None), ("nop", 1), ("nop", None), ("weak", 1), ("weak", None),
])
def test_no_receipt_for_failed_incomplete_or_false_passing_controls(case, kind, reward):
    case.rewards[("c0", kind)] = reward
    with pytest.raises(RuntimeError, match="verified grader"):
        ka.main(case.argv)
    assert len(case.results) == 21 and not case.spark.records


def test_eligible_precheck_with_one_false_pass_still_cannot_certify_a_pilot(case):
    # Add enough genuine negative controls for the upper bound alone to pass.
    for slug in ("c7", "c8", "c9", "c10"):
        case.checksums[slug] = _task(case.code, slug)
        case.matrix["rows"].append({"task_slug": slug})
    case.suite.write_text("tasks:\n" + "".join(f"  - path: tasks/example/{s}\n" for s in case.checksums))
    case.suite_digest = case.matrix["sealed_suite_digest"] = digest("\n".join(sorted(case.checksums.values())))
    case.seal()
    case.rewards[("c0", "weak")] = 1
    with pytest.raises(RuntimeError, match="verified grader"):
        ka.main(case.argv)
    report = json.loads((case.volume / "_known_answer" / case.suite_digest / "report.json").read_text())
    assert report["fp"] == 1 and ka.calibration_precheck(report)["state"] == "eligible"
    assert not case.spark.records


def test_insufficient_controls_cannot_be_recorded_as_a_warning(case):
    # Six cases with exactly two scored negatives apiece give a bound above 25%.
    del case.checksums["c6"]
    case.matrix["rows"].pop()
    case.suite.write_text("tasks:\n" + "".join(f"  - path: tasks/example/{s}\n" for s in case.checksums))
    case.suite_digest = case.matrix["sealed_suite_digest"] = digest("\n".join(sorted(case.checksums.values())))
    case.seal()
    with pytest.raises(RuntimeError, match="verified grader"):
        ka.main(case.argv)
    assert len(case.results) == 18 and not case.spark.records


@pytest.mark.parametrize("change", ["reference", "nop", "weak", "duplicate", "swap", "interval", "ambiguous"])
def test_an_eligible_summary_cannot_replace_a_missing_or_substituted_control(case, monkeypatch, change):
    check = ka.run_known_answer_check

    def incomplete(**kwargs):
        report = check(**kwargs)
        results = report["results"]
        if change in ("reference", "nop", "weak"):
            results.remove(next(r for r in results if r["kind"] == change))
        elif change == "duplicate":
            results.append(results[-1])
        elif change == "swap":
            results[0]["run_id"], results[3]["run_id"] = results[3]["run_id"], results[0]["run_id"]
        elif change == "ambiguous":
            trial = case.volume / "_known_answer/_runs" / report["check_id"] / results[0]["run_id"] / "batch/second"
            trial.mkdir()
            (trial / "result.json").write_text("{}")
        report.update(ka.summarize_known_answer(results, report["excluded"], suite_digest=case.suite_digest))
        if change == "interval":
            report["fp_ci"] = [0, 0]
        assert ka.calibration_precheck(report)["state"] == "eligible"
        Path(report["report_path"]).write_text(compact({k: v for k, v in report.items() if k != "report_path"}))
        return report

    monkeypatch.setattr(ka, "run_known_answer_check", incomplete)
    with pytest.raises(RuntimeError, match="verified grader"):
        ka.main(case.argv)
    assert not case.spark.records


@pytest.mark.parametrize("change", ["reward", "reference_checksum", "report", "study", "run", "runner", "task", "duplicate"])
def test_only_current_verified_inputs_survive_the_final_append_check(case, monkeypatch, change):
    check = ka.run_known_answer_check

    def drift(**kwargs):
        report = check(**kwargs)
        root = case.volume / "_known_answer"
        trial = root / "_runs" / report["check_id"] / report["results"][0]["run_id"] / "batch/trial"
        if change == "reward":
            (trial / "verifier/reward.txt").write_text("0")
        if change == "reference_checksum":
            (trial / "result.json").write_text(compact({"task_checksum": case.checksums["c1"]}))
        if change == "report":
            Path(report["report_path"]).write_text("{}")
        if change == "study":
            case.row["revision_num"] += 1
        if change == "run":
            case.run.status.state = jobs.RunLifecycleStateV2State.TERMINATING
        if change == "runner":
            case.job.run_as_user_name = TRIAL
        if change == "task":
            (case.code / "tasks/example/c0/tests/test.sh").write_text("changed")
        if change == "duplicate":
            case.spark.records.append({"calibration_id": f"pilot-{RUN}"})
        return report

    monkeypatch.setattr(ka, "run_known_answer_check", drift)
    with pytest.raises(RuntimeError, match="verified grader"):
        ka.main(case.argv)
    assert len(case.spark.records) == int(change == "duplicate")


@pytest.mark.parametrize("domain", [None, "Synthetic Domain"])
def test_a_sealed_ontology_pilot_requires_its_own_access_check(case, domain):
    del case.plan["baseline_only"]
    case.plan.update(shipped_components="none", arms=[{"name": "tools", "mcp_servers": arms.ONTOLOGY_SERVER,
                                                        "mcp_tools": arms.ONTOLOGY_TOOLS}])
    if domain:
        case.plan["ontology_domain"] = domain
    case.seal()
    refused_before_grading(case)
    case.bind(ontology_access=digest(domain.lower()) if domain else "tools")
    case.access.side_effect = RuntimeError("Access unavailable")
    with pytest.raises(RuntimeError, match="Access unavailable"):
        ka.main(case.argv)
    assert not case.results and not case.spark.records
    case.access.side_effect = None
    ka.main(case.argv)
    assert case.access.call_count == 2 and len(case.spark.records) == 1


def test_explicit_services_are_verified_once_as_the_trial_identity_before_any_control(case, monkeypatch, capsys):
    import harbor_job
    from cap_harbor import study_environment as environment

    del case.plan["baseline_only"]
    case.plan.update(shipped_components="none", arms=[
        {"name": "first", "mcp_servers": "demo.tools.lookup,demo.tools.cost"},
        {"name": "second", "mcp_servers": "demo.tools.lookup"}])
    case.seal()
    trial = NS(config=NS(host="https://example.invalid",client_id=TRIAL))
    case.workspace.get_workspace_id = lambda: 22
    from test_reader_access import Files
    case.workspace.files = Files()

    def client(w, args, *, environment_check):
        assert w == case.workspace and args.trial_client_id == TRIAL and environment_check
        return trial, "synthetic"

    checked = []
    def run(selected, dependencies, before, journal):
        assert selected is trial and not case.results
        assert dependencies.services == ("demo.tools.lookup","demo.tools.cost")
        before()
        checked.append(True)
        raise RuntimeError(PRIVATE)

    monkeypatch.setattr(harbor_job, "verified_trial_client", client)
    monkeypatch.setattr(environment, "_check", run)
    with pytest.raises(RuntimeError, match="environment check stopped") as caught:
        ka.main(case.argv)
    assert checked == [True] and not case.results and not case.spark.records
    assert caught.value.__context__ is None and PRIVATE not in str(caught.value)
    assert capsys.readouterr() == (f"CAP_STUDY_ENVIRONMENT_V1 {RUN} mcp\n","")
    monkeypatch.setattr(environment, "_check", lambda *_: "verified")
    ka.main(case.argv)
    assert case.results and len(case.spark.records) == 1


def test_untrusted_service_or_runtime_is_never_forwarded(case):
    from cap_harbor import study_environment

    image = "kit.cap_images.orders@sha256:" + "a" * 64
    sdk = {"name":"sdk","runtime_image":image,"sdk_package":"orders==1.2.0"}
    for arm in (dict(sdk,runtime_image=image.replace("kit.", "other.")), dict(sdk,sdk_package="other"),
                dict(sdk,mcp_servers="a.b.c"), {"mcp_servers":"a.b.c/other"}, {"mcp_servers":"a.b.c","mcp_tools":"any"}):
        with pytest.raises(ValueError):
            study_environment.requirements({"shipped_components":"none","arms":[arm]},"kit.cap_images")
    deps = study_environment.requirements({"shipped_components":"none","arms":[sdk]}, "kit.cap_images")
    assert deps.image == image and deps.package == "orders==1.2.0" and not deps.services
    assert study_environment.requirements({"arms":[{"mcp_servers":"demo.tools.lookup, "}]}, "kit.cap_images").services == (
        "demo.tools.lookup",)


def test_empty_default_is_a_regular_check_and_does_not_contact_the_pilot_services(case, monkeypatch):
    monkeypatch.setattr(pilot, "prepare", lambda *_: pytest.fail("pilot preflight"))
    monkeypatch.setattr(pilot, "record", lambda *_: pytest.fail("pilot write"))
    case.bind(study_pilot="", check_id="legacy", suite_digest="b" * 64)
    ka.main(case.argv)
    assert not case.spark.records and case.spark.reads == 0
    assert (case.volume / "_known_answer" / ("b" * 64) / "report.json").exists()


@pytest.mark.parametrize("value", [None, "", "unexpected"])
def test_maintenance_accepts_only_the_empty_new_default_without_changing_auth(case, monkeypatch, value):
    case.bind(study_pilot=value or "", suite="", sandbox_check="cleanup-v1")
    if value is None:
        case.run.job_parameters = [p for p in case.run.job_parameters if p.name != "study_pilot"]
    monkeypatch.setattr(ontology_access, "Config", NS)
    monkeypatch.setattr(ontology_access, "WorkspaceClient", lambda **kw: case.workspace)
    case.workspace.jobs.get_run = lambda run_id: case.run

    def authorize():
        return ontology_access.job_workspace(
            str(RUN), "cap-known-answer",
            parameters=dict(suite="", check_id="", suite_digest="", dry_run="false", ontology_access="",
                            diagnose_lookup="", sandbox_check="cleanup-v1"),
            trial_secret="kit.cap_secrets.synthetic", trial_client_id=TRIAL,
        )

    if value:
        with pytest.raises(RuntimeError, match="Unverified Sandbox maintenance"):
            authorize()
    else:
        assert authorize() is case.workspace
    assert not case.results and not case.spark.records
