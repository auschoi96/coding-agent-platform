"""Offline Studio installation protocol, through the public argparse handler."""

import argparse
import copy
import hashlib
import json
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from harnessops import install
from harnessops.errors import CliError


NAME = "forecast-study"
USER = "owner@example.invalid"
SUITE = "envs/prod/suites/forecast.yaml"
REPO = "studio-forecast-study"
NOTE = "Add proven tasks for study forecast-study revision 7"
# Golden values from the browser's suiteChangeId and plannedMetrics encodings.
CHANGE = "chg-batch-8f359bc9967cbcc4a73848e9873bf9600defecf8b9c25233"
METRIC = "01d74ba8ecb6c247bc49315af2fe0b8b863075f163322534b9174a0547ff9b80"
RELEASE, OLD, NEW = "b" * 64, "c" * 64, "d" * 64
BASE = f"/api/cc/change-sets/{CHANGE}"
RUNS = f"/api/cc/draft/changes/{CHANGE}/runs"
BENCH = "/api/cc/benchmarks"
ADOPTION = f"{BENCH}/adoption-proof"
PREVIEW = "/api/cc/draft/quick-preview"
CONFIRM = "/api/cc/draft/quick-confirm"
NOW = 1_800_000_000


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def adoption_digest(proof_id, staged, installed):
    # verifiedStudioProof hashes the compact JSON array in this order.
    return digest(json.dumps([proof_id, staged, installed], separators=(",", ":")))


def iso(seconds):
    return datetime.fromtimestamp(NOW + seconds, timezone.utc).isoformat().replace("+00:00", "Z")


def checksum(toml):
    tests = digest("data:" + digest("sample grader") + "\0name:verify.sh")
    return digest("data:" + digest(toml) + "\0name:task.toml\0\0dirhash:" + tests + "\0name:tests")


def file(path, text):
    return {
        "path": "evals/harbor/" + path,
        "op": "add",
        "mode": "100644",
        "sha256": digest(text),
        "verified": True,
        "integrityMismatch": False,
        "binary": False,
        "truncated": False,
        "content": text,
    }


class Missing(CliError):
    status = 404


class Service:
    user = USER
    workspace_id = "123"

    def __init__(self):
        self.context = {"user": USER, "workspaceId": "123", "target": "prod", "catalog": "test_cat"}
        self.study = {
            "study_id": NAME,
            "owner_user": USER,
            "status": "card_locked",
            "revision_num": 7,
            "value_card_digest": "a" * 64,
            "environment": {"mode": "default_ubuntu"},
            "metrics": [
                {
                    "schema_version": 1,
                    "template_id": "tests",
                    "name": "gap",
                    "description": "Gap",
                    "kind": "gating",
                    "direction": "higher_is_better",
                    "range": [0, 1],
                    "unit": None,
                    "source": "tests",
                }
            ],
            "claims_matrix": {
                "suite_name": SUITE,
                "rows": [
                    {
                        "task_slug": slug,
                        "origin": "uploaded",
                        "work_type": "Check " + slug,
                        "gating_reward_rule": "gap == 1",
                        "report_only_metrics": [],
                        "prompt_goal": "private brief",
                    }
                    for slug in ("north", "south")
                ],
            },
        }
        self.can_edit = True
        self.prepared, self.submitted, self.verdicts = {}, {}, {}
        self.staged, self.staged_files = [], {}
        suite = "environment:\n  force_build: true\ntasks:\n" + "".join(
            f'- path: "tasks/{REPO}/{slug}"\n' for slug in ("north", "south")
        )
        self.files = [file(SUITE, suite), file(SUITE[:-5] + ".profile.yaml", "anchors: []")]
        self.installed = {}
        for i, slug in enumerate(("north", "south"), 1):
            toml = f'[task]\nname = "{REPO}/{slug}"\n[metadata]\nsource_kind = "study-plan"\n'
            sid = "stg-" + str(i) * 24
            pid = "proof-" + "f" * 20 + "-" + str(i) * 32
            task = {"taskSlug": slug, "stagingId": sid, "taskChecksum": checksum(toml)}
            self.prepared[slug] = task
            self.submitted[slug] = {**task, "proofId": pid, "run": i}
            self.staged.append({**task, "taskName": f"{REPO}/{slug}", "suggestedRepo": REPO, "suggestedSlug": slug})
            self.staged_files[sid] = {**task, "studioGenerated": True, "files": [{"content": "private answer"}]}
            self.verdicts[i] = {
                "run": i,
                "job": "generate",
                "state": "TERMINATED",
                "result": "SUCCESS",
                "studioVerified": True,
                "generateSummary": {"genId": pid, "taskSlug": slug, "status": "passed", "proofPassed": True},
            }
            proven = toml + 'proof_status = "proven"\n'
            receipt = {
                "schema_version": 1,
                "task_repo": REPO,
                "task_slug": slug,
                "task_checksum": checksum(proven),
                "proof_id": pid,
                "oracle_passed": True,
                "nop_failed": True,
                "proven_at": iso(-300),
            }
            self.files += [
                file(f"envs/prod/proofs/{REPO}/{slug}.json", json.dumps(receipt)),
                file(f"tasks/{REPO}/{slug}/task.toml", proven),
                file(f"tasks/{REPO}/{slug}/tests/verify.sh", "sample grader"),
            ]
            self.installed[slug] = {
                "taskRepo": REPO,
                "taskSlug": slug,
                "taskRelPath": f"tasks/{REPO}/{slug}",
                "taskName": f"{REPO}/{slug}",
                "taskChecksum": checksum(proven),
                "studioAdoptionDigest": adoption_digest(pid, task["taskChecksum"], receipt["task_checksum"]),
                "studioMetricsDigest": METRIC,
                "proofStatus": "proven",
                "oraclePassed": True,
                "nopFailed": True,
            }
        self.suites = {
            "studioInventory": "forecast",
            "activeEvalSuite": "suites/calibrated.yaml",
            "suites": [],
            "customTasks": [],
            "installInputsDigest": OLD,
            "installRelease": RELEASE,
            "problem": None,
            "proofQueryError": None,
        }
        self.files.sort(key=lambda f: f["path"])
        self.history = [
            {
                **{k: r[k] for k in ("run", "taskSlug", "proofId", "stagingId")},
                "state": "TERMINATED",
                "result": "SUCCESS",
                "proofPassed": True,
            }
            for r in self.submitted.values()
        ]
        self.truncated = False
        self.adoption_proofs = {
            r["run"]: {**r, "proofPassed": True, "state": "TERMINATED", "result": "SUCCESS"}
            for r in self.submitted.values()
        }
        self.active_draft = None
        self.detail = None
        self.preview = {
            "action": "draft_benchmark_task",
            "changeId": CHANGE,
            "installedDigest": OLD,
            "baseRelease": RELEASE,
            "proposalToken": "opaque-proposal",
            "touchesAccess": False,
            "expiresAt": iso(60),
            "params": {
                "changeId": CHANGE,
                "mode": "import_task",
                "suiteName": "forecast",
                "taskRepo": REPO,
                "taskSlug": "north",
                "batchTaskCount": 2,
                "note": NOTE,
            },
            "diffLines": [],
        }
        for slug in self.prepared:
            self.preview["diffLines"] += [
                {
                    "op": "add",
                    "file": f"evals/harbor/tasks/{REPO}/{slug}",
                    "oldValue": None,
                    "newValue": f"{REPO}/{slug}",
                    "accessImpact": False,
                    "path": "2 UTF-8 text files (96 B)",
                },
                {
                    "op": "add_unique",
                    "file": f"evals/harbor/{SUITE}",
                    "path": "tasks",
                    "oldValue": None,
                    "newValue": f"tasks/{REPO}/{slug}",
                    "accessImpact": False,
                },
            ]
        self.draft_run = {
            "run": 10,
            "state": "TERMINATED",
            "result": "SUCCESS",
            "changeId": CHANGE,
            "changeUrl": f"/change-sets/{CHANGE}",
            "refusedReason": None,
        }
        self.posts, self.prompts, self.reads = [], [], []
        self.accept = True
        self.on_review = lambda: None
        self.on_send = lambda step, receipt: receipt

    def populate(self, names):
        cases = [self.installed[n] for n in names]
        self.suites["customTasks"] = cases
        self.suites["suites"] = [
            {
                "suiteName": "forecast",
                "suitePath": SUITE,
                "isEditable": True,
                "group": "targeted",
                "isActiveDefault": False,
                "tasks": [c["taskRelPath"] for c in cases],
                "unprovenTasks": [],
            }
        ]

    def drafted(self):
        self.detail = {
            "user": USER,
            "jobRelease": RELEASE,
            "change": {
                "id": CHANGE,
                "note": f"by {USER}: {NOTE}",
                "files": [f["path"] for f in self.files],
                "status": "drafted",
                "upgrade": False,
                "base": {"release": RELEASE, "inputs": OLD},
                "tree": {"release": RELEASE, "inputs": NEW},
            },
            "record": {"status": "finished", "release": RELEASE, "inputsDigest": OLD, "appliedChange": None},
            "active": [],
            "approvals": [],
            "plan": None,
            "can": {"plan": None},
            "lastApply": None,
        }
        self.staged.clear()
        self.verdicts.clear()

    def planned(self, reader_scope=None):
        self.drafted()
        stages = {s: [] for s in ("core", "admin", "terraform", "telemetry", "evals")}
        stages["evals"] = ["update resources.jobs.cap_harbor_codex"]
        envelope = {
            "format": 1,
            "release": RELEASE,
            "base": [RELEASE, OLD],
            "tree": [RELEASE, NEW],
            "stages": {**stages, "evals": [["resources.jobs.cap_harbor_codex", "update"]]},
            **({"reader_scope_sha256": reader_scope} if reader_scope else {}),
        }
        self.envelope_sha = digest(json.dumps(envelope, sort_keys=True, separators=(",", ":")))
        self.detail["change"]["status"] = "planned"
        self.detail["can"].update(approve=None, apply="approve the latest plan first")
        self.detail["plan"] = {
            "run": 11,
            "state": "TERMINATED",
            "result": "SUCCESS",
            "envelopeSha": self.envelope_sha,
            "endedAt": (NOW - 60) * 1000,
            "approveBy": (NOW + 300) * 1000,
            "approvers": [USER],
            "approversProblem": None,
            "problem": None,
            "flags": ["add " + f["path"] for f in self.files],
            "stages": {
                s: {"counts": {"update": 1} if entries else {}, "deletes_and_replaces": [], "access": []}
                for s, entries in stages.items()
            },
            "envelopeStages": stages,
            **({"readerScopeSha": reader_scope} if reader_scope else {}),
        }

    def approved(self):
        self.planned()
        self.detail["change"]["status"] = "approved"
        self.detail["can"].update(approve="approved already", apply=None)
        self.detail["approvals"] = [
            {
                "approver": USER,
                "envelopeSha": self.envelope_sha,
                "byYou": True,
                "approvedAt": iso(-10),
                "expiresAt": iso(300),
                "verdictId": None,
            }
        ]

    def applied(self):
        self.approved()
        self.detail["change"]["status"] = "applied"
        self.detail["record"].update(appliedChange=CHANGE, inputsDigest=NEW)
        self.detail["lastApply"] = {
            "mode": "apply",
            "change": CHANGE,
            "run": 12,
            "state": "TERMINATED",
            "result": "SUCCESS",
        }
        self.suites["installInputsDigest"] = NEW
        self.populate(list(self.installed))

    def get(self, path, params=None):
        self.reads.append((path, params))
        if path == "/api/cc/context":
            return self.context
        if path == f"/api/cc/studies/{NAME}":
            return {"study": self.study, "canEdit": self.can_edit}
        if path == f"{BENCH}/suites":
            slug = self.study["claims_matrix"]["suite_name"].rsplit("/", 1)[1].removesuffix(".yaml")
            assert params == {"studioInventory": slug}
            return self.suites
        if path.startswith("/api/cc/change-sets/chg-batch-") and not self.detail:
            raise Missing("Not drafted")
        if path == BASE:
            return self.detail
        if path == f"{BENCH}/staged":
            return {"tasks": self.staged}
        if path == f"{BENCH}/proof-runs":
            return {"runs": self.history, **({"truncated": self.truncated} if self.truncated is not False else {})}
        if path.startswith(ADOPTION + "/"):
            assert set(params) == {"stagingId", "taskSlug", "taskChecksum"}
            assert all(isinstance(value, str) for value in params.values())
            run = int(path.rsplit("/", 1)[1])
            if run not in self.adoption_proofs:
                raise Missing("No verified proof for this caller and package")
            return self.adoption_proofs[run]
        if path.startswith(f"{BENCH}/staged-task/"):
            return self.staged_files[path.split("/")[-2]]
        if path.startswith(f"{BENCH}/runs/"):
            n = int(path.rsplit("/", 1)[1])
            assert params == {k: v for k, v in self.submitted[params["taskSlug"]].items() if k != "run"}
            return self.verdicts[n]
        if path == f"/api/cc/changes/{CHANGE}/files":
            return {"files": self.files, "changeId": CHANGE, "truncatedFileList": len(self.files) > 50}
        if path.startswith("/api/cc/draft/changes/") and path.endswith("/runs/active"):
            return self.active_draft or {"changeId": path.split("/")[-3], "run": None, "state": "absent"}
        if path == f"{RUNS}/10":
            return self.draft_run
        raise AssertionError(f"Unexpected read {path}")

    def post(self, path, payload, *, headers=None):
        self.posts.append((path, payload, headers))
        if path == PREVIEW:
            return self.preview
        if path == CONFIRM:
            self.drafted()
            result = {"runId": 10, "changeId": CHANGE}
        elif path == BASE + "/plan":
            self.planned()
            result = {"run": 11}
        elif path == BASE + "/approve":
            self.approved()
            result = {"approved": CHANGE, "plan_run": 11, "sha256": self.envelope_sha, "verdict": None}
        elif path == BASE + "/apply":
            self.applied()
            result = {"run": 12}
        else:
            raise AssertionError(f"Unexpected request {path}")
        return self.on_send(path, result)


@pytest.fixture()
def install_cli(monkeypatch):
    service = Service()
    parser = argparse.ArgumentParser()
    install.register(parser.add_subparsers(required=True))

    def review_action(args, label, details, phrase):
        service.prompts.append((label, details, phrase))
        service.on_review()
        monkeypatch.setattr("builtins.input", lambda: phrase if service.accept else "yes")
        return original_review(args, label, details, phrase)

    def invoke(step=None, *rest, non_interactive=False, fmt="text"):
        argv = ["install", NAME] + (["--step", step] if step else []) + list(rest)
        args = parser.parse_args(argv)
        args.non_interactive, args.format, args.profile = non_interactive, fmt, "team"
        return args.handler(args, service)

    original_review = install.review
    monkeypatch.setattr(install, "review", review_action)
    monkeypatch.setattr(install, "time", SimpleNamespace(time=lambda: NOW))
    monkeypatch.setattr(
        install,
        "_load_preparation",
        lambda client, name: copy.deepcopy((service.study, service.prepared, service.submitted)),
    )
    return service, invoke


def test_reader_scope_binding_for_existing_opted_in_warehouse(install_cli):
    service, invoke = install_cli
    service.planned(reader_scope="f" * 64)
    assert invoke()["nextStep"] == "approve"
    service.detail["plan"]["readerScopeSha"] = "e" * 64
    with pytest.raises(CliError):
        invoke("approve")
    del service.detail["plan"]["readerScopeSha"]
    with pytest.raises(CliError):
        invoke("approve")
    assert not service.posts


def test_separate_draft_plan_approval_apply_and_read_only_reconnect(install_cli, capsys):
    service, invoke = install_cli
    report = invoke()
    assert report["changeId"] == CHANGE and report["nextStep"] == "draft"
    assert all(t["scoringDigest"] == METRIC and t["proof"] == "passed" for t in report["tasks"])
    assert not service.posts and not service.prompts
    assert invoke("draft")["run"] == 10
    preview, confirmation = service.posts
    assert preview == (
        PREVIEW,
        {
            "kind": "draft_benchmark_task",
            "changeId": CHANGE,
            "note": NOTE,
            "tasks": [
                {
                    "taskRepo": REPO,
                    "taskSlug": s,
                    "proofId": p["proofId"],
                    "stagingId": p["stagingId"],
                    "overwriteTask": False,
                    "workType": "Check " + s,
                    "suiteName": "forecast",
                }
                for s, p in service.submitted.items()
            ],
        },
        {"X-CC-Action": "draft-quick-preview"},
    )
    assert confirmation == (CONFIRM, {"proposalToken": "opaque-proposal"}, {"X-CC-Action": "draft-quick-confirm"})
    assert invoke("status", "--draft-run", "10")["nextStep"] == "plan"
    assert len(service.posts) == 2
    assert invoke("plan", "--draft-run", "10")["run"] == 11
    assert service.posts[-1] == (BASE + "/plan", {}, {"X-CC-Action": "plan"})
    assert invoke("approve")["state"] == "approved"
    assert service.posts[-1] == (
        BASE + "/approve",
        {"sha256": service.envelope_sha, "plan_run": "11"},
        {"X-CC-Action": "approve"},
    )
    assert invoke()["nextStep"] == "apply"
    assert len(service.posts) == 4
    assert invoke("apply")["run"] == 12
    assert service.posts[-1] == (BASE + "/apply", {"plan_run": "11"}, {"X-CC-Action": "apply"})
    final = invoke("status")
    assert final["state"] == "applied" and final["nextStep"] is None and final["applyRun"] == 12
    assert final["adoptedChecksums"] == final["installedChecksums"]
    assert final["adoptedChecksums"]["north"] != service.prepared["north"]["taskChecksum"]
    assert len(service.posts) == 5
    assert [p.split()[0] for _, _, p in service.prompts] == ["draft", "plan", "approve", "apply"]
    assert all(f" {NAME} r7 " in p and card["valueCardDigest"] == "a" * 64 for _, card, p in service.prompts)
    public = capsys.readouterr().err + json.dumps([final, service.prompts])
    for hidden in ("opaque-proposal", "private brief", "private answer", "sample grader"):
        assert hidden not in public


STEPS = [(None, "draft"), ("drafted", "plan"), ("planned", "approve"), ("approved", "apply")]


@pytest.mark.parametrize("state,step", STEPS)
def test_automation_json_and_blanket_yes_never_authorize(install_cli, state, step):
    service, invoke = install_cli
    if state:
        getattr(service, state)()
    assert invoke(step, non_interactive=True)["state"] == "review"
    assert invoke(step, fmt="json")["state"] == "review"
    assert service.posts == []
    service.accept = False
    assert invoke(step)["state"] == "declined"
    assert [p[0] for p in service.posts] == ([PREVIEW] if step == "draft" else [])
    with pytest.raises(SystemExit):
        invoke(step, "--yes")


@pytest.mark.parametrize("state,step", STEPS)
@pytest.mark.parametrize("lost", ["timeout", "malformed"])
def test_uncertain_sends_never_repeat_or_advance(install_cli, state, step, lost):
    service, invoke = install_cli
    if state:
        getattr(service, state)()

    def lose_response(path, receipt):
        if lost == "timeout":
            raise TimeoutError("sensitive upstream details")
        return {}

    service.on_send = lose_response
    with pytest.raises(CliError, match="No retry") as caught:
        invoke(step)
    assert "sensitive" not in str(caught.value)
    assert len([p for p in service.posts if p[0] != PREVIEW]) == 1
    assert invoke("status")["nextStep"] != step
    with pytest.raises(CliError):
        invoke(step)
    assert len([p for p in service.posts if p[0] != PREVIEW]) == 1


def test_lost_confirmation_recovers_queued_draft_without_a_change_or_second_post(install_cli):
    service, invoke = install_cli
    normal_post = service.post

    def queue_then_lose_reply(path, payload, *, headers):
        if path != CONFIRM:
            return normal_post(path, payload, headers=headers)
        service.posts.append((path, payload, headers))
        service.active_draft = {"changeId": CHANGE, "run": 10, "state": "QUEUED", "result": None, "changeUrl": None}
        raise TimeoutError("lost after dispatch")

    service.post = queue_then_lose_reply
    with pytest.raises(CliError, match="No retry"):
        invoke("draft")
    assert service.detail is None and service.staged
    status = invoke("status")
    assert status["state"] == "running" and status["draftRun"] == 10 and status["nextStep"] is None
    with pytest.raises(CliError):
        invoke("draft")
    assert [call[0] for call in service.posts] == [PREVIEW, CONFIRM]
    assert (RUNS + "/active", None) in service.reads
    service.drafted()
    assert invoke("status", "--draft-run", "10")["nextStep"] == "plan"
    assert (RUNS + "/10", None) in service.reads
    assert not any(path.startswith("/api/cc/draft/runs/") for path, _ in service.reads)


def test_queued_during_human_review_revokes_new_confirmation(install_cli):
    service, invoke = install_cli
    service.on_review = lambda: setattr(
        service, "active_draft", {"changeId": CHANGE, "run": 10, "state": "RUNNING", "result": None}
    )
    with pytest.raises(CliError):
        invoke("draft")
    assert [call[0] for call in service.posts] == [PREVIEW]


def test_unavailable_scoped_status_never_falls_back_to_cleanup_watcher(install_cli):
    service, invoke = install_cli
    read = service.get

    def old_service(path, params=None):
        if path.startswith(RUNS + "/"):
            raise Missing("No scoped draft route")
        return read(path, params)

    service.get = old_service
    with pytest.raises(Missing):
        invoke("status", "--draft-run", "10")
    with pytest.raises(Missing):
        invoke("draft")
    assert not service.posts
    assert not any(path.startswith("/api/cc/draft/runs/") for path, _ in service.reads)


@pytest.mark.parametrize("state,step", STEPS)
def test_stale_revision_between_review_and_write(install_cli, state, step):
    service, invoke = install_cli
    if state:
        getattr(service, state)()
    service.on_review = lambda: service.study.update(revision_num=8)
    with pytest.raises(CliError):
        invoke(step)
    assert all(p[0] == PREVIEW for p in service.posts)


@pytest.mark.parametrize(
    "patch",
    [
        {"state": "RUNNING"},
        {"result": "FAILED"},
        {"run": True},
        {"job": "intake"},
        {"studioVerified": False},
        {"proofIssue": "passed_summary_only"},
        {"proofIssue": "summary_mismatch"},
        {"error": "secret response"},
        {"generateSummary": None},
        {"genId": "wrong"},
        {"taskSlug": "south"},
        {"proofPassed": 1},
        {"status": "failed_lint"},
        {"proofErrors": ["failed"]},
    ],
)
def test_a_submission_and_passing_log_are_insufficient(install_cli, patch):
    service, invoke = install_cli
    verdict = service.verdicts[1]
    if next(iter(patch)) in verdict["generateSummary"] or "proofErrors" in patch:
        verdict["generateSummary"].update(patch)
    else:
        verdict.update(patch)
    with pytest.raises(CliError):
        invoke("draft")
    assert not service.posts


@pytest.mark.parametrize(
    "mutation",
    [
        lambda c: c.context.update(user="other@example.invalid"),
        lambda c: c.context.update(workspaceId="456"),
        lambda c: c.context.update(target="dev"),
        lambda c: setattr(c, "can_edit", False),
        lambda c: c.study.update(status="draft"),
        lambda c: c.study.update(value_card_digest=None),
        lambda c: c.study["claims_matrix"]["rows"][0].update(origin="from_pr"),
        lambda c: c.study["claims_matrix"]["rows"][0].update(gating_reward_rule="gap == 0"),
        lambda c: c.submitted["north"].update(taskChecksum=NEW),
        lambda c: c.submitted["north"].update(run=2),
        lambda c: c.submitted["north"].update(proofId=c.submitted["south"]["proofId"]),
        lambda c: c.prepared["north"].update(stagingId=c.prepared["south"]["stagingId"]),
        lambda c: c.staged_files["stg-" + "1" * 24].update(taskChecksum=NEW),
        lambda c: c.staged[0].update(suggestedRepo="other"),
        lambda c: c.suites.update(activeEvalSuite="suites/forecast.yaml"),
        lambda c: c.suites.update(proofQueryError="missing"),
        lambda c: c.suites.update(installInputsDigest=None),
        lambda c: c.suites["customTasks"].append(c.installed["north"]),
    ],
)
def test_wrong_study_ref_or_suite_stops_before_preview(install_cli, mutation):
    service, invoke = install_cli
    mutation(service)
    with pytest.raises(CliError):
        invoke("draft")
    assert not service.posts


@pytest.mark.parametrize("marker", [None, NAME, SUITE, "forecast.yaml", ["forecast"]])
def test_partial_suite_requires_the_exact_studio_inventory_marker(install_cli, marker):
    service, invoke = install_cli
    service.populate(["north"])
    del service.prepared["north"], service.submitted["north"]
    # An older service can claim a pass based solely on historical trials.
    del service.installed["north"]["studioAdoptionDigest"]
    if marker is None:
        del service.suites["studioInventory"]
    else:
        service.suites["studioInventory"] = marker
    with pytest.raises(CliError, match="Studio"):
        invoke("draft")
    assert [params for path, params in service.reads if path == BENCH + "/suites"] == [{"studioInventory": "forecast"}]
    assert not service.prompts and not service.posts


def test_strict_inventory_rejects_historical_trials_without_a_receipt(install_cli):
    service, invoke = install_cli
    service.populate(["north"])
    del service.prepared["north"], service.submitted["north"]
    task = service.installed["north"]
    del task["studioAdoptionDigest"]
    task.update(
        proofStatus="not_proven", oraclePassed=False, nopFailed=False, lastOracleAt=iso(-20), lastNopAt=iso(-10)
    )
    service.suites["suites"][0]["unprovenTasks"] = [task["taskName"]]
    for step in ("status", "draft"):
        with pytest.raises(CliError):
            invoke(step)
    assert not service.prompts and not service.posts


def test_reusing_a_complete_suite_still_requires_strict_inventory(install_cli):
    service, invoke = install_cli
    service.populate(["north", "south"])
    service.prepared.clear()
    service.submitted.clear()
    assert invoke("status")["state"] == "installed"
    del service.suites["studioInventory"]
    with pytest.raises(CliError, match="Studio"):
        invoke("status")
    assert not service.prompts and not service.posts


def test_edited_copy_cannot_claim_cases_from_the_source_study(install_cli):
    service, invoke = install_cli
    service.prepared.clear()
    service.submitted.clear()
    matrix = service.study["claims_matrix"]
    matrix["reused_suite"] = SUITE
    service.installed["north"].update(
        taskRepo="studio-other", taskName="studio-other/north", taskRelPath="tasks/studio-other/north"
    )
    service.populate(["north", "south"])
    assert invoke("status")["state"] == "installed"
    matrix["suite_name"] = f"envs/prod/suites/{NAME}.yaml"
    service.suites["studioInventory"] = NAME
    service.suites["suites"][0].update(suiteName=NAME, suitePath=matrix["suite_name"])
    with pytest.raises(CliError):
        invoke("status")
    assert not service.prompts and not service.posts


def test_unrelated_inventory_blocks_collisions_without_requiring_unrelated_proofs(install_cli):
    service, invoke = install_cli
    other = {"taskRepo": "other", "taskSlug": "north", "taskName": "other/north", "taskRelPath": "tasks/other/north"}
    service.suites["customTasks"].append({**other, "proofStatus": "not_proven"})
    service.suites["suites"].append({"suiteName": "other", "suitePath": "suites/other.yaml"})
    assert invoke()["nextStep"] == "draft"
    service.suites["customTasks"][0]["taskName"] = f"{REPO}/north"
    with pytest.raises(CliError):
        invoke("draft")
    service.suites["customTasks"].clear()
    service.suites["suites"][0].update(suiteName="forecast", suitePath="suites/forecast.yaml")
    with pytest.raises(CliError):
        invoke("draft")
    assert not service.posts and not service.prompts


def test_only_uninstalled_remainder_with_matching_scoring_and_proofs(install_cli):
    service, invoke = install_cli
    service.populate(["north"])
    del service.prepared["north"], service.submitted["north"]
    report = invoke()
    assert report["nextStep"] == "draft"
    assert [t["taskSlug"] for t in report["tasks"]] == ["south"]
    assert report["changeId"] != CHANGE
    north = next(row for row in service.study["claims_matrix"]["rows"] if row["task_slug"] == "north")
    north.update(protected_answer={"question_id": "original"}, question_digest=NEW)
    task = service.installed["north"]
    for stale in (None, OLD):
        task["studioQuestionDigest"] = stale
        with pytest.raises(CliError):
            invoke("draft")
    task["studioQuestionDigest"] = NEW
    assert invoke()["nextStep"] == "draft"
    del north["protected_answer"], north["question_digest"], task["studioQuestionDigest"]
    for k, value in (("oraclePassed", False), ("nopFailed", False), ("studioMetricsDigest", OLD)):
        task = service.installed["north"]
        saved = task[k]
        task[k] = value
        with pytest.raises(CliError):
            invoke("draft")
        task[k] = saved
    service.suites["suites"].clear()
    assert invoke()["missingCases"] == ["north"]
    with pytest.raises(CliError):
        invoke("draft")
    assert service.posts == []


def test_corrected_copy_requires_its_own_proof(install_cli):
    service, invoke = install_cli
    original = service.submitted.pop("north")
    sid = "stg-" + "8" * 24
    replacement = {**service.prepared["north"], "stagingId": sid, "taskChecksum": NEW}
    service.prepared["north"] = replacement
    service.staged.append({**service.staged[0], **replacement})
    service.staged_files[sid] = {**replacement, "studioGenerated": True}
    report = invoke()
    assert report["state"] == "awaiting_proofs" and report["nextStep"] is None
    assert report["tasks"][0]["proof"] == "missing"
    service.submitted["north"] = original
    with pytest.raises(CliError):
        invoke("draft")
    proof_id = "proof-" + "9" * 20 + "-" + "0" * 32
    service.submitted["north"] = {**replacement, "run": 3, "proofId": proof_id}
    service.verdicts[3] = {
        **service.verdicts[1],
        "run": 3,
        "generateSummary": {**service.verdicts[1]["generateSummary"], "genId": proof_id},
    }
    fresh = invoke()
    assert fresh["changeId"] != CHANGE and fresh["tasks"][0]["proof"] == "passed"
    assert all(not path.endswith("/runs/1") for path, _ in service.reads)
    assert not service.posts


@pytest.mark.parametrize(
    "mutate",
    [
        lambda p: p.update(action="edit_inputs"),
        lambda p: p.update(changeId="another"),
        lambda p: p.update(baseRelease=None),
        lambda p: p.update(installedDigest=NEW),
        lambda p: p.update(touchesAccess=True),
        lambda p: p.update(requiresRiskAcknowledgement=True),
        lambda p: p.update(requiresFallbackCompatibilityAck=True),
        lambda p: p.update(expiresAt=iso(-1)),
        lambda p: p["params"].update(mode="remove_task"),
        lambda p: p["params"].update(batchTaskCount=1),
        lambda p: p["params"].update(note="different"),
        lambda p: p["diffLines"][0].update(accessImpact=True),
        lambda p: p["diffLines"][0].update(oldValue="overwrite"),
        lambda p: p["diffLines"][0].update(op="set"),
        lambda p: p["diffLines"][0].update(file="config/prod/kit.yaml"),
        lambda p: p["diffLines"][1].update(path="permissions"),
        lambda p: p["diffLines"].append(p["diffLines"][0]),
        lambda p: p["diffLines"].pop(),
    ],
)
def test_unsafe_preview_cannot_be_confirmed(install_cli, mutate):
    service, invoke = install_cli
    mutate(service.preview)
    with pytest.raises(CliError):
        invoke("draft")
    assert [p[0] for p in service.posts] == [PREVIEW]
    assert not service.prompts


def test_expired_preview_never_confirms(install_cli, monkeypatch):
    service, invoke = install_cli
    service.on_review = lambda: monkeypatch.setattr(install.time, "time", lambda: NOW + 61)
    with pytest.raises(CliError, match="expired"):
        invoke("draft")
    assert [p[0] for p in service.posts] == [PREVIEW]


@pytest.mark.parametrize(
    "patch", [{"changeId": "another"}, {"result": "SUCCESS"}, {"run": 55}, {"refusedReason": "unavailable"}]
)
def test_contradictory_active_lookup_never_counts_as_absence(install_cli, patch):
    service, invoke = install_cli
    service.active_draft = {"changeId": CHANGE, "run": None, "state": "absent", **patch}
    with pytest.raises(CliError):
        invoke("draft")
    assert not service.posts and not service.prompts


@pytest.mark.parametrize(
    "mutation",
    [
        lambda c: c.detail.update(user="other@example.invalid"),
        lambda c: c.detail["change"].update(id="another"),
        lambda c: c.detail["change"].update(note=f"by other@example.invalid: {NOTE}"),
        lambda c: c.detail["change"].update(note=NOTE + "0"),
        lambda c: c.detail["change"].update(upgrade=True),
        lambda c: c.detail["change"]["tree"].update(release=OLD),
        lambda c: c.detail["change"]["base"].update(inputs=NEW),
        lambda c: c.detail["record"].update(adminCodeAt=None),
        lambda c: c.detail["record"].update(status="applying"),
        lambda c: c.detail["record"].update(inputsDigest=NEW),
        lambda c: c.detail.update(jobRelease=NEW),
        lambda c: c.detail["change"]["files"].append("evals/harbor/envs/prod/suites/other.yaml"),
        lambda c: c.detail["change"]["files"].append("config/prod/kit.yaml"),
        lambda c: c.detail["change"]["files"].append("evals/harbor/tasks/studio-forecast-study/north/../other"),
        lambda c: c.detail["change"]["files"].append(c.detail["change"]["files"][-1]),
        lambda c: c.detail["change"]["files"].pop(0),
        lambda c: c.detail["change"]["files"].pop(),
        lambda c: c.files[-1].update(op="delete"),
        lambda c: c.files[-1].update(op="modify"),
        lambda c: c.files[-1].update(sha256=NEW),
        lambda c: c.files[0].update(content="{}"),
        lambda c: c.files[0].update(verified=False),
        lambda c: c.files[0].update(truncated=True),
        lambda c: c.files[0].update(integrityMismatch=True),
        lambda c: c.detail.update(active=[{"run": 4}]),
        lambda c: c.detail["can"].update(plan="denied"),
        lambda c: c.detail.update(lastApply={"run": 4}),
        lambda c: c.draft_run.update(run=22),
        lambda c: c.draft_run.update(changeId="other"),
        lambda c: c.draft_run.update(state="RUNNING"),
        lambda c: c.draft_run.update(refusedReason="unsafe"),
        lambda c: c.draft_run.update(changeUrl="/change-sets/other"),
    ],
)
def test_only_exact_draft_is_plannable(install_cli, mutation):
    service, invoke = install_cli
    service.drafted()
    mutation(service)
    with pytest.raises(CliError):
        invoke("plan", "--draft-run", "10")
    assert not service.posts


def test_recovery_after_staging_cleanup_checks_the_exact_receipt(install_cli):
    service, invoke = install_cli
    service.drafted()
    service.submitted.clear()
    assert invoke("status")["nextStep"] == "plan"
    service.history[0]["proofPassed"] = False
    with pytest.raises(CliError):
        invoke("plan")
    service.history[0]["proofPassed"] = True
    service.history.append(service.history[0])
    with pytest.raises(CliError):
        invoke("plan")
    assert not service.posts


def test_aged_out_saved_proof_is_verified_by_parent_run_after_cleanup(install_cli):
    service, invoke = install_cli
    service.drafted()
    service.truncated = True
    service.history.pop(0)
    expected = (ADOPTION + "/1", service.prepared["north"])
    status = invoke("status")
    assert status["nextStep"] == "plan"
    assert status["tasks"][0]["run"] == 1
    assert [read for read in service.reads if read[0].startswith(ADOPTION)] == [expected]
    assert not service.posts and not service.prompts
    assert invoke("plan", "--draft-run", "10")["run"] == 11
    assert service.reads.count(expected) == 3
    assert service.posts == [(BASE + "/plan", {}, {"X-CC-Action": "plan"})]


def test_dropped_proof_receipt_can_be_verified_through_apply_without_resubmitting(install_cli):
    service, invoke = install_cli
    service.drafted()
    service.truncated = True
    service.history.clear()
    del service.submitted["north"]
    with pytest.raises(CliError, match="--proof-run north=RUN_ID"):
        invoke("status")
    hint = ("--proof-run", "north=1")
    review = invoke(None, *hint)
    assert review["state"] == "drafted" and review["nextStep"] == "plan"
    assert review["tasks"][0]["proofId"] == service.adoption_proofs[1]["proofId"]
    assert "--proof-run north=1" in review["next"]
    assert not service.posts and not service.prompts
    assert invoke("plan", *hint, non_interactive=True)["state"] == "review"
    assert not service.posts
    plan = invoke("plan", "--draft-run", "10", *hint)
    assert plan["run"] == 11 and "--step status --proof-run north=1" in plan["next"]
    approval = invoke("approve", *hint)
    assert approval["state"] == "approved" and "--step apply --proof-run north=1" in approval["next"]
    apply = invoke("apply", *hint)
    assert apply["run"] == 12 and "--step status --proof-run north=1" in apply["next"]
    assert invoke("status", *hint)["state"] == "applied"
    assert [path for path, _, _ in service.posts] == [BASE + "/" + step for step in ("plan", "approve", "apply")]
    assert all("proof" not in json.dumps(body).lower() for _, body, _ in service.posts)
    assert "north" not in service.submitted


def test_explicit_proof_runs_are_repeatable_for_distinct_missing_cases(install_cli):
    service, invoke = install_cli
    service.drafted()
    service.truncated = True
    service.history.clear()
    service.submitted.clear()
    result = invoke("review", "--proof-run", "south=2", "--proof-run", "north=1")
    assert [(t["taskSlug"], t["run"]) for t in result["tasks"]] == [("north", 1), ("south", 2)]
    assert not service.posts and not service.prompts


@pytest.mark.parametrize(
    "values",
    [
        ("north",),
        ("north=0",),
        ("north=01",),
        ("north=-1",),
        ("north=1.0",),
        ("north=9007199254740992",),
        ("../north=1",),
        ("north=1=2",),
        ("north=1", "north=2"),
        ("north=1", "south=1"),
    ],
)
def test_malformed_or_ambiguous_proof_hints_are_rejected_locally(install_cli, values):
    service, invoke = install_cli
    flags = [arg for value in values for arg in ("--proof-run", value)]
    with pytest.raises(CliError):
        invoke("status", *flags)
    assert not service.reads and not service.prompts and not service.posts


@pytest.mark.parametrize("hint", ["other=1", "south=2", "south=9", "north=2"])
def test_hint_cannot_override_or_reuse_a_journal_run(install_cli, hint):
    service, invoke = install_cli
    service.drafted()
    del service.submitted["north"]
    with pytest.raises(CliError, match="--proof-run"):
        invoke("plan", "--proof-run", hint)
    assert not service.prompts and not service.posts


@pytest.mark.parametrize("step", ["draft", "review", "status"])
def test_hint_cannot_replace_a_missing_proof_before_drafting(install_cli, step):
    service, invoke = install_cli
    del service.submitted["north"]
    with pytest.raises(CliError, match="--proof-run"):
        invoke(step, "--proof-run", "north=1")
    assert not any(path.startswith(ADOPTION) for path, _ in service.reads)
    assert not service.prompts and not service.posts


def test_hint_is_refused_while_an_explicit_draft_run_is_still_active(install_cli):
    service, invoke = install_cli
    service.drafted()
    service.draft_run.update(state="RUNNING", result=None, changeUrl=None)
    del service.submitted["north"]
    with pytest.raises(CliError, match="--proof-run"):
        invoke("status", "--draft-run", "10", "--proof-run", "north=1")
    assert not service.prompts and not service.posts


@pytest.mark.parametrize("truncated", [False, None, 1, "true"])
def test_only_explicitly_truncated_history_permits_a_missing_run_lookup(install_cli, truncated):
    service, invoke = install_cli
    service.approved()
    service.truncated = truncated
    service.history.pop(0)
    del service.submitted["north"]
    with pytest.raises(CliError):
        invoke("apply", "--proof-run", "north=1")
    assert not any(path.startswith(ADOPTION) for path, _ in service.reads)
    assert not service.prompts and not service.posts


@pytest.mark.parametrize(
    "change",
    [
        lambda rows: rows[0].update(run=9),
        lambda rows: rows[0].update(taskSlug="other"),
        lambda rows: rows[0].update(taskChecksum=OLD),
        lambda rows: rows[0].update(stagingId="stg-" + "4" * 24),
        lambda rows: rows[0].update(proofPassed=False),
        lambda rows: rows[0].update(proofIssue="passed_summary_only"),
        lambda rows: rows[0].update(result="FAILED"),
        lambda rows: rows.append({**rows[0], "run": 9}),
    ],
)
def test_hint_never_displaces_conflicting_or_failed_recent_evidence(install_cli, change):
    service, invoke = install_cli
    service.planned()
    service.truncated = True
    del service.submitted["north"]
    change(service.history)
    with pytest.raises(CliError):
        invoke("approve", "--proof-run", "north=1")
    assert not any(path.startswith(ADOPTION) for path, _ in service.reads)
    assert not service.prompts and not service.posts


@pytest.mark.parametrize("hinted", [False, True])
@pytest.mark.parametrize(
    "mutation",
    [
        lambda proof: proof.update(run=True),
        lambda proof: proof.update(run=99),
        lambda proof: proof.update(proofId="proof-" + "c" * 20 + "-" + "9" * 32),
        lambda proof: proof.update(stagingId="stg-" + "7" * 24),
        lambda proof: proof.update(taskSlug="south"),
        lambda proof: proof.update(taskChecksum=NEW),
        lambda proof: proof.pop("taskChecksum"),
        lambda proof: proof.update(proofPassed=1),
        lambda proof: proof.update(proofPassed=False),
        lambda proof: proof.update(result="FAILED"),
        lambda proof: proof.update(state="RUNNING"),
        lambda proof: proof.update(proofIssue=None),
    ],
)
def test_exact_proof_requires_the_requested_run_package_and_verified_manifest(install_cli, hinted, mutation):
    service, invoke = install_cli
    service.approved()
    service.truncated = True
    service.history.pop(0)
    if hinted:
        del service.submitted["north"]
    mutation(service.adoption_proofs[1])
    with pytest.raises(CliError):
        invoke("apply", *(("--proof-run", "north=1") if hinted else ()))
    assert (ADOPTION + "/1", service.prepared["north"]) in service.reads
    assert not service.prompts and not service.posts


def test_recovered_proof_id_cannot_also_name_an_unrelated_recent_run(install_cli):
    service, invoke = install_cli
    service.drafted()
    service.truncated = True
    del service.submitted["north"]
    service.history[0].update(run=900, stagingId="stg-" + "7" * 24)
    with pytest.raises(CliError):
        invoke("plan", "--proof-run", "north=1")
    assert not service.prompts and not service.posts


@pytest.mark.parametrize("hinted", [False, True])
def test_unavailable_exact_run_never_falls_back(install_cli, hinted):
    service, invoke = install_cli
    service.drafted()
    service.truncated = True
    service.history.pop(0)
    if hinted:
        del service.submitted["north"]
    else:
        service.submitted["north"]["run"] = 9911
    with pytest.raises(Missing):
        invoke("plan", *(("--proof-run", "north=9911") if hinted else ()))
    assert [path for path, _ in service.reads if path.startswith(ADOPTION)] == [ADOPTION + "/9911"]
    assert not service.prompts and not service.posts


def test_exact_proof_access_denial_cannot_be_replaced_by_a_different_run(install_cli):
    service, invoke = install_cli
    service.planned()
    service.truncated = True
    service.history.pop(0)
    del service.submitted["north"]
    read = service.get

    def outside_caller(path, params=None):
        if path == ADOPTION + "/1":
            assert params == service.prepared["north"]
            raise CliError("Access denied to another caller's run")
        return read(path, params)

    service.get = outside_caller
    with pytest.raises(CliError, match="Access denied"):
        invoke("approve", "--proof-run", "north=1")
    assert not service.prompts and not service.posts


@pytest.mark.parametrize("after_send", [False, True])
def test_recovered_proof_is_reverified_at_approval_and_readback(install_cli, after_send):
    service, invoke = install_cli
    service.planned()
    service.truncated = True
    service.history.pop(0)
    del service.submitted["north"]

    def alter_receipt():
        service.adoption_proofs[1]["taskChecksum"] = NEW

    def alter_after_send(path, receipt):
        alter_receipt()
        return receipt

    if after_send:
        service.on_send = alter_after_send
    else:
        service.on_review = alter_receipt
    with pytest.raises(CliError, match="No retry" if after_send else "proof receipts"):
        invoke("approve", "--proof-run", "north=1")
    assert [path for path, _, _ in service.posts] == ([BASE + "/approve"] if after_send else [])


def test_applied_status_binds_a_recovered_proof_to_the_reviewed_package(install_cli):
    service, invoke = install_cli
    service.applied()
    proof = service.submitted.pop("north")
    status = invoke("status")
    assert status["state"] == "applied" and status["nextStep"] is None
    assert status["tasks"][0]["proofId"] == proof["proofId"]
    assert status["installedChecksums"] == status["adoptedChecksums"]
    assert not service.prompts and not service.posts


@pytest.mark.parametrize("recovered", [False, True])
@pytest.mark.parametrize("wrong", ["missing", "proof", "staged", "adopted", "current"])
def test_applied_status_rejects_a_different_adoption(install_cli, recovered, wrong):
    service, invoke = install_cli
    service.applied()
    proof = service.submitted["north"]["proofId"]
    staged = service.prepared["north"]["taskChecksum"]
    task = service.installed["north"]
    if recovered:
        del service.submitted["north"]
    if wrong == "current":
        # This is a consistent receipt for a different installed package.
        task["taskChecksum"] = OLD
    if wrong == "missing":
        del task["studioAdoptionDigest"]
    else:
        task["studioAdoptionDigest"] = adoption_digest(
            service.submitted["south"]["proofId"] if wrong == "proof" else proof,
            OLD if wrong == "staged" else staged,
            OLD if wrong == "adopted" else task["taskChecksum"],
        )
    with pytest.raises(CliError):
        invoke("status")
    assert not service.prompts and not service.posts


@pytest.mark.parametrize("changed", ["installInputsDigest", "installRelease", "stagingId"])
def test_applied_status_rechecks_current_inputs_after_proof_recovery(install_cli, changed):
    service, invoke = install_cli
    service.applied()
    del service.submitted["north"]
    read = service.get

    def change_during_review(path, params=None):
        response = read(path, params)
        if path == f"/api/cc/changes/{CHANGE}/files":
            if changed == "stagingId":
                service.prepared["north"]["stagingId"] = "stg-" + "8" * 24
            else:
                service.suites = {**service.suites, changed: OLD}
        return response

    service.get = change_during_review
    with pytest.raises(CliError):
        invoke("status")
    assert not service.prompts and not service.posts


@pytest.mark.parametrize(
    "state, step",
    [("drafted", "status"), ("drafted", "plan"), ("planned", "approve"), ("approved", "apply"), ("applied", "status")],
)
def test_post_cleanup_tampering_only_the_journal_run_is_rejected(install_cli, state, step):
    service, invoke = install_cli
    getattr(service, state)()
    assert not service.staged
    service.submitted["north"]["run"] = 9911
    with pytest.raises(CliError, match="proof receipts") as error:
        invoke(step)
    assert "9911" not in str(error.value)
    assert (BENCH + "/proof-runs", None) in service.reads
    assert not service.posts and not service.prompts


@pytest.mark.parametrize(
    "change",
    [
        lambda runs: runs.pop(),
        lambda runs: runs[0].update(run=True),
        lambda runs: runs[0].update(taskSlug="other"),
        lambda runs: runs[0].update(stagingId="stg-" + "7" * 24),
        lambda runs: runs[0].update(proofId="proof-" + "3" * 20 + "-" + "4" * 32),
        lambda runs: runs[0].update(proofIssue="passed_summary_only"),
        lambda runs: runs[0].update(proofPassed=False),
        lambda runs: runs[0].update(result="FAILED"),
        lambda runs: runs.append({**runs[0], "stagingId": "other", "proofId": "other"}),
    ],
)
def test_post_cleanup_requires_unambiguous_history_even_for_complete_journal(install_cli, change):
    service, invoke = install_cli
    service.planned()
    change(service.history)
    with pytest.raises(CliError):
        invoke("approve")
    assert not service.posts and not service.prompts


@pytest.mark.parametrize("denied", [True, False])
def test_inaccessible_proof_history_cannot_authorize_or_report_a_run(install_cli, denied):
    service, invoke = install_cli
    service.approved()
    read = service.get

    def no_history(path, params=None):
        if path == BENCH + "/proof-runs":
            if denied:
                raise CliError("Access denied")
            return {"problem": "incomplete", "runs": service.history}
        return read(path, params)

    service.get = no_history
    for step in ("status", "apply"):
        with pytest.raises(CliError):
            invoke(step)
    assert not service.posts and not service.prompts


@pytest.mark.parametrize(
    "patch",
    [
        {"task_repo": "another"},
        {"task_slug": "south"},
        {"task_checksum": OLD},
        {"proof_id": "other"},
        {"oracle_passed": False},
        {"nop_failed": False},
        {"schema_version": True},
    ],
)
def test_proof_file_cannot_claim_unrelated_results(install_cli, patch):
    service, invoke = install_cli
    service.drafted()
    receipt = service.files[0]
    raw = json.dumps({**json.loads(receipt["content"]), **patch})
    receipt.update(content=raw, sha256=digest(raw))
    with pytest.raises(CliError):
        invoke("plan")
    assert not service.posts


@pytest.mark.parametrize(
    "mutate",
    [
        lambda d: d["can"].update(approve="not a direct member"),
        lambda d: d["can"].update(apply=None),
        lambda d: d["plan"].update(approvers=[]),
        lambda d: d["plan"].update(approversProblem="not visible"),
        lambda d: d["plan"].update(approveBy=NOW * 1000),
        lambda d: d["plan"].update(state="RUNNING"),
        lambda d: d["plan"].update(result="FAILED"),
        lambda d: d["plan"].update(problem="partial"),
        lambda d: d["plan"].update(envelopeSha=NEW),
        lambda d: d["plan"].update(remoteDrift=["outside the kit"]),
        lambda d: d["plan"]["flags"].pop(),
        lambda d: d["plan"]["flags"].__setitem__(0, d["plan"]["flags"][1]),
        lambda d: d["plan"]["flags"].__setitem__(0, "delete " + d["change"]["files"][0]),
        lambda d: d["plan"]["flags"].__setitem__(0, d["plan"]["flags"][0] + " [This weakens the gate: margin]"),
        lambda d: d["plan"]["flags"].__setitem__(
            0, d["plan"]["flags"][0] + " [This undoes a change made outside the kit]"
        ),
        lambda d: d["plan"]["stages"]["core"]["access"].append("update databricks_grant.reader"),
        lambda d: d["plan"]["stages"]["admin"]["deletes_and_replaces"].append("replace resources.apps.admin"),
        lambda d: d["plan"]["stages"]["evals"].update(counts={"create": 1}),
        lambda d: d["plan"]["stages"]["evals"].update(counts={"update": True}),
        lambda d: d["plan"]["envelopeStages"].update(evals=["update resources.jobs.test.permissions"]),
        lambda d: d["plan"]["envelopeStages"].update(evals=["update resources.jobs.grants"]),
        lambda d: d["plan"]["envelopeStages"].update(evals=["replace resources.jobs.cap_harbor_codex"]),
        lambda d: d["plan"]["envelopeStages"].update(core=["update resources.jobs.core"]),
        lambda d: d["plan"]["envelopeStages"].pop("terraform"),
        lambda d: d["change"]["tree"].update(inputs="4" * 64),
    ],
)
def test_approval_rejects_unbound_plan_drift_and_privileges(install_cli, mutate):
    service, invoke = install_cli
    service.planned()
    mutate(service.detail)
    with pytest.raises(CliError):
        invoke("approve")
    assert not service.posts


@pytest.mark.parametrize(
    "mutate",
    [
        lambda d: d["approvals"].clear(),
        lambda d: d["approvals"][0].update(envelopeSha=OLD),
        lambda d: d["approvals"][0].update(approvedAt=iso(1)),
        lambda d: d["approvals"][0].update(expiresAt=iso(0)),
        lambda d: d["approvals"][0].update(approver="other@example.invalid"),
        lambda d: d["approvals"][0].update(byYou=False),
        lambda d: d["approvals"][0].update(verdictId="job-17"),
        lambda d: d["can"].update(apply="not a direct member"),
        lambda d: d["plan"].update(remoteDrift=["drift"]),
        lambda d: d["active"].append({"run": 42, "mode": "apply", "change": CHANGE}),
    ],
)
def test_explicit_apply_requires_a_live_matching_approval(install_cli, mutate):
    service, invoke = install_cli
    service.approved()
    mutate(service.detail)
    with pytest.raises(CliError):
        invoke("apply")
    assert not service.posts


@pytest.mark.parametrize("state,step", [("planned", "approve"), ("approved", "apply")])
def test_review_invalidated_when_plan_run_changes_even_with_same_envelope(install_cli, state, step):
    service, invoke = install_cli
    getattr(service, state)()
    service.on_review = lambda: service.detail["plan"].update(run=22)
    with pytest.raises(CliError):
        invoke(step)
    assert not service.posts


@pytest.mark.parametrize("mode", ["receipt", "approval", "plan"])
def test_approval_must_read_back_before_reporting_success(install_cli, mode):
    service, invoke = install_cli
    service.planned()

    def swap(path, reply):
        if mode == "receipt":
            reply["sha256"] = OLD
        if mode == "approval":
            service.detail["approvals"] = []
        if mode == "plan":
            service.detail["plan"]["run"] += 1
        return reply

    service.on_send = swap
    with pytest.raises(CliError, match="No retry"):
        invoke("approve")
    assert [p[0] for p in service.posts] == [BASE + "/approve"]


@pytest.mark.parametrize(
    "mutate",
    [
        lambda c: c.detail["record"].update(appliedChange="other"),
        lambda c: c.detail["lastApply"].update(change="other"),
        lambda c: c.detail["lastApply"].update(result="FAILED"),
        lambda c: c.suites.update(installInputsDigest=OLD),
        lambda c: c.suites.update(installRelease=OLD),
        lambda c: c.installed["north"].update(taskChecksum=c.prepared["north"]["taskChecksum"]),
        lambda c: c.installed["south"].update(studioMetricsDigest=OLD),
    ],
)
def test_status_requires_applied_inputs_and_post_adoption_checksums(install_cli, mutate):
    service, invoke = install_cli
    service.applied()
    mutate(service)
    with pytest.raises(CliError):
        invoke("status")
    assert not service.posts


def test_refuses_tampered_files_even_with_a_rewritten_proof_receipt(install_cli):
    service, invoke = install_cli
    service.drafted()
    toml = next(f for f in service.files if f["path"].endswith("/north/task.toml"))
    toml["content"] += "# tampered after staging\n"
    toml["sha256"] = digest(toml["content"])
    proof = service.files[0]
    proof["content"] = json.dumps({**json.loads(proof["content"]), "task_checksum": checksum(toml["content"])})
    proof["sha256"] = digest(proof["content"])
    with pytest.raises(CliError):
        invoke("plan")
    assert not service.posts


@pytest.mark.parametrize("name", ["a" * 49, "test--suite", "task-"])
def test_numeric_task_repo_matches_studio_normalization(name):
    repo, old = install._repos(name)
    prefix = digest(name)[:32]
    assert repo == f"studyref-{int(prefix, 16)}"
    assert old == f"study-{prefix}"


def test_invalid_and_ambiguous_command_arguments_do_not_send(install_cli):
    service, invoke = install_cli
    with pytest.raises(CliError):
        invoke("draft", "--draft-run", "10")
    with pytest.raises(CliError):
        invoke("status", "--draft-run", "0")
    with pytest.raises(SystemExit):
        invoke("approve", "--change-id", "unrelated")
    assert not service.reads and not service.posts


def test_complete_input_diff_still_required_beyond_the_50_file_preview(install_cli, monkeypatch):
    service, invoke = install_cli
    # The change manifest is complete. The OBO content preview stops at 50.
    for i in range(55):
        service.files.append(file(f"tasks/{REPO}/north/tests/hidden/item_{i}.csv", f"{i}\n"))
    service.files.sort(key=lambda f: f["path"])
    north = f"evals/harbor/tasks/{REPO}/north/"
    hashes = {f["path"][len(north) :]: f["sha256"] for f in service.files if f["path"].startswith(north)}
    receipt = service.files[0]
    content = json.dumps({**json.loads(receipt["content"]), "task_checksum": install._harbor_checksum(hashes)})
    receipt.update(content=content, sha256=digest(content))
    toml = next(f["content"] for f in service.files if f["path"] == north + "task.toml")
    hashes["task.toml"] = digest(toml.removesuffix('proof_status = "proven"\n'))
    for refs in (service.prepared, service.submitted):
        refs["north"]["taskChecksum"] = install._harbor_checksum(hashes)
    change_id = install._change_id(service.study, service.prepared)
    monkeypatch.setitem(globals(), "CHANGE", change_id)
    monkeypatch.setitem(globals(), "BASE", f"/api/cc/change-sets/{change_id}")
    for f in service.files[50:]:
        f.update(content=None, truncated=True, verified=False, refusedReason="File preview limit.")
    service.planned()
    view = invoke("approve", non_interactive=True)["review"]
    assert view["manifestOnlyFiles"] == len(service.files) - 50
    assert len(view["inputChanges"]) == len(service.files)
    service.detail["plan"]["flags"].pop()
    with pytest.raises(CliError):
        invoke("approve")
    assert not service.posts


def _manifest_digest(files):
    payload = sorted([entry[k] for k in ("path", "op", "mode", "sha256")] for entry in files)
    return digest(json.dumps(payload, separators=(",", ":")))


def _studio_batch(service, monkeypatch, count=502, cases=25):
    """Model the sorted kit output, including the 50-file display cap."""
    slugs = [f"check-region-{i:02d}" for i in range(1, cases + 1)]
    fixed = (
        "environment/Dockerfile",
        "instruction.md",
        "solution/solve.sh",
        "solution/weak.sh",
        "tests/test.sh",
        "tests/verify.sh",
        "tests/run_tests.py",
        "tests/expected_tests.json",
        "tests/metrics.json",
        "tests/hidden/checks/__init__.py",
        "tests/hidden/checks/test_task.py",
    )
    # One task.toml and one proof per case, plus the suite and profile.
    starters, extra = divmod(count - 2 - len(slugs) * (len(fixed) + 2), len(slugs))
    row = service.study["claims_matrix"]["rows"][0]
    service.study["claims_matrix"]["rows"] = [{**row, "task_slug": slug, "work_type": "forecast"} for slug in slugs]
    verdict = service.verdicts[1]
    installed = service.installed["north"]
    service.prepared, service.submitted, service.verdicts, service.installed = {}, {}, {}, {}
    service.staged, service.staged_files, service.history = [], {}, []
    suite = "tasks:\n" + "".join(f'- path: "tasks/{REPO}/{slug}"\n' for slug in slugs)
    service.files = [file(SUITE, suite), file(SUITE[:-5] + ".profile.yaml", "anchors: []")]
    service.preview["diffLines"] = []
    for i, slug in enumerate(slugs, 1):
        name = f"{REPO}/{slug}"
        root = "tasks/" + name
        toml = f'[task]\nname = "{name}"\n[metadata]\nsource_kind = "study-plan"\n'
        paths = [*fixed, *(f"environment/base/data_{n}.csv" for n in range(starters + (i <= extra)))]
        hashes = {p: digest("private fixture") for p in paths}
        original = install._harbor_checksum({**hashes, "task.toml": digest(toml)})
        proven = toml + 'proof_status = "proven"\n'
        adopted = install._harbor_checksum({**hashes, "task.toml": digest(proven)})
        sid = f"stg-{i:024d}"
        proof = "proof-" + "b" * 20 + f"-{i:032d}"
        task = {"taskSlug": slug, "stagingId": sid, "taskChecksum": original}
        service.prepared[slug] = task
        service.submitted[slug] = {**task, "proofId": proof, "run": i}
        service.staged.append(
            {**task, "suggestedRepo": REPO, "suggestedSlug": slug, "taskName": name, "fileCount": len(paths) + 1}
        )
        service.staged_files[sid] = {**task, "studioGenerated": True, "files": [{"content": "private fixture"}]}
        service.verdicts[i] = {
            **verdict,
            "run": i,
            "generateSummary": {
                **verdict["generateSummary"],
                "genId": proof,
                "taskSlug": slug,
            },
        }
        service.history.append(
            {**task, "proofId": proof, "run": i, "proofPassed": True, "state": "TERMINATED", "result": "SUCCESS"}
        )
        service.installed[slug] = {
            **installed,
            "taskSlug": slug,
            "taskName": name,
            "taskRelPath": root,
            "taskChecksum": adopted,
            "studioAdoptionDigest": adoption_digest(proof, original, adopted),
        }
        receipt = {
            "schema_version": 1,
            "task_repo": REPO,
            "task_slug": slug,
            "task_checksum": adopted,
            "proof_id": proof,
            "oracle_passed": True,
            "nop_failed": True,
            "proven_at": iso(-300),
        }
        service.files.append(file(f"envs/prod/proofs/{name}.json", json.dumps(receipt)))
        service.files.append(file(root + "/task.toml", proven))
        service.files.extend(file(root + "/" + p, "private fixture") for p in paths)
        service.preview["diffLines"].extend(
            [
                {
                    "op": "add",
                    "file": "evals/harbor/" + root,
                    "oldValue": None,
                    "newValue": name,
                    "accessImpact": False,
                    "path": f"{len(paths) + 1} UTF-8 text files (2048 B)",
                },
                {
                    "op": "add_unique",
                    "file": "evals/harbor/" + SUITE,
                    "oldValue": None,
                    "newValue": root,
                    "accessImpact": False,
                    "path": "tasks",
                },
            ]
        )
    service.files.sort(key=lambda f: f["path"])
    assert len(service.files) == count
    for f in service.files[50:]:
        f.update(content=None, truncated=True, verified=False, refusedReason="File preview limit.")
    key = install._change_id(service.study, service.prepared)
    monkeypatch.setitem(globals(), "CHANGE", key)
    monkeypatch.setitem(globals(), "BASE", f"/api/cc/change-sets/{key}")
    service.preview.update(changeId=key)
    service.adoption_proofs = {run["run"]: dict(run) for run in service.history}
    service.preview["params"].update(changeId=key, taskSlug=slugs[0], batchTaskCount=len(slugs))
    draft = service.drafted

    def complete_detail():
        draft()
        service.detail["change"]["manifestDigest"] = _manifest_digest(service.files)

    monkeypatch.setattr(service, "drafted", complete_detail)


def test_resume_fourteen_case_plan_after_unrelated_jobs_displace_every_proof(install_cli, monkeypatch):
    service, invoke = install_cli
    _studio_batch(service, monkeypatch, count=184, cases=14)
    service.drafted()
    # Four full pages of unrelated generation Jobs leave no visible proof runs.
    service.history.clear()
    service.truncated = True
    assert invoke("plan")["run"] == 11
    for task in service.submitted.values():
        expected = (f"{ADOPTION}/{task['run']}", service.prepared[task["taskSlug"]])
        assert service.reads.count(expected) == 2
    assert service.posts == [(BASE + "/plan", {}, {"X-CC-Action": "plan"})]


@pytest.mark.parametrize("count", [499, 500, 501, 502, 627])
def test_complete_studio_install_through_the_manifest_boundary(install_cli, monkeypatch, capsys, count):
    service, invoke = install_cli
    _studio_batch(service, monkeypatch, count)
    assert invoke("draft")["state"] == "submitted"
    assert not service.staged
    assert service.prompts[0][1]["stagedFiles"] == count - 27
    status = invoke("status")
    assert (BASE, {"studioReview": "1"}) in service.reads
    assert status["nextStep"] == "plan"
    assert status["manifestOnlyFiles"] == count - 50
    assert status["manifestDigest"] == _manifest_digest(service.files)
    assert len(status["inputChanges"]) == count
    assert len(status["adoptedChecksums"]) == 25
    assert invoke("plan")["run"] == 11
    assert invoke("approve")["state"] == "approved"
    assert invoke("apply")["run"] == 12
    assert invoke("status")["state"] == "applied"
    assert len(service.posts) == 5
    public = capsys.readouterr().err + json.dumps([service.prompts, status])
    assert "private fixture" not in public and "opaque-proposal" not in public


@pytest.mark.parametrize("count", [500, 502, 627])
def test_clipped_legacy_summary_never_authorizes_a_large_install(install_cli, monkeypatch, count):
    service, invoke = install_cli
    _studio_batch(service, monkeypatch, count)
    service.drafted()
    change = service.detail["change"]
    del change["manifestDigest"]
    del change["files"][500:]
    with pytest.raises(CliError):
        invoke("plan")
    assert not service.prompts and not service.posts


@pytest.mark.parametrize(
    "mutation",
    [
        lambda c: c.detail["change"].update(manifestDigest=OLD),
        lambda c: c.detail["change"]["files"].pop(),
        lambda c: c.files.pop(),
        lambda c: c.files[-1].update(sha256=NEW),
        lambda c: c.files[-1].update(mode="100755"),
        lambda c: c.files[-1].update(path=c.files[-2]["path"]),
        lambda c: c.files[-1].update(content="private unexpected contents"),
        lambda c: c.files[-1].update(integrityMismatch=True),
        lambda c: c.files[-1].update(truncated=False),
        lambda c: c.files[24].update(verified=False),
        lambda c: c.detail["plan"]["flags"].pop(),
        lambda c: c.detail["plan"]["flags"].__setitem__(-1, c.detail["plan"]["flags"][0]),
    ],
)
def test_complete_review_cannot_ignore_a_missing_or_mismatched_tail(install_cli, monkeypatch, mutation):
    service, invoke = install_cli
    _studio_batch(service, monkeypatch)
    service.planned()
    mutation(service)
    with pytest.raises(CliError):
        invoke("approve")
    assert not service.prompts and not service.posts


def test_self_consistent_manifest_still_requires_all_proof_checksums(install_cli, monkeypatch):
    service, invoke = install_cli
    _studio_batch(service, monkeypatch)
    service.drafted()
    service.files[-1]["sha256"] = NEW
    service.detail["change"]["manifestDigest"] = _manifest_digest(service.files)
    with pytest.raises(CliError, match="proof receipts"):
        invoke("plan")
    assert not service.posts


@pytest.mark.parametrize("cold", [False, True])
def test_overflow_cannot_consume_staging_even_when_cache_omits_counts(install_cli, monkeypatch, cold):
    service, invoke = install_cli
    _studio_batch(service, monkeypatch, 628)
    if cold:
        for task in service.staged:
            task["fileCount"] = None
    with pytest.raises(CliError, match="627-file"):
        invoke("draft")
    assert len(service.staged) == 25 and not service.prompts
    assert [post[0] for post in service.posts] == ([PREVIEW] if cold else [])
    service.drafted()
    with pytest.raises(CliError):
        invoke("plan")
    assert [post[0] for post in service.posts] == ([PREVIEW] if cold else [])


@pytest.mark.parametrize("text", [None, "unknown", "0 UTF-8 text files (0 B)", "129 UTF-8 text files (512 B)"])
def test_signed_preview_requires_a_bounded_file_count(install_cli, text):
    service, invoke = install_cli
    service.preview["diffLines"][0]["path"] = text
    with pytest.raises(CliError):
        invoke("draft")
    assert not service.prompts and [post[0] for post in service.posts] == [PREVIEW]


def test_full_job_parameters_include_nested_json_escaping_and_exact_utf8_limit(install_cli, monkeypatch):
    service, invoke = install_cli
    _studio_batch(service, monkeypatch)
    card = invoke("status")
    # Same inputs and actual serialized byte counts as server/draft.test.ts.
    assert install._job_parameter_bytes({**card, "user": "alice@example.com"}) == 9708
    assert install._job_parameter_bytes({**card, "user": "alicé@example.com"}) == 9709
    rows = service.study["claims_matrix"]["rows"]
    for i, row in enumerate(rows):
        row["work_type"] = "x" * (20 if i < 13 else 19)
    assert install._job_parameter_bytes(invoke("status")) == 10_000
    rows[-1]["work_type"] += "x"
    with pytest.raises(CliError, match="10,000"):
        invoke("draft")
    assert not service.prompts and not service.posts and len(service.staged) == 25


@pytest.mark.parametrize(
    "extra",
    [
        '- path: "tasks/other/case"\n',
        '- name: "external"\n',
        'datasets:\n- name: "other"\n',
        'tasks:\n- path: "tasks/other/task"\n',
    ],
)
def test_manifest_rejects_changed_suite_membership(install_cli, extra):
    service, invoke = install_cli
    service.drafted()
    suite = next(f for f in service.files if f["path"].endswith(SUITE))
    suite["content"] += extra
    suite["sha256"] = digest(suite["content"])
    with pytest.raises(CliError):
        invoke("plan")
    assert not service.posts


def test_original_receipt_still_must_match_current_scope_after_review(install_cli):
    service, invoke = install_cli
    service.on_review = lambda: service.verdicts[1].update(proofIssue="summary_mismatch")
    with pytest.raises(CliError):
        invoke("draft")
    assert [p[0] for p in service.posts] == [PREVIEW]


def test_rendering_status_shows_the_pending_case_and_next_action(install_cli):
    service, invoke = install_cli
    service.verdicts[1].update(state="RUNNING", result=None)
    result = invoke("status")
    text = install.render_install(result)
    assert "1 of 2" in text and "north · proof pending" in text and "revision 7" in text
    assert "private" not in text and not service.posts
    service.approved()
    text = install.render_install(invoke())
    assert "Plan 11" in text and service.envelope_sha in text and "--step apply" in text
    assert "Approved by " + USER in text
    assert not service.posts


def test_clipped_metadata_must_match_the_saved_lookup_and_both_hashes():
    lookup = {"metric": "gap", "source": "catalog", "rule": "current", "alternative": "old"}
    lookup_hash = digest(json.dumps(lookup, sort_keys=True, separators=(",", ":")))
    source = f'[task]\nname = "{REPO}/north"\n[metadata]\nsource_kind = "study-plan"\n'
    original = (
        source.replace("/north", "/south") + f'studio_lookup_metric = "gap"\nstudio_lookup_digest = "{lookup_hash}"\n'
    )
    marker = 'proof_status = "proven"\n'
    tomls = {
        "north": file("north/task.toml", source + marker),
        "south": {"truncated": True, "content": None, "sha256": digest(original + marker)},
    }
    assert install._original_metadata(tomls, REPO, "south", {"lookup": lookup}) == digest(original)
    with pytest.raises(CliError):
        install._original_metadata(tomls, REPO, "south", {"lookup": {**lookup, "rule": "different"}})
    tomls["north"]["truncated"] = True
    with pytest.raises(CliError):
        install._original_metadata(tomls, REPO, "south", {"lookup": lookup})


def test_no_ambiguous_keys_in_a_draft_proof_receipt(install_cli):
    service, invoke = install_cli
    service.drafted()
    proof = service.files[0]
    proof["content"] = '{"oracle_passed": false, ' + proof["content"][1:]
    proof["sha256"] = digest(proof["content"])
    with pytest.raises(CliError):
        invoke("plan")
    assert not service.posts


def test_busy_workspace_does_not_imply_our_install_is_running(install_cli):
    service, invoke = install_cli
    service.planned()
    service.detail["active"] = [{"run": 444, "change": "other", "mode": "apply"}]
    result = invoke("status")
    assert result["state"] == "busy" and result["activeRuns"] == []
    with pytest.raises(CliError):
        invoke("approve")
    assert not service.posts


def test_preview_loss_is_never_retried_or_confirmed(install_cli):
    service, invoke = install_cli

    def drop(path, payload, *, headers):
        service.posts.append((path, payload, headers))
        raise TimeoutError("private details")

    service.post = drop
    with pytest.raises(CliError, match="No draft was submitted"):
        invoke("draft")
    assert [p[0] for p in service.posts] == [PREVIEW]
    assert not service.prompts
