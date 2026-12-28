"""Exercise both sides of the one-shot request protocol with synthetic metadata."""
import io
import sys
import time
from dataclasses import replace
from types import SimpleNamespace as NS

import pytest
from databricks.sdk.errors import NotFound
from databricks.sdk.service import jobs

from cap_harbor import arms, reader_checks, reader_controller as controller, reader_policy as p, reader_runtime as runtime
from cap_harbor import reader_watch
import test_reader_registration as registration
from test_gate import Col, Frame

world = registration.world
GRADING = registration.GRADING

LEFT = "00000000-0000-4000-8000-000000000001"
RIGHT = "00000000-0000-4000-8000-000000000002"
EVAL = "00000000-0000-4000-8000-000000000003"
TRIAL = "00000000-0000-4000-8000-000000000004"
CI = "00000000-0000-4000-8000-000000000005"
OWNER = "review@example.invalid"


class Files(dict):
    def download(self, path):
        if path not in self:
            raise NotFound()
        return NS(contents=io.BytesIO(self[path]))

    def upload(self, path, stream, *, overwrite):
        if not overwrite:
            assert path not in self
        self[path] = stream.read()

    def delete(self, path):
        if not self.pop(path, None):
            raise NotFound()

    def create_directory(self, path):
        pass

    def list_directory_contents(self, directory):
        for path in list(self):
            if path.rsplit("/", 1)[0] == directory:
                yield NS(path=path, name=path.split("/")[-1], is_directory=False)


def setup():
    profile = {"version": 1, "workspace_id": "123", "warehouse_id": "1223344556677889", "study_id": "example",
               "suite": "envs/prod/suites/example.yaml", "model": "openai/kit.cap_gateway.coding_astra",
               "minutes": 30, "expires_at": int(time.time()) + 7200,
               "readers": [{"application_id": app, "label": name, "domain": "tools", "tables": [f"{name}.sales.test"]}
                           for app, name in ((LEFT, "left"), (RIGHT, "right"))],
               "protected": ["private.sales.test"]}
    pair = p.sha(p.encode(profile))
    candidate = {"name": "modeled-data", "mcp_servers": arms.ONTOLOGY_SERVER, "mcp_tools": arms.ONTOLOGY_TOOLS, "reader_pair": pair}
    plan = {"job_key": "cap_harbor_codex", "current_model": profile["model"], "reasoning_effort": "high",
            "attempts": 3, "n_concurrent": 2, "shipped_components": "none", "arms": [candidate]}
    matrix = {"suite_name": profile["suite"]}
    content = {"arms_plan_json": p.encode(plan).decode(), "claims_matrix_json": p.encode(matrix).decode(),
               "environment_json": '{"mode":"default_ubuntu"}', "value_card_digest": p.sha(b'{}'), "metrics_json": '[]'}
    lock = p.sha(p.encode(content))
    row = {**content, "status": "study_locked", "owner_user": OWNER, "study_locked_by": OWNER, "value_card_json": '{}',
           "study_id": "example", "study_lock_digest": lock, "revision_num": 2,
           "purpose_brief_json": '{"execution":{"kind":"data","verification":"live_workspace","harness":"codex"}}'}
    params = {"suite": profile["suite"], "model": profile["model"], "study_id": "example", "study_run_kind": "measurement",
              "study_revision": "2", "value_card_digest": row["value_card_digest"], "study_lock_digest": lock,
              "study_suite_digest": "e" * 64, "shipped_components": "none", "variant": "study:explicit-components",
              "attempts": "3", "n_concurrent": "2", "reasoning_effort": "high", "arms": p.encode([candidate]).decode()}
    req = p.request_for("17", "kit", params)
    receipt = {"suite_digest": "e" * 64, "overall_trust_status": "pass"}
    return NS(req=req, params=params, profile=profile, row=row, receipt=receipt)


def test_pins_match_the_canonical_app_contract():
    s = setup()
    assert p.check_seal(s.req, s.params, s.row, s.receipt) == OWNER
    for params, revision, receipt in [
        ({"arms": '[]'}, {}, {}), ({"attempts": "1"}, {}, {}), ({"n_concurrent": "4"}, {}, {}),
        ({"reasoning_effort": "low"}, {}, {}), ({}, {"study_locked_by": "another"}, {}),
        ({}, {"metrics_json": '[{}]'}, {}), ({}, {"purpose_brief_json": '{"execution":{"kind":"tool"}}'}, {}),
        ({}, {"revision_num": 3}, {}), ({}, {}, {"suite_digest": "b" * 64}), ({}, {}, {"overall_trust_status": "fail"}),
    ]:
        with pytest.raises(p.ReaderError):
            p.check_seal(s.req, s.params | params, s.row | revision, s.receipt | receipt)
    for arg in ("skills", "subagents_dir", "mcp_servers", "ontology_access", "change_ref", "controlled_query", "controlledQuery"):
        with pytest.raises(p.ReaderError):
            p.request_for("17", "kit", s.params | {arg: "override"})


def test_approved_profile_is_closed_and_bound_to_study_workspace_and_scope():
    profile = setup().profile

    def parse(doc):
        return p.validate_profile(p.encode(doc), "123", "kit", "prod", "example")

    assert parse(profile) == profile
    left, right = profile["readers"]
    grading = {"table_id": "c77c6e7c-16ef-4e79-b45b-518eb50f90af"}
    assert parse(profile | {"grading": grading})["grading"] == grading
    temporary = {"label": "alternate", "tables": ["temporary.sales.test"], "domain": "tools", "temporary_group_id": "51"}
    assert parse(profile | {"readers": [temporary, right]})
    for overrides in [
        {"workspace_id": "234"}, {"study_id": "different"}, {"suite": "envs/qa/suites/example.yaml"}, {"minutes": True},
        {"minutes": 241}, {"expires_at": int(time.time()) + 1200}, {"model": "openai/other.cap_gateway.coding_astra"},
        {"protected": []}, {"protected": ["left.sales.private"]}, {"protected": ["kit.cap_evals.private"]},
        {"grading": {"table_id": "00000000-0000-0000-0000-000000000000"}},
        {"grading": {"table_id": "unknown"}}, {"grading": {**grading, "answer": "forbidden"}},
        {"grading": grading, "protected": ["private.sales.test", "private.sales.other"]},
        {"grading": grading, "readers": [temporary, right]},
        {"readers": [left, left]}, {"readers": [left, right | {"application_id": LEFT}]},
        {"readers": [left, right | {"tables": ["left.sales.another"]}]},
        {"readers": [left | {"label": "cap-orders-current"}, right]},
        {"readers": [temporary | {"application_id": LEFT}, right]}, {"readers": [left | {"token": "fake"}, right]},
        {"readers": [left | {"tables": ["left.sales.x"] * 65}, right]}, {"admin": True},
    ]:
        with pytest.raises(p.ReaderError):
            parse(profile | overrides)
    with pytest.raises(p.ReaderError):
        p.decode('{"v":1,"v":2}')


def test_controlled_policy_requires_a_canonical_restricted_codex_profile():
    s = setup()
    profile = dict(s.profile, grading=GRADING, restricted_sandbox=True, controlled_query=True)

    def parse(doc):
        return p.validate_profile(p.encode(doc), "123", "kit", "prod", "example")

    assert parse(profile) == profile
    for key in ("restricted_sandbox", "grading", "model"):
        with pytest.raises(p.ReaderError):
            parse({k: v for k, v in profile.items() if k != key})
    for change in ({"controlledQuery": True}, {"controlled_query": None}, {"controlled_query": "true"},
                   {"model": "anthropic/kit.cap_gateway.coding_default"}, {"allow_synthetic_names": False}):
        with pytest.raises(p.ReaderError):
            parse(profile | change)
    with pytest.raises(p.ReaderError):
        p.validate_profile(p.encode(profile) + b"\n", "123", "kit", "prod", "example")
    for change in ({"controlled": 1}, {"restricted": False}, {"synthetic": True}, {"protected": False}):
        with pytest.raises(p.ReaderError):
            s.req.consent(OWNER, **(dict(protected=True, restricted=True, controlled=True) | change))


@pytest.fixture
def pair(monkeypatch):
    s = setup()
    monkeypatch.setenv("DATABRICKS_RUNTIME_VERSION", "synthetic")
    s.w = NS(files=Files(), get_workspace_id=lambda: 123,
             config=NS(auth_type="runtime", host="https://example.invalid"))
    s.args = NS(catalog="kit", env="prod", ci_id=CI, trial_id=TRIAL, eval_id=EVAL, warehouse=s.profile["warehouse_id"])
    s.controller = controller.Controller(s.w, s.args)
    s.audit = []
    s.terminal = s.undo_blocked = False
    s.w.files[s.req.approval] = p.encode(s.req.consent(OWNER))
    s.w.files[s.req.root + "/profiles/example.json"] = p.encode(s.profile)

    def authorize(w, args, run):
        assert run == s.req.run
        p.require(p.read(w, s.req.approval) == p.encode(s.req.consent(OWNER)))
        return s.req, s.req.profile(w)

    def grant(access, profile):
        s.audit.append("open")
        access.lease["items"] = [{"app": spec["application_id"]} for spec in profile["readers"]]
        access.persist()

    def cleanup(access):
        s.audit.append("release")
        p.require(not s.undo_blocked, "cleanup")

    monkeypatch.setattr(controller, "_authorize", authorize)
    monkeypatch.setattr(controller.Controller, "_prepare", lambda *_: None)
    monkeypatch.setattr(controller, "_terminal", lambda *_: s.terminal)
    monkeypatch.setattr(controller.WorkspaceAccess, "provision", grant)
    monkeypatch.setattr(controller.WorkspaceAccess, "release", cleanup)
    monkeypatch.setattr(runtime, "_binding", lambda *_: (s.req, s.params, EVAL))
    monkeypatch.setattr(runtime, "_verify", lambda *_: s.req.profile(s.w))
    monkeypatch.setattr(runtime, "_clients", lambda *_: ((LEFT, RIGHT), {"current": (LEFT, "a"), "modeled-data": (RIGHT, "b")}))
    monkeypatch.setattr(runtime.time, "sleep", lambda _: s.controller.process())
    s.state = lambda: p.decode(s.w.files[s.req.status])["state"]
    return s


def test_end_to_end_approval_once_and_replay_refusal(pair, monkeypatch):
    s = pair

    def check(clients, **kwargs):
        assert clients == (LEFT, RIGHT)
        assert kwargs["tables"] == (("left.sales.test",), ("right.sales.test",))
        assert kwargs["protected"] == ("private.sales.test",)
        s.audit.append("checked")

    monkeypatch.setattr(reader_checks, "check_pair", check)
    with runtime.acquire(s.w, NS(trial_client_id=TRIAL), {}, ()) as creds:
        assert s.audit == ["open", "checked"]
        assert creds.expires_at == p.decode(s.w.files[s.req.activation])["expires"]
        assert creds["current"][0] == LEFT and creds["modeled-data"][0] == RIGHT
        s.controller.process()
        assert s.state() == "running"
    s.controller.process()
    assert s.state() == "released" and s.req.activation not in s.w.files
    assert s.audit == ["open", "checked", "release"]
    s.req.notice(s.w, "open")
    s.controller.process()
    assert s.audit.count("open") == 1
    with pytest.raises(p.ReaderError):
        with runtime.acquire(s.w, NS(trial_client_id=TRIAL), {}, ()):
            pytest.fail("replayed")


def test_no_score_on_failed_isolation_and_reconcile_after_lost_cleanup(pair, monkeypatch):
    s = pair

    def stop(*args, **kwargs):
        raise reader_checks.ReaderCheckError("isolation")

    monkeypatch.setattr(reader_checks, "check_pair", stop)
    with pytest.raises(p.ReaderError, match="isolation"):
        with runtime.acquire(s.w, NS(trial_client_id=TRIAL), {}, ()):
            pytest.fail("runner entered")
    s.undo_blocked = True
    with pytest.raises(p.ReaderError):
        s.controller.process()
    assert s.state() == "attention"
    s.undo_blocked = False
    del s.w.files[s.req.approval]
    p.request_recovery(s.w, "kit.cap_evals.benchmark_examples", "prod")
    s.controller.process()
    assert s.state() == "blocked" and p.decode(s.w.files[s.req.status])["issue"] == "isolation"
    assert s.audit == ["open", "release", "release"]
    p.request_recovery(s.w, "kit.cap_evals.benchmark_examples", "prod")
    assert not any(p.inbox("kit") in name for name in s.w.files)


@pytest.mark.parametrize("unexpected", ["hidden", "names_only"])
def test_ordinary_reader_cannot_inherit_a_synthetic_probe_result(pair, monkeypatch, unexpected):
    def check(clients, **kwargs):
        assert kwargs["allow_synthetic_names"] is False
        return unexpected

    monkeypatch.setattr(reader_checks, "check_pair", check)
    with pytest.raises(p.ReaderError, match="metadata"):
        with runtime.acquire(pair.w, NS(trial_client_id=TRIAL), {}, ()):
            pytest.fail("strict measurement unexpectedly consumed a synthetic result")
    pair.controller.process()
    assert pair.audit == ["open", "release"]
    assert p.decode(pair.w.files[pair.req.status]) == pair.req.status_record("blocked", issue="metadata")


def test_cleanup_retry_keeps_original_reader_failure_instead_of_secondary_handoff_error(pair):
    pair.req.notice(pair.w, "open")
    pair.controller.process()
    pair.undo_blocked = True
    pair.req.notice(pair.w, "model")
    with pytest.raises(p.ReaderError):
        pair.controller.process()
    assert pair.state() == "attention"
    pair.undo_blocked = False
    pair.req.notice(pair.w, "approval")
    pair.controller.process()
    assert pair.state() == "blocked"
    assert p.decode(pair.w.files[pair.req.status])["issue"] == "model"
    assert pair.req.activation not in pair.w.files


def test_interrupted_job_is_swept_without_approval_or_user_session(pair):
    s = pair
    s.req.notice(s.w, "open")
    s.controller.process()
    del s.w.files[s.req.approval]
    s.terminal = True
    p.request_recovery(s.w, "kit.cap_evals.benchmark_examples", "prod")
    s.controller.process()
    assert s.audit == ["open", "release"]
    assert s.state() == "attention" and p.decode(s.w.files[s.req.status])["issue"] == "cleanup"
    assert s.req.activation not in s.w.files


def test_probe_cleanup_warning_survives_successful_permission_revocation(pair, monkeypatch):
    def unresolved(*args, **kwargs):
        raise reader_checks.ReaderCheckError("cleanup")

    monkeypatch.setattr(reader_checks, "check_pair", unresolved)
    with pytest.raises(p.ReaderError, match="cleanup"):
        with runtime.acquire(pair.w, NS(trial_client_id=TRIAL), {}, ()):
            pytest.fail("unconfirmed preflight cleanup permitted measurement")
    pair.controller.process()
    assert pair.state() == "attention" and p.decode(pair.w.files[pair.req.status])["issue"] == "cleanup"
    assert pair.audit == ["open", "release"] and pair.req.activation not in pair.w.files


def test_cancelled_before_start_and_unauthorized_events_cannot_provision(pair):
    s = pair
    s.req.notice(s.w, "open")
    s.req.notice(s.w, "close")
    s.controller.process()
    assert not s.audit
    del s.w.files[s.req.approval]
    s.req.notice(s.w, "open")
    with pytest.raises(p.ReaderError):
        s.controller.process()
    assert not s.audit


def test_ticket_rejects_reused_or_substituted_principals(pair):
    profile = pair.profile
    ticket = {"expires": int(time.time()) + 300, "readers": [LEFT, RIGHT]}
    runtime._check_ticket(ticket, profile, {EVAL, TRIAL})
    for overrides in ({"expires": 2}, {"readers": [LEFT, LEFT]}, {"readers": [RIGHT, LEFT]}, {"readers": [EVAL, RIGHT]}):
        with pytest.raises(p.ReaderError):
            runtime._check_ticket(ticket | overrides, profile, {EVAL, TRIAL})


def test_controller_refuses_manual_run_or_untrusted_task(pair):
    run = NS(run_id=18, job_run_id=None, run_type=jobs.RunType.JOB_RUN, job_id=55,
             status=NS(state=jobs.RunLifecycleStateV2State.RUNNING), state=None, trigger=jobs.TriggerType.FILE_ARRIVAL,
             job_parameters=[])
    args = NS(**vars(pair.args), codex="111", claude="222", run="18")
    params = ["evals/harbor/cap_harbor/reader_controller.py"]
    for k, v in vars(args).items():
        params.extend(["--" + k.replace("_", "-"), "{{job.run_id}}" if k == "run" else v])
    task = NS(task_key="manage", python_wheel_task=NS(parameters=params, package_name="cap_kit_evals", entry_point="run"))
    managed = NS(job_id=55, run_as_user_name=CI, settings=NS(name="cap-studio-reader-access", max_concurrent_runs=1, tasks=[task]))
    pair.w.jobs = NS(get_run=lambda run_id, include_history: run if include_history else None, get=lambda job_id: managed)
    pair.w.current_user = NS(me=lambda: NS(user_name=CI))
    controller._verify_controller(pair.w, args)
    run.trigger = jobs.TriggerType.ONE_TIME
    with pytest.raises(p.ReaderError):
        controller._verify_controller(pair.w, args)
    run.trigger = jobs.TriggerType.FILE_ARRIVAL
    args.eval_id = TRIAL
    with pytest.raises(p.ReaderError):
        controller._verify_controller(pair.w, args)


def _approver(w):
    name = "cap-approvers-123-prod"
    group = {"id":"411","displayName":name}
    responses = {
        "/api/2.0/preview/scim/v2/Users/57": {"userName":OWNER,"active":True},
        "/api/2.0/account/scim/v2/Groups": {"Resources":[group]},
        "/api/2.0/account/scim/v2/Groups/411": {**group,"members":[{"value":"57","$ref":"Users/57"}]},
    }
    w.api_client = NS(do=lambda method, path, **kwargs:responses[path])
    return responses


def test_actual_human_commit_authors_and_approval_order_cannot_be_forged_by_a_file(pair):
    responses = _approver(pair.w)
    commits = [NS(version=n, userId="57", userName=OWNER, operation="WRITE", operationParameters={"mode":"Append"})
               for n in (8, 5, 9)]
    check = controller._verify_authors
    args = (pair.w, pair.req, OWNER)
    check(*args, [5, 8, 9], commits)
    for versions in ([9, 5, 8], [5, 5, 9], [5, 8, 11]):
        with pytest.raises(p.ReaderError):
            check(*args, versions, commits)
    commits[1].userName = "someone-else@example.invalid"
    with pytest.raises(p.ReaderError):
        check(*args, [5, 8, 9], commits)
    commits[1].userName = OWNER
    responses["/api/2.0/account/scim/v2/Groups/411"]["members"][0]["$ref"] = "Groups/57"
    with pytest.raises(p.ReaderError):
        check(*args, [5, 8, 9], commits)


def test_delayed_watch_has_no_idle_work_and_recovers_exact_warehouse(pair,monkeypatch):
    s = pair
    s.req.notice(s.w, "open")
    s.controller.process()
    tick = p.watch_folder("kit")
    assert sum(tick in k for k in s.w.files) == 1
    s.args.warehouse = "d"*16
    released = []
    monkeypatch.setattr(controller.WorkspaceAccess,"release",lambda access: released.append(access.warehouse_id))
    s.terminal=True
    reader_watch.check(s.w,"kit","prod")
    s.controller.process()
    assert released == [s.profile["warehouse_id"]]
    reader_watch.check(s.w,"kit","prod")
    assert not any(tick in k or p.inbox("kit") in k for k in s.w.files)


@pytest.mark.parametrize("preflight", [True, False])
def test_old_and_new_status_must_both_allow_handoff(preflight):
    task = NS(task_key="known_answer_check" if preflight else "harbor", attempt_number=0,
              status=NS(state=jobs.RunLifecycleStateV2State.RUNNING),
              state=NS(life_cycle_state=jobs.RunLifeCycleState.RUNNING))
    run = NS(run_id=17,trigger=jobs.TriggerType.ONE_TIME,attempt_number=0,tasks=[task],status=None,state=None)
    workspace=NS(jobs=NS(get_run=lambda run_id:run))
    p.live_task(run, preflight=preflight)
    with pytest.raises(ValueError):
        p.live_task(run, preflight=not preflight)
    assert not controller._terminal(workspace,"17")
    task.status.state = jobs.RunLifecycleStateV2State.TERMINATING
    with pytest.raises(p.ReaderError):
        p.live_task(run, preflight=preflight)
    assert controller._terminal(workspace,"17")


def test_malformed_wakeup_does_not_starve_a_valid_request(pair,monkeypatch):
    s = pair
    authorize = controller._authorize
    def wrapped(w,args,run):
        if run == "18":
            raise ValueError("missing audit")
        return authorize(w,args,run)
    monkeypatch.setattr(controller, "_authorize",wrapped)
    stale = p.inbox("kit")+"/open-18.json"
    s.w.files[stale]=b""
    s.req.notice(s.w,"open")
    with pytest.raises(p.ReaderError):
        s.controller.process()
    assert stale not in s.w.files and s.audit == ["open"]


def test_retention_remains_valid_for_unchanged_nonreader_kit_catalog_names(pair):
    for catalog in ("_kit", "123_kit", "MY_KIT"):
        p.request_recovery(pair.w, catalog + ".cap_evals.benchmark_examples", "a"*40)
        assert not any(p.inbox(catalog) in f for f in pair.w.files)


def test_busy_reader_gets_an_immediate_durable_refusal(pair):
    pair.controller.start(pair.req.run, {LEFT})
    assert not pair.audit and pair.state() == "blocked"
    assert p.decode(pair.w.files[pair.req.status])["issue"] == "reader"
    assert pair.req.activation not in pair.w.files


@pytest.mark.parametrize("problem,side", [("credential", "current"), ("identity", "modeled-data")])
def test_reader_client_failure_reports_only_the_affected_side(monkeypatch, problem, side):
    s = setup()
    monkeypatch.setenv("DATABRICKS_RUNTIME_VERSION", "synthetic")
    w = NS(config=NS(auth_type="runtime", host="https://example.invalid"))
    private = "synthetic-private-detail"

    def get(name, include_value):
        assert include_value and name in (s.req.secret(0), s.req.secret(1))
        if problem == "credential":
            raise RuntimeError(private)
        return NS(effective_value=private)

    def create(config):
        assert config.scopes == list(p.READER_SCOPES)
        me = NS(user_name=LEFT, roles=[], groups=[])
        return NS(config=config, current_user=NS(me=lambda: me))

    w.secrets_uc = NS(get_secret=get)
    monkeypatch.setattr(runtime, "WorkspaceClient", create)
    monkeypatch.setattr(runtime, "Config", lambda **kw: NS(group_id=None, **kw))
    with pytest.raises(p.ReaderError) as exc:
        runtime._clients(w, s.req, {"readers": [LEFT, RIGHT]})
    assert (exc.value.issue, exc.value.side) == (problem, side)
    assert exc.value.__context__ is None and private not in str(exc.value)


@pytest.mark.parametrize("version", [3, 4, 5])
def test_registration_binds_profile_before_separate_consent(world, version):
    w = world
    restricted, controlled = version >= 4, version == 5
    option = "controlled_query" if controlled else "restricted_sandbox" if restricted else "allow_synthetic_names"
    marker = "controlledQuery" if controlled else "restrictedSandbox" if restricted else "allowSyntheticNames"
    other = "allowSyntheticNames" if restricted else "restrictedSandbox"
    registration.protected_profile(w, **{option: True, **({"restricted_sandbox": True} if controlled else {})})
    w.register()
    raw = registration.encode(w.profile)
    assert w.blobs[registration.PROFILE] == raw
    assert w.writes == [registration.PROFILE.rsplit("/", 1)[0], registration.PROFILE]
    req = p.Request("kit", "prod", "37", "example", 6, "a" * 64, registration.sha(raw))
    assert req.profile(w) == w.profile
    approval = {3: req.synthetic_approval, 4: req.restricted_approval, 5: req.controlled_approval}[version]
    assert approval == f"/Volumes/kit/cap_evals/study_config/reader-approval-v{version}-{req.lock}-{req.pair}.json"
    owner = registration.OWNER
    expected = {"version": version, "study_id": "example", "revision": 6, "lock": req.lock, "pair": req.pair,
                "owner": registration.sha(owner.encode()), "verifyBeforeLaunch": True, marker: True}
    if controlled:
        expected["restrictedSandbox"] = True
    flags = {"synthetic": not restricted, "restricted": restricted, "controlled": controlled}
    assert p.reader_flags(w.profile) == flags
    assert req.consent(owner, protected=True, **flags) == expected
    # Neither registration nor an approval for another policy can authorize this mode.
    w.files = Files(w.blobs)
    w.files[req.approval] = p.encode(req.consent(owner))
    w.files[req.protected_approval] = p.encode(req.consent(owner, protected=True))
    for path, options in ((req.synthetic_approval, {"synthetic": True}), (req.restricted_approval, {"restricted": True}),
                          (req.controlled_approval, {"restricted": True, "controlled": True})):
        if path != approval:
            w.files[path] = p.encode(req.consent(owner, protected=True, **options))
    with pytest.raises(p.ReaderError):
        req.require_consent(w, owner, w.profile)
    for bad in ({"version": 2}, {"version": 3 if restricted else 4}, {marker: 1}, {other: True}, {"verifyBeforeLaunch": False},
                {"lock": "f"*64}, {"pair": "e"*64}, {"revision": 5}, {"owner": "b"*64}, {"extra": True}):
        w.files[approval] = registration.encode(expected | bad)
        with pytest.raises(p.ReaderError):
            req.require_consent(w, owner, w.profile)
    w.files[approval] = registration.encode(expected)
    req.require_consent(w, owner, w.profile)
    w.files[registration.PROFILE] = registration.encode({k: v for k, v in w.profile.items() if k != option})
    with pytest.raises(p.ReaderError):
        req.profile(w)


@pytest.mark.parametrize("option", ["allow_synthetic_names", "restricted_sandbox", "controlled_query"])
@pytest.mark.parametrize("change", ["unsigned", "temporary", "unprotected", "ordinary", "wrong-table", "false", "number", "mixed"])
def test_registration_cannot_widen_scope(world, option, change):
    w = world
    if option == "controlled_query":
        w.profile["restricted_sandbox"] = True
    registration.protected_profile(w, **{option: True})
    if change == "unsigned":
        # The prior decision signs the strict profile, not these otherwise valid bytes.
        w.profile.pop(option)
        w.approve()
        w.profile[option] = True
        w.pending = registration.encode(w.packet)
    elif change == "temporary":
        reader = w.profile["readers"][0]
        del reader["application_id"]
        reader["temporary_group_id"] = "61"
    elif change == "unprotected":
        del w.profile["grading"]
    elif change == "ordinary":
        w.study["claims_matrix_json"] = registration.encode({"suite_name": w.profile["suite"], "rows": []}).decode()
    elif change == "wrong-table":
        w.profile["grading"] = {"table_id": LEFT}
    elif change == "mixed":
        w.profile.update(restricted_sandbox=True, allow_synthetic_names=True)
    else:
        w.profile[option] = False if change == "false" else 1
    if change != "unsigned":
        w.approve()
    registration.refused(w)


@pytest.mark.parametrize("preflight", [True, False])
@pytest.mark.parametrize(("mode", "field"), [("synthetic", "synthetic_names"), ("restricted", "restricted_sandbox"),
                                            ("controlled", "controlled_query")])
def test_both_dispatches_require_matching_approval_and_launch_markers(monkeypatch, preflight, mode, field):
    # Apply actual Spark predicates and verify the Delta authors, including ordering.
    monkeypatch.setitem(sys.modules, "pyspark.sql", NS(functions=NS(col=Col)))
    s = setup()
    w = NS(get_workspace_id=lambda: 123)
    _approver(w)
    req = replace(s.req, preflight=preflight)
    action = "launch_known_answer" if preflight else "launch_eval_run"
    job = "cap_known_answer" if preflight else "cap_harbor_codex"
    operation = ("verify_before_launch=true dry_run=false" if preflight else
                 f"study_run_kind=measurement study_suite={s.params['study_suite_digest'][:12]} "
                 f"arms=current,modeled-data model={s.params['model']}")
    base = (f"job={job} suite={s.params['suite']} study={req.study} study_rev={req.revision} "
            f"study_lock={req.lock[:12]} isolated_readers={req.pair} {operation}")
    commit = "_metadata.row_commit_version"
    history = [dict(version=n, userName=OWNER, userId="57", operation="WRITE", operationParameters={"mode": "Append"})
               for n in (5, 8, 9)]

    def flags(choice):
        if choice == "controlled":
            return {"restricted": True, "controlled": True}
        return {choice: True} if choice else {}

    summary = "verify access before launch and one measurement"
    controls = " restricted_sandbox=true controlled_query=true"

    def verify(marker, *, requested=mode, signed=mode, start_marker=None, approved=None):
        consent = req.consent(OWNER, protected=True, **flags(signed))
        if approved is None:
            approved = summary + (controls if signed == "controlled" else "")
        digest = p.sha(p.encode(consent))
        launch = dict(action_name=action, action_id="decision", clicked_by=OWNER,
                      target_resource=f"{job}:41", params_sha256="a" * 64)
        rows = [
            {commit: 5, "action_name": "approve_reader_access", "action_id": digest, "clicked_by": OWNER,
             "params_sha256": digest, "params_summary": approved, "target_resource": "studio-readers", "status": "approved"},
            {commit: 8, **launch, "status": "started", "params_summary": base + (marker if start_marker is None else start_marker)},
            {commit: 9, **launch, "status": "succeeded", "params_summary": base + marker, "result_run_id": req.run},
        ]
        spark = NS(table=lambda name: {"kit.cap_obs.app_actions_v1": Frame(rows)}[name],
                   sql=lambda sql: {"DESCRIBE HISTORY `kit`.cap_obs.app_actions_v1": Frame(history)}[sql])
        controller._confirm_dispatch(w, spark, req, 41, job, OWNER, s.params, protected=True, **flags(requested))

    marker = controls if mode == "controlled" else f" {field}=true"
    if mode == "controlled":
        for change in ("", " restricted_sandbox=true", " controlled_query=true", controls * 2,
                       controls + " synthetic_names=true", controls.replace("query=true", "query=false")):
            with pytest.raises(p.ReaderError):
                verify(marker, approved=summary + change)
            with pytest.raises(p.ReaderError):
                verify(change)
        with pytest.raises(ValueError):
            verify(marker, signed="restricted")
    elif mode == "restricted":
        with pytest.raises(p.ReaderError):
            verify(controls)
        with pytest.raises(p.ReaderError):
            verify(marker, approved=summary + controls)
    other = " synthetic_names=true" if mode == "restricted" else " restricted_sandbox=true"
    verify(marker)
    verify("", requested=None, signed=None)
    for bad in ("", f" {field}=false", f" {field}=1", marker * 2, marker + f" {field}=false", other, marker + other):
        with pytest.raises(p.ReaderError):
            verify(bad)
    with pytest.raises(p.ReaderError):
        verify(marker, start_marker="")
    with pytest.raises(p.ReaderError):
        verify(marker, requested=None, signed=None)
    with pytest.raises(ValueError):  # No matching consent row.
        verify(marker, signed=None)
    with pytest.raises(ValueError):
        verify(marker, signed="synthetic" if mode == "restricted" else "restricted")
    history[0]["userName"] = "another@example.invalid"
    with pytest.raises(p.ReaderError):
        verify(marker)


@pytest.fixture(params=[3, 4, 5], ids=["v3", "v4", "v5"])
def protected_lease(pair, monkeypatch, request):
    s = pair
    s.restricted, s.controlled = request.param >= 4, request.param == 5
    s.flags = {"synthetic": not s.restricted, "restricted": s.restricted, "controlled": s.controlled}
    s.marker = "controlledQuery" if s.controlled else "restrictedSandbox" if s.restricted else "allowSyntheticNames"
    s.profile.update(grading=GRADING)
    if s.controlled:
        s.profile["controlled_query"] = True
    s.profile["restricted_sandbox" if s.restricted else "allow_synthetic_names"] = True
    s.req = replace(s.req, pair=p.sha(p.encode(s.profile)), preflight=True)
    s.w.files[s.req.root + "/profiles/example.json"] = p.encode(s.profile)
    s.approval = {3: s.req.synthetic_approval, 4: s.req.restricted_approval, 5: s.req.controlled_approval}[request.param]
    s.w.files[s.approval] = p.encode(s.req.consent(OWNER, protected=True, **s.flags))

    def authorize(w, args, run):
        req = replace(s.req, run=run)
        profile = req.profile(w)
        req.require_consent(w, OWNER, profile)
        return req, profile

    monkeypatch.setattr(controller, "_authorize", authorize)
    monkeypatch.setattr(controller.grader_access, "acquire", lambda *_: s.audit.append("grade"))
    monkeypatch.setattr(controller.grader_access, "release", lambda *_: s.audit.append("ungrade"))
    return s


def test_activation_and_hidden_observation_cannot_cross_controlled_boundary(protected_lease):
    s = protected_lease
    s.controller.start(s.req.run, set())
    with pytest.raises(p.ReaderError):
        runtime._ready(s.w, s.req, time.monotonic(), controlled=not s.controlled)
    s.req.notice(s.w, "running", seconds=1, visibility="hidden", controlled=not s.controlled)
    s.req.notice(s.w, "close")
    s.controller.process()
    assert s.audit == ["open", "grade", "ungrade", "release"] and s.req.activation not in s.w.files
    status = p.decode(s.w.files[s.req.status])
    assert status["state"] == "blocked" and "visibility" not in status


@pytest.mark.parametrize("marker", [
    None, {"version": 1, "seconds": 2}, {"version": 1, "seconds": 2, "visibility": "unknown"},
    {"version": 1, "seconds": 2, "visibility": "hidden", "extra": True},
    {"version": True, "seconds": 2, "visibility": "names_only"},
    {"version": 1, "seconds": False, "visibility": "hidden"},
    {"version": 1, "seconds": 14401, "visibility": "names_only"},
], ids=["missing", "missing-visibility", "invalid-visibility", "extra-field", "boolean-version", "boolean-seconds", "over-limit"])
def test_unverified_running_marker_releases_rights_but_cannot_certify_check(protected_lease, marker):
    s = protected_lease
    s.controller.start(s.req.run, set())
    if marker:
        s.w.files[f"{s.controller.queue}/running-{s.req.run}.json"] = p.encode(marker)
    s.req.notice(s.w, "close")
    s.controller.process()
    assert s.audit == ["open", "grade", "ungrade", "release"]
    assert s.req.activation not in s.w.files
    status = p.decode(s.w.files[s.req.status])
    assert status["state"] == "blocked" and status[s.marker] is True
    assert status["issue"] == ("sandbox_scope" if s.restricted else "handoff")
    assert "visibility" not in status
    with pytest.raises(p.ReaderError):
        s.req.checked(s.w, int(s.req.run), **s.flags)


@pytest.mark.parametrize("issue,side", [("metadata", "current"), ("definition", "modeled-data"), ("sandbox_scope", "current"),
                                         ("sql_definition", "current"), ("sql_columns", "modeled-data"), ("mcp_definition", "current")])
def test_cleanup_retry_preserves_original_failure_without_reopening(protected_lease, issue, side):
    s = protected_lease
    s.controller.start(s.req.run, set())
    s.req.notice(s.w, issue, side=side)
    s.undo_blocked = True
    with pytest.raises(p.ReaderError, match="cleanup"):
        s.controller.process()
    assert p.decode(s.w.files[s.req.status]) == s.req.status_record("attention", issue="cleanup", **s.flags)
    pending = f"{s.req.root}/pending/{s.req.run}.json"
    assert pending in s.w.files
    with pytest.raises(p.ReaderError, match="cleanup"):
        s.controller.start("18", set())
    del s.w.files[s.approval]
    del s.w.files[s.req.root + "/profiles/example.json"]
    s.undo_blocked = False
    s.controller.process()
    assert s.req.activation not in s.w.files and pending not in s.w.files
    assert p.decode(s.w.files[s.req.status]) == dict(s.req.status_record("blocked", issue=issue, **s.flags), side=side)
    assert s.audit == ["open", "grade", "ungrade", "release", "ungrade", "release"]


@pytest.mark.parametrize("active,timeout,issue", [({LEFT}, False, "reader"), ({EVAL}, False, "grader"), (set(), True, "timeout")])
def test_busy_or_late_check_never_issues_access(protected_lease, active, timeout, issue):
    s = protected_lease
    s.controller.start(s.req.run, active, timed_out=timeout)
    assert p.decode(s.w.files[s.req.status]) == s.req.status_record("blocked", issue=issue, **s.flags)
    assert not s.audit and s.req.activation not in s.w.files
    s.controller.start(s.req.run, set())
    assert not s.audit
    s.controller.start("18", set())
    assert s.audit == ["open", "grade"]
    retry = replace(s.req, run="18")
    retry.notice(s.w, "running", seconds=2, visibility="hidden", controlled=s.controlled)
    retry.notice(s.w, "close")
    s.controller.process()
    assert retry.checked(s.w, 18, **s.flags) == "hidden"
    with pytest.raises(p.ReaderError, match="cleanup"):
        retry.checked(s.w, 17, **s.flags)


@pytest.mark.parametrize("visibility", ["hidden", "names_only"])
def test_synthetic_release_is_an_exact_run_specific_receipt(pair, visibility):
    req = replace(pair.req, preflight=True)
    raw = {"version": 1, "pair": req.pair, "lock": req.lock, "revision": req.revision, "run": req.run,
           "seconds": 14400, "state": "released", "allowSyntheticNames": True, "visibility": visibility}
    assert req.status_record("released", 14400, synthetic=True, visibility=visibility) == raw
    files, path = pair.w.files, req.check_status
    files[path] = p.encode(raw)
    assert req.checked(pair.w, 17, synthetic=True) == visibility
    runtime._wait_released(pair.w, req, visibility)
    with pytest.raises(p.ReaderError):
        req.checked(pair.w, 17)
    with pytest.raises(p.ReaderError, match="metadata"):
        runtime._wait_released(pair.w, req, "hidden" if visibility == "names_only" else "names_only")
    files[req.activation] = b"{}"
    with pytest.raises(p.ReaderError, match="cleanup"):
        runtime._wait_released(pair.w, req, visibility)
    del files[req.activation]
    strict = req.status_record("released", 0)
    files[path] = p.encode(strict)
    assert req.checked(pair.w, 17) is None
    with pytest.raises(p.ReaderError):
        req.checked(pair.w, 17, synthetic=True)
    for field in raw:
        files[path] = p.encode({k: v for k, v in raw.items() if k != field})
        with pytest.raises(p.ReaderError):
            req.checked(pair.w, 17, synthetic=True)
    for change in [
        {"allowSyntheticNames": 1}, {"allowSyntheticNames": False}, {"visibility": "other"}, {"visibility": None},
        {"version": True}, {"revision": 2.0}, {"run": 17}, {"run": "18"}, {"pair": "a"*64}, {"lock": "b"*64},
        {"seconds": True}, {"seconds": -1}, {"seconds": 14401}, {"state": "blocked"}, {"state": "attention"},
        {"state": "cleaning"}, {"issue": "metadata"}, {"side": "current"}, {"needed": []}, {"extra": None},
    ]:
        files[path] = p.encode(raw | change)
        with pytest.raises(p.ReaderError):
            req.checked(pair.w, 17, synthetic=True)
    files[path] = b'{"visibility":"hidden",' + p.encode(raw)[1:]
    with pytest.raises(p.ReaderError):
        req.checked(pair.w, 17, synthetic=True)
    with pytest.raises(p.ReaderError):
        req.status_record("released", synthetic=True)
    with pytest.raises(p.ReaderError):
        req.status_record("released", visibility=visibility)


@pytest.mark.parametrize("change", [
    {"state": "attention", "issue": "cleanup"}, {"state": "cleaning"}, {"state": "checking"},
    {"allowSyntheticNames": False}, {"pair": "f"*64}, {"lock": "f"*64}, {"revision": 3},
])
def test_retry_requires_matching_policy_and_closed_prior_lease(protected_lease, change):
    s = protected_lease
    old = s.req.status_record("blocked", issue="metadata", **s.flags) | change
    s.w.files[s.req.status] = p.encode(old)
    with pytest.raises(p.ReaderError, match="cleanup"):
        s.controller.start("18", set())
    assert not s.audit and p.decode(s.w.files[s.req.status]) == old
    assert replace(s.req, run="18").activation not in s.w.files


@pytest.mark.parametrize("defect", ["cleanup-issue", "missing-visibility", "pending", "activation"])
def test_retry_cannot_replace_inconsistent_cleanup_evidence(protected_lease, defect):
    s = protected_lease
    visibility = "hidden" if s.restricted else "names_only"
    s.controller.start(s.req.run, set())
    ticket = s.w.files[s.req.activation]
    s.req.notice(s.w, "running", seconds=1, visibility=visibility, controlled=s.controlled)
    s.req.notice(s.w, "close")
    s.controller.process()
    assert s.req.checked(s.w, int(s.req.run), **s.flags) == visibility
    if defect == "cleanup-issue":
        s.w.files[s.req.status] = p.encode(s.req.status_record("blocked", issue="cleanup", **s.flags))
    elif defect == "missing-visibility":
        record = p.decode(s.w.files[s.req.status])
        del record["visibility"]
        s.w.files[s.req.status] = p.encode(record)
    elif defect == "pending":
        s.w.files[f"{s.req.root}/pending/{s.req.run}.json"] = s.w.files[f"{s.req.root}/history/{s.req.run}.json"]
    else:
        s.w.files[s.req.activation] = ticket
    prior = s.w.files[s.req.status]
    with pytest.raises(p.ReaderError):
        s.controller.start("18", set())
    assert s.audit.count("open") == 1 and s.w.files[s.req.status] == prior
    assert replace(s.req, run="18").activation not in s.w.files
