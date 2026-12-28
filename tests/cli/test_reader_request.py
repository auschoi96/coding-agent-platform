"""Keep operator-only reader review outside the study conversation."""

import hashlib
import io
import json
import os
from pathlib import Path
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from databricks.sdk.errors import NotFound, PermissionDenied
from databricks.sdk.service import jobs

from harnessops import design, reader_request as request, review
from harnessops.cli import build_parser
from harnessops.errors import CliError
from harnessops.studio import _Interview


def inputs():
    return iter(
        ["raw_reader", "raw_estate", "clean_reader", "clean_estate", "hidden.ref.grade", "done", "120"]
    )


@pytest.fixture
def pair(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    sid = "portfolio"
    client = SimpleNamespace(user="user@example.org", workspace_id="101")
    study = {
        "study_id": sid,
        "status": "draft",
        "owner_user": client.user,
        "revision_num": 1,
        "purpose_brief": {"execution": {"kind": "data"}},
        "claims_matrix": {"suite_name": "envs/prod/suites/portfolio.yaml"},
    }
    review = {
        "studyId": sid,
        "revision": 1,
        "state": "missing",
        "modelPolicy": "not_enabled",
        "registration": {"workspace": "101", "suite": study["claims_matrix"]["suite_name"]},
    }
    profile = {"study_id": sid, "readers": ["raw_reader", "clean_reader"], "protected": ["hidden.ref.grade"]}
    client.get = Mock(
        side_effect=lambda path: deepcopy(
            review if path.endswith("/reader-access") else {"canEdit": True, "study": study}
        )
    )
    client.post = Mock(side_effect=AssertionError)
    client.stream = Mock(side_effect=AssertionError)
    args = build_parser().parse_args(["--profile", "team", "eval", "access", sid, "--prepare-readers"])
    planner = Mock(return_value=(profile, {"grantsNeeded": 2}))
    monkeypatch.setattr(request, "_plan", planner)
    fields = inputs()
    monkeypatch.setattr("builtins.input", lambda: next(fields))
    monkeypatch.setattr(request, "review", Mock(return_value=None))
    return SimpleNamespace(
        args=args, client=client, study=study, access=review, profile=profile, planner=planner, home=tmp_path
    )


def test_interactive_reader_request_requires_review_and_stays_local(pair):
    p = pair
    out = design.access(p.args, p.client)
    body = Path(out["localRequest"]).read_bytes()
    assert json.loads(body) == p.profile
    assert not os.stat(out["localRequest"]).st_mode & 0o077
    assert out["profileDigest"] == hashlib.sha256(body).hexdigest()
    assert out["accessChanged"] is False
    assert p.planner.call_count == 2
    assert request.review.call_args.args[2]["modelPolicy"] == "not_enabled"
    assert request.review.call_args.args[3] == "save request " + out["profileDigest"][:12]
    assert "hidden.ref" not in json.dumps(out)
    assert not p.client.post.called and not p.client.stream.called


@pytest.mark.parametrize("mode", ["preview", "non_interactive", "json"])
def test_automation_never_enters_the_operator_wizard(pair, mode):
    if mode == "json":
        pair.args.format = mode
    else:
        setattr(pair.args, mode, True)
    assert design.access(pair.args, pair.client)["state"] == "review"
    assert not pair.planner.called and not request.review.called and not list(pair.home.iterdir())


@pytest.mark.parametrize(
    "change", ["actor", "sealed", "wrong study", "not data", "workspace", "stale", "already registered"]
)
def test_refuse_mismatched_authority_or_scope(pair, change):
    if change == "actor":
        pair.client.user = "other@example.org"
    if change == "sealed":
        pair.study["status"] = "study_locked"
    if change == "wrong study":
        pair.access["studyId"] = "other"
    if change == "not data":
        pair.study["purpose_brief"]["execution"]["kind"] = "offline"
    if change == "workspace":
        pair.client.workspace_id = "202"
    if change == "stale":
        pair.access["revision"] += 1
    if change == "already registered":
        pair.access["state"] = "available"
    with pytest.raises(CliError):
        design.access(pair.args, pair.client)
    assert not pair.planner.called and not list(pair.home.iterdir())


def test_declining_studio_review_does_not_send_names_to_the_model_or_modify_the_study(pair, capsys):
    request.review.return_value = {"state": "declined"}
    studio = _Interview(pair.args, pair.client, [], study=pair.study)
    assert studio.command("/readers") is None
    assert "Stopped at review" in capsys.readouterr().err
    assert pair.planner.call_count == 1
    assert not pair.client.post.called and not pair.client.stream.called
    assert studio.conversation is None and not list(pair.home.iterdir())
    assert "raw_reader" not in json.dumps(studio.payload("continue"))


@pytest.mark.parametrize(
    ("state", "sealed", "text"),
    [
        ("approved", True, "approved for one measurement"),
        ("available", False, "Two readers are registered"),
        ("missing", True, "original registration"),
        ("expired", True, "window expired"),
        ("changed", True, "settings changed"),
        ("unavailable", False, "Verify reader status"),
    ],
)
def test_reader_status_does_not_offer_unusable_preparation(pair, state, sealed, text, capsys):
    pair.access["state"] = state
    if sealed:
        pair.study.update(status="study_locked", study_lock_digest="a" * 64)
    session = _Interview(pair.args, pair.client, [], study=pair.study)
    session.reader_status()
    session.command("/readers")
    out = capsys.readouterr().err
    assert text in out and "eval access portfolio" in out and "/readers" not in out
    assert not pair.planner.called and not pair.client.post.called and not pair.client.stream.called


def test_missing_reader_guidance_on_resume_does_not_open_a_form(pair, capsys):
    session = _Interview(pair.args, pair.client, [], study=pair.study)
    session.reader_status()
    assert "Use /readers" in capsys.readouterr().err
    assert not pair.planner.called and not pair.client.post.called and not pair.client.stream.called


@pytest.mark.parametrize("action", ["prepare_readers", "register_readers", "connect_group", "approve", None])
def test_metastore_block_precedes_reader_wizard_and_all_access_actions(pair, action):
    pair.access.update(state="blocked", issue="metastore", detail="private-error")
    pair.args.prepare_readers = action == "prepare_readers"
    if action:
        setattr(pair.args, action, True)
        with pytest.raises(CliError) as exc:
            design.access(pair.args, pair.client)
        assert str(exc.value) == design.METASTORE_BLOCK
    else:
        assert design.access(pair.args, pair.client) == {
            "state": "blocked", "issue": "metastore", "studyId": "portfolio", "revision": 1,
            "diagnosis": design.METASTORE_BLOCK,
        }
    assert pair.client.get.call_count == 2
    assert not pair.planner.called and not request.review.called and not pair.client.post.called


@pytest.mark.parametrize("local", [True, False])
def test_studio_explains_metastore_isolation_without_a_model_turn(pair, local, capsys):
    if local:
        pair.planner.side_effect = CliError(design.METASTORE_BLOCK)
    else:
        pair.access.update(state="blocked", issue="metastore")
    _Interview(pair.args, pair.client, [], study=pair.study).command("/readers")
    assert capsys.readouterr().err.endswith(design.METASTORE_BLOCK + "\n")
    assert pair.planner.call_count == int(local)
    assert not pair.client.stream.called and not pair.client.post.called


@pytest.mark.parametrize("change", ["grants", "revision", "registration"])
def test_recheck_after_review_detects_drift(pair, change):
    def moved(*_args):
        if change == "grants":
            pair.planner.return_value = (pair.profile, {"grantsNeeded": 3})
        if change == "revision":
            pair.study["revision_num"] += 1
        if change == "registration":
            pair.access["state"] = "available"

    request.review.side_effect = moved
    with pytest.raises(CliError):
        design.access(pair.args, pair.client)
    assert not pair.client.post.called and not list(pair.home.iterdir())


def test_operator_review_and_runtime_authorization_are_mutually_exclusive():
    with pytest.raises(CliError):
        build_parser().parse_args(
            ["--profile", "team", "eval", "access", "sample", "--prepare-readers", "--approve"]
        )


@pytest.mark.parametrize("other", [[], ["--register-readers", "request.json"], ["--approve"], ["--connect-group"]])
@pytest.mark.parametrize("option", ["--controlled-query", "--allow-synthetic-names"])
def test_policy_flag_is_only_a_private_preparation_choice(other, option):
    with pytest.raises(CliError, match="only with --prepare-readers"):
        build_parser().parse_args(["--profile", "team", "eval", "access", "sample", option, *other])


def test_controlled_query_cannot_mix_with_a_synthetic_exception():
    with pytest.raises(CliError):
        build_parser().parse_args(["--profile", "team", "eval", "access", "sample", "--prepare-readers",
                                   "--controlled-query", "--allow-synthetic-names"])


def synthetic_pair(p):
    p.study["purpose_brief"]["execution"].update(verification="live_workspace", harness="codex")
    p.study["claims_matrix"]["rows"] = [{"protected_answer": {"question_id": "q"}}]
    p.access["protectedGrading"] = True
    p.access["registration"]["model"] = "openai/kit.cap_gateway.coding_astra"
    p.profile.update(
        model=p.access["registration"]["model"], version=1,
        grading={"table_id": "10000000-0000-4000-8000-000000000003"},
        readers=[{"label": label, "application_id": f"10000000-0000-4000-8000-00000000000{i}", "tables": [table]}
                 for i, (label, table) in enumerate([
                     ("raw_reader", "raw_estate.current.holdings"), ("clean_reader", "clean_estate.current.holdings")
                 ], 1)],
    )
    return {**p.profile, "allow_synthetic_names": True}


@pytest.mark.parametrize("choice", ["", "yes", "ordinary", "trailing", "attest"])
def test_private_synthetic_attestation_binds_exact_choice_to_digest(pair, monkeypatch, capsys, choice):
    profile = synthetic_pair(pair)
    pair.args = build_parser().parse_args([
        "--profile", "team", "eval", "access", "portfolio", "--prepare-readers", "--allow-synthetic-names"
    ])
    expected = hashlib.sha256(request._canonical(profile)).hexdigest()
    phrase = "save request " + expected[:12]
    confirmed = phrase + " " + design.SYNTHETIC_ATTESTATION
    answer = {"ordinary": phrase, "attest": confirmed, "trailing": confirmed + " "}.get(choice, choice)
    values = iter([*inputs(), answer])
    monkeypatch.setattr("builtins.input", lambda: next(values))
    monkeypatch.setattr(request, "review", review.review)
    result = design.access(pair.args, pair.client)
    out = capsys.readouterr().err
    assert "equivalent visibility" in out and "definitions" in out and "answer key" in out
    assert not pair.client.post.called and not pair.client.stream.called
    if choice == "attest":
        assert result["allowSyntheticNames"] is True and result["profileDigest"] == expected
        assert Path(result["localRequest"]).read_bytes() == request._canonical(profile)
        assert not os.stat(result["localRequest"]).st_mode & 0o077
        assert "hidden.ref" not in json.dumps(result)
    else:
        assert result["state"] == "declined" and not list(pair.home.iterdir())


@pytest.mark.parametrize("fault", ["unprotected", "mixed", "temporary", "missing-key", "injected", "wrong-verification"])
def test_synthetic_exception_never_promotes_other_profiles(pair, fault):
    synthetic_pair(pair)
    pair.args.allow_synthetic_names = True
    if fault == "mixed":
        pair.study["claims_matrix"]["rows"].append({})
    elif fault == "unprotected":
        pair.study["claims_matrix"]["rows"].clear()
        del pair.access["protectedGrading"]
    elif fault == "temporary":
        pair.profile["readers"][1]["temporary_group_id"] = "123"
    elif fault == "missing-key":
        del pair.profile["grading"]
    elif fault == "injected":
        pair.access["registration"]["allowSyntheticNames"] = True
    else:
        pair.study["purpose_brief"]["execution"]["verification"] = "offline"
    with pytest.raises(CliError):
        design.access(pair.args, pair.client)
    assert not request.review.called and not list(pair.home.iterdir()) and not pair.client.post.called


def test_synthetic_preview_never_saves_or_requests_reader_names(pair):
    synthetic_pair(pair)
    pair.args.allow_synthetic_names = pair.args.non_interactive = True
    result = design.access(pair.args, pair.client)
    assert result["state"] == "review" and "synthetic" in result["next"]
    assert not pair.planner.called and not request.review.called and not list(pair.home.iterdir())


@pytest.mark.parametrize("broad,explicit", [(False, False), (True, False), (False, True), (True, True)])
def test_protected_codex_preparation_selects_the_reviewed_policy(pair, broad, explicit):
    synthetic_pair(pair)
    if broad:
        pair.access["broadMetastoreOwner"] = True
    if explicit:
        pair.args = build_parser().parse_args([
            "--profile", "team", "eval", "access", "portfolio", "--prepare-readers", "--controlled-query",
        ])
    pair.profile["restricted_sandbox"] = True
    expected = {"restricted_sandbox": True}
    if broad or explicit:
        pair.profile["controlled_query"] = expected["controlled_query"] = True
    saved = design.access(pair.args, pair.client)
    assert Path(saved["localRequest"]).read_bytes() == request._canonical(pair.profile)
    assert "allowSyntheticNames" not in saved and "allow_synthetic_names" not in pair.profile
    assert saved["restrictedSandbox"] is True and "broadMetastoreOwner" not in pair.profile
    assert "model opt-in" in saved["next"] and "setup --study portfolio" in saved["next"]
    assert ("controlledQuery" in saved) == (broad or explicit)
    assert all(call.kwargs == expected for call in pair.planner.call_args_list)
    notice = design.CONTROLLED_QUERY_NOTICE if broad or explicit else design.RESTRICTED_SANDBOX_NOTICE
    assert request.review.call_args.args[2]["visibilityScope"] == notice
    assert not request.review.call_args.args[4]


@pytest.mark.parametrize("fault", ["harness", "model", "grading", "effort", "temporary", "downgrade"])
def test_only_eligible_controlled_queries_reach_human_review(pair, fault):
    synthetic_pair(pair)
    pair.args.controlled_query = True
    pair.profile.update(restricted_sandbox=True, controlled_query=True)
    if fault == "harness":
        pair.study["purpose_brief"]["execution"]["harness"] = "claude-code"
    elif fault == "model":
        pair.access["registration"]["model"] = "openai/kit.cap_gateway.coding_default"
    elif fault == "grading":
        pair.study["claims_matrix"]["rows"].clear()
        del pair.access["protectedGrading"]
    elif fault == "effort":
        pair.study["arms_plan"] = {"reasoning_effort": "medium"}
    elif fault == "temporary":
        pair.profile["readers"][0]["temporary_group_id"] = "123"
    else:
        del pair.profile["controlled_query"]
    with pytest.raises(CliError):
        design.access(pair.args, pair.client)
    assert not request.review.called and not pair.client.post.called and not list(pair.home.iterdir())


def test_controlled_preview_and_studio_never_bind_the_missing_registration(pair, capsys):
    synthetic_pair(pair)
    pair.access["broadMetastoreOwner"] = True
    pair.args.preview = True
    result = design.access(pair.args, pair.client)
    assert result["visibilityScope"] == design.CONTROLLED_QUERY_NOTICE and "--controlled-query" in result["next"]
    assert result["restrictedSandbox"] is result["controlledQuery"] is True
    _Interview(pair.args, pair.client, [], study=pair.study).reader_status()
    assert design.CONTROLLED_QUERY_NOTICE in capsys.readouterr().err
    assert "controlledQuery" not in pair.access and not pair.planner.called and not list(pair.home.iterdir())


def test_legacy_synthetic_choice_rejected_on_broad_ownership_before_inventory(pair):
    synthetic_pair(pair)
    pair.args.allow_synthetic_names = True
    pair.access["broadMetastoreOwner"] = True
    with pytest.raises(CliError, match="without --allow-synthetic-names"):
        design.access(pair.args, pair.client)
    assert not pair.planner.called and not pair.client.post.called


def test_restricted_preview_discloses_scope_without_collecting_names(pair):
    synthetic_pair(pair)
    pair.args.preview = True
    result = design.access(pair.args, pair.client)
    assert result["visibilityScope"] == design.RESTRICTED_SANDBOX_NOTICE
    assert not pair.planner.called and not pair.client.post.called and not list(pair.home.iterdir())


@pytest.fixture
def enrollment(monkeypatch, pair):
    p = pair
    p.client.features = ("reader_registration",)
    p.client.build_id = "build"
    p.client.workspace_url = "https://example.cloud.databricks.com"
    p.access["modelPolicy"] = "enabled"
    p.profile.update(
        model="openai/kit.cap_gateway.coding_astra",
        warehouse_id="123456789abcdef0",
        workspace_id="101",
        suite="envs/prod/suites/portfolio.yaml",
        readers=[
            {"label": "raw_reader", "tables": ["raw_estate.current.holdings"]},
            {"label": "clean_reader", "tables": ["clean_estate.current.holdings"]},
        ],
        minutes=120,
        expires_at=int(request.time.time()) + 36000,
    )
    p.planner.return_value = (p.profile, {"modelGroupExecute": True})
    p.file = p.home / "profile.json"
    p.file.write_text(json.dumps(p.profile))
    p.args.prepare_readers = False
    p.args.register_readers = str(p.file)
    def record(path, body):
        p.access.update(state="available", pair=body["profileDigest"])
        return {
            "state": "recorded",
            "studyId": "portfolio",
            **{k: body[k] for k in ("revision", "run", "profileDigest")},
        }
    p.client.post = Mock(side_effect=record)
    p.fire = Mock(return_value=2**53 + 99)
    p.authority = Mock(return_value=(120, "ci"))
    p.run = {
        "run_id": 2**53 + 99,
        "job_id": 120,
        "creator_user_name": "ci",
        "run_type": "JOB_RUN",
        "trigger": "ONE_TIME",
        "status": {"state": "RUNNING"},
        "state": {"life_cycle_state": "RUNNING"},
        "tasks": [{"task_key": "register", "attempt_number": 0}],
    }
    opened = int(request.time.time()) - 2
    p.marker = {
        "version": 1, "workspace_id": "101", "catalog": "kit", "env": "prod",
        "warehouse_id": p.profile["warehouse_id"], "job": "120", "run": str(p.run["run_id"]),
        "opened_at": opened, "expires_at": opened + 150,
    }
    p.finished = {
        **p.run,
        "state": {"life_cycle_state": "TERMINATED", "result_state": "SUCCESS"},
        "status": {"state": "TERMINATED"},
        "tasks": [{"task_key": "register", "attempt_number": 0, "state": {"result_state": "SUCCESS"}}],
    }
    p.workspace = Mock()
    p.workspace.config.host = p.client.workspace_url
    p.workspace.get_workspace_id.return_value = 101
    p.workspace.jobs.get_run.side_effect = lambda **_: jobs.Run.from_dict(p.finished if p.client.post.called else p.run)
    p.workspace.files.download.side_effect = lambda *_: SimpleNamespace(contents=io.BytesIO(request._canonical(p.marker)))
    monkeypatch.setattr(request, "_human", lambda ws: p.client.user)
    monkeypatch.setattr(request, "_workspace", Mock(return_value=p.workspace))
    monkeypatch.setattr(request, "_administrative_job", p.authority)
    monkeypatch.setattr(request._OperatorAdapter, "submit", p.fire)
    return p


def test_operator_registers_only_exact_reviewed_profile_and_verifies_the_receipt(enrollment):
    p = enrollment
    result = design.access(p.args, p.client)
    assert result["state"] == "registered" and result["run"] == str(2**53 + 99)
    assert p.authority.call_count == p.planner.call_count == 2
    assert p.fire.call_count == p.client.post.call_count == 1
    assert p.fire.call_args.args[1] == 120
    expected = hashlib.sha256(request._canonical(p.profile)).hexdigest()
    assert request.review.call_args.args[3] == "register readers " + expected[:12]
    p.client.post.assert_called_once_with(
        "/api/cc/studies/portfolio/reader-registration",
        {"profile": p.profile, "profileDigest": expected, "run": str(2**53 + 99), "revision": 1},
    )
    assert "hidden.ref" not in json.dumps(result)
    p.workspace.jobs.get_run.assert_called_with(run_id=2**53 + 99, include_history=True)
    assert p.workspace.jobs.get_run.call_count == 3
    p.workspace.files.download.assert_called_once_with(
        f"/Volumes/kit/cap_ops/inputs/_studio_readers/prod/registration-open/{2**53+99}.json"
    )


@pytest.mark.parametrize("flag", [False, None, 1, "true"])
def test_synthetic_request_allows_only_literal_true(enrollment, flag):
    profile = synthetic_pair(enrollment)
    enrollment.file.write_text(json.dumps({**profile, "allow_synthetic_names": flag}))
    with pytest.raises(CliError):
        design.access(enrollment.args, enrollment.client)
    assert not enrollment.fire.called and not enrollment.client.post.called


@pytest.mark.parametrize("patch", [
    {"restricted_sandbox": value} for value in [False, None, 1, "true", []]
] + [{"restricted_sandbox": True, "controlled_query": value} for value in [False, None, 1, "true", []]]
  + [{"controlled_query": True}, {"controlledQuery": True}, {"controlled-query": True},
     {"restricted_sandbox": True, "controlled_query": True, "allow_synthetic_names": True},
     {"restrictedSandbox": True}, {"restricted-sandbox": True},
     {"restricted_sandbox": True, "allow_synthetic_names": True}, {"broadMetastoreOwner": True}])
def test_restricted_profile_rejects_aliases_conflicts_and_nonliteral_flags(enrollment, patch):
    p = enrollment
    synthetic_pair(p)
    p.file.write_bytes(request._canonical({**p.profile, **patch}))
    with pytest.raises(CliError):
        design.access(p.args, p.client)
    assert not p.planner.called and not p.fire.called and not p.client.post.called


@pytest.mark.parametrize("source", ["studio", "inventory"])
def test_broad_owner_cannot_register_a_new_codex_v4_file_or_upgrade_it_in_place(enrollment, source):
    p = enrollment
    synthetic_pair(p)
    p.profile.update(restricted_sandbox=True)
    original = request._canonical(p.profile)
    p.file.write_bytes(original)
    if source == "studio":
        p.access["broadMetastoreOwner"] = True
    else:
        p.planner.return_value = ({**p.profile, "controlled_query": True}, {"broadMetastoreOwner": True})
    with pytest.raises(CliError, match="--prepare-readers --controlled-query"):
        design.access(p.args, p.client)
    assert p.file.read_bytes() == original and not p.fire.called and not p.client.post.called


@pytest.mark.parametrize("fault", ["none", "tamper", "record", "boolean", "profile", "model", "closed"])
def test_registration_binds_controlled_query_to_both_receipts(enrollment, codex_reader_plan, monkeypatch, capsys, fault):
    p = enrollment
    synthetic_pair(p)
    p.profile.update(restricted_sandbox=True, controlled_query=True)
    p.access["broadMetastoreOwner"] = True
    raw = request._canonical(p.profile)
    digest = hashlib.sha256(raw).hexdigest()
    p.file.write_bytes(raw)
    original = p.client.post.side_effect
    if fault == "closed":
        p.run.update(end_time=100)

    def post(path, body):
        assert set(body) == {"profile", "profileDigest", "run", "revision"}
        assert request._canonical(body["profile"]) == raw and body["profileDigest"] == digest
        result = original(path, body)
        plan = codex_reader_plan(digest)
        if fault == "model":
            plan["current_model"] = "openai/kit.cap_gateway.coding_default"
        p.access.update(restrictedSandbox=True, readers=[{"mode": "existing"}] * 2, plan=plan,
                        expiresAt=p.profile["expires_at"], minutes=p.profile["minutes"])
        if fault != "profile":
            p.access["controlledQuery"] = True
        if fault != "record":
            result.update(restrictedSandbox=True, controlledQuery=1 if fault == "boolean" else True)
        return result

    def confirm():
        if fault == "tamper":
            p.file.write_bytes(request._canonical({k: v for k, v in p.profile.items() if k != "controlled_query"}))
        return "register readers " + digest[:12]

    p.client.post.side_effect = post
    monkeypatch.setattr(request, "review", review.review)
    monkeypatch.setattr("builtins.input", confirm)
    if fault == "none":
        result = design.access(p.args, p.client)
        assert result["state"] == "registered" and result["restrictedSandbox"] is result["controlledQuery"] is True
        assert "hidden.ref" not in json.dumps(result) and "separate approval" in result["next"]
    else:
        with pytest.raises(CliError) as refused:
            design.access(p.args, p.client)
        if fault == "closed":
            assert "--prepare-readers --controlled-query" in str(refused.value)
    assert design.CONTROLLED_QUERY_NOTICE in capsys.readouterr().err
    assert p.fire.call_count == int(fault != "tamper")
    assert p.client.post.call_count == int(fault not in ("tamper", "closed"))


@pytest.mark.parametrize("mode", ["restricted", "legacy", "legacy-broad", "mismatch", "temporary", "tamper"])
def test_private_registration_uses_file_policy_and_verifies_digest_and_receipt(enrollment, monkeypatch, capsys, mode):
    p = enrollment
    synthetic_pair(p)
    restricted = not mode.startswith("legacy")
    if restricted:
        p.profile["restricted_sandbox"] = True
    if mode == "legacy-broad":
        p.access["broadMetastoreOwner"] = True
    if mode == "temporary":
        p.profile["readers"][1]["temporary_group_id"] = "900"
    raw = request._canonical(p.profile)
    digest = hashlib.sha256(raw).hexdigest()
    p.file.write_bytes(raw)
    original = p.client.post.side_effect

    def post(path, body):
        result = original(path, body)
        if restricted and mode != "mismatch":
            p.access.update(restrictedSandbox=True, readers=[{"mode": "existing"}] * 2,
                            expiresAt=p.profile["expires_at"], minutes=p.profile["minutes"],
                            plan={"arms": [{"reader_pair": digest}]})
        return result

    def answer():
        if mode == "tamper":
            p.file.write_bytes(request._canonical({k: v for k, v in p.profile.items() if k != "restricted_sandbox"}))
        return "register readers " + digest[:12]

    p.client.post.side_effect = post
    monkeypatch.setattr(request, "review", review.review)
    monkeypatch.setattr("builtins.input", answer)
    if mode in ("restricted", "legacy"):
        result = design.access(p.args, p.client)
        assert result["state"] == "registered" and result["profileDigest"] == digest
        assert ("restrictedSandbox" in result) == restricted
        assert (design.RESTRICTED_SANDBOX_NOTICE in capsys.readouterr().err) == restricted
        assert request._canonical(p.client.post.call_args.args[1]["profile"]) == raw
    else:
        with pytest.raises(CliError):
            design.access(p.args, p.client)
        assert p.fire.call_count == p.client.post.call_count == int(mode == "mismatch")


@pytest.mark.parametrize("fault", ["none", "removed", "strict-receipt", "strict-study", "ordinary-choice"])
def test_registration_rebuilds_and_reconfirms_private_synthetic_choice(enrollment, monkeypatch, capsys, fault):
    p = enrollment
    profile = synthetic_pair(p)
    p.file.write_bytes(request._canonical(profile))
    digest = hashlib.sha256(p.file.read_bytes()).hexdigest()
    if fault == "strict-study":
        del p.access["protectedGrading"]
        del p.study["claims_matrix"]["rows"]
    record = p.client.post.side_effect

    def posted(path, body):
        result = record(path, body)
        if fault != "strict-receipt":
            p.access.update(allowSyntheticNames=True, readers=[{"mode": "existing"}] * 2,
                            plan={"arms": [{"reader_pair": digest}]})
        return result

    def confirm():
        if fault == "removed":
            p.file.write_bytes(request._canonical(p.profile))
        return "register readers " + digest[:12] + ("" if fault == "ordinary-choice" else " " + design.SYNTHETIC_ATTESTATION)

    p.client.post.side_effect = posted
    monkeypatch.setattr(request, "review", review.review)
    monkeypatch.setattr("builtins.input", confirm)
    if fault in ("none", "ordinary-choice"):
        output = design.access(p.args, p.client)
        assert design.SYNTHETIC_SCOPE in capsys.readouterr().err
        if fault == "none":
            assert output["state"] == "registered" and output["allowSyntheticNames"] is True
            assert p.client.post.call_args.args[1]["profileDigest"] == digest
            assert p.client.post.call_args.args[1]["profile"] == profile
            return
        assert output["state"] == "declined"
    else:
        with pytest.raises(CliError):
            design.access(p.args, p.client)
    assert p.fire.call_count == p.client.post.call_count == int(fault == "strict-receipt")


@pytest.mark.parametrize("format", ["modern", "legacy", "both"])
def test_completion_accepts_consistent_status_formats(enrollment, format):
    for item in (enrollment.finished, enrollment.finished["tasks"][0]):
        item["status"] = {"state": "TERMINATED", "termination_details": {"code": "SUCCESS", "type": "SUCCESS"}}
        if format == "modern":
            del item["state"]
        elif format == "legacy":
            del item["status"]
    assert design.access(enrollment.args, enrollment.client)["state"] == "registered"
    assert enrollment.client.post.call_count == 1


@pytest.mark.parametrize("task", [True, False])
@pytest.mark.parametrize("fault", ["wrong code", "wrong type", "legacy failed", "not terminal"])
def test_contradictory_success_receipts_are_not_completion(enrollment, task, fault):
    item = enrollment.finished["tasks"][0] if task else enrollment.finished
    item["status"] = {"state": "TERMINATED", "termination_details": {"code": "SUCCESS", "type": "SUCCESS"}}
    if fault == "wrong code":
        item["status"]["termination_details"]["code"] = "RUN_EXECUTION_ERROR"
    elif fault == "wrong type":
        item["status"]["termination_details"]["type"] = "INTERNAL_ERROR"
    elif fault == "legacy failed":
        item["state"]["result_state"] = "FAILED"
    else:
        item["status"]["state"] = "RUNNING"
    with pytest.raises(CliError, match="Check registration run"):
        design.access(enrollment.args, enrollment.client)
    assert enrollment.client.post.call_count == 1


@pytest.mark.parametrize("fault", ["late", "wrong-run", "ttl", "future", "extra", "noncanonical", "cancelled", "missing"])
def test_no_registration_packet_before_operator_is_ready(enrollment, monkeypatch, fault):
    p = enrollment
    if fault == "late":
        p.marker["opened_at"] -= 150
        p.marker["expires_at"] -= 150
    if fault == "wrong-run":
        p.marker["run"] = "77"
    if fault == "ttl":
        p.marker["expires_at"] += 1
    if fault == "future":
        p.marker["opened_at"] += 60
        p.marker["expires_at"] += 60
    if fault == "extra":
        p.marker["extra"] = True
    if fault == "noncanonical":
        p.workspace.files.download.side_effect = lambda *_: SimpleNamespace(contents=io.BytesIO(json.dumps(p.marker).encode()))
    if fault == "cancelled":
        p.workspace.jobs.get_run.side_effect = [jobs.Run.from_dict(x) for x in (p.run, p.finished)]
    if fault == "missing":
        p.workspace.files.download.side_effect = NotFound("absent")
        monkeypatch.setattr(request.time, "monotonic", Mock(side_effect=[0, 1, 361]))
        monkeypatch.setattr(request.time, "sleep", Mock())
    with pytest.raises(CliError, match="fresh request"):
        design.access(p.args, p.client)
    assert p.fire.call_count == 1 and not p.client.post.called


@pytest.mark.parametrize("fault", ["job", "attempt", "state", "digest", "revision", "other_user", "missing"])
def test_recording_the_request_cannot_substitute_for_certified_registration(enrollment, fault):
    p = enrollment
    if fault == "job":
        p.finished["job_id"] = 200
    elif fault == "attempt":
        p.finished["attempt_number"] = 1
    elif fault == "state":
        p.finished["state"]["result_state"] = "FAILED"
    elif fault == "other_user":
        p.finished["creator_user_name"] = "unknown"
    else:
        read = p.client.get.side_effect

        def changed(path):
            result = read(path)
            if p.client.post.called:
                result.update({"digest": {"pair": "a" * 64}, "revision": {"revision": 2}, "missing": {"state": "missing"}}[fault])
            return result

        p.client.get.side_effect = changed
    with pytest.raises(CliError, match="Check registration run"):
        design.access(p.args, p.client)
    assert p.fire.call_count == p.client.post.call_count == 1


@pytest.mark.parametrize(
    "change",
    [
        {"status": {"state": "TERMINATED"}},
        {"state": {"life_cycle_state": "TERMINATING"}},
        {"run_id": 21},
        {"job_id": 24},
        {"creator_user_name": "unknown"},
        {"trigger": "FILE_ARRIVAL"},
        {"end_time": 100},
        {"tasks": []},
        {"tasks": [{"task_key": "manage"}]},
        {"tasks": [{"task_key": "register", "attempt_number": 1}]},
        {"tasks": [{"task_key": "register", "status": {"state": "TERMINATED"}}]},
        {"repair_history": [{"type": "REPAIR"}]},
    ],
)
def test_replayed_or_stale_run_cannot_receive_a_registration_packet(enrollment, change):
    p = enrollment
    p.run.update(change)
    with pytest.raises(CliError, match="fresh request"):
        design.access(p.args, p.client)
    assert p.fire.call_count == 1 and not p.client.post.called


def test_closed_synthetic_registration_requires_a_fresh_explicit_synthetic_review(enrollment):
    enrollment.file.write_bytes(request._canonical(synthetic_pair(enrollment)))
    enrollment.run.update(end_time=100)
    with pytest.raises(CliError, match="eval access portfolio --prepare-readers --allow-synthetic-names") as exc:
        design.access(enrollment.args, enrollment.client)
    assert "/readers" not in str(exc.value)
    assert enrollment.fire.call_count == 1 and not enrollment.client.post.called


def test_pending_start_may_lack_task_list(enrollment, monkeypatch):
    enrollment.run.update(state={"life_cycle_state": "PENDING"}, status={"state": "PENDING"}, tasks=[])
    def started(*_):
        enrollment.run.update(status={"state": "RUNNING"}, state={"life_cycle_state": "RUNNING"},
                              tasks=[{"task_key":"register","attempt_number":0}])
        enrollment.workspace.files.download.side_effect = lambda *_: SimpleNamespace(
            contents=io.BytesIO(request._canonical(enrollment.marker))
        )
    monkeypatch.setattr(request.time, "sleep", started)
    enrollment.workspace.files.download.side_effect = NotFound("not ready")
    assert design.access(enrollment.args, enrollment.client)["state"] == "registered"
    assert enrollment.fire.call_count == 1 and enrollment.workspace.files.download.call_count == 2


@pytest.mark.parametrize(
    "cause", ["unavailable", "disabled", "expired", "role", "changed", "file", "denied", "preview"]
)
def test_operator_refusal_before_dispatch(enrollment, cause):
    p = enrollment
    if cause == "unavailable":
        p.client.features = ()
    elif cause == "disabled":
        p.access["modelPolicy"] = "not_enabled"
    elif cause == "expired":
        p.file.write_text(json.dumps({**p.profile, "expires_at": 1000}))
    elif cause == "role":
        p.authority.side_effect = [(120, "ci"), (121, "ci")]
    elif cause == "changed":
        p.planner.side_effect = [p.planner.return_value, (p.profile, {"modelGroupExecute": False})]
    elif cause == "file":
        request.review.side_effect = lambda *_: p.file.write_text("{}") and None
    elif cause == "denied":
        request.review.return_value = {"state": "declined"}
    elif cause == "preview":
        p.args.preview = True
    if cause in ("denied", "preview"):
        assert design.access(p.args, p.client)["state"] in ("review", "declined")
    else:
        with pytest.raises(CliError):
            design.access(p.args, p.client)
    assert not p.fire.called and not p.client.post.called


@pytest.mark.parametrize("failure", ["job", "post", "wrong receipt"])
def test_unknown_registration_outcome_never_retries(enrollment, failure):
    p = enrollment
    if failure == "job":
        p.fire.side_effect = TimeoutError("private response")
    elif failure == "post":
        p.client.post.side_effect = TimeoutError("private response")
    else:
        p.client.post.side_effect = lambda *_: {"state": "registered"}
    with pytest.raises(CliError, match="Check Job 120") as exc:
        design.access(p.args, p.client)
    assert "private response" not in str(exc.value)
    assert p.fire.call_count == 1
    assert p.client.post.call_count == (failure != "job")


def test_one_use_operator_transport_checks_the_exact_target_and_request_body():
    origin = "https://team.cloud.databricks.com"
    url = origin + "/api/2.2/jobs/run-now"
    key = "a" * 64
    adapter = request._OperatorAdapter()
    normal = request._WorkspaceAdapter()
    expected = {"job_id": 12, "idempotency_token": key}

    def check(target, body, allowed):
        def submit(**data):
            assert data == expected
            req = SimpleNamespace(method="POST", url=target, body=json.dumps(body).encode())
            assert not normal._allow(req)
            assert adapter._allow(req) is allowed
            assert not adapter._allow(req)
            return SimpleNamespace(response=SimpleNamespace(run_id=91))

        ws = SimpleNamespace(config=SimpleNamespace(host=origin), jobs=SimpleNamespace(run_now=submit))
        assert adapter.submit(ws, 12, key) == 91

    check(url, expected, True)
    check(url, {**expected, "job_id": 13}, False)
    check(url, {**expected, "job_parameters": {"extra": "forbidden"}}, False)
    check(url.replace("team.", "different."), expected, False)
    check(url.replace("run-now", "update"), expected, False)


@pytest.mark.parametrize(
    "fault", ["none", "role", "denied", "operator", "group", "job", "controller", "identity", "paused",
              "owner", "shared", "scheduled", "different target", "retries", "different group", "unassigned"]
)
def test_admin_requires_direct_roles_and_a_dedicated_controller_before_dispatch(monkeypatch, fault):
    from harnessops import onboarding

    obj = SimpleNamespace
    me = obj(
        user_name="owner@example.org", id="88", groups=[] if fault == "operator" else [obj(display="admins")]
    )
    origin = "https://team.cloud.databricks.com"
    client = obj(user=me.user_name, workspace_id="101", workspace_url=origin)
    group_name = "cap-study-model-101-prod-coding_astra"
    ci_id = "c0000000-0000-4000-8000-000000000001"
    listed = obj(job_id=123)
    state = "PAUSED" if fault == "paused" else "UNPAUSED"
    params = ["--run", "{{job.run_id}}"]
    task = obj(
        task_key="register", environment_key="registration", disable_auto_optimization=True,
        max_retries=1 if fault == "retries" else 0,
        python_wheel_task=obj(
            parameters=["evals/harbor/cap_harbor/reader_registration.py", *params],
            package_name="cap_kit_evals", entry_point="run", named_parameters=None,
        ),
    )
    companion = obj(job_id=123 if fault == "shared" else 125)
    controller = obj(
        job_id=companion.job_id,
        run_as_user_name=ci_id,
        settings=obj(
            name="cap-studio-reader-access", trigger=obj(pause_status=obj(value=state)),
            tasks=[obj(task_key="manage", python_wheel_task=obj(
                parameters=["evals/harbor/cap_harbor/reader_controller.py", *([] if fault == "different target" else params)]
            ))],
        ),
    )
    settings = obj(
        tasks=[task],
        name="cap-studio-reader-register" if fault != "job" else "other",
        max_concurrent_runs=1,
        parameters=[],
        trigger=None, schedule=obj() if fault == "scheduled" else None, continuous=None,
    )
    group = {"id": "24", "displayName": group_name}
    readers = [
        {"application_id": "a0000000-0000-4000-8000-000000000001"},
        {"application_id": "b0000000-0000-4000-8000-000000000001"},
    ]

    def read(method, endpoint, **kwargs):
        assert method == "GET"
        if endpoint == "/api/2.0/preview/permissionassignments":
            return {"permission_assignments": [] if fault == "unassigned" else [
                {"principal": {"principal_id": 24, "group_name": group_name}, "permissions": ["USER"]}
            ]}
        if endpoint == "/.well-known/databricks-config":
            return {"account_id": "f0000000-0000-4000-8000-000000000001"}
        if endpoint.endswith("/Groups"):
            assert group_name in kwargs["query"]["filter"]
            return {"Resources": [group]}
        assert endpoint.endswith("/Groups/24")
        return {**group, "id": "18" if fault == "different group" else "24",
                "members": [{"id": "33"}] if fault == "group" else []}

    def roles(name, etag):
        assert not etag
        if fault == "denied":
            raise PermissionDenied("sensitive identity")
        role = "group" if "/groups/24/" in name else "servicePrincipal"
        allow = fault != "role" or readers[-1]["application_id"] not in name
        return obj(
            grant_rules=[
                obj(role=f"roles/{role}.manager", principals=["servicePrincipals/" + ci_id] if allow else [])
            ]
        )

    ws = obj(
        current_user=obj(me=lambda: me),
        config=obj(host=origin),
        get_workspace_id=lambda: 101,
        jobs=obj(
            list=lambda name: [companion if name == "cap-studio-reader-access" else listed],
            get=lambda job_id: controller if job_id == 125 else obj(
                settings=settings,
                job_id=123,
                has_more=None,
                next_page_token=None,
                run_as_user_name=ci_id if fault != "controller" else "different",
            ),
        ),
        service_principals=obj(list=lambda **_: [obj(application_id=ci_id, active=True)]),
        groups=obj(get=lambda id: obj(id=id, display_name=group_name, roles=[], members=[], groups=[], entitlements=[])),
        api_client=obj(do=read),
        account_access_control_proxy=obj(get_rule_set=roles),
    )
    monkeypatch.setattr(request, "_human", lambda _: me.user_name if fault != "identity" else "other")
    monkeypatch.setattr(onboarding, "_direct_approval", lambda *_: fault != "owner")
    inputs = (
        ws,
        client,
        {"suite": "envs/prod/suites/orders.yaml"},
        {"model": "openai/kit.cap_gateway.coding_astra", "readers": readers},
    )
    if fault == "none":
        assert request._administrative_job(*inputs) == (listed.job_id, ci_id)
    elif fault == "denied":
        with pytest.raises(CliError, match="Cannot inspect registration permissions") as exc:
            request._administrative_job(*inputs)
        assert "sensitive identity" not in str(exc.value)
    else:
        with pytest.raises(CliError):
            request._administrative_job(*inputs)
