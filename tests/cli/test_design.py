"""A terminal can start with a goal or copy an installed setup without altering the reference."""

import json
import time
from types import SimpleNamespace
import pytest

from harnessops.design import (
    CONTROLLED_QUERY_NOTICE, RESTRICTED_SANDBOX_NOTICE, SYNTHETIC_ATTESTATION, SYNTHETIC_SCOPE,
    access, lock, reuse, seal, design, design_file,
)
from harnessops.errors import CliError

PLAN = {
    "job_key": "cap_harbor_codex",
    "attempts": 5,
    "n_concurrent": 4,
    "reasoning_effort": "high",
    "arms": [{"name": "with-tools", "mcp_servers": "demo.readonly.tool"}],
}


def test_saved_environment_only_exposes_reviewed_fields():
    from harnessops.design import environment_checks
    row = {"role":"Trial", "resource":"MCP services", "status":"Configured", "detail":"Verify tool access."}
    assert environment_checks([row]) == [row]
    for bad in ([dict(row, credential="private")], [dict(row, role={})], [row] * 9):
        with pytest.raises(CliError):
            environment_checks(bad)


def test_reuse_preserves_service_order_while_normalizing_legacy_spacing():
    from harnessops.design import _copied_plan
    arm = {"name":"lookup", "mcp_servers":"kit.tools.b, kit.tools.a,"}
    before = dict(PLAN, arms=[arm])
    assert _copied_plan(before,1) == dict(PLAN,attempts=1,arms=[dict(arm, mcp_servers="kit.tools.b,kit.tools.a")])
    assert before["arms"][0]["mcp_servers"] == "kit.tools.b, kit.tools.a,"


class Workspace:
    user = "person@example.org"

    def __init__(self):
        self.study = {
            "study_id": "original",
            "revision_num": 4,
            "status": "study_locked",
            "owner_user": self.user,
            "value_card": {"claims": [{"claim_id": "A"}]},
            "claims_matrix": {
                "suite_name": "envs/prod/suites/original.yaml",
                "rows": [{"task_slug": f"example{i}"} for i in range(14)],
            },
            "subject": {"subject_kind": "workflow", "redaction_checked": True},
            "arms_plan": PLAN,
        }
        self.posts = []
        self.ready = True
        self.quality = {"notes": ["Inspect the close date."]}
        self.digest = "a" * 64

    def get(self, path, params=None):
        if path.endswith("/readiness"):
            return {
                "studyId": self.study["study_id"],
                "revision": self.study["revision_num"],
                "readiness": {
                    "blockers": [],
                    "nextAction": "Check the suite.",
                    "suggestedPlan": PLAN,
                },
            }
        if path.endswith("/reader-access"):
            return {
                "studyId": "original",
                "revision": 4,
                "state": "available",
                "readers": [{}, {}],
                "pair": "a" * 64,
                "plan": self.study["arms_plan"],
                "expiresAt": 2000000000000,
            }
        assert path == "/api/cc/studies/" + self.study["study_id"]
        detail = {"study": self.study, "canEdit": True}
        if params and params.get("quality"):
            detail["quality"] = self.quality
        if params and params.get("benchmark"):
            detail["benchmark"] = (
                {
                    "state": "ready",
                    "suiteDigest": self.digest,
                    "installed": [
                        r["task_slug"] for r in self.study["claims_matrix"]["rows"]
                    ],
                }
                if self.ready
                else {"state": "missing", "installed": []}
            )
        return detail

    def post(self, path, body):
        self.posts.append((path, body))
        if path.endswith("/studies"):
            assert body == {
                "study_id": "pilot-copy",
                "reuse_from": {"study_id": "original", "revision_num": 4},
            }
            self.study = {
                **self.study,
                "study_id": "pilot-copy",
                "revision_num": 1,
                "status": "draft",
                "subject": {**self.study["subject"], "redaction_checked": False},
            }
        elif path.endswith("/reader-access"):
            assert body == {"revision": 4, "pair": "a" * 64, "approve": True}
            return {"revision": 4, "pair": "a" * 64, "state": "approved"}
        else:
            assert body["expected_revision"] == self.study["revision_num"]
            status = {
                "revisions": "draft",
                "lock-card": "card_locked",
                "lock-study": "study_locked",
            }[path.split("/")[-1]]
            self.study = {
                **self.study,
                "revision_num": self.study["revision_num"] + 1,
                "status": status,
            }
            if "subject" in body:
                self.study["subject"] = body["subject"]
            if path.endswith("/lock-study"):
                self.study["claims_matrix"] = {
                    **self.study["claims_matrix"],
                    "sealed_suite_digest": self.digest,
                }
        return {"study": self.study}


def settings(**overrides):
    return SimpleNamespace(
        **(
            {
                "study_id": "original",
                "new_id": "pilot-copy",
                "format": "text",
                "non_interactive": False,
                "preview": False,
                "setup": None,
            }
            | overrides
        )
    )


def test_fresh_copy_preserves_the_verifiable_design_and_never_dispatches(monkeypatch):
    client = Workspace()
    source = json.dumps(client.study)
    args = settings()
    replies = iter(
        ["create pilot-copy", "reviewed source", "lock criteria", "seal plan"]
    )
    monkeypatch.setattr("builtins.input", lambda: next(replies))
    assert design(args, client)["quality"] == client.quality
    assert not client.posts
    assert reuse(args, client)["state"] == "draft"
    args.study_id = "pilot-copy"
    assert lock(args, client)["revision"] == 3
    assert seal(args, client)["state"] == "study_locked"
    assert client.posts[-1][1]["expected_suite_digest"] == client.digest
    assert client.posts[-1][1]["arms_plan"] == PLAN
    assert [p.split("/")[-1] for p, _ in client.posts] == [
        "studies",
        "revisions",
        "lock-card",
        "lock-study",
    ]
    assert all("original/" not in p for p, _ in client.posts)
    assert json.loads(source)["arms_plan"] == client.study["arms_plan"]


def test_reviewed_short_copy_checks_each_receipt_and_preserves_all_questions(monkeypatch):
    client=Workspace()
    source=client.study
    source["value_card"].update(planned_attempts=5, claims=[{"claim_id":"A","estimand":"fixed_suite"}])
    client.features={"study_pilot"}
    original=client.post
    def post(path, body):
        if path.endswith("/studies"):
            assert body["attempts"]==2
            result=original(path,{k:v for k,v in body.items() if k!="attempts"})
            result["study"]["value_card"]={**source["value_card"],"planned_attempts":2}
            result["study"]["arms_plan"]={**source["arms_plan"],"attempts":2}
        else:
            result=original(path,body)
            if path.endswith("/lock-study"):
                assert body["measurement_mode"]=="pilot"
                result["study"]["claims_matrix"]["measurement_mode"]="pilot"
        return result
    client.post=post
    answers=iter(["create pilot-copy","reviewed source","lock criteria","seal plan"])
    monkeypatch.setattr("builtins.input",lambda: next(answers))
    assert reuse(settings(attempts=2),client)["state"]=="draft"
    target=settings(study_id="pilot-copy", pilot=True)
    assert lock(target,client)["state"]=="card_locked"
    assert seal(target,client)["state"]=="study_locked"
    assert source["value_card"]["planned_attempts"]==5 and "measurement_mode" not in source["claims_matrix"]
    assert client.study["claims_matrix"]["rows"]==source["claims_matrix"]["rows"]


def test_seal_is_bound_to_the_previous_review_even_if_a_replacement_is_proven(
    monkeypatch,
):
    client = Workspace()
    client.study["status"] = "card_locked"
    reviewed = client.digest

    def replace():
        client.digest = "b" * 64
        return "seal plan"

    monkeypatch.setattr("builtins.input", replace)
    with pytest.raises(CliError, match="locked benchmark version"):
        seal(settings(), client)
    assert (
        len(client.posts) == 1
        and client.posts[0][1]["expected_suite_digest"] == reviewed
    )
    client.study["status"] = "card_locked"
    client.digest = None
    with pytest.raises(CliError, match="installed task version"):
        seal(settings(), client)
    assert len(client.posts) == 1


def test_review_does_not_confirm_access_or_publish(monkeypatch):
    client = Workspace()
    client.study["arms_plan"] = {
        **PLAN,
        "arms": [{"name": "paired", "reader_pair": "a" * 64}],
    }
    with pytest.raises(CliError, match="register fresh"):
        reuse(settings(), client)
    assert (
        access(settings(approve=True, non_interactive=True), client)["state"]
        == "review"
    )
    assert not client.posts
    monkeypatch.setattr("builtins.input", lambda: "approve access")
    assert access(settings(approve=True), client)["state"] == "approved"
    assert len(client.posts) == 1


def test_protected_access_consent_covers_live_check_and_cleanup_only_after_review(monkeypatch):
    client = Workspace()
    client.study["arms_plan"] = {**PLAN, "arms": [{"name": "modeled-data", "reader_pair": client.digest}]}
    for row in client.study["claims_matrix"]["rows"]:
        row["protected_answer"] = {"question_id": row["task_slug"]}
    with pytest.raises(CliError, match="grader"):
        access(settings(approve=True, non_interactive=True), client)
    original = client.get

    def get(path):
        result = original(path)
        if path.endswith("/reader-access"):
            result["protectedGrading"] = True
        return result

    client.get = get
    preview = access(settings(approve=True, non_interactive=True), client)
    assert "known-answer" in preview["action"] and "removes" in preview["action"]
    assert "No model calls" in preview["action"] and "Compute charges" in preview["action"]
    assert not client.posts
    monkeypatch.setattr("builtins.input", lambda: "approve access")

    def post(path, body):
        client.posts.append((path, body))
        return {**get(path), "state": "approved"}

    client.post = post
    assert "eval known-answer original" in access(settings(approve=True), client)["next"]
    assert client.posts == [("/api/cc/studies/original/reader-access", {
        "revision": 4, "pair": client.digest, "approve": True, "protectedGrading": True, "verifyBeforeLaunch": True,
    })]


@pytest.fixture
def synthetic_access():
    client = Workspace()
    client.study.update(
        study_lock_digest="b" * 64, study_locked_by=client.user,
        arms_plan={**PLAN, "attempts": 2, "arms": [{"name": "modeled-data", "reader_pair": client.digest}]},
        purpose_brief={"execution": {"kind": "data", "verification": "live_workspace", "harness": "codex"}},
    )
    client.study["claims_matrix"]["measurement_mode"] = "pilot"
    for row in client.study["claims_matrix"]["rows"]:
        row["protected_answer"] = {"question_id": row["task_slug"]}
    original = client.get
    client.review = original("/reader-access")
    client.review.update(allowSyntheticNames=True, protectedGrading=True, readers=[{"mode": "existing"} for _ in range(2)])
    client.get = lambda path: json.loads(json.dumps(client.review)) if path.endswith("/reader-access") else original(path)

    def post(path, body):
        client.posts.append((path, body))
        return {**client.review, "state": "approved"}

    client.post = post
    return client


@pytest.fixture
def scoped_access(synthetic_access):
    client = synthetic_access
    client.review.pop("allowSyntheticNames")
    client.review.update(restrictedSandbox=True, broadMetastoreOwner=True, minutes=30, expiresAt=int(time.time()) + 7200)
    client.study["claims_matrix"]["rows"] = client.study["claims_matrix"]["rows"][:7]
    return client


@pytest.fixture(params=[False, True], ids=["restricted", "controlled"])
def sandbox_access(scoped_access, codex_reader_plan, request):
    if request.param:
        scoped_access.review["controlledQuery"] = True
        scoped_access.review["plan"] = scoped_access.study["arms_plan"] = codex_reader_plan(scoped_access.digest)
    return scoped_access


def test_restricted_access_rechecks_the_full_window_after_human_review(sandbox_access, monkeypatch):
    client = sandbox_access
    deadline = client.review["expiresAt"] - client.review["minutes"] * 60
    monkeypatch.setattr(time, "time", lambda: deadline - 1)
    status = access(settings(approve=False), client)
    assert status["expiresAt"] == client.review["expiresAt"] and status["minutes"] == 30
    assert "eval access original --approve" in status["next"]
    assert "pair" not in status and "readers" not in status

    def confirm():
        monkeypatch.setattr(time, "time", lambda: deadline)
        return "approve access"

    monkeypatch.setattr("builtins.input", confirm)
    with pytest.raises(CliError):
        access(settings(approve=True), client)
    expired = access(settings(approve=False), client)
    assert expired["state"] == "expired" and "eval reuse original --as NEW_ID" in expired["next"]
    assert not client.posts


@pytest.mark.parametrize("broad", [False, True])
def test_restricted_access_uses_same_human_decision_and_exact_scoped_body(sandbox_access, broad, monkeypatch):
    client = sandbox_access
    controlled = client.review.get("controlledQuery")
    if not broad:
        client.review.pop("broadMetastoreOwner")
    preview = access(settings(approve=True, non_interactive=True), client)
    assert preview["review"]["visibilityScope"] == (CONTROLLED_QUERY_NOTICE if controlled else RESTRICTED_SANDBOX_NOTICE)
    assert not client.posts
    monkeypatch.setattr("builtins.input", lambda: "approve access")
    result = access(settings(approve=True), client)
    assert result["restrictedSandbox"] is True and "known-answer" in result["next"]
    assert result.get("controlledQuery") is controlled
    assert client.posts == [("/api/cc/studies/original/reader-access", {
        "revision": 4, "pair": client.digest, "approve": True, "protectedGrading": True,
        "verifyBeforeLaunch": True, "restrictedSandbox": True,
        **({"controlledQuery": True} if controlled else {}),
    })]


@pytest.mark.parametrize("fault", ["none", "pair", "omitted", "rebound"])
def test_reuse_keeps_all_seven_questions_without_any_prior_reader_approval(scoped_access, monkeypatch, fault):
    client = scoped_access
    client.features = {"reader_registration"}
    client.study["claims_matrix"]["rows"][0]["proof_status"] = {"good": True}
    original = json.dumps(client.study)

    def create(path, body):
        assert path == "/api/cc/studies"
        assert body == {"study_id": "pilot-copy", "reuse_from": {"study_id": "original", "revision_num": 4}}
        copy = json.loads(original)
        copy.update(study_id="pilot-copy", revision_num=1, status="draft", study_lock_digest=None,
                    study_locked_by=None, arms_plan=copy["arms_plan"] if fault == "pair" else None)
        matrix = copy["claims_matrix"]
        matrix.pop("measurement_mode")
        matrix["rows"][0].pop("proof_status")
        if fault == "omitted":
            matrix["rows"].pop()
        if fault == "rebound":
            matrix["rows"][1]["protected_answer"]["question_id"] = "other"
        return {"study": copy}

    client.post = create
    monkeypatch.setattr("builtins.input", lambda: "create pilot-copy")
    if fault == "none":
        result = reuse(settings(), client)
        assert result["state"] == "draft" and "eval access pilot-copy --prepare-readers" in result["next"]
    else:
        with pytest.raises(CliError):
            reuse(settings(), client)
    assert json.dumps(client.study) == original


@pytest.mark.parametrize("change", [
    {"restrictedSandbox": x} for x in [False, 1, None, "true"]
] + [{"controlledQuery": x} for x in [False, 1, None, "true"]]
  + [{"controlled_query": True}, {"controlled-query": True}, {"controlledQuery": True, "allowSyntheticNames": True},
     {"restricted_sandbox": True}, {"restricted-sandbox": True}, {"allowSyntheticNames": True},
     {"minutes": 14}, {"minutes": True}, {"minutes": 241}, {"expiresAt": "2000000000"}, {"expiresAt": True},
     {"protectedGrading": False}, {"broadMetastoreOwner": False}, {"pair": "4"*64},
     {"readers": [{"mode": "temporary"}, {"mode": "existing"}]}])
def test_noncanonical_or_ineligible_sandbox_review_never_approves(scoped_access, change):
    scoped_access.review.update(change)
    with pytest.raises(CliError):
        access(settings(approve=True, non_interactive=True), scoped_access)
    assert not scoped_access.posts


@pytest.mark.parametrize("change", ["unscoped", "synthetic", "review", "response"])
def test_broad_owner_never_upgrades_an_existing_profile_or_approves_drift(scoped_access, monkeypatch, change):
    client = scoped_access
    if change in ("unscoped", "synthetic"):
        client.review.pop("restrictedSandbox")
        if change == "synthetic":
            client.review["allowSyntheticNames"] = True
        result = access(settings(approve=False), client)
        assert result["state"] == "blocked" and result["issue"] == "metastore"
        assert "eval reuse" in result["diagnosis"] and "--prepare-readers" in result["diagnosis"]
    if change == "response":
        post = client.post
        client.post = lambda *args: {k: v for k, v in post(*args).items() if k != "restrictedSandbox"}

    def approve():
        if change == "review":
            client.review.pop("restrictedSandbox")
        return "approve access"

    monkeypatch.setattr("builtins.input", approve)
    with pytest.raises(CliError):
        access(settings(approve=True), client)
    assert len(client.posts) == int(change == "response")


@pytest.mark.parametrize("fault", ["none", "scope", "pair", "question"])
def test_restricted_seal_preserves_questions_and_binds_only_the_digest(sandbox_access, monkeypatch, fault):
    client = sandbox_access
    controlled = client.review.get("controlledQuery")
    client.features = {"study_pilot"}
    client.study.update(status="card_locked", study_lock_digest=None, study_locked_by=None, arms_plan=None,
                        value_card={"planned_attempts": 2, "claims": [{"estimand": "fixed_suite"}]})
    client.study["claims_matrix"].pop("measurement_mode")
    read = client.get
    client.get = lambda path, params=None: read(path) if path.endswith("/reader-access") else Workspace.get(client, path, params)
    original = json.dumps(client.study["claims_matrix"]["rows"])

    def save(path, body):
        assert path.endswith("/lock-study")
        client.posts.append((path, body))
        assert body["arms_plan"] == client.review["plan"] and "restricted" not in json.dumps(body)
        assert "controlled" not in json.dumps(body)
        saved = json.loads(json.dumps(client.study))
        saved.update(status="study_locked", revision_num=5, arms_plan=body["arms_plan"], study_lock_digest="f"*64)
        saved["claims_matrix"].update(measurement_mode="pilot", sealed_suite_digest=client.digest)
        if fault == "pair":
            saved["arms_plan"] = {"arms": [{"reader_pair": "0"*64}]}
        if fault == "question":
            saved["claims_matrix"]["rows"].pop()
        return {"study": saved}

    client.post = save
    preview = seal(settings(preview=True), client)["review"]
    assert preview["visibilityScope"] == (CONTROLLED_QUERY_NOTICE if controlled else RESTRICTED_SANDBOX_NOTICE)
    assert preview.get("controlledQuery") is controlled

    def confirm():
        if fault == "scope":
            client.review.pop("controlledQuery" if controlled else "restrictedSandbox")
        return "seal plan"

    monkeypatch.setattr("builtins.input", confirm)
    if fault == "none":
        assert seal(settings(), client)["state"] == "study_locked"
    else:
        with pytest.raises(CliError):
            seal(settings(), client)
    assert len(client.posts) == int(fault != "scope")
    assert json.dumps(client.study["claims_matrix"]["rows"]) == original


def test_approval_requires_exact_synthetic_attestation_and_echo(synthetic_access, monkeypatch):
    client = synthetic_access
    preview = access(settings(approve=True, non_interactive=True), client)
    assert preview["review"]["visibilityScope"] == SYNTHETIC_SCOPE
    monkeypatch.setattr("builtins.input", lambda: "approve access")
    assert access(settings(approve=True), client)["state"] == "declined" and not client.posts
    monkeypatch.setattr("builtins.input", lambda: "approve access " + SYNTHETIC_ATTESTATION)
    assert access(settings(approve=True), client)["allowSyntheticNames"] is True
    assert client.posts == [("/api/cc/studies/original/reader-access", {
        "revision": 4, "pair": client.digest, "approve": True, "protectedGrading": True,
        "verifyBeforeLaunch": True, "allowSyntheticNames": True,
    })]


@pytest.mark.parametrize("fault", [
    "ordinary", "mixed", "unsealed", "false", "one", "null", "temporary", "different-owner", "different-locker",
    "different-pair", "missing-grader", "changed", "wrong-echo",
])
def test_synthetic_approval_rejects_wrong_scope_or_drift(synthetic_access, monkeypatch, fault):
    client = synthetic_access
    data = client.review
    if fault == "ordinary":
        client.study["claims_matrix"].pop("measurement_mode")
    elif fault == "mixed":
        client.study["claims_matrix"]["rows"][0].pop("protected_answer")
    elif fault == "unsealed":
        client.study.pop("study_lock_digest")
    elif fault in ("false", "one", "null"):
        data["allowSyntheticNames"] = {"false": False, "one": 1, "null": None}[fault]
    elif fault == "temporary":
        data["readers"][1]["mode"] = "temporary"
    elif fault == "different-owner":
        client.user = "other@example.org"
    elif fault == "different-locker":
        client.study["study_locked_by"] = "other@example.org"
    elif fault == "different-pair":
        data["pair"] = "f" * 64
    elif fault == "missing-grader":
        data.pop("protectedGrading")
    elif fault == "wrong-echo":
        post = client.post
        client.post = lambda *a: {**post(*a), "allowSyntheticNames": 1}

    def answer():
        if fault == "changed":
            data.pop("allowSyntheticNames")
        return "approve access " + SYNTHETIC_ATTESTATION

    monkeypatch.setattr("builtins.input", answer)
    with pytest.raises(CliError):
        access(settings(approve=True), client)
    assert len(client.posts) == int(fault == "wrong-echo")


@pytest.mark.parametrize("kept", [True, False])
def test_reader_recovery_requires_a_new_unassigned_comparison(monkeypatch, kept, capsys):
    client = Workspace()
    client.features = ("reader_registration",)
    client.study["arms_plan"] = {**PLAN, "arms": [{"name": "paired", "reader_pair": "b" * 64}]}
    before = client.study
    post = client.post

    def create(path, data):
        result = post(path, data)
        if not kept:
            result["study"]["arms_plan"] = None
        return result

    client.post = create
    monkeypatch.setattr("builtins.input", lambda: "create pilot-copy")
    if kept:
        with pytest.raises(CliError, match="fresh reader setup"):
            reuse(settings(), client)
    else:
        assert "fresh readers" in reuse(settings(), client)["next"]
    assert len(client.posts) == 1 and before["arms_plan"]["arms"][0]["reader_pair"] == "b" * 64
    assert "b" * 64 not in capsys.readouterr().err


def test_new_study_missing_suite_stays_editable():
    client = Workspace()
    client.study.update(status="card_locked", arms_plan=None)
    client.ready = False
    with pytest.raises(CliError, match="install"):
        seal(settings(), client)
    client.ready = True
    assert seal(settings(non_interactive=True), client)["review"]["setup"] == PLAN
    assert not client.posts


def test_review_exact_ontology_domain_for_reused_setup():
    client = Workspace()
    client.study.update(
        status="card_locked",
        arms_plan={
            **PLAN,
            "arms": [
                {
                    "name": "lookup",
                    "mcp_tools": "ontology_get_asset_info,ontology_list_domains,ontology_search",
                }
            ],
        },
    )
    result = seal(settings(domain="Shipping", non_interactive=True), client)
    assert result["review"]["setup"]["ontology_domain"] == "Shipping"
    assert not client.posts


def test_local_design_json_must_be_unambiguous(tmp_path):
    config = tmp_path / "plan.json"
    config.write_text('{"model": "small", "model":"large"}')
    with pytest.raises(CliError):
        design_file(config)
    config.write_text('{"v": NaN}')
    with pytest.raises(CliError):
        design_file(config)
