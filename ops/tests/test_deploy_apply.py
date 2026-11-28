"""PR-2b-3a: cap-deploy's apply mode (an approved change applied stage by stage, inside its envelope, then the inputs and the record,
last) and approvals-table mode (an older install's approvals table and its grants alone, then its pin). The workspace, the CLI and
Terraform are faked; approvals.check is approvals.py's own (test_approvals.py), replaced here by a recorder of what apply asks it."""
import json

import pytest

from test_deploy import JOB, KIT_FOLDER, RECORD_AT, RUN, TABLE_ID, Client, Jobs, Workspace, bundle_plan_json, deploy_run, record
from test_deploy_change import ENV, Changing, applied, change_set, draft, prod_values, steps

ID, PLAN_RUN, PLAN_TASK, GROUP = "chg-1", 9001, 9002, "555"
CORE = {"resources.schemas.s": "skip", "resources.jobs.j": "update"}
SHOW = {"resource_changes": [{"address": "databricks_sql_table.t", "change": {"actions": ["create"]}},
                             {"address": "data.databricks_group.admins", "change": {"actions": ["read"]}}],
        "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": []}}}}
PAIRS = {"core": [("resources.jobs.j", "update")], "admin": [], "terraform": [("databricks_sql_table.t", "create")], "telemetry": [],
         "evals": []}
APP = {"name": "cap-admin", "compute_status": {"state": "ACTIVE"}, "app_status": {"state": "RUNNING"},
       "active_deployment": {"status": {"state": "SUCCEEDED"}, "source_code_path": f"{KIT_FOLDER}/.bundle/cap-admin/{ENV}/files/app"}}
APPROVED = {"change_id": ID, "version": 3, "approver": "admin@example.invalid", "approved_at": "2026-11-28T09:00:00+00:00",
            "expires_at": "2026-11-29T09:00:00+00:00"}


@pytest.fixture(autouse=True)
def volumes(kit, tmp_path, monkeypatch):
    """Where cap-deploy sees Unity Catalog volumes: the drafts and the applied inputs (test_deploy_change's, for this module)."""
    monkeypatch.setattr(kit["deploy"], "VOLUMES", tmp_path / "Volumes")
    return tmp_path / "Volumes"


@pytest.fixture
def kit_changes(kit):
    import cap_kit_ops.changes as changes

    return {**kit, "changes": changes}


def apply_values(commit):
    v = prod_values(commit)
    v["vars"]["admin"].update(kit_folder=KIT_FOLDER, environment=ENV)
    v.update(warehouse="wh1", workspace_id="1")
    return v


class Apply:
    """One apply's world: the change drafted on the install's version-0 inputs, the plan run whose envelope the approval signed, the
    finished and pinned record, and approvals.check's answer."""

    def __init__(self, kit, tmp_path, monkeypatch, *, pairs=PAIRS, record_over=None, approval=True, edits=None):
        self.kit, self.tmp_path = kit, tmp_path
        self.config = applied(tmp_path)
        self.body = change_set(kit, draft(kit, ID), self.config, edits or {f"config/{ENV}/client.json": b'{"x": 1}\n'})
        self.base = (self.body["base"]["release"], self.body["base"]["inputs"])
        self.tree = (self.body["tree"]["release"], self.body["tree"]["inputs"])
        self.step = kit["deploy"].envelope.envelope(kit["anchor"], self.base, self.tree, pairs)
        self.argv = ["--env", ENV, "--config", str(self.config), "--mode", "apply", "--change-id", ID, "--plan-run", str(PLAN_RUN),
                     "--approvers-group", GROUP, "--job-run", str(RUN)]
        a = kit["deploy"].parse(["--release-zip", str(kit["zip"]), "--release", kit["anchor"], "--env", "dev", *self.argv])
        self.jobs = Jobs(a)
        self.plan_run()
        self.workspace = Workspace({RECORD_AT: record(kit, **{"environment": ENV, "status": "finished",
                                                              "finished_at": "2026-11-27T00:00:00Z", **(record_over or {})})})
        self.asked = []
        answer = (APPROVED, []) if approval else (None, [f"no approval of {ID} for {ENV} in cap_obs.change_approvals_v1"])

        def check(client, warehouse, catalog, pinned, group_id, expected, now=None):
            self.asked.append({"warehouse": warehouse, "catalog": catalog, "pinned": pinned, "group": group_id, **expected})
            return answer

        monkeypatch.setattr(kit["deploy"].approvals, "check", check)

    def plan_run(self, *, job_id=JOB, state="TERMINATED", code="SUCCESS", params=None, tasks=None, logs=None, truncated=False):
        self.jobs.runs[PLAN_RUN] = {"run_id": PLAN_RUN, "job_id": job_id, "status": {"state": state, "termination_details": {"code": code}},
                                    "job_parameters": params if params is not None else [{"name": "mode", "value": "plan"},
                                                                                         {"name": "change", "value": ID}],
                                    "tasks": tasks if tasks is not None else [{"run_id": PLAN_TASK}]}
        start = {"step": "start", "t": 0.1, "release": self.kit["anchor"], "env": ENV, "mode": "plan"}
        lines = logs if logs is not None else [json.dumps(start), "a line of the CLI's", json.dumps({"step": "envelope", "t": 9, **self.step})]
        self.jobs.outputs[PLAN_TASK] = {"logs": "\n".join(lines), **({"logs_truncated": True} if truncated else {})}

    def runner(self, core=None, show=None, tf_plans=(2, 0), applies=(0,), **kw):
        return Changing(apply_values(self.kit["commit"]), app=APP, show=show or SHOW, tf_plans=list(tf_plans), applies=list(applies),
                        plans={"core": core or [bundle_plan_json(CORE), bundle_plan_json({k: "skip" for k in CORE})]}, **kw)

    def run(self, runner=None, extra=()):
        client = Client(workspace=self.workspace)
        client.api_client.jobs = self.jobs
        (self.tmp_path / "w").mkdir(exist_ok=True)
        rc, runner, client = deploy_run(self.kit, self.kit_tools, *self.argv, *extra, runner=runner or self.runner(), client=client,
                                        work_root=self.tmp_path / "w")
        return rc, runner, client

    def record(self) -> dict:
        return json.loads(self.workspace.files[RECORD_AT])

    def inputs(self):
        return self.kit["deploy"].VOLUMES / "c" / "cap_ops" / "inputs" / ENV / self.tree[1]


@pytest.fixture
def world(kit_changes, tools, tmp_path, monkeypatch):
    def make(**kw):
        w = Apply(kit_changes, tmp_path, monkeypatch, **kw)
        w.kit_tools = tools
        return w
    return make


def deployed(runner):
    return [c for c in runner.calls if c["cmd"][:3] == ["databricks", "bundle", "deploy"]]


def applied_tf(runner):
    return [c for c in runner.calls if c["cmd"][:2] == ["terraform", "apply"]]


# ---- an approved change, applied ----

def test_an_approved_change_is_applied_inside_its_envelope_then_the_inputs_then_the_record(world, capsys):
    w = world()
    rc, runner, client = w.run()
    out = capsys.readouterr().out
    assert rc == 0, out
    [checked] = w.asked
    assert checked == {"warehouse": "wh1", "catalog": "c", "pinned": TABLE_ID, "group": GROUP, "change_id": ID, "env": ENV,
                       "base_release": w.base[0], "base_inputs": w.base[1], "tree_release": w.tree[0], "tree_inputs": w.tree[1],
                       "envelope_sha256": w.step["sha256"]}
    assert [c["cwd"].name for c in deployed(runner)] == ["core"] and len(applied_tf(runner)) == 1
    tree = w.kit["deploy"].inputs_folder(w.inputs(), w.tree[1], ENV)
    assert tree[f"config/{ENV}/client.json"] == ("100644", b'{"x": 1}\n')
    after = w.record()
    assert after["release"] == w.kit["anchor"] and after["inputs_digest"] == w.tree[1] and after["applied_change"] == ID
    assert after["applied_at"] and after["approvals_table_id"] == TABLE_ID and after["status"] == "finished"
    [approved] = steps(out, "approved_plan")
    assert approved["run"] == PLAN_RUN and approved["sha256"] == w.step["sha256"]
    assert out.index('"step": "approval"') < out.index('"step": "core_validate"')  # every check before any stage
    assert out.index('"step": "inputs"') < out.rindex('"step": "install_record"')  # the record last


def test_a_change_already_applied_does_nothing(world, capsys):
    w = world(record_over={"applied_change": ID, "applied_at": "2026-11-28T10:00:00Z"})
    rc, runner, _ = w.run()
    assert rc == 0 and deployed(runner) == [] and not applied_tf(runner) and w.asked == []
    assert steps(capsys.readouterr().out, "done")[0]["already_applied"] == ID


@pytest.mark.parametrize("over, says", [
    ({"approvals_table_id": None}, "pins no approvals table: run the bootstrap notebook's approvals-table first"),
    ({"status": "started", "finished_at": None}, "works on a finished install"),
    ({"environment": "dev"}, "works on a finished install"),
])
def test_apply_needs_a_finished_pinned_install(world, over, says):
    w = world(record_over=over)
    with pytest.raises(SystemExit, match=says):
        w.run()


def test_no_approval_stops_the_run_before_any_stage(world):
    w = world(approval=False)
    with pytest.raises(SystemExit, match="no approval of this plan counts: no approval of chg-1"):
        rc, runner, _ = w.run()


def test_an_approval_that_cant_be_read_is_refused_by_its_class(world, monkeypatch):
    w = world()

    def broken(*args, **kwargs):
        raise RuntimeError("a statement's text that must not be shown")

    monkeypatch.setattr(w.kit["deploy"].approvals, "check", broken)
    with pytest.raises(SystemExit) as refused:
        w.run()
    assert "can't be read as cap-ci (RuntimeError)" in str(refused.value) and "statement's text" not in str(refused.value)


# ---- the plan run, checked before its envelope is read ----

@pytest.mark.parametrize("bend, says", [
    (dict(job_id=78), "isn't a run of cap-deploy-prod"),
    (dict(state="RUNNING", code=None), "is RUNNING, not TERMINATED SUCCESS"),
    (dict(code="FAILED"), "is TERMINATED FAILED"),
    (dict(params=[{"name": "mode", "value": "apply"}, {"name": "change", "value": ID}]), "ran mode 'apply'"),
    (dict(params=[{"name": "mode", "value": "plan"}, {"name": "change", "value": "other"}]), "for change 'other'"),
    (dict(tasks=[]), "has 0 tasks"),
    (dict(tasks=[{"run_id": PLAN_TASK}, {"run_id": PLAN_TASK + 1}]), "has 2 tasks"),
    (dict(tasks=[{}]), "has 1 tasks, not cap-deploy's one"),
    (dict(truncated=True), "cut short"),
    (dict(logs=[json.dumps({"step": "start", "release": "f" * 64, "mode": "plan"})]), "didn't plan on this release"),
    (dict(logs=[json.dumps({"step": "start", "release": "RELEASE", "mode": "bootstrap"})]), "didn't plan on this release"),
    (dict(logs=[json.dumps({"step": "start", "release": "RELEASE", "mode": "plan"})]), "printed 0 envelopes"),
    (dict(logs=[json.dumps({"step": "start", "release": "RELEASE", "mode": "plan"}), json.dumps({"step": "envelope"}),
                json.dumps({"step": "envelope"})]), "printed 2 envelopes"),
])
def test_a_plan_run_that_isnt_the_approved_one_is_refused(world, bend, says):
    w = world()
    if "logs" in bend:
        bend["logs"] = [line.replace("RELEASE", w.kit["anchor"]) for line in bend["logs"]]
    w.plan_run(**bend)
    with pytest.raises(SystemExit, match=says):
        w.run()
    assert w.asked == []  # no approval read before the plan run passed


@pytest.mark.parametrize("pairs, tamper, says", [
    ({"core": [("resources.jobs.j", "update")]}, None, "not every stage"),
    ({**PAIRS, "terraform": [("databricks_sql_table.change_approvals", "update")]}, None, "create-only"),
    (PAIRS, lambda s: s["stages"]["core"].append("delete resources.schemas.s"), "isn't the hash of what it lists"),
    (PAIRS, lambda s: s.update(tree=[s["release"], "0" * 64]), "isn't the hash of what it lists"),
])
def test_an_envelope_that_cant_be_applied_is_refused(world, pairs, tamper, says):
    w = world(pairs=pairs)
    if tamper:
        tamper(w.step)
        w.plan_run()
    with pytest.raises(SystemExit, match=says):
        w.run()


def test_an_envelope_for_another_base_or_tree_is_refused(world):
    w = world()
    w.step = w.kit["deploy"].envelope.envelope(w.kit["anchor"], w.base, (w.tree[0], "0" * 64), PAIRS)
    w.plan_run()
    with pytest.raises(SystemExit, match="release, base or tree isn't this apply's"):
        w.run()


# ---- each stage inside the envelope ----

def test_a_bundle_plan_beyond_the_envelope_stops_before_that_stage_writes(world):
    w = world()
    runner = w.runner(core=[bundle_plan_json({**CORE, "resources.volumes.v": "delete"})])
    with pytest.raises(SystemExit, match="core: the plan goes beyond the approved envelope: delete resources.volumes.v"):
        w.run(runner)
    assert deployed(runner) == [] and json.loads(w.workspace.files[RECORD_AT])["status"] == "finished"
    assert not w.inputs().exists()


def test_a_terraform_plan_beyond_the_envelope_stops_before_it_applies(world):
    w = world()
    show = {**SHOW, "resource_changes": SHOW["resource_changes"] + [{"address": "databricks_grant.g", "change": {"actions": ["update"]}}]}
    runner = w.runner(show=show)
    with pytest.raises(SystemExit, match="terraform: the plan goes beyond the approved envelope: update databricks_grant.g"):
        w.run(runner)
    assert applied_tf(runner) == [] and not w.inputs().exists() and "applied_change" not in w.record()


def test_an_approved_update_or_delete_is_applied(world):
    pairs = {**PAIRS, "terraform": [("databricks_grant.g", "delete"), ("databricks_sql_table.t", "update")]}
    w = world(pairs=pairs)
    show = {**SHOW, "resource_changes": [{"address": "databricks_sql_table.t", "change": {"actions": ["update"]}},
                                         {"address": "databricks_grant.g", "change": {"actions": ["delete"]}}]}
    rc, runner, _ = w.run(w.runner(show=show))
    assert rc == 0 and len(applied_tf(runner)) == 1 and w.record()["applied_change"] == ID


def test_a_stage_that_applied_already_plans_less_and_goes_on(world):
    """A re-run within 24 h after a failed stage: what applied plans as nothing, which is inside the envelope."""
    w = world()
    rc, runner, _ = w.run(w.runner(core=[bundle_plan_json({k: "skip" for k in CORE})], show={**SHOW, "resource_changes": []},
                                   tf_plans=(0, 0)))
    assert rc == 0 and deployed(runner) == [] and applied_tf(runner) == []


# ---- the inputs and the record ----

def test_inputs_already_written_are_reused(world, capsys):
    w = world()
    rc, _, _ = w.run()
    assert rc == 0
    w.workspace.files[RECORD_AT] = record(w.kit, environment=ENV, status="finished", finished_at="2026-11-27T00:00:00Z")  # as before
    rc, _, _ = w.run()
    assert rc == 0 and steps(capsys.readouterr().out, "inputs")[-1]["reused"] is True


def test_a_folder_of_the_digest_that_holds_something_else_stops_the_run_before_the_record(world):
    w = world()
    w.inputs().mkdir(parents=True)
    (w.inputs() / "INPUTS").write_text("not it\n")
    with pytest.raises(SystemExit):
        w.run()
    assert "applied_change" not in w.record()


def test_a_record_that_changed_during_the_apply_isnt_written(world, capsys):
    w = world()
    seen = {"n": 0}
    export = w.workspace.export

    def changing(path, format=None):
        seen["n"] += 1
        if seen["n"] > 2:  # after the reads before the stages
            w.workspace.files[RECORD_AT] = record(w.kit, environment=ENV, status="finished", release="f" * 64)
        return export(path, format)

    w.workspace.export = changing
    rc, _, _ = w.run()
    assert rc == 1 and steps(capsys.readouterr().out, "done")[-1]["failed"] == "install_record"
    assert "applied_change" not in w.record()


# ---- the arguments ----

@pytest.mark.parametrize("drop, says", [
    ("--plan-run", "it needs --plan-run"), ("--approvers-group", "it needs --approvers-group"), ("--change-id", "it needs --change-id"),
])
def test_apply_needs_its_parameters(world, drop, says):
    w = world()
    i = w.argv.index(drop)
    del w.argv[i:i + 2]
    with pytest.raises(SystemExit, match=says):
        w.run()


@pytest.mark.parametrize("flag, value, says", [
    ("--change-id", "../x", "isn't a change set's id"), ("--change-id", "a/b", "isn't a change set's id"),
    ("--plan-run", "9x", "isn't a run ID"), ("--plan-run", "٩", "isn't a run ID"),
    ("--approvers-group", "cap-approvers-1-prod", "isn't a SCIM ID"),
])
def test_a_parameter_that_isnt_its_kind_is_refused_before_any_path(world, flag, value, says):
    w = world()
    w.argv[w.argv.index(flag) + 1] = value
    with pytest.raises(SystemExit, match=says):
        w.run()


def test_a_job_whose_spec_names_another_approvers_group_is_refused(world):
    w = world()
    params = w.jobs.job["settings"]["tasks"][0]["python_wheel_task"]["parameters"]
    params[params.index("--approvers-group") + 1] = "666"
    with pytest.raises(SystemExit, match="spec names"):
        w.run()


def test_a_run_whose_parameters_arent_the_processes_is_refused(world):
    w = world()
    for q in w.jobs.runs[RUN]["job_parameters"]:
        if q["name"] == "plan_run":
            q["value"] = "1"
    with pytest.raises(SystemExit, match="parameters are"):
        w.run()


def test_apply_runs_only_as_a_run_of_the_job(world):
    w = world()
    i = w.argv.index("--job-run")
    del w.argv[i:i + 2]
    with pytest.raises(SystemExit, match="runs only as a run of the Job"):
        w.run()


def test_a_path_change_beside_an_id_is_refused(world, tmp_path):
    w = world()
    with pytest.raises(SystemExit, match="--change or --change-id, not both"):
        w.run(extra=("--change", str(tmp_path)))


def test_a_plan_run_belongs_to_apply(kit_changes, tools, tmp_path):
    with pytest.raises(SystemExit, match="--plan-run belongs to --mode apply"):
        deploy_run(kit_changes, tools, "--plan-run", "1", work_root=tmp_path)


# ---- approvals-table mode ----

TABLE_SHOW = {"resource_changes": [{"address": a, "change": {"actions": ["create"]}} for a in
                                   ("databricks_sql_table.change_approvals", "databricks_grant.change_approvals",
                                    "databricks_grant.approvers_obs[0]")], "planned_values": {"outputs": {}}}


class Table:
    def __init__(self, kit, tools, tmp_path, monkeypatch, *, record_over=None, problems=()):
        self.kit, self.tools, self.tmp_path = kit, tools, tmp_path
        self.config = applied(tmp_path)
        self.argv = ["--env", ENV, "--config", str(self.config), "--mode", "approvals-table", "--approvers-group", GROUP,
                     "--job-run", str(RUN)]
        a = kit["deploy"].parse(["--release-zip", str(kit["zip"]), "--release", kit["anchor"], "--env", "dev", *self.argv])
        self.jobs = Jobs(a)
        over = {"approvals_table_id": None, "release": "e" * 64, **(record_over or {})}
        self.workspace = Workspace({RECORD_AT: record(kit, environment=ENV, status="finished", finished_at="2026-11-27T00:00:00Z", **over)})
        approvals = kit["deploy"].approvals
        monkeypatch.setattr(approvals, "read_table", lambda client, warehouse, catalog: (TABLE_ID, {}, [{"version": "0"}]))
        monkeypatch.setattr(approvals, "table_problems", lambda table_id, properties, pinned: list(problems))
        monkeypatch.setattr(approvals, "history_problems", lambda history, pinned: [])

    def run(self, show=None, tf_plans=(2, 0)):
        client = Client(workspace=self.workspace)
        client.api_client.jobs = self.jobs
        client.api_client.held.pop(f"cap-approvers-1-{ENV}", None)
        (self.tmp_path / "w").mkdir(exist_ok=True)
        runner = Changing(apply_values(self.kit["commit"]), show=show or TABLE_SHOW, tf_plans=list(tf_plans), applies=[0])
        return deploy_run(self.kit, self.tools, *self.argv, runner=runner, client=client, work_root=self.tmp_path / "w")


@pytest.fixture
def table(kit_changes, tools, tmp_path, monkeypatch):
    return lambda **kw: Table(kit_changes, tools, tmp_path, monkeypatch, **kw)


def test_approvals_table_creates_only_the_table_and_its_grants_then_pins_it(table):
    t = table()
    rc, runner, client = t.run()
    assert rc == 0
    plans = [c["cmd"] for c in runner.calls if c["cmd"][:2] == ["terraform", "plan"]]
    assert plans and all({"-target=databricks_sql_table.change_approvals", "-target=databricks_grant.change_approvals",
                          "-target=databricks_grant.approvers_obs"} <= set(cmd) for cmd in plans)
    after = json.loads(t.workspace.files[RECORD_AT])
    assert after["approvals_table_id"] == TABLE_ID and after["release"] == "e" * 64  # the release stays the installed one
    assert client.api_client.patches() == [{"changes": [{"principal": f"cap-approvers-1-{ENV}", "add": ["USE_CATALOG"]}]}]


@pytest.mark.parametrize("extra, says", [
    ({"address": "databricks_grant.other", "change": {"actions": ["create"]}}, "create databricks_grant.other"),
    ({"address": "databricks_sql_table.harbor_trials", "change": {"actions": ["update"]}}, "update databricks_sql_table.harbor_trials"),
])
def test_approvals_table_refuses_anything_more(table, extra, says):
    t = table()
    with pytest.raises(SystemExit, match=f"creates only the approvals table and its two grants, and this plan holds: {says}"):
        t.run(show={**TABLE_SHOW, "resource_changes": TABLE_SHOW["resource_changes"] + [extra]})


def test_approvals_table_refuses_an_update_of_the_table_itself(table):
    t = table()
    show = {**TABLE_SHOW, "resource_changes": [{"address": "databricks_sql_table.change_approvals", "change": {"actions": ["update"]}}]}
    with pytest.raises(SystemExit, match="approvals-table creates only the approvals table and its two grants, and this plan holds: "
                                         "update databricks_sql_table.change_approvals"):
        t.run(show=show)


def test_approvals_table_on_a_pinned_install_does_nothing(table, capsys):
    t = table(record_over={"approvals_table_id": TABLE_ID})
    rc, runner, _ = t.run()
    assert rc == 0 and not [c for c in runner.calls if c["cmd"][0] == "terraform" and "console" not in c["cmd"]]
    assert steps(capsys.readouterr().out, "done")[0]["already_pinned"] == TABLE_ID


def test_approvals_table_refuses_a_table_the_checks_wouldnt_accept(table):
    t = table(problems=["cap_obs.change_approvals_v1 has delta.appendOnly = None, not 'true'"])
    with pytest.raises(SystemExit, match="isn't a table approvals can be checked against: .*delta.appendOnly"):
        t.run()
    assert "approvals_table_id" not in json.loads(t.workspace.files[RECORD_AT])


def test_a_bootstrap_never_moves_a_pin_to_another_table(kit, tools, tmp_path):
    from test_deploy import boot

    ws = Workspace({RECORD_AT: record(kit, approvals_table_id="ffffffff-1111-4222-8333-444455556666")})
    with pytest.raises(SystemExit, match="re-pinned by a person, with the bootstrap notebook's repin"):
        boot(kit, tools, tmp_path, ws)


def test_apply_runs_every_stage(world):
    w = world()
    with pytest.raises(SystemExit, match="--mode apply runs every stage"):
        w.run(extra=("--stages", "core"))


def test_approvals_table_takes_no_stages(table):
    t = table()
    t.argv += ["--stages", "terraform"]
    with pytest.raises(SystemExit, match="--mode approvals-table runs Terraform alone"):
        t.run()
