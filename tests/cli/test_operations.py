"""Terminal and browser use the same journal, including uncertain handoffs."""

import argparse
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from threading import Barrier, Event, Lock, current_thread
from types import SimpleNamespace

import pytest

from harnessops.errors import CliError
from harnessops.operations import follow_proofs
from harnessops.operations import (
    prepare,
    load_preparation,
    prove,
    cases,
    cancel,
    correct,
    recover,
    register,
)

SCOPE = {"studyId": "sample", "revision": 3}
NAMES = [f"case-{n:02}" for n in range(1, 15)]
STUDY = {
    "study_id": "sample",
    "revision_num": 3,
    "status": "card_locked",
    "value_card_digest": "d" * 64,
    "claims_matrix": {"rows": [{"task_slug": name} for name in NAMES]},
}
PARAMS = {
    "study_id": "sample",
    "preview": False,
    "minutes": None,
    "only": None,
    "case": None,
    "retry_interrupted": False,
    "no_repair": False,
    "format": "text",
    "non_interactive": False,
}


def parse(*tokens):
    parser = argparse.ArgumentParser()
    parser.set_defaults(format="text", non_interactive=False)
    register(parser.add_subparsers())
    return parser.parse_args(tokens)


def ref(n, *, copy=False, proof=False):
    num = n + (100 if copy else 0)
    item = {
        "taskSlug": NAMES[n - 1],
        "stagingId": f"stg-{num:024x}",
        "taskChecksum": f"{num:064x}",
    }
    if proof:
        item.update(run=1234 + n, proofId=f"proof-{'2' * 20}-{num:032x}")
    return item


def op(n, command, status, tasks, **extra):
    return {
        **SCOPE,
        "operationId": f"{n:064x}",
        "command": command,
        "status": status,
        "tasks": tasks,
        "version": 7,
        **extra,
    }


class App:
    def __init__(self, *ops):
        self.log = {
            "study": deepcopy(STUDY),
            "operations": list(ops),
            "draftDiscovery": "complete",
        }
        self.posts = []
        self.state = {"state": "missing", "installed": []}
        self.success = False

    def get(self, url, params=None):
        if url.endswith("experience"):
            return self.log
        if url.endswith("sample"):
            assert params == {"benchmark": 1}
            return {"study": STUDY, "canEdit": True, "benchmark": self.state}
        if "/tasks/" in url:
            return {
                "studyId": "sample",
                "expectedRevision": 3,
                "taskSlug": url.split("/")[-1],
                "files": [{"path": "solution/solve.sh", "content": "previous"}],
            }
        if "/runs/" in url:
            assert set(params) == {"taskSlug", "stagingId", "taskChecksum", "proofId"}
            return {
                "run": int(url.split("/")[-1]),
                "job": "generate",
                "state": "TERMINATED",
                "result": "SUCCESS" if self.success else "RUN_EXECUTION_ERROR",
                "studioCorrectable": not self.success,
                "studioVerified": False,
                "generateSummary": {
                    "genId": params["proofId"],
                    "taskSlug": params["taskSlug"],
                    "status": "passed" if self.success else "failed_proof",
                    "proofPassed": self.success,
                },
            }
        raise AssertionError(url)

    def post(self, url, body, headers=None):
        self.posts.append((url, body, headers))
        if url.endswith("operations"):
            return {
                "operation": op(7, body["command"]["kind"], "running", []),
                "replayed": False,
            }
        if url.endswith("corrections"):
            index = NAMES.index(body["proof"]["taskSlug"]) + 1
            return {
                "operation": op(
                    8,
                    "prepare",
                    "ready",
                    [ref(index, copy=True)],
                    corrects=body["proof"],
                )
            }
        if url.endswith("cancel"):
            return {"operation": op(1, "prepare", "cancelled", [])}
        raise AssertionError(url)


def test_prepare_offers_only_reviewed_checksum_corrections_and_stops_before_proof(monkeypatch):
    proofs = [ref(i, proof=True) for i in range(1, 3)]
    app = App(op(2, "prove", "submitted", proofs), op(1, "prepare", "ready", [ref(1), ref(2)]))
    updates = [{"proof": p, "proposedChecksum": ref(i, copy=True)["taskChecksum"]} for i, p in enumerate(proofs, 1)]
    app.log["questionUpdates"] = updates
    with pytest.raises(CliError):
        prepare(SimpleNamespace(**PARAMS), app)
    for row in app.log["study"]["claims_matrix"]["rows"]:
        row["protected_answer"] = {"question_id": row["task_slug"]}
    progress, wait, advice = follow_proofs(app, app.log, "sample", set())
    assert wait is None and "eval prepare sample" in advice and progress["submitted"] == 2
    altered = {**updates[1], "proof": {**updates[1]["proof"], "run": 1}}
    app.log["questionUpdates"] = [updates[0], altered]
    with pytest.raises(CliError):
        prepare(SimpleNamespace(**PARAMS), app)
    app.log["questionUpdates"] = updates
    preview = prepare(SimpleNamespace(**{**PARAMS, "preview": True}), app)
    assert preview["state"] == "review" and not app.posts
    monkeypatch.setattr("builtins.input", lambda: "update 2 cases")
    assert prepare(SimpleNamespace(**PARAMS), app)["next"] == "eval prove sample"
    assert [r[:2] for r in app.posts] == [
        ("/api/cc/studies/sample/corrections", {"revision": 3, **update}) for update in updates
    ]


def test_close_after_five_then_resume_only_outstanding(monkeypatch):
    first = op(
        1,
        "prepare",
        "paused",
        [ref(i) for i in range(1, 6)],
        failures=[{"taskSlug": NAMES[5], "category": "draft_interrupted"}],
    )
    app = App(first)
    app.log["unstartedDrafts"] = NAMES[6:]
    settings = SimpleNamespace(**PARAMS)
    with pytest.raises(CliError, match="charged"):
        prepare(settings, app)
    settings.retry_interrupted = True
    settings.non_interactive = True
    assert prepare(settings, app)["state"] == "review"
    assert not app.posts
    settings.non_interactive = False
    monkeypatch.setattr("builtins.input", lambda: "prepare 9 cases")
    assert prepare(settings, app)["state"] == "running"
    [(url, payload, headers)] = app.posts
    assert url == "/api/cc/studies/sample/operations" and payload["checkpoint"] == 1
    assert headers == {"Prefer": "respond-async", "X-CAP-Checkpoint": "1"}
    assert payload["resumeFrom"] == first["operationId"]
    assert payload["command"]["taskSlugs"] == NAMES[5:]
    batch = payload["command"]["batch"]
    assert batch["maxDrafts"] == batch["maxRepairs"] == 9
    assert batch["continueAfterDisconnect"] and batch["acceptUnknownCost"]
    assert batch["retryTaskSlugs"] == [NAMES[5]] and batch["resumeVersion"] == 7
    assert batch["criteriaDigest"] == STUDY["value_card_digest"]


def test_fully_installed_does_not_regenerate():
    app = App()
    app.state = {"state": "ready", "installed": NAMES}
    assert prepare(SimpleNamespace(**PARAMS), app)["state"] == "installed"
    assert not app.posts


@pytest.mark.parametrize("resume", [False, True])
@pytest.mark.parametrize(
    "state,installed,message",
    [
        ("destination_conflict", [], "already in use"),
        ("different", [], "scoring rules differ"),
        ("ready", NAMES, "overlap"),
        ("partial", [NAMES[-1]], "overlap"),
    ],
)
def test_proof_rechecks_the_destination_before_review(resume, state, installed, message):
    saved = op(1, "prepare", "ready", [ref(i) for i in range(1, 15)])
    app = App(saved)
    if resume:
        app.log["operations"].insert(0, op(2, "prove", "cancelled", [ref(1, proof=True)]))
        app.log["resumableProofs"] = [ref(i) for i in range(2, 15)]
    app.state = {"state": state, "installed": installed}
    with pytest.raises(CliError, match=message):
        prove(parse("prove", "sample", "--preview"), app)
    assert not app.posts


@pytest.mark.parametrize("only", [None, [NAMES[0]]])
def test_early_proof_cannot_strand_the_remaining_nine_cases(only):
    app = App(op(1, "prepare", "paused", [ref(n) for n in range(1, 6)]))
    with pytest.raises(CliError, match="9 remaining"):
        prove(SimpleNamespace(**{**PARAMS, "only": only}), app)
    assert not app.posts


@pytest.mark.parametrize(
    "flags",
    [
        ("--no-repair",),
        ("--minutes", "5"),
        ("--minutes", "55"),
        ("--no-repair", "--minutes", "5"),
    ],
)
def test_replacement_refuses_unsupported_limits_before_review(flags):
    app = App(op(1, "prepare", "reconcile", [ref(1)]))
    app.log.update(pendingUploads=[ref(2)], replaceableDrafts=[NAMES[1]])
    args = parse("prepare", "sample", "--replace-unconfirmed", NAMES[1], *flags)
    with pytest.raises(CliError, match="up to one repair") as caught:
        prepare(args, app)
    assert caught.value.code == 2
    assert not app.posts


@pytest.mark.parametrize(
    "flags,minutes,repairs", [((), 55, 14), (("--no-repair", "--minutes", "5"), 5, 0)]
)
def test_batch_preview_still_honors_limits(flags, minutes, repairs):
    app = App()
    args = parse("prepare", "sample", "--preview", *flags)
    before = datetime.now(timezone.utc).replace(microsecond=0)
    detail = prepare(args, app)["review"]
    batch = detail["batch"]
    expiry = datetime.fromisoformat(batch["expiresAt"].replace("Z", "+00:00"))
    start = expiry - timedelta(minutes=minutes)
    assert before <= start <= datetime.now(timezone.utc)
    assert batch["maxRepairs"] == repairs
    assert ("Repairs are disabled" in detail["limits"]) == (repairs == 0)
    assert not app.posts


def test_a_partial_upload_can_be_replaced_only_after_separate_consent(monkeypatch):
    app = App(op(1, "prepare", "reconcile", [ref(1)]))
    app.log.update(pendingUploads=[ref(2)], replaceableDrafts=[NAMES[1]])
    params = SimpleNamespace(**PARAMS, replace_unconfirmed=NAMES[0])
    with pytest.raises(CliError):
        prepare(params, app)
    assert not app.posts
    params = parse("prepare", "sample", "--replace-unconfirmed", NAMES[1], "--preview")
    details = prepare(params, app)["review"]
    assert (
        details["case"] == NAMES[1]
        and details["maxDrafts"] == details["maxRepairs"] == 1
    )
    assert "no custom time limit" in details["limits"]
    assert not app.posts
    params.preview = False
    monkeypatch.setattr("builtins.input", lambda: "replace case-02")
    prepare(params, app)
    assert app.posts[0][1]["command"] == {
        "kind": "prepare",
        "taskSlugs": ["case-02"],
        "replaceUnconfirmed": True,
    }


@pytest.mark.parametrize("failed", [1, 3])
def test_correct_then_prove_only_copy_then_resume_outstanding(
    tmp_path, monkeypatch, failed
):
    name = NAMES[failed - 1]
    remaining = [ref(n) for n in range(failed + 1, 15)]
    saved = op(1, "prepare", "ready", [ref(n) for n in range(1, 15)])
    interrupted = op(
        2, "prove", "failed", [ref(n, proof=True) for n in range(1, failed + 1)]
    )
    app = App(interrupted, saved)
    app.log["resumableProofs"] = deepcopy(remaining)
    edits = tmp_path / "edits.json"
    edits.write_text('{"solution/solve.sh":"corrected answer"}')
    answers = iter(
        [f"correct {name}", "prove 1 cases", f"prove {len(remaining)} cases"]
    )
    monkeypatch.setattr("builtins.input", lambda: next(answers))
    args = parse("correct", "sample", "--case", name, "--edits", str(edits))
    assert correct(args, app)["next"] == f"eval prove sample --case {name}"
    assert app.posts[0][1]["proof"] == ref(failed, proof=True)
    copy = ref(failed, copy=True)
    app.log["operations"].insert(
        0, op(8, "prepare", "ready", [copy], corrects=ref(failed, proof=True))
    )
    assert prove(parse("prove", "sample", "--case", name), app)["state"] == "running"
    assert app.posts[1][1] == {
        "revision": 3,
        "command": {"kind": "prove", "tasks": [copy]},
        "resumeFrom": interrupted["operationId"],
    }
    corrected = op(
        7, "prove", "submitted", [{**ref(failed, copy=True, proof=True), "run": 5010}]
    )
    app.log["operations"].insert(0, corrected)
    for submitted in NAMES[:failed]:
        with pytest.raises(CliError, match="unsubmitted"):
            prove(parse("prove", "sample", "--case", submitted), app)
    app.log["resumableProofs"][0]["taskChecksum"] = "0" * 64
    with pytest.raises(CliError, match="changed"):
        prove(parse("prove", "sample", "--preview"), app)
    app.log["resumableProofs"] = deepcopy(remaining)
    assert (
        prove(parse("prove", "sample", "--preview"), app)["review"]["cases"]
        == remaining
    )
    assert len(app.posts) == 2
    prove(parse("prove", "sample"), app)
    assert app.posts[2][1] == {
        "revision": 3,
        "command": {"kind": "prove", "tasks": remaining},
        "resumeFrom": corrected["operationId"],
    }
    assert app.posts[2][2] == {"Prefer": "respond-async"}


def interrupted_subset():
    saved = op(1, "prepare", "ready", [ref(n) for n in range(1, 7)])
    stopped = op(2, "prove", "failed", [ref(n, proof=True) for n in (1, 2)])
    corrected = op(
        3, "prepare", "ready", [ref(2, copy=True)], corrects=ref(2, proof=True)
    )
    app = App(corrected, stopped, saved)
    app.log["study"]["claims_matrix"]["rows"] = STUDY["claims_matrix"]["rows"][:6]
    app.log["resumableProofs"] = [ref(n) for n in (3, 4, 5)]
    return app


def test_resume_excludes_sixth_case_then_reviews_it_separately(monkeypatch):
    app = interrupted_subset()
    stopped = app.log["operations"][1]
    answers = iter(["prove 1 cases", "prove 3 cases", "prove 1 cases"])
    monkeypatch.setattr("builtins.input", lambda: next(answers))
    preview = parse("prove", "sample", "--preview")
    assert prove(preview, app)["review"]["cases"] == [ref(2, copy=True)]
    assert not app.posts
    prove(parse("prove", "sample", "--case", NAMES[1]), app)
    assert app.posts[0][1] == {
        "revision": 3,
        "resumeFrom": stopped["operationId"],
        "command": {"kind": "prove", "tasks": [ref(2, copy=True)]},
    }
    latest = op(
        4, "prove", "submitted", [{**ref(2, copy=True, proof=True), "run": 5010}]
    )
    app.log["operations"].insert(0, latest)
    review = prove(preview, app)["review"]
    assert review["cases"] == [ref(n) for n in (3, 4, 5)]
    assert review["deferredCases"] == [NAMES[5]]
    assert len(app.posts) == 1
    prove(parse("prove", "sample"), app)
    assert app.posts[1][1] == {
        "revision": 3,
        "resumeFrom": latest["operationId"],
        "command": {"kind": "prove", "tasks": review["cases"]},
    }
    app.log["operations"].insert(
        0, op(5, "prove", "submitted", [ref(n, proof=True) for n in (3, 4, 5)])
    )
    del app.log["resumableProofs"]
    assert prove(preview, app)["review"]["cases"] == [ref(6)]
    assert len(app.posts) == 2
    prove(parse("prove", "sample"), app)
    assert app.posts[2][1] == {
        "revision": 3,
        "command": {"kind": "prove", "tasks": [ref(6)]},
    }
    app.log["operations"].insert(0, op(6, "prove", "submitted", [ref(6, proof=True)]))
    with pytest.raises(CliError, match="unsubmitted"):
        prove(preview, app)
    assert len(app.posts) == 3


@pytest.mark.parametrize("selected", [(3, 6), (6,)])
def test_explicit_proof_never_silently_changes_the_selection(selected):
    app = interrupted_subset()
    app.log["operations"].insert(
        0, op(4, "prove", "submitted", [ref(2, copy=True, proof=True)])
    )
    flags = [arg for n in selected for arg in ("--case", NAMES[n - 1])]
    with pytest.raises(CliError, match="separately"):
        prove(parse("prove", "sample", "--preview", *flags), app)
    assert not app.posts


@pytest.mark.parametrize("status", ["failed", "cancelled", "submitted"])
def test_explicit_subset_keeps_the_latest_proof_id_and_excludes_other_work(
    monkeypatch, status
):
    app = interrupted_subset()
    latest = op(4, "prove", status, [ref(2, copy=True, proof=True)])
    app.log["operations"].insert(0, latest)
    monkeypatch.setattr("builtins.input", lambda: "prove 1 cases")
    prove(parse("prove", "sample", "--case", NAMES[3]), app)
    assert app.posts[0][1] == {
        "revision": 3,
        "resumeFrom": latest["operationId"],
        "command": {"kind": "prove", "tasks": [ref(4)]},
    }


@pytest.mark.parametrize("status", ["cancelled", "failed"])
def test_finished_subset_leaves_thirteen_fresh_proofs_without_resume(
    monkeypatch, status
):
    saved = op(1, "prepare", "ready", [ref(n) for n in range(1, 15)])
    stopped = op(2, "prove", status, [ref(1, proof=True)])
    app = App(stopped, saved)
    remaining = [ref(n) for n in range(2, 15)]
    assert (
        prove(parse("prove", "sample", "--preview"), app)["review"]["cases"]
        == remaining
    )
    with pytest.raises(CliError, match="unsubmitted"):
        prove(parse("prove", "sample", "--case", NAMES[0]), app)
    assert not app.posts
    monkeypatch.setattr("builtins.input", lambda: "prove 13 cases")
    prove(parse("prove", "sample"), app)
    assert app.posts[0][1] == {
        "revision": 3,
        "command": {"kind": "prove", "tasks": remaining},
    }


@pytest.mark.parametrize("status", ["cancelled", "failed"])
def test_new_correction_and_unrequested_sibling_are_fresh_after_a_closed_subset(
    monkeypatch, status
):
    app = interrupted_subset()
    app.log["operations"][1]["status"] = status
    app.log["resumableProofs"] = []
    monkeypatch.setattr("builtins.input", lambda: "prove 1 cases")
    prove(parse("prove", "sample", "--case", NAMES[1]), app)
    assert app.posts[0][1] == {
        "revision": 3,
        "command": {"kind": "prove", "tasks": [ref(2, copy=True)]},
    }
    app.log["operations"].insert(
        0, op(4, "prove", status, [ref(2, copy=True, proof=True)])
    )
    prove(parse("prove", "sample", "--case", NAMES[5]), app)
    assert app.posts[1][1] == {
        "revision": 3,
        "command": {"kind": "prove", "tasks": [ref(6)]},
    }


@pytest.mark.parametrize(
    "outstanding",
    [None, [ref(1)], [ref(3), ref(3)], [ref(3, copy=True)], [ref(4, proof=True)]],
)
def test_invalid_continuation_does_not_fall_back_to_fresh_work(outstanding):
    app = interrupted_subset()
    app.log["resumableProofs"] = outstanding
    with pytest.raises(CliError, match="changed"):
        prove(parse("prove", "sample", "--preview"), app)
    assert not app.posts


@pytest.mark.parametrize("status", ["running", "reconcile"])
def test_unresolved_submission_stays_read_only(status):
    app = interrupted_subset()
    app.log["operations"].insert(0, op(4, "prove", status, []))
    with pytest.raises(CliError):
        prove(parse("prove", "sample", "--preview"), app)
    assert not app.posts


def test_cancellation_with_missing_receipt_holds_only_its_exact_package(monkeypatch):
    saved = op(1, "prepare", "ready", [ref(n) for n in range(1, 15)])
    cancelled = op(2, "prove", "cancelled", [])
    cancelled["latestEvent"] = {
        "phase": "cancelled",
        "category": "uncertain",
        "operationId": cancelled["operationId"],
        "version": cancelled["version"],
        **ref(1),
    }
    app = App(cancelled, saved)
    with pytest.raises(CliError, match="missing receipt"):
        prove(parse("prove", "sample", "--case", NAMES[0]), app)
    preview = parse("prove", "sample", "--preview")
    review = prove(preview, app)["review"]
    assert review["awaitingProofReceipts"] == NAMES[:1]
    assert review["cases"] == [ref(n) for n in range(2, 15)]
    assert not app.posts
    monkeypatch.setattr("builtins.input", lambda: "prove 13 cases")
    prove(parse("prove", "sample"), app)
    assert app.posts[0][1] == {
        "revision": 3,
        "command": {"kind": "prove", "tasks": review["cases"]},
    }
    app.log["operations"].insert(
        0, op(3, "prove", "submitted", [ref(n, proof=True) for n in range(2, 15)])
    )
    with pytest.raises(CliError, match="missing receipt"):
        prove(preview, app)
    cancelled["tasks"] = [ref(1, proof=True)]
    with pytest.raises(CliError, match="unsubmitted"):
        prove(preview, app)
    assert len(app.posts) == 1


def test_nonce_poll_cannot_dispatch_and_cancel_is_versioned(monkeypatch):
    app = App(op(1, "prepare", "running", []))
    args = SimpleNamespace(**PARAMS)
    with pytest.raises(CliError, match="Already"):
        prepare(args, app)
    assert not app.posts
    monkeypatch.setattr("builtins.input", lambda: "stop dispatch")
    assert cancel(args, app)["state"] == "cancelled"
    assert app.posts[0][1] == {"revision": 3, "version": 7}


def test_repeat_submission_requires_exact_failed_predecessor_and_new_copy(monkeypatch):
    old = [ref(i) for i in range(1, 15)]
    first = op(1, "prepare", "ready", old)
    verification = op(
        2, "prove", "submitted", [ref(i, proof=True) for i in range(1, 15)]
    )
    app = App(verification, first)
    settings = SimpleNamespace(**PARAMS)
    with pytest.raises(CliError, match="unsubmitted"):
        prove(settings, app)
    assert not app.posts
    correction = op(
        3, "prepare", "ready", [ref(3, copy=True)], corrects=ref(3, proof=True)
    )
    app.log["operations"].insert(0, correction)
    monkeypatch.setattr("builtins.input", lambda: "prove 1 cases")
    assert prove(settings, app)["state"] == "running"
    assert app.posts[0][1]["command"] == {"kind": "prove", "tasks": [ref(3, copy=True)]}
    correction["corrects"]["run"] += 8
    with pytest.raises(CliError):
        load_preparation(app, "sample")
    assert len(app.posts) == 1


def test_terminal_success_without_verified_receipt_is_withheld():
    app = App(
        op(2, "prove", "submitted", [ref(3, proof=True)]),
        op(1, "prepare", "ready", [ref(3)]),
    )
    app.success = True
    settings = SimpleNamespace(**PARAMS)
    settings.case = NAMES[2]
    assert cases(settings, app)["cases"][0]["proof"]["state"] == "unconfirmed"
    assert not app.posts


def test_correction_cannot_change_grader(tmp_path, monkeypatch):
    app = App(
        op(2, "prove", "submitted", [ref(3, proof=True)]),
        op(1, "prepare", "ready", [ref(3)]),
    )
    settings = SimpleNamespace(**PARAMS)
    settings.case = NAMES[2]
    settings.edits = tmp_path / "edits.json"
    settings.edits.write_text('{"tests/test.sh":"exit 0"}')
    with pytest.raises(CliError):
        correct(settings, app)
    assert not app.posts
    settings.edits.write_text('{"solution/solve.sh":"another synthetic answer"}')
    monkeypatch.setattr("builtins.input", lambda: "correct case-03")
    assert correct(settings, app)["state"] == "saved"
    assert app.posts[0][1]["proof"] == ref(3, proof=True)


def test_pending_upload_can_only_be_recovered_by_its_recorded_id(monkeypatch):
    app = App(op(1, "prepare", "reconcile", []))
    app.log["pendingUploads"] = [ref(4)]
    settings = SimpleNamespace(**PARAMS)
    settings.upload = ["case-04=" + ref(5)["stagingId"]]
    with pytest.raises(CliError):
        recover(settings, app)
    assert not app.posts
    settings.upload = ["case-04=" + ref(4)["stagingId"]]
    monkeypatch.setattr("builtins.input", lambda: "attach cases")
    recover(settings, app)
    assert app.posts[0][1]["command"] == {
        "kind": "prepare",
        "taskSlugs": [NAMES[3]],
        "reuse": [ref(4)],
    }


def test_proof_reviews_overlap_in_threes_before_one_ordered_confirmation(monkeypatch):
    groups = [op(i, "prepare", "ready", [ref(n) for n in range(i, 15, 2)]) for i in (1, 2)]
    app = App(*groups)
    selected = [ref(n) for n in (6, 3, 5, 1, 7, 2, 4)]
    names = [task["taskSlug"] for task in selected]
    owner = {t["taskSlug"]: group["operationId"] for group in groups for t in group["tasks"]}
    caller = current_thread()
    lock, first_three, second_done = Lock(), Barrier(3, timeout=5), Event()
    active, finished = set(), []

    def get(path, params=None):
        item = App.get(app, path, params)
        if "/tasks/" not in path:
            return item
        name = item["taskSlug"]
        assert path == f"/api/cc/studies/sample/operations/{owner[name]}/tasks/{name}"
        with lock:
            active.add(name)
            assert len(active) <= 3
        if name in names[:3]:
            first_three.wait()
        if name == names[0]:
            assert second_done.wait(5)
        with lock:
            finished.append(name)
            active.remove(name)
        if name == names[1]:
            second_done.set()
        return item

    def confirm():
        assert current_thread() is caller and not active and not app.posts
        assert sorted(finished) == sorted(names) and finished.index(names[1]) < finished.index(names[0])
        return "prove 7 cases"

    def post(*args, **kwargs):
        assert current_thread() is caller and not active
        return App.post(app, *args, **kwargs)

    app.get, app.post = get, post
    monkeypatch.setattr("builtins.input", confirm)
    prove(SimpleNamespace(**{**PARAMS, "only": names}), app)
    [(_, body, _)] = app.posts
    assert body["command"] == {"kind": "prove", "tasks": selected}


@pytest.mark.parametrize("invalid", [
    {"studyId": "other"}, {"expectedRevision": 4}, {"taskSlug": NAMES[1]},
    {"files": []}, {"unobservable": True},
])
def test_first_invalid_review_stops_before_confirmation_or_more_reads(invalid, monkeypatch):
    app = App(op(1, "prepare", "ready", [ref(n) for n in range(1, 15)]))
    reviewed = []

    def get(path, params=None):
        item = App.get(app, path, params)
        if "/tasks/" in path:
            reviewed.append(item["taskSlug"])
            if item["taskSlug"] == NAMES[0]:
                item.update(invalid)
        return item

    app.get = get
    monkeypatch.setattr("builtins.input", lambda: pytest.fail("unexpected confirmation"))
    with pytest.raises(CliError, match="changed|observable"):
        prove(parse("prove", "sample"), app)
    assert NAMES[0] in reviewed and set(reviewed) <= set(NAMES[:3]) and not app.posts


def test_case_listing_keeps_study_order_and_limits_selected_reads():
    proofs = [ref(n, proof=True) for n in (5, 4, 2)]
    app = App(op(2, "prove", "submitted", proofs), op(1, "prepare", "ready", [ref(n) for n in (5, 4, 2)]))
    checked = []

    def get(path, params=None):
        if "/runs/" in path:
            checked.append(params["taskSlug"])
        return App.get(app, path, params)

    app.get = get
    rows = cases(parse("cases", "sample"), app)["cases"]
    assert [row["case"] for row in rows] == NAMES
    assert [row["proof"]["run"] for row in rows if "proof" in row] == [p["run"] for p in reversed(proofs)]
    checked.clear()
    [selected] = cases(parse("cases", "sample", "--case", NAMES[3]), app)["cases"]
    assert checked == [NAMES[3]] and selected["files"] and not app.posts


def test_watch_uses_receipt_order_and_caches_only_verified_predecessors():
    proofs = [ref(n, proof=True) for n in (4, 1, 3, 2, 5, 6)]
    app = App(op(2, "prove", "submitted", proofs), op(1, "prepare", "ready", [ref(n) for n in range(1, 7)]))
    cached = tuple(sorted(proofs[1].items()))
    old = tuple(sorted(ref(4, copy=True, proof=True).items()))
    cache = {cached, old}
    gate, later_done, checked = Barrier(3, timeout=5), Event(), []
    app.success = True

    def get(path, params):
        row = App.get(app, path, params)
        name = params["taskSlug"]
        checked.append(name)
        if name in (NAMES[3], NAMES[2], NAMES[1]):
            gate.wait()
        if name == NAMES[2]:
            assert later_done.wait(5)
            return row  # terminal, but no verified receipt
        if name == NAMES[1]:
            later_done.set()
        return {**row, "studioVerified": True}

    app.get = get
    progress, waiting, message = follow_proofs(app, app.log, "sample", cache)
    assert progress == {"submitted": 6, "verified": 2} and not waiting
    assert NAMES[2] in message and "unconfirmed" in message
    assert NAMES[0] not in checked and NAMES[5] not in checked and not app.posts
    assert cache == {cached, old, tuple(sorted(proofs[0].items()))}


def test_live_progress_waits_for_scoped_proofs_and_does_not_repoll_settled_jobs():
    app = App(
        op(2, "prove", "submitted", [ref(i, proof=True) for i in (1, 2)]),
        op(1, "prepare", "ready", [ref(1), ref(2)]),
    )
    requests = []

    def get(path, params):
        requests.append(path)
        ret = App.get(app, path, params)
        if params["taskSlug"] == NAMES[1] and requests.count(path) == 1:
            return {"job": "generate", "run": ret["run"], "state": "RUNNING"}
        return {**ret, "studioVerified": True}

    app.get = get
    app.success = True
    cache = set()
    progress, waiting, _ = follow_proofs(app, app.log, "sample", cache)
    assert progress == {"submitted": 2, "verified": 1} and waiting == "proof"
    progress, waiting, next_step = follow_proofs(app, app.log, "sample", cache)
    assert progress["verified"] == 2 and not waiting and "eval install" in next_step
    assert len(requests) == 3 and not app.posts
