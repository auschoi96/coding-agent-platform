"""Exercise both sides of the one-shot request protocol with synthetic metadata."""
import io
import time
from types import SimpleNamespace as NS

import pytest
from databricks.sdk.errors import NotFound
from databricks.sdk.service import jobs

from cap_harbor import arms, reader_checks, reader_controller as controller, reader_policy as p, reader_runtime as runtime
from cap_harbor import reader_watch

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
    for arg in ("skills", "subagents_dir", "mcp_servers", "ontology_access", "change_ref"):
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


def test_actual_human_commit_authors_and_approval_order_cannot_be_forged_by_a_file(pair):
    name = "cap-approvers-123-prod"
    group = {"id":"411","displayName":name}
    responses = {
        "/api/2.0/preview/scim/v2/Users/57": {"userName":OWNER,"active":True},
        "/api/2.0/account/scim/v2/Groups": {"Resources":[group]},
        "/api/2.0/account/scim/v2/Groups/411": {**group,"members":[{"value":"57","$ref":"Users/57"}]},
    }
    pair.w.api_client = NS(do=lambda method, path, **kwargs:responses[path])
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
