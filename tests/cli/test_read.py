"""Synthetic study, owner journal, caller-scoped receipts and canonical export."""

import json
import sys
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace

import pytest

SRC = Path(__file__).resolve().parents[2] / "clients" / "harnessops" / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from harnessops import cli, read  # noqa: E402
from harnessops.errors import CliError  # noqa: E402
from harnessops.design import (  # noqa: E402
    CONTROLLED_QUERY_NOTICE, LEGACY_METASTORE_BLOCK, METASTORE_BLOCK, RESTRICTED_SANDBOX_NOTICE,
)
from harnessops.transport import HttpError  # noqa: E402

LIST = "/api/cc/studies"
STUDY = LIST + "/pilot"
EXPERIENCE = STUDY + "/experience"
HISTORY = STUDY + "/launch-history"
RESULTS = STUDY + "/results"
EXPORT = {
    "version": 1,
    "revision": 3,
    "metrics": [{"name": "correct", "unit": None, "direction": "higher"}],
    "runs": [
        {
            "runId": "job-51",
            "originalReference": True,
            "costUsd": None,
            "verdict": "no_baseline",
            "evidence": {"passRate": 0.5, "observedTasks": 2, "delta": None},
            "referenceMetrics": [
                {"name": "correct", "mean": 0.5, "observed": 2, "eligible": 4}
            ],
        }
    ],
}


class Studies:
    user = "owner@example.com"

    def __init__(self):
        self.calls = []
        self.row = {
            "study_id": "pilot",
            "revision_num": 3,
            "current_step": 8,
            "owner_user": self.user,
            "status": "study_locked",
            "study_lock_digest": "a" * 64,
            "value_card_digest": "b" * 64,
            "assistant_session_id": "private",
            "subject": {"description": "private"},
        }
        self.launches = []
        self.result = {
            "version": 1,
            "studyId": "pilot",
            "revision": 3,
            "state": "pending",
            "summary": "Waiting for published evidence.",
            "results": None,
        }
        self.routes = {
            LIST: {"studies": [self.row], "canEdit": True},
            STUDY: {"study": self.row, "canEdit": True, "calibrations": []},
            EXPERIENCE: {"study": self.row, "operations": [], "pendingRuns": []},
            HISTORY: {
                "studyId": "pilot",
                "revision": 3,
                "studyLockDigest": "a" * 64,
                "valueCardDigest": "b" * 64,
                "launches": self.launches,
            },
            RESULTS: self.result,
        }

    def get(self, path, params=None):
        self.calls.append(path)
        value = self.routes[path]
        if isinstance(value, Exception):
            raise value
        return deepcopy(value)

    def publish(self):
        self.result.update(
            state="ready", summary="Original reference published.", results=EXPORT
        )


@pytest.fixture
def studies(monkeypatch):
    service = Studies()
    monkeypatch.setattr(cli, "Client", lambda **kwargs: service)
    return service


def run(command, capsys):
    assert cli.main(["--profile", "team", "eval", *command.split()]) == 0
    return capsys.readouterr()


def test_list_is_stable_and_omits_private_fields(studies, capsys):
    studies.routes[LIST]["studies"].append(
        {**studies.row, "study_id": "a-2", "status": "draft"}
    )
    output = run("list --format json", capsys)
    assert not output.err and "private" not in output.out and "owner" not in output.out
    assert [row["studyId"] for row in json.loads(output.out)["studies"]] == [
        "a-2",
        "pilot",
    ]
    assert studies.calls == [LIST]
    assert "revision 3" in run("list", capsys).out


@pytest.mark.parametrize(
    "extra",
    [{}, {"readerComparison": "Matched observations.", "extension": {"x": [None, 3]}}],
)
def test_results_json_preserves_exact_inner_export_once_and_on_reconnect(
    studies, extra, capsys
):
    studies.publish()
    studies.result["results"] = {**EXPORT, **extra}
    for _ in range(2):
        output = run("results pilot --format json", capsys)
        assert not output.err
        assert json.loads(output.out) == studies.result["results"]
    assert studies.calls == [RESULTS, RESULTS]
    text = run("results pilot", capsys).out
    assert (
        "Original reference published." in text
        and "--format json" in text
        and "$0" not in text
    )
    assert "correct · 0.5 · 2/4 observed" in text and "cost unknown" in text


def business_report():
    return {
        "measure": "Duplicate-free order exports",
        "unit": "monthly order export",
        "primaryCases": 4,
        "otherCases": 2,
        "targetPercent": None,
        "current": {
            "accepted": 5, "attempts": 8, "rate": 0.625,
            "meetsTarget": None, "modelCostPerAcceptanceUsd": None,
        },
        "candidate": None,
        "deltaPoints": None,
        "higher": None,
        "lower": None,
        "tied": None,
    }


def test_first_business_result_uses_only_published_acceptance(studies, capsys):
    studies.publish()
    studies.result["results"] = {**EXPORT, "businessOutcome": business_report()}
    text = run("results pilot", capsys).out
    for label in ("Duplicate-free order exports", "monthly order export", "Primary cases · 4",
                  "Other cases excluded · 2", "Current · 62.5% · 5/8 attempts accepted",
                  "Recorded model cost per acceptance · unknown", "all required checks"):
        assert label in text
    assert "target" not in text and "Candidate" not in text and "percentage points" not in text
    assert text.index("Duplicate-free") < text.index("Original reference published.")
    assert "USD 0" not in text and "Original measurement" in text
    assert studies.calls == [RESULTS]
    assert json.loads(run("results pilot --format json", capsys).out) == studies.result["results"]


def test_zero_is_a_measurement_and_never_a_default_target_or_cost(studies, capsys):
    studies.publish()
    report = business_report()
    report["current"].update(accepted=0, rate=0, meetsTarget=None)
    report["targetPercent"] = 0
    studies.result["results"] = {**EXPORT, "businessOutcome": report}
    text = run("results pilot", capsys).out
    assert "0.0% · 0/8 attempts accepted" in text and "Acceptance target · 0%" in text
    assert "target status unavailable" in text and "cost per acceptance · unknown" in text


def test_published_business_comparison_and_target_are_descriptive(studies, capsys):
    studies.publish()
    report = business_report()
    report["current"].update(meetsTarget=False, modelCostPerAcceptanceUsd=0.125)
    report.update(
        targetPercent=75, otherCases=0,
        candidate={**report["current"], "accepted": 6, "rate": 0.75, "meetsTarget": True},
        deltaPoints=12.5, higher=2, lower=1, tied=1,
    )
    studies.result["results"] = {**EXPORT, "businessOutcome": report}
    text = run("results pilot", capsys).out
    for label in ("Acceptance target · 75%", "No automatic promotion", "below target",
                  "Candidate · 75.0% · 6/8 attempts accepted · target met",
                  "Recorded model cost per acceptance · USD 0.125", "+12.5 percentage points",
                  "2 higher · 1 lower · 1 tied"):
        assert label in text
    assert json.loads(run("results pilot --format json", capsys).out)["businessOutcome"] == report


@pytest.mark.parametrize("field,value", [
    ("measure", "private-marker\n/save"), ("unit", "password=private-marker"),
    ("decision", "private-marker"), ("primaryCases", True), ("targetPercent", 101),
    ("current.rate", 1.2), ("current.accepted", 9), ("current.modelCostPerAcceptanceUsd", -1),
    ("current.answers", ["private-marker"]), ("deltaPoints", 150),
])
def test_invalid_business_report_is_never_exported(studies, capsys, field, value):
    studies.publish()
    report = business_report()
    if field.startswith("current."):
        report["current"][field.split(".")[1]] = value
    else:
        report[field] = value
    studies.result["results"] = {**EXPORT, "businessOutcome": report}
    for fmt in ("text", "json"):
        assert cli.main(["--profile", "team", "eval", "results", "pilot", "--format", fmt]) == 1
        out, err = capsys.readouterr()
        assert not out and "private-marker" not in err


@pytest.mark.parametrize("state", ["pending", "withheld", "unavailable"])
def test_never_exports_scores_on_a_hold_even_if_response_also_contains_results(
    studies, state, capsys
):
    studies.result.update(
        state=state, summary="Check the study.",
        results={**EXPORT, "businessOutcome": business_report()}, extra="private"
    )
    data = json.loads(run("results pilot --format json", capsys).out)
    assert data == {
        "studyId": "pilot",
        "revision": 3,
        "version": 1,
        "state": state,
        "summary": "Check the study.",
        "results": None,
    }
    text = run("results pilot", capsys).out
    assert state in text and "private" not in text and "0.5" not in text
    assert "Duplicate-free" not in text and "62.5%" not in text


@pytest.mark.parametrize(
    "changes",
    [
        {"version": True},
        {"version": 2},
        {"studyId": "other"},
        {"revision": True},
        {"state": "failed"},
        {"summary": None},
        {"results": None},
        {"results": []},
        {"results": {"revision": 2}},
        {"results": {"version": 2}},
    ],
)
def test_invalid_result_identity_or_shape_refused(studies, changes, capsys):
    studies.publish()
    studies.result.update(changes)
    assert (
        cli.main(["--profile", "team", "eval", "results", "pilot", "--format", "json"])
        == 1
    )
    assert not capsys.readouterr().out


def test_locked_view_reader_sees_results_without_private_activity(studies, capsys):
    studies.routes[STUDY]["canEdit"] = False
    studies.publish()
    snapshot = json.loads(run("status pilot --format json", capsys).out)
    assert studies.calls == [STUDY, RESULTS]
    assert (
        snapshot["operations"]
        is snapshot["launches"]
        is snapshot["pendingRuns"]
        is None
    )
    assert snapshot["results"]["state"] == "ready"
    assert "private" not in str(snapshot) and "owner" not in str(snapshot)


def test_other_approver_skips_journal_and_checks_own_history(studies, capsys):
    studies.user = "other@example.com"
    run("status pilot", capsys)
    assert studies.calls == [STUDY, HISTORY, RESULTS]


def test_owner_mismatch_in_a_journal_response_cannot_reveal_activity(studies):
    studies.routes[EXPERIENCE]["study"] = {
        **studies.row,
        "owner_user": "other@example.com",
    }
    with pytest.raises(CliError, match="changed"):
        read.status(SimpleNamespace(study_id="pilot"), studies)


@pytest.mark.parametrize(
    "setups", [[None], [{"name": "current"}] * 2, [{"name": "candidate"}]]
)
def test_malformed_measurement_cannot_generate_counts(studies, setups):
    studies.launches.append(
        {
            "kind": "measurement",
            "status": "running",
            "runId": "51",
            "measurement": {"phase": "running", "attempts": 4, "setups": setups},
        }
    )
    with pytest.raises(CliError):
        read.status(SimpleNamespace(study_id="pilot"), studies)


@pytest.mark.parametrize("code", [403, 503])
def test_lost_activity_access_is_explicit_not_an_empty_history(studies, capsys, code):
    studies.routes[EXPERIENCE] = studies.routes[HISTORY] = HttpError(code)
    output = run("status pilot", capsys)
    assert (
        "Owner activity unavailable" in output.out
        and "Launch history unavailable" in output.out
    )
    snapshot = json.loads(run("status pilot --format json", capsys).out)
    assert snapshot["operations"] is snapshot["launches"] is None


@pytest.mark.parametrize(
    "path,change",
    [
        (STUDY, {"study": {"study_id": "other", "revision_num": 3, "status": "draft"}}),
        (
            EXPERIENCE,
            {"study": {"study_id": "pilot", "revision_num": 4, "status": "draft"}},
        ),
        (HISTORY, {"revision": 2}),
        (HISTORY, {"studyId": "other"}),
        (HISTORY, {"studyLockDigest": "b" * 64}),
        (HISTORY, {"valueCardDigest": "a" * 64}),
        (RESULTS, {"revision": 2}),
    ],
)
def test_snapshot_never_merges_different_revisions(studies, path, change):
    studies.routes[path].update(change)
    with pytest.raises(CliError, match="changed"):
        read.status(SimpleNamespace(study_id="pilot"), studies)


def test_paused_preparation_is_an_explicit_stop_with_only_recorded_counts(
    studies, capsys
):
    studies.row["status"] = "card_locked"
    operation = {
        "studyId": "pilot",
        "revision": 3,
        "command": "prepare",
        "operationId": "c" * 64,
        "status": "paused",
        "tasks": [{"taskSlug": "a", "stagingId": "private"}],
        "remainingTaskSlugs": ["b", "c"],
    }
    studies.routes[EXPERIENCE]["operations"].append(operation)
    text = run("watch pilot", capsys).out
    assert studies.calls == [STUDY, EXPERIENCE]
    assert "paused" in text and "2 cases remaining" in text and "private" not in text
    operation.update(command="prove", status="submitted", tasks=[{"run": 56}])
    del operation["remainingTaskSlugs"]
    studies.routes[EXPERIENCE]["pendingRuns"] = [56]
    text = run("status pilot", capsys).out
    assert "Proof run references · 56" in text and "passed" not in text


def test_watch_requires_fresh_proof_for_a_corrected_copy_instead_of_following_historical_jobs(studies, capsys):
    studies.row.update(status="card_locked", claims_matrix={"rows": [{"task_slug": "q1", "protected_answer": True}]})
    src = {"taskSlug": "q1", "taskChecksum": "e" * 64, "stagingId": "stg-" + "4" * 24}
    proof = {**src, "run": 56, "proofId": "proof-" + "a" * 20 + "-" + "1" * 32}
    saved = {"studyId": "pilot", "revision": 3, "command": "prepare", "operationId": "c" * 64,
             "status": "ready", "tasks": [src], "version": 2}
    sent = {**saved, "command": "prove", "operationId": "d" * 64, "status": "submitted", "tasks": [proof]}
    current = studies.routes[EXPERIENCE]
    current.update(operations=[sent, saved], pendingRuns=[56],
                   questionUpdates=[{"proof": proof, "proposedChecksum": "f" * 64}])
    assert "eval prepare pilot" in run("status pilot", capsys).out
    copy = {**src, "taskChecksum": "f" * 64, "stagingId": "stg-" + "5" * 24}
    del current["questionUpdates"]
    current["operations"].insert(0, {**saved, "operationId": "a" * 64, "tasks": [copy], "corrects": proof})
    text = run("watch pilot", capsys).out
    assert "eval prove pilot" in text and "eval watch" not in text
    assert studies.calls == [STUDY, EXPERIENCE] * 2


def test_status_does_not_suggest_paid_calibration_with_different_cases(studies, capsys):
    studies.row["claims_matrix"] = {"sealed_suite_digest": "3" * 64}
    grader = {
        "state": "eligible",
        "tested": 30,
        "falsePasses": 0,
        "suiteDigest": "4" * 64,
    }
    studies.launches.append(
        {"kind": "known_answer", "status": "succeeded", "runId": "41", "grader": grader}
    )
    text = run("status pilot", capsys).out
    assert "does not match the sealed cases" in text and "eval calibrate" not in text
    grader["suiteDigest"] = "3" * 64
    assert "eval calibrate" in run("status pilot", capsys).out


@pytest.fixture
def protected(studies):
    pair = "d" * 64
    plan = {"arms": [{"name": "modeled-data", "reader_pair": pair}]}
    studies.row.update(
        purpose_brief={"execution": {"kind": "data"}}, arms_plan=plan,
        claims_matrix={"measurement_mode": "pilot", "sealed_suite_digest": "3" * 64,
                       "rows": [{"task_slug": "q", "protected_answer": {"question_id": "private"}}]},
    )
    studies.launches.append({
        "kind": "known_answer", "status": "succeeded", "runId": "41",
        "grader": {"state": "eligible", "tested": 14, "falsePasses": 0, "suiteDigest": "3" * 64},
    })
    access = {
        "studyId": "pilot", "revision": 3, "state": "approved", "protectedGrading": True, "pair": pair,
        "plan": plan, "readers": [{"label": "private"}], "preflight": {"state": "released", "seconds": 24, "run": "41"},
    }
    studies.routes[STUDY + "/reader-access"] = access
    return access


@pytest.mark.parametrize("version", ["fresh", "reused", "locked", "pinned"])
def test_metastore_diagnosis_applies_before_and_after_sealing(studies, capsys, version):
    row = studies.row
    if version != "pinned":
        row["purpose_brief"] = {"execution": {"kind": "data", "verification": "live_workspace"}}
    if version in ("fresh", "reused"):
        row.update(status="draft", study_lock_digest=None, revision_num=1)
        if version == "reused":
            row.update(arms_plan=None, claims_matrix={"rows": [{"protected_answer": {"question_id": "q"}}]})
    else:
        row["arms_plan"] = {"arms": [{"reader_pair": "1"*64}]}
    path = STUDY + "/reader-access"
    studies.routes[path] = {"studyId": "pilot", "revision": row["revision_num"], "state": "blocked",
                            "issue": "metastore", "detail": "private-error"}
    snapshot = json.loads(run("status pilot --format json", capsys).out)
    assert studies.calls.count(path) == 1
    assert snapshot["readers"]["state"] == "blocked" and snapshot["readers"]["issue"] == "metastore"
    message = LEGACY_METASTORE_BLOCK if version == "reused" else METASTORE_BLOCK
    assert snapshot["nextAction"] == message and "private-error" not in json.dumps(snapshot)
    assert snapshot["waitingFor"] is None
    text = run("status pilot", capsys).out
    assert text.count(message) == 1
    assert "eval known-answer" not in text and "eval run" not in text
    assert ("eval reuse" in text) == (version == "reused")


def test_metastore_finding_preserves_published_readout(studies, protected, capsys):
    studies.publish()
    studies.routes[STUDY + "/reader-access"] = {
        "studyId": "pilot", "revision": 3, "state": "blocked", "issue": "metastore",
    }
    text = run("status pilot", capsys).out
    assert "eval results pilot" in text and "Original reference published" in text and LEGACY_METASTORE_BLOCK in text


def test_metastore_preflight_no_retry_and_no_stale_diagnosis(studies, protected, capsys):
    from harnessops.studio import _Interview

    studies.launches[0]["status"] = "failed"
    protected["preflight"].update(state="blocked", issue="metastore")
    _Interview(SimpleNamespace(), studies, [], study=studies.row).reader_status(prepare=True)
    text = capsys.readouterr().err
    assert text.count(LEGACY_METASTORE_BLOCK) == 1 and "eval known-answer" not in text
    assert studies.calls.count(STUDY + "/reader-access") == 1
    studies.launches[0].update(status="running", runId="42")
    text = run("status pilot", capsys).out
    assert "metastore" not in text and "42" in text


@pytest.mark.parametrize("state,waiting", [("running", "activity"), ("cleaning", "cleanup"), ("attention", None)])
def test_current_progress_and_cleanup_outrank_old_metastore_evidence(protected, capsys, state, waiting):
    protected["state"] = state
    if state == "attention":
        protected["issue"] = "cleanup"
    protected["preflight"].update(state="blocked", issue="metastore")
    result = json.loads(run("status pilot --format json", capsys).out)
    assert result["readers"]["state"] == state and result["waitingFor"] == waiting
    assert "metastore" not in json.dumps(result)
    assert "eval run" not in result["nextAction"] and "eval known-answer" not in result["nextAction"]


def test_status_and_studio_show_only_safe_diagnosis_and_exact_retry(studies, protected, capsys):
    from harnessops.studio import _Interview

    assert "eval run pilot --preview" in run("status pilot", capsys).out
    studies.launches[0]["status"] = "failed"
    protected["preflight"].update(state="blocked", issue="membership", side="modeled-data")
    session = _Interview(SimpleNamespace(), studies, [], study=studies.row)
    session.reader_status(prepare=True)
    text = capsys.readouterr().err
    assert "Modeled data" in text and "SQL engine" in text and "eval known-answer pilot" in text
    assert "eval run" not in text and "private" not in text and protected["pair"] not in text
    protected["preflight"]["run"] = "42"
    assert "eval known-answer" not in run("status pilot", capsys).out
    protected["preflight"]["issue"] = "private-error"
    text = run("status pilot --format json", capsys).out
    assert "private" not in text and "eval run" not in text and "eval known-answer" not in text


@pytest.fixture
def synthetic(studies, protected):
    studies.row["study_locked_by"] = studies.user
    studies.row["purpose_brief"]["execution"].update(verification="live_workspace", harness="claude-code")
    protected.update(allowSyntheticNames=True, readers=[{"mode": "existing", "label": "private"}] * 2)
    protected["preflight"]["visibility"] = "names_only"
    return protected


@pytest.fixture
def restricted(synthetic):
    synthetic.pop("allowSyntheticNames")
    synthetic["readers"] = [{"mode": "existing", "label": label} for label in ("private-current", "private-modeled")]
    synthetic.update(restrictedSandbox=True, broadMetastoreOwner=True, minutes=30, expiresAt=int(read.time.time()) + 7200)
    synthetic["preflight"]["visibility"] = "hidden"
    return synthetic


@pytest.mark.parametrize("measurement", [True, False])
@pytest.mark.parametrize("controlled", [True, False])
def test_only_verified_hidden_visibility_for_restricted_sandboxes(
    studies, restricted, measurement, controlled, codex_reader_plan, capsys,
):
    if controlled:
        studies.row["purpose_brief"]["execution"]["harness"] = "codex"
        restricted["plan"] = studies.row["arms_plan"] = codex_reader_plan(restricted["pair"])
        restricted["controlledQuery"] = True
    if measurement:
        studies.launches.append({"kind": "measurement", "runId": "51", "status": "succeeded"})
        studies.publish()
        studies.result["results"] = {**EXPORT, "runs": [*EXPORT["runs"], {"runId": "job-51-modeled-data"}]}
        studies.routes[STUDY + "/reader-access"] = {
            "studyId": "pilot", "revision": 3, "state": "released", "restrictedSandbox": True,
            "visibility": "hidden", "seconds": 23,
            **({"controlledQuery": True} if controlled else {}),
        }
    snapshot = json.loads(run("status pilot --format json", capsys).out)
    current = snapshot["readers"]
    assert current["restrictedSandbox"] is True and current.get("preflight", current)["visibility"] == "hidden"
    assert ("eval results" if measurement else "eval run") in snapshot["nextAction"]
    text = run("status pilot", capsys).out
    assert "stayed hidden" in text and "do not measure answer quality" in text
    assert ("controlledQuery" in current) == controlled
    assert (CONTROLLED_QUERY_NOTICE in text) == controlled
    assert (RESTRICTED_SANDBOX_NOTICE in text) != controlled
    assert "private" not in text.replace(RESTRICTED_SANDBOX_NOTICE, "")
    assert all(r["label"] not in json.dumps(snapshot) for r in restricted["readers"])
    record = studies.routes[STUDY + "/reader-access"]
    record.get("preflight", record)["visibility"] = "names_only"
    text = run("status pilot", capsys).out
    assert "eval run" not in text and "stayed hidden" not in text
    assert not measurement or "eval results" in text


@pytest.mark.parametrize("issue", ["definition", "sql_definition", "sql_columns", "mcp_definition"])
def test_codex_definition_recovery_requires_a_matched_clean_v4_failure(studies, restricted, codex_reader_plan, capsys, issue):
    studies.row["purpose_brief"]["execution"]["harness"] = "codex"
    restricted["plan"] = studies.row["arms_plan"] = codex_reader_plan(restricted["pair"])
    studies.launches[0]["status"] = "failed"
    check = restricted["preflight"]
    del check["visibility"]
    check.update(state="blocked", issue=issue)
    for command in ("status pilot", "access pilot"):
        text = run(command, capsys).out
        assert "eval reuse pilot --as NEW_ID" in text and "eval access NEW_ID --prepare-readers --controlled-query" in text
        assert CONTROLLED_QUERY_NOTICE in text and "eval run" not in text and "eval known-answer" not in text
        assert "private-current" not in text and restricted["pair"] not in text
    check.update(state="attention", issue="cleanup")
    assert "eval reuse" not in run("status pilot", capsys).out
    check.update(state="blocked", issue=issue, run="42")
    assert CONTROLLED_QUERY_NOTICE not in run("status pilot", capsys).out
    check.update(run="41")
    restricted["controlledQuery"] = True
    assert "eval reuse" not in run("status pilot", capsys).out
    check.update(issue="sandbox_scope")
    text = run("status pilot", capsys).out
    assert "trusted runner" in text and "restricted SQL" not in text and "eval run" not in text


def test_controlled_status_requires_the_pinned_plan_even_after_retirement(studies, restricted, codex_reader_plan, capsys):
    studies.row["purpose_brief"]["execution"]["harness"] = "codex"
    studies.row["arms_plan"] = codex_reader_plan(restricted["pair"])
    studies.routes[STUDY + "/reader-access"] = {
        "studyId": "pilot", "revision": 3, "state": "released", "restrictedSandbox": True,
        "controlledQuery": True, "visibility": "hidden",
    }
    studies.row["arms_plan"]["reasoning_effort"] = "medium"
    text = run("status pilot", capsys).out
    assert "stayed hidden" not in text and "eval run" not in text and CONTROLLED_QUERY_NOTICE not in text


@pytest.mark.parametrize("issue,diagnosis", [
    ("sandbox_scope", "could not verify the restricted Sandbox scope"), ("definition", "beyond a known name"),
    ("sql_definition", "SQL DESCRIBE"), ("sql_columns", "SQL information schema"), ("mcp_definition", "MCP check"),
])
def test_restricted_diagnostics_only_offer_a_matching_clean_retry(studies, restricted, capsys, issue, diagnosis):
    studies.launches[0]["status"] = "failed"
    check = restricted["preflight"]
    check.pop("visibility")
    check.update(state="blocked", issue=issue, side="modeled-data")
    text = run("status pilot", capsys).out
    assert "Modeled data" in text and "eval known-answer pilot" in text and "eval run" not in text
    assert diagnosis in text
    check.update(state="attention", issue="cleanup")
    text = run("status pilot", capsys).out
    assert "Cleanup is unverified" in text and "eval known-answer" not in text and "eval reuse" not in text
    check.update(state="blocked", issue=issue, run="42")
    text = run("status pilot", capsys).out
    assert "eval known-answer" not in text and "Modeled data" not in text


@pytest.mark.parametrize("broad", [True, False])
def test_missing_protected_registration_is_not_a_pass(studies, restricted, capsys, broad):
    studies.row.update(status="draft", arms_plan=None, study_lock_digest=None)
    studies.row["claims_matrix"].pop("measurement_mode")
    studies.routes[STUDY + "/reader-access"] = {
        "studyId": "pilot", "revision": 3, "state": "missing", "protectedGrading": True, "modelPolicy": "not_enabled",
        **({"broadMetastoreOwner": True} if broad else {}),
    }
    result = json.loads(run("status pilot --format json", capsys).out)
    assert result["readers"]["state"] == "missing" and "restrictedSandbox" not in result["readers"]
    text = run("status pilot", capsys).out
    assert "eval access pilot --prepare-readers" in text and "eval run" not in text and "verified that" not in text
    assert "model opt-in" in text and RESTRICTED_SANDBOX_NOTICE in text


def test_broad_owner_does_not_replace_the_server_model_diagnosis(studies, restricted, capsys):
    studies.launches.clear()
    studies.routes[STUDY + "/reader-access"] = {
        "studyId": "pilot", "revision": 3, "state": "unavailable", "broadMetastoreOwner": True, "issue": "model",
    }
    text = run("status pilot", capsys).out
    assert "model opt-in" in text and "eval reuse" not in text and "eval known-answer" not in text
    assert "setup --study pilot" in text and "metastore" not in text


def test_expired_reader_access_cannot_suggest_retry_or_hide_cleanup(studies, restricted, capsys):
    restricted["state"] = "expired"
    studies.launches[0]["status"] = "failed"
    check = restricted["preflight"]
    check.update(state="blocked", issue="sandbox_scope")
    text = run("status pilot", capsys).out
    assert "eval reuse pilot --as NEW_ID" in text and "eval access NEW_ID --prepare-readers" in text
    assert "eval known-answer" not in text and "eval run" not in text
    check.update(state="attention", issue="cleanup")
    text = run("status pilot", capsys).out
    assert "Cleanup is unverified" in text and "eval reuse" not in text


@pytest.mark.parametrize("stage", ["preflight", "measurement"])
@pytest.mark.parametrize("visibility,description", [
    ("hidden", "restricted names stayed hidden"), ("names_only", "equivalent visibility of known names only"),
])
def test_synthetic_status_only_shows_verified_visibility(studies, synthetic, capsys, stage, visibility, description):
    from harnessops.studio import _Interview

    if stage == "measurement":
        studies.launches.append({"kind": "measurement", "runId": "51", "status": "succeeded"})
        studies.publish()
        studies.routes[STUDY + "/reader-access"] = {
            "studyId": "pilot", "revision": 3, "state": "released", "allowSyntheticNames": True,
            "visibility": visibility, "seconds": 23,
        }
    else:
        synthetic["preflight"]["visibility"] = visibility
    output = json.loads(run("status pilot --format json", capsys).out)
    review = output["readers"]
    assert review["allowSyntheticNames"] is True
    assert review.get("preflight", review)["visibility"] == visibility
    assert ("eval run pilot --preview" in output["nextAction"]) == (stage == "preflight")
    access = run("access pilot --format json", capsys).out
    _Interview(SimpleNamespace(), studies, [], study=studies.row).reader_status()
    text = capsys.readouterr().err
    assert description in text and description in access
    assert all(s not in text + access + json.dumps(review) for s in ("private", synthetic["pair"]))


@pytest.mark.parametrize("issue,message", [
    ("metadata", "visibility differed"), ("definition", "beyond a known name"),
])
def test_synthetic_failed_visibility_explains_only_the_fixed_diagnosis(studies, synthetic, capsys, issue, message):
    studies.launches[0]["status"] = "failed"
    synthetic["preflight"].update(state="blocked", issue=issue, side="current")
    text = run("status pilot", capsys).out
    assert message in text and "Current data" in text and "eval known-answer pilot" in text
    assert "verified that" not in text and "private" not in text and "eval run" not in text


@pytest.mark.parametrize("fault", ["strict", "wrong-side", "missing", "extra", "unknown", "ambiguous"])
def test_ambiguous_synthetic_visibility_never_advises_measurement(synthetic, capsys, fault):
    if fault == "strict":
        synthetic.pop("allowSyntheticNames")
    elif fault == "wrong-side":
        synthetic["visibility"] = "hidden"
    elif fault == "missing":
        synthetic["preflight"].pop("visibility")
    elif fault == "extra":
        synthetic["preflight"]["raw"] = "private-error"
    elif fault == "unknown":
        synthetic["preflight"]["visibility"] = "private-error"
    else:
        synthetic["preflight"]["issue"] = "metadata"
    output = run("status pilot --format json", capsys).out
    assert "private" not in output and "eval run" not in output
    assert json.loads(output)["readers"]["state"] == "unavailable"


@pytest.mark.parametrize("state", ["cleaning", "attention", "checking", "blocked", "missing", "unavailable"])
def test_no_paid_advice_for_missing_or_incomplete_reader_check(state, protected, studies, capsys):
    if state == "missing":
        del protected["preflight"]
    elif state == "unavailable":
        studies.routes[STUDY + "/reader-access"] = HttpError(403)
    else:
        protected["preflight"]["state"] = state
    snapshot = json.loads(run("status pilot --format json", capsys).out)
    assert "eval run" not in snapshot["nextAction"]
    assert snapshot["waitingFor"] == ("cleanup" if state == "cleaning" else None)
    assert "private" not in json.dumps(snapshot)
    studies.publish()
    assert "eval results" in run("status pilot", capsys).out or state in {"cleaning", "attention"}


def test_pilot_failure_before_scores_does_not_suggest_another_paid_launch(studies, protected, capsys):
    studies.launches.append({"kind": "measurement", "runId": "51", "status": "failed"})
    text = run("status pilot", capsys).out
    assert "before scores" in text and "eval reuse pilot" in text
    assert "eval run" not in text and "eval known-answer" not in text


@pytest.mark.parametrize("previous", [False, True])
def test_terminal_check_without_controller_receipt_keeps_measurement_blocked(studies, protected, capsys, previous):
    if previous:
        protected["preflight"].update(run="40", state="blocked", issue="membership")
    else:
        del protected["preflight"]
    studies.launches[0]["status"] = "failed"
    text = run("status pilot", capsys).out
    assert "no temporary access remains" in text and "eval reuse pilot --as NEW_ID" in text
    assert "eval known-answer" not in text and "eval run" not in text
    protected["preflight"] = {"run":"40", "state":"attention", "issue":"cleanup", "seconds":0}
    assert "eval reuse" not in run("status pilot", capsys).out


@pytest.mark.parametrize("retry", ["failed", "succeeded", "running", "missing"])
def test_previous_visibility_never_describes_a_retry_without_a_record(studies, synthetic, capsys, retry):
    from harnessops.studio import _Interview

    if retry == "missing":
        studies.launches.clear()
    else:
        studies.launches[0].update(status=retry, runId="42")
    snapshot = json.loads(run("status pilot --format json", capsys).out)
    assert "preflight" not in snapshot["readers"]
    assert "eval run" not in snapshot["nextAction"] and "eval known-answer" not in snapshot["nextAction"]
    _Interview(SimpleNamespace(), studies, [], study=studies.row).reader_status()
    text = capsys.readouterr().err
    assert "verified that" not in text and "Access preparation took" not in text
    if retry == "failed":
        assert "no temporary access remains" in text
    synthetic["preflight"].update(state="attention", issue="cleanup")
    assert "Cleanup is unverified" in run("status pilot", capsys).out


def test_failed_known_answer_watch_waits_for_the_matching_reader_cleanup(studies, protected, capsys):
    studies.launches[0]["status"] = "failed"
    protected["preflight"].update(state="checking")
    snapshot = json.loads(run("status pilot --format json", capsys).out)
    assert snapshot["waitingFor"] == "cleanup" and "eval watch" in snapshot["nextAction"]
    protected["preflight"].update(state="blocked", issue="membership")
    snapshot = json.loads(run("status pilot --format json", capsys).out)
    assert snapshot["waitingFor"] is None and "eval known-answer" in snapshot["nextAction"]


def test_retry_hides_old_terminal_status_but_never_a_cleanup_warning(studies, protected, capsys):
    studies.launches[0].update(status="running",runId="42")
    protected["preflight"].update(run="41",state="blocked",issue="membership")
    output = run("status pilot",capsys).out
    assert "42" in output and "reader check failed" not in output
    protected["preflight"].update(issue="cleanup")
    assert "Cleanup is unverified" in run("status pilot",capsys).out


def test_failed_environment_check_has_fixed_recovery_only(studies, capsys):
    studies.launches.append({"kind":"known_answer","runId":"551","status":"failed","environmentIssue":"mcp"})
    snapshot = json.loads(run("status pilot --format json", capsys).out)
    assert "discover tools" in snapshot["nextAction"] and "eval run" not in snapshot["nextAction"]
    studies.launches[0]["environmentIssue"] = "private-diagnostic"
    assert cli.main(["--profile","team","eval","status","pilot"]) == 1
    output = capsys.readouterr()
    assert "private-diagnostic" not in output.out + output.err and "verify" in output.err


def test_known_answer_checks_executed_and_round_reports_are_not_scores(studies, capsys):
    studies.launches.extend(
        [
            {
                "kind": "known_answer",
                "status": "running",
                "runId": "41",
                "progress": {"completed": 0, "total": 12},
            },
            {
                "kind": "calibration",
                "status": "running",
                "runId": "42",
                "calibration": {"phase": "running", "attempts": 5, "roundsDone": 1},
            },
            {
                "kind": "measurement",
                "status": "running",
                "runId": "51",
                "measurement": {
                    "phase": "running",
                    "attempts": 4,
                    "setups": [
                        {"name": "current", "activity": {"requests": 999}},
                        {
                            "name": "candidate",
                            "rounds": [
                                {"state": "reported"},
                                {"state": "retried", "excluded": 3, "remaining": 2},
                                {"state": "retrying", "excluded": 1},
                            ],
                        },
                    ],
                },
            },
        ]
    )
    text = run("status pilot", capsys).out
    assert "0 of 12 checks executed" in text and "1 of 5 rounds reported" in text
    assert "current · awaiting round reports" in text and "999" not in text
    assert "candidate · 2 of 4 rounds reported" in text
    assert "still excluded 2" in text and "still excluded unknown" in text
    assert "passed" not in text and "score" not in text
    studies.launches[0]["progress"]["completed"] = 13
    with pytest.raises(CliError):
        read.status(SimpleNamespace(study_id="pilot"), studies)


@pytest.mark.parametrize("state", ["unknown", "partial", "failed"])
def test_terminal_or_ambiguous_launch_never_automatically_restarts(
    studies, capsys, state
):
    studies.launches.append(
        {
            "kind": "measurement",
            "status": state,
            "runId": "51" if state == "failed" else None,
        }
    )
    output = run("watch pilot --format json", capsys)
    data = json.loads(output.out)
    assert data["waitingFor"] is None and "Check" in data["nextAction"]
    assert data["launches"][0]["status"] == state
    assert studies.calls == [STUDY, EXPERIENCE, HISTORY, RESULTS]


@pytest.fixture
def clock(monkeypatch):
    sleeps = []

    def sleep(seconds):
        sleeps.append(seconds)
        timer.on_sleep()

    timer = SimpleNamespace(
        monotonic=lambda: sum(sleeps), sleep=sleep, sleeps=sleeps, on_sleep=lambda: None
    )
    monkeypatch.setattr(read, "time", timer)
    return timer


def test_watch_waits_for_publication_after_job_completion(studies, clock, capsys):
    studies.launches.append({"kind": "measurement", "status": "running", "runId": "51"})

    def advance():
        if len(clock.sleeps) == 1:
            studies.launches[0]["status"] = "succeeded"
        else:
            studies.publish()

    clock.on_sleep = advance
    output = run("watch pilot --format json", capsys)
    assert clock.sleeps == [2, 4]
    assert "run 51 · running" in output.err and "Execution finished" in output.err
    snapshot = json.loads(output.out)
    assert snapshot["waitingFor"] is None and snapshot["results"]["state"] == "ready"
    assert studies.calls == [STUDY, EXPERIENCE, HISTORY, RESULTS] * 3


def test_older_export_and_one_side_of_a_comparison_cannot_finish_a_watch(
    studies, clock, capsys
):
    studies.row["arms_plan"] = {"arms": [{"name": "candidate"}]}
    studies.launches.append(
        {"kind": "measurement", "status": "succeeded", "runId": "52"}
    )
    studies.publish()
    studies.result["results"] = deepcopy(EXPORT)

    def publish_setup():
        run_id = "job-52" if len(clock.sleeps) == 1 else "job-52-candidate"
        studies.result["results"]["runs"].append(
            {"runId": run_id, "currentRunId": "job-52"}
        )

    clock.on_sleep = publish_setup
    output = run("watch pilot --format json", capsys)
    assert "every setup" in output.err and clock.sleeps == [2, 4]
    assert json.loads(output.out)["results"]["latestMeasurementIncluded"] is True


def test_watch_stops_at_integrity_hold(studies, clock, capsys):
    studies.launches.append(
        {"kind": "measurement", "status": "succeeded", "runId": "51"}
    )
    studies.result.update(
        state="withheld", summary="Evidence review required.", results=EXPORT
    )
    output = run("watch pilot", capsys)
    assert not clock.sleeps and not output.err
    assert "withheld" in output.out and "0.5" not in output.out


def test_watch_bounds_backoff_and_returns_latest_snapshot_on_timeout(
    studies, clock, capsys
):
    studies.launches.append({"kind": "measurement", "status": "running", "runId": "51"})
    output = run("watch pilot --timeout 65 --format json", capsys)
    assert clock.sleeps == [2, 4, 8, 16, 30, 5]
    assert output.err.count("run 51") == 1
    snapshot = json.loads(output.out)
    assert snapshot["watchStopped"] is True and snapshot["waitingFor"] == "activity"
    assert "No cancellation" in snapshot["nextAction"]


def test_watch_stops_polling_an_unresolved_dispatch(studies, clock, capsys):
    studies.launches.append(
        {
            "kind": "measurement",
            "status": "pending",
            "runId": None,
            "reservation": "private",
        }
    )
    output = run("watch pilot --format json", capsys)
    assert studies.calls.count(HISTORY) == 6
    assert "private" not in output.err + output.out
    assert json.loads(output.out)["watchStopped"] is True


@pytest.mark.parametrize("change", ["revision", "removed", "different"])
def test_watch_rejects_lost_or_replaced_launch_and_revision(
    studies, clock, capsys, change
):
    studies.launches.append({"kind": "measurement", "status": "running", "runId": "51"})

    def advance():
        if change == "revision":
            studies.row["revision_num"] = studies.result["revision"] = studies.routes[
                HISTORY
            ]["revision"] = 4
        elif change == "removed":
            studies.launches.clear()
        else:
            studies.launches[0]["runId"] = "57"

    clock.on_sleep = advance
    assert (
        cli.main(["--profile", "team", "eval", "watch", "pilot", "--format", "json"])
        == 1
    )
    output = capsys.readouterr()
    assert "changed" in output.err and not output.out


def test_interrupt_stops_observation_only(studies, clock, capsys):
    studies.launches.append({"kind": "measurement", "status": "running", "runId": "51"})

    def interrupt():
        raise KeyboardInterrupt

    clock.on_sleep = interrupt
    assert cli.main(["--profile", "team", "eval", "watch", "pilot"]) == 130
    assert "No cancellation" in capsys.readouterr().err
    assert studies.calls == [STUDY, EXPERIENCE, HISTORY, RESULTS]
