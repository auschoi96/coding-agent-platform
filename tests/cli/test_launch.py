from copy import deepcopy
import json
import time
from types import SimpleNamespace

import pytest

from harnessops.design import CONTROLLED_QUERY_NOTICE, RESTRICTED_SANDBOX_NOTICE, SYNTHETIC_ATTESTATION, SYNTHETIC_NAMES_NOTICE
from harnessops.launch import launch
from harnessops.errors import CliError


class Broker:
    user = "customer@example.invalid"

    def __init__(self, kind="measurement", cost=None):
        self.root = "/api/cc/studies/sample"
        self.posts = []
        self.history = []
        self.lost = False
        self.kind = kind
        self.identity = ident = {
            "study_id": "sample",
            "study_revision": 4,
            "value_card_digest": "a" * 64,
            "study_lock_digest": "b" * 64,
        }
        self.study = {
            **ident,
            "revision_num": 4,
            "status": "study_locked",
            "claims_matrix": {"suite_name": "suites/sample.yaml", "rows": []},
            "arms_plan": {"attempts": 5, "job_key": "cap_harbor_codex"},
        }
        known = kind == "known_answer"
        job = "cap_known_answer" if known else "cap_harbor_codex"
        binding = {**ident, "study_run_kind": "calibration" if known else kind}
        arms = []
        if kind == "measurement":
            binding["study_suite_digest"] = "c" * 64
            arms = [{"name": "with-lookup", "mcp_servers": "genie"}]
        elif kind == "calibration":
            arms = [{"name": "aa-null"}, {"name": "known-bad"}]
        action = "launch_known_answer" if known else "launch_eval_run"
        params = {**ident, "job_key": job, "suite": "suites/sample.yaml"}
        if not known:
            params.update(
                binding, arms=arms, n_concurrent=4, attempts=5, reasoning_effort="high"
            )
        self.preview = {
            "kind": kind,
            "cases": 14,
            "request": {"action_name": action, "studio_once": True, "params": params},
        }
        self.card = {
            "action_name": action,
            "job_key": job,
            "suite": params["suite"],
            "studio_once": True,
            "arms": deepcopy(arms),
            "attempts": params.get("attempts", 1),
            "n_concurrent": params.get("n_concurrent", 1),
            "clicked_by": self.user,
            "task_count": 14,
            "installed_inputs_digest": "d" * 64,
            "installed_release": "e" * 64,
            "estimated_cost_usd": cost,
            "requires_unknown_cost_ack": cost is None,
            "cost_basis_note": "Basis",
            "daily_cap_usd": 300,
            "max_launch_usd": 100,
            "daily_spent_usd": 0,
            "spend_counting_note": "Reservations",
            "unknown_cost_warning": "Price unknown",
            "expires_at": "soon",
            "audit_notice": "Recorded",
            "study_binding": binding,
            "calibration_mode": kind == "calibration",
            "params_summary": "dry_run=false" if known else "effort=high",
            "has_invisible_unicode": False,
        }

    def get(self, path, params=None):
        if path == self.root:
            assert params["launch"] == self.kind
            return {"canEdit": True, "study": self.study, "launch": self.preview}
        assert path == self.root + "/launch-history"
        return {
            "studyId": "sample",
            "revision": 4,
            "studyLockDigest": "b" * 64,
            "valueCardDigest": "a" * 64,
            "launches": self.history,
        }

    def post(self, path, payload):
        self.posts.append((path, payload))
        if path == "/api/cc/actions/prepare":
            assert payload == self.preview["request"]
            return {"card": self.card, "confirm_token": "private-value"}
        assert path == "/api/cc/actions/confirm"
        if self.lost:
            raise CliError("connection closed")
        return {
            "action_name": self.card["action_name"],
            "job_key": self.card["job_key"],
            "run_id": "123",
        }


def args(kind="measurement", unattended=False):
    return SimpleNamespace(
        study_id="sample", kind=kind, format="text", non_interactive=unattended
    )


def pilot():
    broker = Broker()
    broker.features = {"study_pilot"}
    digest = "c" * 64
    names = [f"example{i}" for i in range(14)]
    suite = "envs/prod/suites/sample.yaml"
    broker.study["claims_matrix"] = {
        "suite_name": suite, "rows": [{"task_slug": name} for name in names],
        "sealed_suite_digest": digest, "measurement_mode": "pilot",
    }
    broker.study["arms_plan"]["attempts"] = 2
    broker.card.update(attempts=2, suite=suite)
    broker.card["study_binding"]["measurement_mode"] = "pilot"
    broker.preview.update(pilot=True, knownAnswerRun="789", caution="First readout only")
    broker.preview["request"]["params"].update(suite=suite, attempts=2)
    broker.history = [{
        "kind": "known_answer", "runId": "789", "status": "succeeded",
        "grader": {"suiteDigest":digest, "state":"eligible","tested":28,"references":14,"upper":0.123,"falsePasses":0},
    }]
    snapshot = {"state":"ready","installed":names,"suiteDigest":digest,"inputsDigest":"d"*64,"release":"e"*64}
    original = broker.get
    broker.get = lambda path, params=None: {**original(path, params), "benchmark":snapshot}
    return broker


def test_pilot_runs_only_the_two_measured_setups(monkeypatch, capsys):
    broker = pilot()
    choices = iter(["launch measurement","accept unknown cost"])
    monkeypatch.setattr("builtins.input",lambda:next(choices))
    assert launch(args(), broker)["runId"]=="123"
    assert len(broker.posts)==2
    text=capsys.readouterr().err
    assert "56" in text and "First readout" in text and "Price unknown" in text


def protected_broker(kind="measurement"):
    broker = pilot()
    pair = "1" * 64
    arms = [{"reader_pair": pair, "name": "modeled-data"}]
    broker.study["arms_plan"]["arms"] = arms
    for row in broker.study["claims_matrix"]["rows"]:
        row["protected_answer"] = {"question_id": row["task_slug"]}
    if kind == "known_answer":
        check = Broker(kind, 0)
        broker.kind = kind
        broker.card, broker.preview = check.card, check.preview
        broker.preview["pilot"] = True
        broker.card["study_binding"].update(measurement_mode="pilot", study_suite_digest="c"*64)
        suite = broker.study["claims_matrix"]["suite_name"]
        broker.card["suite"] = broker.preview["request"]["params"]["suite"] = suite
        broker.card["params_summary"] += " verify_before_launch=true"
        broker.history = [{"kind": kind, "status": "failed", "runId": "789"}]
    else:
        broker.preview["request"]["params"]["arms"] = deepcopy(arms)
        broker.card["arms"] = deepcopy(arms)
    broker.card["params_summary"] += " isolated_readers=" + pair
    broker.access = {
        "studyId": "sample", "revision": 4, "state": "approved", "protectedGrading": True,
        "pair": pair, "plan": broker.study["arms_plan"],
        "preflight": {"run": "789", "state": "released", "seconds": 23},
    }
    get = broker.get
    broker.get = lambda path, params=None: deepcopy(broker.access) if path.endswith("/reader-access") else get(path, params)
    return broker


def synthetic_broker(kind):
    broker = protected_broker(kind)
    broker.study.update(
        owner_user=broker.user, study_locked_by=broker.user,
        purpose_brief={"execution": {"kind": "data", "verification": "live_workspace", "harness": "codex"}},
    )
    broker.access.update(allowSyntheticNames=True, readers=[{"mode": "existing"} for _ in range(2)])
    if kind == "known_answer":
        broker.history.clear()
        broker.access.pop("preflight")
    else:
        broker.access["preflight"]["visibility"] = "names_only"
    broker.preview["caution"] = "Separate check. " + SYNTHETIC_NAMES_NOTICE
    broker.card["params_summary"] += " synthetic_names=true"
    broker.card["trial_only_model_notes"] = ["Other scope.", SYNTHETIC_NAMES_NOTICE]
    return broker


def scoped_broker(kind):
    broker = synthetic_broker(kind)
    broker.access.pop("allowSyntheticNames")
    broker.access.update(restrictedSandbox=True, broadMetastoreOwner=True, minutes=30, expiresAt=int(time.time()) + 7200)
    if kind == "measurement":
        broker.access["preflight"]["visibility"] = "hidden"
    broker.preview["caution"] = "Check the controls. " + RESTRICTED_SANDBOX_NOTICE
    broker.card["params_summary"] = broker.card["params_summary"].replace("synthetic_names=true", "restricted_sandbox=true")
    broker.card["trial_only_model_notes"][-1] = RESTRICTED_SANDBOX_NOTICE
    return broker


def controlled_broker(kind, codex_reader_plan):
    broker = scoped_broker(kind)
    broker.access["controlledQuery"] = True
    plan = codex_reader_plan(broker.access["pair"])
    broker.access["plan"] = broker.study["arms_plan"] = plan
    broker.preview["caution"] = "Check the controls. " + CONTROLLED_QUERY_NOTICE
    card = broker.card
    card["params_summary"] += " controlled_query=true"
    card["trial_only_model_notes"][-1] = CONTROLLED_QUERY_NOTICE
    if kind == "measurement":
        broker.preview["request"]["params"].update(
            model=plan["current_model"], arms=deepcopy(plan["arms"]), n_concurrent=2, shipped_components="none",
        )
        card.update(arms=deepcopy(plan["arms"]), n_concurrent=2)
        card["params_summary"] += " model=" + plan["current_model"] + " shipped_components=none"
    return broker


@pytest.mark.parametrize("kind", ["known_answer", "measurement"])
def test_controlled_launch_requires_both_markers_one_notice_and_separate_decisions(kind, codex_reader_plan, monkeypatch, capsys):
    broker = controlled_broker(kind, codex_reader_plan)
    original = deepcopy(broker.preview["request"])
    details = launch(args(kind, unattended=True), broker)["review"]
    assert details["restrictedSandbox"] is details["controlledQuery"] is True
    assert details["modelNotes"] == ["Other scope.", CONTROLLED_QUERY_NOTICE]
    assert details["caution"].endswith(CONTROLLED_QUERY_NOTICE)
    assert "restricted_sandbox=true controlled_query=true" in details["configuration"]
    assert RESTRICTED_SANDBOX_NOTICE not in str(details) and broker.access["pair"] not in str(details)
    assert ("readerVisibility" in details) == (kind == "measurement")
    phrase = "launch " + kind.replace("_", " ")
    monkeypatch.setattr("builtins.input", lambda: phrase if kind == "measurement" else "")
    assert launch(args(kind), broker)["state"] == "declined"
    assert all(path.endswith("/prepare") for path, _ in broker.posts)
    choices = iter([phrase, "accept unknown cost"])
    monkeypatch.setattr("builtins.input", lambda: next(choices))
    assert launch(args(kind), broker)["state"] == "submitted"
    assert broker.posts[-2][1] == original and broker.posts[-1][0].endswith("/confirm")
    assert ("acknowledge_unknown_cost" in broker.posts[-1][1]) == (kind == "measurement")
    assert "controlled" not in str(broker.posts) and "restricted" not in str(broker.posts)
    assert CONTROLLED_QUERY_NOTICE in capsys.readouterr().err


@pytest.mark.parametrize("kind", ["known_answer", "measurement"])
@pytest.mark.parametrize("fault", [
    "unrestricted", "synthetic", "missing", "duplicate", "alias", "false", "order", "v4-note", "additional",
    "not-last", "v4-caution", "in-params", "drift", "model", "effort", "v4-access",
])
def test_controlled_launch_rejects_unbound_or_ambiguous_policy(kind, codex_reader_plan, monkeypatch, fault):
    broker = controlled_broker(kind, codex_reader_plan)
    card = broker.card
    marker = "controlled_query=true"
    if fault == "unrestricted":
        del broker.access["restrictedSandbox"]
    elif fault == "synthetic":
        broker.access["allowSyntheticNames"] = True
    elif fault in ("missing", "duplicate", "alias", "false"):
        replacement = {"missing": "", "duplicate": marker + " " + marker, "alias": "controlledQuery=true",
                       "false": "controlled_query=false"}[fault]
        card["params_summary"] = card["params_summary"].replace(marker, replacement).strip()
    elif fault == "order":
        card["params_summary"] = card["params_summary"].replace(
            "restricted_sandbox=true controlled_query=true", "controlled_query=true restricted_sandbox=true")
    elif fault == "v4-note":
        card["trial_only_model_notes"][-1] = RESTRICTED_SANDBOX_NOTICE
    elif fault == "additional":
        card["trial_only_model_notes"].insert(0, RESTRICTED_SANDBOX_NOTICE)
    elif fault == "not-last":
        card["trial_only_model_notes"].append("Other note")
    elif fault == "v4-caution":
        broker.preview["caution"] = RESTRICTED_SANDBOX_NOTICE
    elif fault == "in-params":
        broker.preview["request"]["params"]["controlled_query"] = True
    elif fault in ("model", "effort"):
        params = broker.preview["request"]["params"]
        params["model" if fault == "model" else "reasoning_effort"] = "other"
    elif fault == "v4-access":
        del broker.access["controlledQuery"]

    def decide():
        if fault == "drift":
            broker.access.pop("controlledQuery", None)
        return next(choices)

    choices = iter(["launch " + kind.replace("_", " "), "accept unknown cost"])
    monkeypatch.setattr("builtins.input", decide)
    with pytest.raises(CliError):
        launch(args(kind), broker)
    assert not any(path.endswith("/confirm") for path, _ in broker.posts)


@pytest.mark.parametrize("kind", ["known_answer", "measurement"])
@pytest.mark.parametrize("broad", [False, True])
def test_restricted_launch_discloses_scope_but_never_sends_it_as_a_job_parameter(kind, broad, monkeypatch):
    broker = scoped_broker(kind)
    if not broad:
        broker.access.pop("broadMetastoreOwner")
    request = deepcopy(broker.preview["request"])
    details = launch(args(kind, unattended=True), broker)["review"]
    assert details["restrictedSandbox"] is True and "allowSyntheticNames" not in details
    assert details["modelNotes"][-1] == RESTRICTED_SANDBOX_NOTICE
    assert details["caution"].endswith(RESTRICTED_SANDBOX_NOTICE)
    assert details["configuration"].split().count("restricted_sandbox=true") == 1
    assert "synthetic_names" not in details["configuration"]
    if kind == "measurement":
        assert "stayed hidden" in details["readerVisibility"] and "answer quality" in details["readerVisibility"]
    else:
        assert "readerVisibility" not in details
    choices = iter(["launch " + kind.replace("_", " "), "accept unknown cost"])
    monkeypatch.setattr("builtins.input", lambda: next(choices))
    assert launch(args(kind), broker)["state"] == "submitted"
    assert [path.rsplit("/", 1)[1] for path, _ in broker.posts] == ["prepare", "prepare", "confirm"]
    assert broker.posts[1][1] == request and "restricted" not in json.dumps(broker.posts)


@pytest.mark.parametrize("kind", ["known_answer", "measurement"])
@pytest.mark.parametrize("fault", [
    "no-marker", "twice", "synthetic", "alias", "false", "no-note", "extra-note", "followed", "no-caution",
    "repeated-caution", "trailing-caution", "wrong-params", "conflict", "drift", "strict-marker", "strict-notice",
])
def test_scoped_launch_fails_closed_on_conflicting_card_preview_or_access(kind, fault, monkeypatch):
    broker = protected_broker(kind) if fault.startswith("strict") else scoped_broker(kind)
    card = broker.card
    if fault in ("no-marker", "alias", "false"):
        replacement = {"no-marker": "", "alias": "restrictedSandbox=true", "false": "restricted_sandbox=false"}[fault]
        card["params_summary"] = card["params_summary"].replace("restricted_sandbox=true", replacement).strip()
    elif fault in ("twice", "strict-marker"):
        card["params_summary"] += " restricted_sandbox=true"
    elif fault == "synthetic":
        card["params_summary"] += " synthetic_names=true"
    elif fault == "no-note":
        card.pop("trial_only_model_notes")
    elif fault in ("extra-note", "strict-notice"):
        card.setdefault("trial_only_model_notes", []).append(RESTRICTED_SANDBOX_NOTICE)
    elif fault == "followed":
        card["trial_only_model_notes"].append("Other note")
    elif fault == "no-caution":
        broker.preview.pop("caution")
    elif fault == "repeated-caution":
        broker.preview["caution"] += RESTRICTED_SANDBOX_NOTICE
    elif fault == "trailing-caution":
        broker.preview["caution"] += " something else"
    elif fault == "wrong-params":
        broker.preview["request"]["params"]["restricted_sandbox"] = True
    elif fault == "conflict":
        broker.access["allowSyntheticNames"] = True
    choices = iter(["launch " + kind.replace("_", " "), "accept unknown cost"])

    def decide():
        if fault == "drift":
            broker.access.pop("restrictedSandbox", None)
        return next(choices)

    monkeypatch.setattr("builtins.input", decide)
    with pytest.raises(CliError):
        launch(args(kind), broker)
    assert not any(path.endswith("/confirm") for path, _ in broker.posts)


@pytest.mark.parametrize("fault", ["names_only", "missing", "unknown", "run", "cleanup", "scope", "side"])
@pytest.mark.parametrize("controlled", [False, True])
def test_restricted_measurement_needs_hidden_matching_release(fault, controlled, codex_reader_plan):
    broker = controlled_broker("measurement", codex_reader_plan) if controlled else scoped_broker("measurement")
    check = broker.access["preflight"]
    if fault == "missing":
        check.pop("visibility")
    elif fault in ("names_only", "unknown"):
        check["visibility"] = fault
    elif fault == "run":
        check["run"] = "790"
    elif fault == "side":
        check["side"] = "current"
    else:
        check.update(state="blocked", issue="cleanup" if fault == "cleanup" else "sandbox_scope")
    with pytest.raises(CliError):
        launch(args(unattended=True), broker)
    assert not broker.posts


@pytest.mark.parametrize("kind", ["known_answer", "measurement"])
@pytest.mark.parametrize("controlled", [False, True])
def test_restricted_launch_cannot_confirm_when_the_access_window_closes(kind, monkeypatch, controlled, codex_reader_plan):
    broker = controlled_broker(kind, codex_reader_plan) if controlled else scoped_broker(kind)
    deadline = broker.access["expiresAt"] - broker.access["minutes"] * 60
    monkeypatch.setattr(time, "time", lambda: deadline - 1)
    choices = iter(["launch " + kind.replace("_", " "), "accept unknown cost"])

    def confirm():
        monkeypatch.setattr(time, "time", lambda: deadline)
        return next(choices)

    monkeypatch.setattr("builtins.input", confirm)
    with pytest.raises(CliError, match="eval reuse sample"):
        launch(args(kind), broker)
    assert [path.rsplit("/", 1)[1] for path, _ in broker.posts] == ["prepare"]


def test_restricted_retry_needs_a_diagnosed_failure():
    broker = scoped_broker("known_answer")
    broker.history = [{"kind": "known_answer", "status": "failed", "runId": "97"}]
    broker.access["preflight"] = {"state": "blocked", "run": "97", "seconds": 0}
    with pytest.raises(CliError):
        launch(args("known_answer", unattended=True), broker)
    assert not broker.posts


@pytest.mark.parametrize("issue", ["sandbox_scope", "definition"])
def test_restricted_failure_requires_fresh_known_answer_confirmation(issue, monkeypatch):
    broker = scoped_broker("known_answer")
    broker.history = [{"kind": "known_answer", "status": "failed", "runId": "97"}]
    broker.access["preflight"] = {"state": "blocked", "issue": issue, "run": "97", "seconds": 33}
    assert launch(args("known_answer", unattended=True), broker)["state"] == "review"
    assert len(broker.posts) == 1
    monkeypatch.setattr("builtins.input", lambda: "launch known answer")
    assert launch(args("known_answer"), broker)["state"] == "submitted"
    assert len(broker.posts) == 3


@pytest.mark.parametrize("kind", ["known_answer", "measurement"])
@pytest.mark.parametrize("mode", ["ordinary-pair", "protected", "synthetic", "preflight"])
def test_metastore_authority_stops_launch_before_prepare_or_retry(mode, kind):
    broker = synthetic_broker(kind) if mode == "synthetic" else protected_broker(kind)
    if mode == "ordinary-pair":
        for row in broker.study["claims_matrix"]["rows"]:
            row.pop("protected_answer")
        broker.study["claims_matrix"].pop("measurement_mode")
        broker.preview.pop("pilot")
    if mode == "preflight":
        broker.history[0]["status"] = "failed"
        broker.access["preflight"].update(state="blocked", issue="metastore")
    else:
        broker.access = {"studyId": "sample", "revision": 4, "state": "blocked", "issue": "metastore"}
    with pytest.raises(CliError, match="cannot isolate metadata") as exc:
        launch(args(kind, unattended=True), broker)
    assert ("--prepare-readers" in str(exc.value)) == (mode != "ordinary-pair")
    assert not broker.posts


@pytest.mark.parametrize("kind", ["measurement", "known_answer"])
def test_synthetic_launch_discloses_scope_and_requires_its_own_exact_choice(kind, monkeypatch):
    broker = synthetic_broker(kind)
    request = deepcopy(broker.preview["request"])
    details = launch(args(kind, unattended=True), broker)["review"]
    assert SYNTHETIC_NAMES_NOTICE in details["modelNotes"] and "synthetic_names=true" in details["configuration"]
    assert details["allowSyntheticNames"] is True and broker.access["pair"] not in json.dumps(details)
    if kind == "measurement":
        assert "equivalent visibility of known names only" in details["readerVisibility"]
    phrase = "launch " + kind.replace("_", " ")
    monkeypatch.setattr("builtins.input", lambda: phrase)
    assert launch(args(kind), broker)["state"] == "declined"
    choices = iter([phrase + " " + SYNTHETIC_ATTESTATION, "accept unknown cost"])
    monkeypatch.setattr("builtins.input", lambda: next(choices))
    assert launch(args(kind), broker)["state"] == "submitted"
    assert [p.rsplit("/", 1)[-1] for p, _ in broker.posts] == ["prepare"] * 3 + ["confirm"]
    assert all(body == request for _, body in broker.posts[:-1])
    assert "synthetic" not in json.dumps(broker.posts[-1][1])


@pytest.mark.parametrize("kind", ["measurement", "known_answer"])
@pytest.mark.parametrize("fault", [
    "missing", "duplicate", "false", "strict-marker", "strict-notice", "no-note", "partial-note", "repeated-note",
    "no-preview", "override", "owner", "temporary", "drift", "no-pin",
])
def test_both_launches_require_exact_synthetic_binding_and_disclosure(kind, fault, monkeypatch):
    broker = protected_broker(kind) if fault.startswith("strict-") else synthetic_broker(kind)
    card = broker.card
    if fault == "missing":
        card["params_summary"] = card["params_summary"].replace(" synthetic_names=true", "")
    elif fault in ("duplicate", "strict-marker"):
        card["params_summary"] += " synthetic_names=true"
    elif fault == "false":
        card["params_summary"] = card["params_summary"].replace("synthetic_names=true", "synthetic_names=false")
    elif fault == "strict-notice":
        card["trial_only_model_notes"] = [SYNTHETIC_NAMES_NOTICE]
    elif fault == "no-note":
        card.pop("trial_only_model_notes")
    elif fault == "partial-note":
        card["trial_only_model_notes"] = [SYNTHETIC_NAMES_NOTICE.split(".")[0]]
    elif fault == "repeated-note":
        card["trial_only_model_notes"].append(SYNTHETIC_NAMES_NOTICE)
    elif fault == "no-preview":
        broker.preview.pop("caution")
    elif fault == "override":
        broker.preview["request"]["params"]["allow_synthetic_names"] = True
    elif fault == "owner":
        broker.study["owner_user"] = "different@example.invalid"
    elif fault == "temporary":
        broker.access["readers"][0]["mode"] = "temporary"
    elif fault == "no-pin":
        card["params_summary"] = card["params_summary"].replace(broker.access["pair"], "3" * 64)

    choices = iter(["launch " + kind.replace("_", " ") + " " + SYNTHETIC_ATTESTATION, "accept unknown cost"])

    def confirm():
        if fault == "drift":
            if kind == "known_answer":
                broker.access.pop("allowSyntheticNames", None)
            else:
                broker.access["preflight"]["visibility"] = "hidden"
        return next(choices)

    monkeypatch.setattr("builtins.input", confirm)
    with pytest.raises(CliError):
        launch(args(kind), broker)
    assert all(path.endswith("/prepare") for path, _ in broker.posts)


@pytest.mark.parametrize("kind", ["known_answer", "measurement"])
def test_refused_launch_hides_superseded_evidence_and_retains_cleanup_warning(kind):
    broker = synthetic_broker(kind)
    broker.history = [{"kind": "known_answer", "runId": "790", "status": "failed"}]
    broker.access["preflight"] = {"run": "789", "state": "released", "seconds": 23, "visibility": "names_only"}
    with pytest.raises(CliError, match="matching check") as stopped:
        launch(args(kind, unattended=True), broker)
    assert all(text not in str(stopped.value) for text in ("was released", "verified that", "23 seconds"))
    broker.access["preflight"] = {"run": "789", "state": "attention", "seconds": 0, "issue": "cleanup"}
    with pytest.raises(CliError, match="Removal of temporary access is unverified"):
        launch(args(kind, unattended=True), broker)
    assert not broker.posts


@pytest.mark.parametrize("visibility", [None, True, "unknown", ""])
def test_synthetic_measurement_needs_verified_visibility(visibility):
    broker = synthetic_broker("measurement")
    if visibility is None:
        broker.access["preflight"].pop("visibility")
    else:
        broker.access["preflight"]["visibility"] = visibility
    with pytest.raises(CliError):
        launch(args(unattended=True), broker)
    assert not broker.posts


@pytest.mark.parametrize("state,issue,allowed", [
    ("blocked", "metadata", True), ("blocked", "definition", True), ("released", None, True),
    ("blocked", "cleanup", False), ("cleaning", None, False), ("attention", "cleanup", False),
])
def test_synthetic_retry_needs_cleanup_and_a_fresh_known_answer_decision(state, issue, allowed, monkeypatch):
    broker = synthetic_broker("known_answer")
    broker.history = [{"kind": "known_answer", "runId": "789", "status": "failed"}]
    check = {"run": "789", "state": state, "seconds": 45}
    if state == "released":
        check["visibility"] = "hidden"
    if issue:
        check["issue"] = issue
    broker.access["preflight"] = check
    monkeypatch.setattr("builtins.input", lambda: "launch known answer " + SYNTHETIC_ATTESTATION)
    if allowed:
        assert launch(args("known_answer"), broker)["state"] == "submitted"
        assert len(broker.posts) == 2
    else:
        with pytest.raises(CliError):
            launch(args("known_answer"), broker)
        assert not broker.posts


@pytest.mark.parametrize("change", [
    {"state": "blocked", "issue": "membership"}, {"state": "cleaning"}, {"state": "attention"},
    {"state": "preparing"}, {"state": "running"}, {"state": "checking"}, {"issue": "execution"},
    {"run": "790"}, {"run": 789}, {"seconds": True}, {"side": "private-error"}, {"issue": "private-error"},
])
def test_protected_measurement_requires_matching_clean_release(change):
    broker = protected_broker()
    broker.access["preflight"].update(change)
    with pytest.raises(CliError) as error:
        launch(args(unattended=True), broker)
    assert "private-error" not in str(error.value)
    assert not broker.posts


@pytest.mark.parametrize("field", ["pair", "plan", "revision", "preflight", "protectedGrading"])
def test_no_legacy_or_unbound_access_for_protected_measurement(field):
    broker = protected_broker()
    del broker.access[field]
    with pytest.raises(CliError):
        launch(args(unattended=True), broker)
    assert not broker.posts


def test_protected_measurement_rechecks_release_at_confirmation(monkeypatch):
    broker = protected_broker()
    choices = iter(["launch measurement", "accept unknown cost"])

    def respond():
        broker.access["preflight"]["state"] = "cleaning"
        return next(choices)

    monkeypatch.setattr("builtins.input", respond)
    with pytest.raises(CliError, match="cleanup"):
        launch(args(), broker)
    assert len(broker.posts) == 1
    broker.access["preflight"]["state"] = "released"
    monkeypatch.setattr("builtins.input", lambda: next(choices))
    choices = iter(["launch measurement", "accept unknown cost"])
    assert launch(args(), broker)["state"] == "submitted"


@pytest.mark.parametrize("first, state", [(True, None), (False, "blocked"), (False, "released")])
def test_known_answer_uses_existing_explicit_confirmation_for_protected_readers(first, state, monkeypatch):
    broker = protected_broker("known_answer")
    if first:
        broker.history.clear()
        broker.access.pop("preflight")
    elif state == "blocked":
        broker.access["preflight"].update(state=state, issue="membership", side="current")
    preview = launch(args("known_answer", unattended=True), broker)
    assert "No model calls" in preview["review"]["readerCheck"]
    assert preview["review"]["estimateUsd"] == 0 and len(broker.posts) == 1
    monkeypatch.setattr("builtins.input", lambda: "launch known answer")
    assert launch(args("known_answer"), broker)["state"] == "submitted"
    assert [path.rsplit("/", 1)[-1] for path, _ in broker.posts] == ["prepare", "prepare", "confirm"]


@pytest.mark.parametrize("fault", ["prior", "cleanup", "no-check", "wrong-run", "running", "measurement", "no-pin"])
def test_no_unsafe_known_answer_retry(fault):
    broker = protected_broker("known_answer")
    if fault == "prior":
        broker.history.clear()
    elif fault == "cleanup":
        broker.access["preflight"].update(state="blocked", issue="cleanup")
    elif fault == "no-check":
        del broker.access["preflight"]
    elif fault == "wrong-run":
        broker.access["preflight"]["run"] = "790"
    elif fault == "running":
        broker.history[0]["status"] = "running"
    elif fault == "measurement":
        broker.history.append({"kind": "measurement", "runId": "500", "status": "failed"})
    else:
        broker.card["params_summary"] = "dry_run=false"
    with pytest.raises(CliError):
        launch(args("known_answer", unattended=True), broker)
    assert not any(path.endswith("/confirm") for path, _ in broker.posts)


def test_uncertain_retry_cannot_be_reported_as_the_old_check(monkeypatch):
    broker = protected_broker("known_answer")
    broker.lost = True
    monkeypatch.setattr("builtins.input", lambda: "launch known answer")
    with pytest.raises(CliError, match="uncertain"):
        launch(args("known_answer"), broker)
    assert len(broker.posts) == 2


@pytest.mark.parametrize("fault", ["missing","stale","other","unverified","false-pass","access","count","calibration","mode"])
def test_direct_pilot_cannot_lose_the_grader_or_change_mode(fault):
    broker=pilot()
    if fault=="missing":
        broker.history=[]
    elif fault=="stale":
        broker.history[0]["runId"]="790"
    elif fault=="other":
        broker.history[0]["grader"]["suiteDigest"]="f"*64
    elif fault=="unverified":
        broker.history[0]["grader"]["state"]="unverified"
    elif fault=="false-pass":
        broker.history[0]["grader"]["falsePasses"]=1
    elif fault=="access":
        broker.study["arms_plan"]["ontology_domain"]="warehouse"
    elif fault=="count":
        broker.history[0]["grader"]["references"]=13
    elif fault=="calibration":
        broker.history.append({"kind":"calibration","status":"succeeded","runId":"846"})
    else:
        broker.card["study_binding"].pop("measurement_mode")
    with pytest.raises(CliError):
        launch(args(unattended=True), broker)
    assert not any(path.endswith("/confirm") for path,_ in broker.posts)


def test_review_and_unknown_cost_are_distinct(monkeypatch, capsys):
    broker = Broker()
    replies = iter(["launch measurement", "accept unknown cost"])
    monkeypatch.setattr("builtins.input", lambda: next(replies))
    assert launch(args(), broker)["runId"] == "123"
    assert len(broker.posts) == 2
    assert broker.posts[-1][1] == {
        "studio_once": True,
        "confirm_token": "private-value",
        "acknowledge_unknown_cost": True,
    }
    text = capsys.readouterr().err
    assert "private-value" not in text and "140" in text and "Price unknown" in text


def test_noninteractive_does_not_approve_or_disclose_credentials():
    broker = Broker()
    result = launch(args(unattended=True), broker)
    assert result["state"] == "review" and result["review"]["estimateUsd"] is None
    assert "private-value" not in json.dumps(result)
    assert len(broker.posts) == 1


@pytest.mark.parametrize("field", ["inputsDigest", "release"])
def test_reviewed_installation_cannot_change_before_prepare(field):
    client = Broker("known_answer", 0)
    slug = "envs/prod/suites/sample.yaml"
    client.card["suite"] = client.preview["request"]["params"]["suite"] = slug
    client.card["study_binding"]["study_suite_digest"] = "3" * 64
    names = [f"task-{i}" for i in range(14)]
    client.study["claims_matrix"] = {
        "suite_name": slug,
        "rows": [{"task_slug": n} for n in names],
    }
    snapshot = {
        "state": "ready",
        "installed": names,
        "suiteDigest": "3" * 64,
        "inputsDigest": "d" * 64,
        "release": "e" * 64,
    }
    normal = client.get

    def scoped(path, params=None):
        return {**normal(path, params), "benchmark": snapshot}

    client.get = scoped
    assert launch(args("known_answer", unattended=True), client)["state"] == "review"
    snapshot[field] = "f" * 64
    with pytest.raises(CliError, match="Launch details"):
        launch(args("known_answer", unattended=True), client)
    assert len(client.posts) == 2 and all(
        p.endswith("/prepare") for p, _ in client.posts
    )


def test_replaced_tasks_cannot_reuse_a_successful_grader_check(monkeypatch):
    app = Broker("calibration", 1)
    suite = "envs/prod/suites/sample.yaml"
    app.card["suite"] = app.preview["request"]["params"]["suite"] = suite
    names = [f"case-{i}" for i in range(14)]
    app.study["claims_matrix"] = {
        "suite_name": suite,
        "rows": [{"task_slug": name} for name in names],
    }
    observed = {
        "state": "eligible",
        "upper": 0.123,
        "tested": 28,
        "references": 14,
        "suiteDigest": "a" * 64,
    }
    app.history = [
        {
            "kind": "known_answer",
            "status": "succeeded",
            "runId": "789",
            "grader": observed,
        }
    ]
    snapshot = {
        "state": "ready",
        "installed": names,
        "suiteDigest": "3" * 64,
        "inputsDigest": "d" * 64,
        "release": "e" * 64,
    }
    read = app.get
    app.get = lambda path, params=None: {**read(path, params), "benchmark": snapshot}
    with pytest.raises(CliError, match="known-answer check does not match"):
        launch(args("calibration"), app)
    assert not app.posts
    observed["suiteDigest"] = app.card["study_binding"]["study_suite_digest"] = (
        snapshot["suiteDigest"]
    )

    def changed():
        observed["suiteDigest"] = "9" * 64
        return "launch calibration"

    monkeypatch.setattr("builtins.input", changed)
    with pytest.raises(CliError, match="known-answer check does not match"):
        launch(args("calibration"), app)
    assert len(app.posts) == 1 and app.posts[0][0].endswith("/prepare")


def test_deterministic_check_and_calibration_are_separate(monkeypatch):
    monkeypatch.setattr("builtins.input", lambda: "launch known answer")
    assert (
        launch(args("known_answer"), Broker("known_answer", 0))["kind"]
        == "known_answer"
    )
    consistency = Broker("calibration", 4.51)
    with pytest.raises(CliError, match="known-answer"):
        launch(args("calibration"), consistency)
    assert not consistency.posts
    consistency.history = [
        {
            "kind": "known_answer",
            "status": "succeeded",
            "runId": "789",
            "grader": {
                "state": "eligible",
                "upper": 0.123,
                "tested": 28,
                "references": 14,
            },
        }
    ]
    monkeypatch.setattr("builtins.input", lambda: "launch calibration")
    launch(args("calibration"), consistency)
    assert len(consistency.posts) == 2
    assert "acknowledge_unknown_cost" not in consistency.posts[-1][1]


def test_succeeded_does_not_override_an_insufficient_or_missing_grader_report():
    for check in [
        None,
        {"state": "insufficient_controls", "tested": 5},
        {"state": "eligible", "tested": 14, "upper": 0.23, "references": 13},
    ]:
        app = Broker("calibration")
        app.history = [
            {
                "kind": "known_answer",
                "runId": "789",
                "status": "succeeded",
                "grader": check,
            }
        ]
        with pytest.raises(CliError):
            launch(args("calibration"), app)
        assert not app.posts


def test_newer_consistency_run_cannot_use_a_previous_passing_receipt(monkeypatch):
    app = Broker(cost=1)
    app.history = [{"kind": "calibration", "status": "succeeded", "runId": "233"}]
    app.preview["calibrationRun"] = "job-232"
    with pytest.raises(CliError, match="matching receipt"):
        launch(args(), app)
    assert not app.posts
    app.preview["calibrationRun"] = "job-233"

    def another_round():
        app.history[0]["runId"] = "234"
        return "launch measurement"

    monkeypatch.setattr("builtins.input", another_round)
    with pytest.raises(CliError, match="matching receipt"):
        launch(args(), app)
    assert len(app.posts) == 1


def test_lost_submission_is_observed_without_reposting(monkeypatch):
    app = Broker(cost=1)
    original = app.post

    def dropped(path, payload):
        reply = original(path, payload)
        if path.endswith("/confirm"):
            app.history = [{"kind": "measurement", "status": "running", "runId": "123"}]
            raise CliError("connection dropped")
        return reply

    app.post = dropped
    monkeypatch.setattr("builtins.input", lambda: "launch measurement")
    receipt = launch(args(), app)
    assert receipt["state"] == "observed" and receipt["runId"] == "123"
    assert len(app.posts) == 2


@pytest.mark.parametrize(
    "tamper",
    [
        {"params_summary": "effort=low"},
        {"n_concurrent": 1},
        {"studio_once": False},
        {"task_count": 15},
        {"installed_inputs_digest": None},
        {"study_binding": {}},
        {"clicked_by": "someone@example.invalid"},
        {"requires_unknown_cost_ack": False},
        {"arms": []},
        {"has_invisible_unicode": True},
    ],
)
def test_drift_cannot_reach_confirm(tamper):
    broker = Broker()
    broker.card.update(tamper)
    with pytest.raises(CliError):
        launch(args(), broker)
    assert len(broker.posts) == 1


def test_uncertain_post_and_racing_confirm_do_not_relaunch(monkeypatch):
    broker = Broker(cost=2)
    broker.lost = True
    monkeypatch.setattr("builtins.input", lambda: "launch measurement")
    with pytest.raises(CliError, match="uncertain"):
        launch(args(), broker)
    assert len(broker.posts) == 2
    broker.history = [{"kind": "measurement", "status": "pending", "runId": None}]
    with pytest.raises(CliError, match="submission"):
        launch(args(), broker)
    assert len(broker.posts) == 2
    broker = Broker(cost=3)

    def other_client():
        broker.history = [{"kind": "measurement", "status": "running", "runId": "4242"}]
        return "launch measurement"

    monkeypatch.setattr("builtins.input", other_client)
    with pytest.raises(CliError, match="submission"):
        launch(args(), broker)
    assert len(broker.posts) == 1
