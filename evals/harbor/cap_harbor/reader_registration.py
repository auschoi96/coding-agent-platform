"""Create one existing-reader enrollment. The lifecycle controller owns all access.

The manual run identifies one packet. Only a human-authored Delta append
for those exact bytes can authorize registration.
"""

from __future__ import annotations

import argparse
import contextlib
import logging
import os
import re
import sys
import time
from dataclasses import dataclass
from pathlib import Path

from databricks.sdk import WorkspaceClient
from databricks.sdk.core import Config
from databricks.sdk.errors import BadRequest, NotFound, PermissionDenied, ResourceConflict, Unauthenticated
from databricks.sdk.service import jobs

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from cap_harbor import reader_grants as grants
from cap_harbor import reader_policy as policy
from cap_harbor.reader_policy import ReaderError, require

_JOB = "cap-studio-reader-register"
_SCRIPT = "evals/harbor/cap_harbor/reader_registration.py"
_LIFECYCLE = "cap-studio-reader-access"
_CONTROLLER = "evals/harbor/cap_harbor/reader_controller.py"
_FLAGS = ("run", "kit-folder", "catalog", "env", "warehouse", "ci-id", "eval-id", "trial-id", "codex", "claude")
_SCIM = "/api/2.0/preview/scim/v2/"
_WAIT_SECONDS = 150
_MARKER_LIMIT = 1024
_APPROVAL_MS = 600_000


@dataclass(frozen=True, repr=False)
class _Binding:
    job_id: int
    task_id: int
    lifecycle_id: int
    wheel: str
    creator: str
    workspace: str


@dataclass(frozen=True, repr=False)
class _Delivery:
    raw: bytes
    opened_ms: int
    received_ms: int


@dataclass(frozen=True, repr=False)
class _Approval:
    committed_ms: int
    owner: str
    user_id: str
    identities: tuple[set[str], set[str]]
    codex: bool
    role: dict[str, str]
    metastore: tuple[str, str | None]


def _job(w, job_id, name, runner):
    require(type(job_id) is int and job_id > 0)
    job = w.jobs.get(job_id=job_id)
    require(job.job_id == job_id and not job.has_more and not job.next_page_token
            and job.settings.name == name and job.run_as_user_name == runner)
    identity = job.settings.run_as
    if identity:
        require(identity.service_principal_name == runner and not identity.user_name and not identity.group_name)
    return job.settings


def _wheel(task):
    wheel = task.python_wheel_task
    require(wheel.package_name == "cap_kit_evals" and wheel.entry_point == "run" and not wheel.named_parameters)
    return wheel.parameters


def _literal(params, flag, expected):
    require(params.count(flag) == 1 and not any(p.startswith(flag + "=") for p in params)
            and params[params.index(flag) + 1] == expected)


def _manual_task(task):
    require(task.task_key == "register" and task.environment_key == "registration"
            and (task.max_retries is None or type(task.max_retries) is int and task.max_retries == 0)
            and not task.retry_on_timeout
            and not task.depends_on and not task.disabled and not task.libraries
            and not task.environment_variables_key)


def _attempt(w, args):
    run = policy.live_run(w, args.run)
    history = run.repair_history or []
    require(run.trigger == jobs.TriggerType.ONE_TIME and not run.job_parameters and not run.schedule
            and not run.environment_variables and not run.git_source
            and isinstance(run.creator_user_name, str) and run.creator_user_name.strip()
            and not run.has_more and not run.next_page_token
            and not (run.overriding_parameters and run.overriding_parameters.as_dict())
            and not (run.trigger_info and run.trigger_info.as_dict())
            and (run.attempt_number is None or type(run.attempt_number) is int and run.attempt_number == 0)
            and run.original_attempt_run_id in (None, run.run_id) and len(history) <= 1)
    task, = run.tasks
    _manual_task(task)
    state = task.status.state if task.status else None
    legacy = task.state.life_cycle_state if task.state else None
    require(task.disable_auto_optimization is not False and type(task.run_id) is int and task.run_id > 0
            and type(task.attempt_number) is int and task.attempt_number == 0
            and (state or legacy) and state in (None, jobs.RunLifecycleStateV2State.RUNNING)
            and legacy in (None, jobs.RunLifeCycleState.RUNNING))
    if history:
        require(history[0].type == jobs.RepairHistoryItemType.ORIGINAL
                and (not history[0].task_run_ids or history[0].task_run_ids == [task.run_id]))
    return run, task


def _launcher(w, args, *, lifecycle):
    name = _LIFECYCLE if lifecycle else _JOB
    installed, = w.jobs.list(name=name)
    settings = _job(w, installed.job_id, name, args.ci_id)
    require(type(settings.max_concurrent_runs) is int and settings.max_concurrent_runs == 1
            and not settings.parameters and not settings.schedule and not settings.continuous
            and not settings.triggers and not settings.environment_variables and not settings.git_source)
    task, = settings.tasks
    require(task.disable_auto_optimization is True)
    if lifecycle:
        require(task.task_key == "manage" and task.environment_key == "controller"
                and settings.trigger.pause_status == jobs.PauseStatus.UNPAUSED
                and settings.trigger.file_arrival.url.rstrip("/") == policy.inbox(args.catalog))
    else:
        require(settings.trigger is None)
        _manual_task(task)
    environment, = settings.environments
    spec = environment.spec
    require(environment.environment_key == task.environment_key and spec.environment_version == "4"
            and not spec.base_environment and not spec.image_uri and not spec.java_dependencies)
    wheel, = (d for d in spec.dependencies if d.endswith(".whl"))
    require(len(spec.dependencies) == 3 and set(spec.dependencies) == {"databricks-sdk==0.168.0", "PyYAML==6.0.3", wheel}
            and wheel.startswith(f"/Volumes/{args.catalog}/cap_evals/evals_code/") and ".." not in wheel.split("/")
            and Path(wheel).name.startswith("cap_kit_evals-"))
    params = _wheel(task)
    require(params[0] == (_CONTROLLER if lifecycle else _SCRIPT))
    expected = []
    for flag in _FLAGS:
        value = "{{job.run_id}}" if flag == "run" else getattr(args, flag.replace("-", "_"))
        expected.extend(("--" + flag, value))
    require(params[1:] == expected)
    return installed.job_id, wheel, params


def _binding(w, args, argv):
    """Bind the deployed launcher, the live parent, and its sole original task."""
    run, task = _attempt(w, args)
    require(policy.KIT_CATALOG.fullmatch(args.catalog) and policy.ENV.fullmatch(args.env)
            and args.kit_folder.startswith("/Workspace/") and not {"..", "Shared"} & set(args.kit_folder.split("/"))
            and re.fullmatch(r"[0-9a-f]{16}", args.warehouse)
            and policy.ID.fullmatch(args.codex) and policy.ID.fullmatch(args.claude)
            and len({args.codex, args.claude, str(run.job_id)}) == 3
            and all(policy.is_uuid(x) for x in (args.ci_id, args.eval_id, args.trial_id))
            and len({args.ci_id, args.eval_id, args.trial_id}) == 3
            and w.current_user.me().user_name == args.ci_id)
    job_id, wheel, params = _launcher(w, args, lifecycle=False)
    require(job_id == run.job_id)
    resolved = [args.run if s == "{{job.run_id}}" else s for s in params]
    require(argv == resolved[1:] and _wheel(task) in (params, resolved))
    if task.resolved_values and task.resolved_values.python_wheel_task:
        actual = task.resolved_values.python_wheel_task
        require(not actual.named_parameters and actual.parameters == resolved)
    lifecycle_id, companion, _ = _launcher(w, args, lifecycle=True)
    require(str(lifecycle_id) not in (args.codex, args.claude, str(job_id)) and companion == wheel)
    workspace = str(w.get_workspace_id())
    require(policy.ID.fullmatch(workspace) and policy.ID.fullmatch(str(job_id)))
    return _Binding(job_id, task.run_id, lifecycle_id, wheel, run.creator_user_name, workspace)


def _close_marker(w, marker, expected, *, ambiguous=False):
    # The protected file is unique to this original attempt. Files.delete
    # takes only a path, so compare every byte again immediately before it.
    try:
        current = policy.read(w, marker, optional=True, limit=_MARKER_LIMIT)
        if ambiguous and current is None:
            return
        require(current == expected, "cleanup")
        try:
            w.files.delete(marker)
        except Exception:
            # A lost DELETE response is safe only after confirming absence.
            pass
        require(policy.read(w, marker, optional=True, limit=_MARKER_LIMIT) is None, "cleanup")
        return
    except Exception:
        pass
    raise ReaderError("cleanup") from None


def _wait(w, args, argv, binding, path):
    """Advertise one bounded decision window, then close it before authorization."""
    directory = f"/Volumes/{args.catalog}/cap_ops/inputs/_studio_readers/{args.env}/registration-open"
    marker = f"{directory}/{args.run}.json"
    require(policy.read(w, path, optional=True) is None, "handoff")
    require(policy.read(w, marker, optional=True, limit=_MARKER_LIMIT) is None, "handoff")
    w.files.create_directory(directory)
    # Directory creation may block. A pre-positioned decision is never usable.
    _verified_binding(w, args, argv, expected=binding)
    require(policy.read(w, path, optional=True) is None, "handoff")
    deadline = time.monotonic() + _WAIT_SECONDS
    started = time.time()
    require(started >= 0, "timeout")
    opened = int(started)
    expires = opened + _WAIT_SECONDS
    receipt = {"version": 1, "workspace_id": binding.workspace, "catalog": args.catalog, "env": args.env,
               "warehouse_id": args.warehouse, "job": str(binding.job_id), "run": args.run,
               "opened_at": opened, "expires_at": expires}
    expected = policy.encode(receipt)
    try:
        policy.write(w, marker, receipt, replace=False)
    except (BadRequest, FileExistsError, NotFound, PermissionDenied, ResourceConflict, Unauthenticated):
        # A rejected create owns nothing, even if a competing file is identical.
        raise ReaderError("handoff") from None
    except Exception:
        # The response may have been lost after our create. Never reuse the window.
        _close_marker(w, marker, expected, ambiguous=True)
        raise ReaderError("handoff") from None
    try:
        # Keep millisecond precision locally so a commit earlier in the same
        # UTC second as the readiness receipt cannot authorize this packet.
        opened_ms = int(time.time() * 1000)
        require(int(started * 1000) <= opened_ms < expires * 1000, "timeout")
        require(policy.read(w, marker, limit=_MARKER_LIMIT) == expected, "handoff")
        while time.monotonic() < deadline and opened <= time.time() < expires:
            data = policy.read(w, path, optional=True)
            now = time.time()
            remaining = min(deadline - time.monotonic(), expires - now)
            require(remaining > 0 and int(now * 1000) >= opened_ms, "timeout")
            if data is not None:
                return _Delivery(data, opened_ms, int(now * 1000))
            time.sleep(min(3, remaining))
        raise ReaderError("timeout")
    finally:
        _close_marker(w, marker, expected)


def _packet(raw, args, workspace):
    packet = policy.decode(raw.decode("utf-8"))
    require(policy.encode(packet) == raw and set(packet) == {"version", "run", "revision", "owner", "profile"}
            and type(packet["version"]) is int and packet["version"] == 1 and packet["run"] == args.run
            and type(packet["revision"]) is int and packet["revision"] > 0 and policy.PIN.fullmatch(packet["owner"]))
    profile = packet["profile"]
    policy.validate_profile(policy.encode(profile), workspace, args.catalog, args.env, profile["study_id"], now=time.time())
    require(profile["warehouse_id"] == args.warehouse, "warehouse")
    require(all("application_id" in side for side in profile["readers"]), "reader")
    return packet


def _fresh(committed):
    require(type(committed) is int and 0 <= time.time() * 1000 - committed < _APPROVAL_MS, "timeout")


def _audit(spark, catalog, digest, owner_hash):
    # The row is writable by approvers. Only Delta can attest to its author and instant.
    table = f"`{catalog}`.cap_obs.app_actions_v1"
    approval, = spark.sql(
        f"""SELECT action_id, clicked_by, action_name, target_resource, params_sha256, params_summary,
                   confirm_token_id, status, _metadata.row_commit_version AS version
            FROM {table} WHERE action_id = :digest LIMIT 2""", args={"digest": digest}
    ).collect()
    owner, version = approval["clicked_by"], approval["version"]
    require(type(version) is int and version >= 0 and owner and policy.sha(owner.encode()) == owner_hash
            and approval["action_id"] == approval["params_sha256"] == approval["confirm_token_id"] == digest
            and approval["action_name"] == "register_studio_readers" and approval["status"] == "approved"
            and approval["target_resource"] == "studio-reader-registration"
            and approval["params_summary"] == "one reader registration")
    # Convert in Spark so a local/session timezone cannot extend the window.
    commit, = (spark.sql(f"DESCRIBE HISTORY {table}").where(f"version = {version}")
               .selectExpr("version", "operation", "operationParameters", "userName", "userId",
                           "unix_millis(timestamp) AS committed_ms").limit(2).collect())
    user_id = str(commit["userId"])
    require(commit["version"] == version and commit["operation"] == "WRITE"
            and commit["operationParameters"].get("mode") == "Append"
            and commit["userName"] == owner and policy.ID.fullmatch(user_id))
    _fresh(commit["committed_ms"])
    return owner, user_id, commit["committed_ms"]


def _pins(w, args, workspace):
    # Bootstrap records the same group ID in protected storage and on the
    # deployment Job used by the terminal. Never discover the group by name.
    config = f"/Volumes/{args.catalog}/cap_ops/releases/config/{args.env}"
    pins = policy.decode(policy.read(w, config + "/identities.json"))
    group = pins["approvers_group"]
    require(pins["environment"] == args.env and group["name"] == f"cap-approvers-{workspace}-{args.env}"
            and policy.ID.fullmatch(group["id"]))
    name = "cap-deploy-" + args.env
    installed, = w.jobs.list(name=name)
    settings = _job(w, installed.job_id, name, args.ci_id)
    task, = settings.tasks
    wheel = task.python_wheel_task
    require(settings.tags.get("cap_kit") == "bootstrap" and task.task_key == "cap_deploy"
            and wheel.package_name == "cap_kit_ops" and wheel.entry_point == "run")
    params = wheel.parameters
    for key, value in (("--env", args.env), ("--config", config), ("--approvers-group", group["id"])):
        _literal(params, key, value)
    principals = pins["service_principals"]
    require(principals["cap-ci"]["application_id"] == args.ci_id
            and principals["cap-eval"]["application_id"] == args.eval_id
            and principals["cap-trial"]["application_id"] == args.trial_id)
    return group, principals


def _operator(w, args, workspace, owner, user_id):
    group, principals = _pins(w, args, workspace)
    person = w.api_client.do("GET", _SCIM + "Users/" + user_id)
    require(person["id"] == user_id and person["active"] is True and person["userName"] == owner
            and not policy.is_uuid(owner.lower()))
    approvers = w.api_client.do("GET", "/api/2.0/account/scim/v2/Groups/" + group["id"])
    require(approvers["id"] == group["id"] and approvers["displayName"] == group["name"]
            and any(m.get("value") == user_id and m.get("$ref") == "Users/" + user_id for m in approvers["members"]))
    match, = w.groups.list(filter='displayName eq "admins"', attributes="id,displayName")
    require(match.display_name == "admins" and policy.ID.fullmatch(match.id))
    admins = w.groups.get(id=match.id)
    require(admins.id == match.id and admins.display_name == "admins"
            and any(m.value == user_id and m.ref == "Users/" + user_id for m in admins.members))
    reserved = {sp["application_id"] for sp in principals.values()}
    excluded = {sp["id"] for sp in principals.values()} | {m.value for m in admins.members}
    return reserved, excluded


def _study(spark, args, packet, owner):
    profile = packet["profile"]
    rows = spark.sql(
        f"""SELECT study_id, revision_num, owner_user, status, study_lock_digest, purpose_brief_json,
                   claims_matrix_json, value_card_json, arms_plan_json
            FROM `{args.catalog}`.cap_evals.study_specs_v1 WHERE study_id = :study
            ORDER BY revision_num DESC LIMIT 2""", args={"study": profile["study_id"]}
    ).collect()
    require(rows and (len(rows) == 1 or rows[1]["revision_num"] < rows[0]["revision_num"]))
    row = rows[0]
    require(row["study_id"] == profile["study_id"] and row["revision_num"] == packet["revision"]
            and row["owner_user"] == owner and row["status"] in ("draft", "card_locked")
            and row["study_lock_digest"] in (None, "")
            and policy.decode(row["claims_matrix_json"])["suite_name"] == profile["suite"])
    execution = policy.decode(row["purpose_brief_json"])["execution"]
    matrix = policy.decode(row["claims_matrix_json"])
    if "grading" in profile or any("protected_answer" in task for task in matrix.get("rows", [])):
        from cap_harbor.study_receipts import protected_questions

        # The operator reviews a draft. The server writes the mode only at seal.
        require("grading" in profile and "measurement_mode" not in matrix and
                all("application_id" in reader for reader in profile["readers"])
                and protected_questions({**matrix, "measurement_mode": "pilot"}), "grader")
    codex = execution["harness"] == "codex"
    controlled = policy.reader_flags(profile)["controlled"]
    require(not controlled or codex, "model")
    expected = f"openai/{args.catalog}.cap_gateway.coding_astra" if codex else f"anthropic/{args.catalog}.cap_gateway.coding_default"
    require(execution["kind"] == "data" and execution["verification"] == "live_workspace"
            and execution["harness"] in ("codex", "claude-code") and profile["model"] == expected)
    if row["value_card_json"] not in (None, ""):
        claims = policy.decode(row["value_card_json"])["claims"]
        require(isinstance(claims, list) and claims and all(c["pre_registered_claim"] in ("better", "safe") for c in claims))
    if row["arms_plan_json"] not in (None, ""):
        plan = policy.decode(row["arms_plan_json"])
        # A new draft need not have a plan yet. Never register an incompatible saved plan.
        if controlled:
            require(plan.get("reasoning_effort", "high") == "high", "model")
        require(not plan.get("baseline_only") and plan.get("current_model") in (None, expected)
                and plan["job_key"] == ("cap_harbor_codex" if codex else "cap_harbor_regression"))
    return codex


def _runner(w, args, codex):
    name = "cap-harbor-codex" if codex else "cap-harbor-regression"
    runner = _job(w, int(args.codex if codex else args.claude), name, args.eval_id)
    task, = (t for t in runner.tasks if t.task_key == "harbor")
    params = _wheel(task)
    require(params[0] == "evals/harbor/harbor_job.py")
    _literal(params, "--trial-client-id", args.trial_id)


def _groups(w, principal):
    # Match terminal review. Only ordinary, non-nested data groups may
    # contribute the two workspace entitlements of an existing reader.
    names = {"users", "account users"}
    access = {e.value for e in principal.entitlements or []}
    for membership in principal.groups or []:
        name = membership.display
        require(name and name == name.strip(), "reader")
        if name.lower() in {"users", "account users"}:
            continue
        require(name.lower() not in {"admins", "account admins", "account_admin"}
                and not name.lower().startswith("cap-") and policy.ID.fullmatch(membership.value), "reader")
        group = w.groups.get(id=membership.value)
        require(group.id == membership.value and group.display_name == name and not group.roles and not group.groups
                and grants._in_group(w, membership.value, name, principal.id), "reader")
        names.add(name)
        access.update(e.value for e in group.entitlements or [])
    require(access == {"workspace-access", "databricks-sql-access"}, "reader")
    return names


def _model_group(w, args, model, committed):
    role = grants.model_group(w, args, model, args.kit_folder, args.eval_id)
    views = grants.assigned_group(w, role, args.warehouse, (committed + _APPROVAL_MS) / 1000)
    require(not any(views), "model")
    return role


def _readers(w, args, profile, reserved, excluded, role, store):
    """Check registration metadata only. Runtime independently tests both data boundaries."""
    warehouse = w.warehouses.get(id=args.warehouse)
    require(warehouse.id == args.warehouse and warehouse.name == "cap-evals", "warehouse")
    model = profile["model"]
    scope = grants._scope(args, model)
    record = grants._service(w, scope["model"][1], role["name"], store[0])
    seen = set(excluded)
    memberships = []
    for side in profile["readers"]:
        app, label = side["application_id"], side["label"]
        require(app not in reserved and label == label.strip()
                and label.lower() not in {"users", "account users", "admins"}, "reader")
        match, = w.service_principals.list(filter=f'applicationId eq "{app}"', attributes="id,displayName,applicationId,active")
        require(policy.ID.fullmatch(match.id) and match.application_id == app and match.id not in seen
                and match.active is True and match.display_name == label, "reader")
        principal = w.service_principals.get(id=match.id)
        grants._verify_sp(principal, label, reserved)
        require(principal.id == match.id and principal.application_id == app, "reader")
        seen.add(principal.id)
        groups = _groups(w, principal)
        memberships.append(groups)
        identities = {app, principal.id, label.lower(), *(g.lower() for g in groups)}
        grants._metastore_reader(w, store, role, app, identities, groups=groups,
                                 restricted=profile.get("restricted_sandbox", False))
        require(record.effective_owner.lower() not in identities, "model")
        require(grants._warehouse(w, args.warehouse, app, effective=True, groups=groups) <= {"CAN_USE"}, "warehouse")
        for key, (kind, resource, privilege) in scope.items():
            effective = grants._uc(w, kind, resource, app, effective=True)
            direct = grants._uc(w, kind, resource, app)
            # Even a preexisting inherited EXECUTE can survive the model kill switch.
            allowed = {"READ_METADATA"} if key == "model" else {privilege}
            require(direct <= effective <= allowed, "model" if key == "model" else "isolation")
    grants._metastore_groups(w, store[0], role, memberships)
    grants._model_groups(w, scope["model"][1], role["name"], memberships)


def _authorize(w, spark, args, binding, packet, delivery, *, expected_store=None):
    profile = packet["profile"]
    workspace = profile["workspace_id"]
    owner, user_id, committed = _audit(spark, args.catalog, policy.sha(delivery.raw), packet["owner"])
    require(delivery.opened_ms <= committed <= delivery.received_ms, "timeout")
    # Jobs can report the CI run-as principal even for human run-now. Creator
    # is only a consistency check. The human must independently pass _operator.
    require(binding.creator in (args.ci_id, owner))
    require(profile["expires_at"] <= committed / 1000 + 86400, "timeout")
    identities = _operator(w, args, workspace, owner, user_id)
    store = policy.reader_metastore(w, workspace, restricted=profile.get("restricted_sandbox", False))
    metastore = (store.metastore_id, store.owner)
    require(expected_store is None or metastore == expected_store, "isolation")
    if "grading" in profile:
        # No implicit access based on a supplied table name or a reader's rights.
        # Only an operator who can delegate this particular resource may enroll it.
        protected = profile["protected"][0]
        table = w.tables.get(full_name=protected)
        require(table.full_name == protected and table.table_id == profile["grading"]["table_id"]
                and table.metastore_id == store.metastore_id and len(table.columns) == 4
                and table.table_type.value == "MANAGED" and table.data_source_format.value == "DELTA"
                and {c.name: c.type_text.lower() for c in table.columns} ==
                {"question_id": "string", "answer": "string", "unit": "string", "prec": "int"}, "grader")
        # Isolation of a trial never establishes authority to delegate the
        # reference. Keep the independent operator and delegation checks.
        administrator = False
        if store.owner and store.owner.lower() == "account users":
            account = w.api_client.do("GET", "/api/2.0/account/scim/v2/Users/" + user_id)
            administrator = (account.get("id") == user_id and account.get("userName") == owner
                             and account.get("active") is True
                             and any(role.get("value") == "account_admin" for role in account.get("roles", [])))
        if store.owner != owner and not administrator:
            chain = [("catalog", protected.split(".")[0]), ("schema", protected.rsplit(".", 1)[0]), ("table", protected)]
            for kind, name in chain:
                info = w.catalogs.get(name) if kind == "catalog" else w.schemas.get(name) if kind == "schema" else table
                require(info.owner == owner or "MANAGE" in grants._uc(w, kind, name, owner, effective=True), "grader")
    codex = _study(spark, args, packet, owner)
    _runner(w, args, codex)
    role = _model_group(w, args, profile["model"], committed)
    _readers(w, args, profile, *identities, role, metastore)
    return _Approval(committed, owner, user_id, identities, codex, role, metastore)


class _LauncherError(ReaderError):
    """A distinct, fixed diagnostic for a changed Job or an unverified run."""


def _verified_binding(w, args, argv, *, expected=None):
    try:
        binding = _binding(w, args, argv)
        if expected is None or binding == expected:
            return binding
    except Exception:
        pass
    raise _LauncherError() from None


def _register(w, args, argv):
    binding = _verified_binding(w, args, argv)
    workspace = binding.workspace
    path = f"/Volumes/{args.catalog}/cap_evals/study_config/reader-registration-{args.run}.json"
    delivery = _wait(w, args, argv, binding, path)
    _verified_binding(w, args, argv, expected=binding)
    packet = _packet(delivery.raw, args, workspace)
    profile = packet["profile"]
    encoded = policy.encode(profile)
    pair = policy.sha(encoded)

    from pyspark.sql import SparkSession

    spark = SparkSession.builder.getOrCreate()
    approval = _authorize(w, spark, args, binding, packet, delivery)
    directory = f"/Volumes/{args.catalog}/cap_ops/inputs/_studio_readers/{args.env}/profiles"
    target = f"{directory}/{profile['study_id']}.json"
    existing = policy.read(w, target, optional=True)
    require(existing is None or existing == encoded)
    # Match Studio on new enrollment only. Never change a prior pair or infer the operator's choice.
    if existing is None and approval.codex and (approval.metastore[1] or "").lower() == "account users":
        require(profile.get("controlled_query") is True, "metastore")

    def check_inputs():
        _verified_binding(w, args, argv, expected=binding)
        require(policy.read(w, path) == delivery.raw)
        policy.validate_profile(encoded, workspace, args.catalog, args.env, profile["study_id"], now=time.time())
        _fresh(approval.committed_ms)

    # The lifecycle Job may be processing a separate lease. Registration
    # never inspects, signals, dispatches or reconciles lifecycle work.
    require(_authorize(w, spark, args, binding, packet, delivery, expected_store=approval.metastore) == approval)
    check_inputs()
    if existing is None:
        w.files.create_directory(directory)
        # Directory creation and Job checks may block. Read the live operator
        # and the latest revision again after them, just before the create.
        check_inputs()
        require(_operator(w, args, workspace, approval.owner, approval.user_id) == approval.identities)
        require(_study(spark, args, packet, approval.owner) == approval.codex)
        store = policy.reader_metastore(w, workspace, restricted=profile.get("restricted_sandbox", False))
        require((store.metastore_id, store.owner) == approval.metastore, "isolation")
        # Directory creation, identity lookup and SQL can outlast the attempt.
        # This is the last remote read before the create-only write.
        parent, task = _attempt(w, args)
        require((parent.job_id, task.run_id, parent.creator_user_name)
                == (binding.job_id, binding.task_id, binding.creator))
        policy.validate_profile(encoded, workspace, args.catalog, args.env, profile["study_id"], now=time.time())
        _fresh(approval.committed_ms)
        try:
            policy.write(w, target, profile)
        except Exception:
            # A concurrent create or lost response can only reconcile by
            # exact readback. Never retry the write or replace another file.
            pass
    saved = policy.read(w, target)
    require(saved == encoded and policy.sha(saved) == pair)
    # A concurrent edit after creation cannot make a stale enrollment usable.
    # Preserve the immutable file for review regardless of the readback.
    require(_study(spark, args, packet, approval.owner) == approval.codex)


def register(w, args, argv):
    """Refuse with a fixed category only. Do not chain SDK or parser errors."""
    try:
        return _register(w, args, argv)
    except _LauncherError:
        raise
    except ReaderError as exc:
        issue, side = exc.issue, exc.side
    except Exception:
        issue, side = "access", None
    raise ReaderError(issue, side) from None


def build_parser():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    for flag in _FLAGS:
        parser.add_argument("--" + flag, required=True)
    return parser


def main():
    previous = logging.root.manager.disable
    try:
        logging.disable(max(previous, logging.CRITICAL))
        with open(os.devnull, "w") as sink, contextlib.redirect_stderr(sink):
            args = build_parser().parse_args()
            with contextlib.redirect_stdout(sink):
                w = WorkspaceClient(config=Config(auth_type="runtime", retry_timeout_seconds=1, http_timeout_seconds=20))
                return register(w, args, sys.argv[1:])
    except _LauncherError:
        issue = "job"
    except ReaderError as exc:
        issue = exc.issue if exc.issue in policy.ISSUES else "access"
    except Exception:
        issue = "access"
    finally:
        logging.disable(previous)
    raise RuntimeError(f"READER_REGISTRATION_UNAVAILABLE: {issue}") from None


if __name__ == "__main__":
    main()
