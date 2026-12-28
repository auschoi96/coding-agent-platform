"""Read-only installation and permission checks. No grant, secret value or model request."""

import re
from contextlib import closing

from databricks.sdk.errors import NotFound, PermissionDenied

from .design import current_reader_status, metastore_blocked, metastore_message, paired_study, reader_message
from .reader_plan import CONTROLLED_QUERY_NOTICE, PREPARE_RESTRICTED, RESTRICTED_SANDBOX_NOTICE
from .errors import CliError, safe_text
from .review import study_id
from .transport import (
    Client,
    HttpError,
    _APP,
    _WorkspaceAdapter,
    _human,
    _sdk_call,
    _workspace,
)

_JOBS = {
    "cap-harbor-codex": "harbor",
    "cap-harbor-regression": "harbor",
    "cap-known-answer": "known_answer_check",
    "cap-benchmark-generate": "generate_and_prove",
    "cap-benchmark-intake": None,
    "cap-draft-change": None,
}
_SCOPES = {"sql", "ai-gateway", "workspace.workspace:read", "files"}
_RUN = {"CAN_MANAGE_RUN", "CAN_MANAGE", "IS_OWNER"}
_HELP = (
    "Ask the workspace administrator to verify this permission in the installed kit."
)
_BOOTSTRAP = (
    "Ask the workspace administrator to install a verified HarnessOps release using ops/bootstrap.py. "
    "Use the Studio-only release for an API-only installation. See docs/prerequisites.md."
)


def register(commands):
    parser = commands.add_parser(
        "setup",
        help="Check first-use permissions and service identities without making changes",
    )
    parser.add_argument(
        "--study", type=study_id, help="Also check the saved study's requirements"
    )
    parser.set_defaults(handler=setup, render=render)


class Report:
    def __init__(self):
        self.rows = []
        self.reader_notice = ""

    def add(self, role, requirement, passed, fix=_HELP):
        status = (
            "verified"
            if passed is True
            else "missing"
            if passed is False
            else "unverified"
        )
        entry = {"role": role, "requirement": requirement, "status": status}
        if status != "verified":
            entry["next"] = fix
        self.rows.append(entry)

    def summary(self):
        states = {r["status"] for r in self.rows}
        return {
            "state": "needs_setup"
            if "missing" in states
            else "unverified"
            if "unverified" in states
            else "checked",
            "checks": self.rows,
            "scope": ("Read-only metadata and delegated access. Actual Sandbox, source access and spending checks "
                      "still run separately." + self.reader_notice),
        }


def _single(items):
    (value,) = items
    return value


def _try(fn):
    try:
        return fn()
    except Exception:
        # Access to another principal's permission metadata can itself be restricted.
        return None


def _principal(ws, report, name):
    def find():
        entry = _single(
            list(ws.service_principals.list(filter=f'displayName eq "{name}"'))
        )
        info = ws.service_principals.get(entry.id)
        if info.display_name != name or not info.application_id:
            return None
        return info

    principal = _try(find)
    report.add(
        name,
        "Active workspace identity",
        principal.active if principal else None,
        "Have an administrator verify the service principal and its workspace assignment in bootstrap.",
    )
    if not principal or not principal.active:
        return None
    if name != "cap-ci":
        values = {getattr(e, "value", None) for e in principal.entitlements or []}
        # Direct entitlements can prove access. A missing direct entry can be inherited.
        report.add(
            name,
            "Workspace and SQL entitlements",
            True if {"workspace-access", "databricks-sql-access"} <= values else None,
        )
    return principal.application_id


def _grant(ws, principal, kind, name, required, *, forbidden=False, member_of=None):
    if not principal:
        return None
    # Get only effective privilege names. Some SDK releases don't model READ_SECRET.
    # No secret material is requested or used here.
    data = ws.api_client.do(
        "GET",
        f"/api/2.1/unity-catalog/effective-permissions/{kind}/{name}",
        query={"principal": principal},
    )
    if (
        not isinstance(data, dict)
        or data.get("next_page_token")
        or data.get("error_code")
        or (data and not isinstance(data.get("privilege_assignments"), list))
    ):
        return None
    granted = set()
    unknown = False
    for entry in data.get("privilege_assignments", []):
        owner = entry.get("principal", "").lower()
        if not owner or owner not in (principal.lower(), member_of):
            unknown = True
            continue
        granted.update(p["privilege"] for p in entry["privileges"])
    needed = set(required.split())
    if forbidden:
        if granted & (needed | {"ALL_PRIVILEGES", "MANAGE"}):
            return False
        return None if unknown else True
    if "ALL_PRIVILEGES" in granted or needed <= granted:
        return True
    return None if unknown else False


def _uc_checks(ws, report, catalog, principals, services, approvers=None):
    checks = [
        ("user", "schema", "cap_evals", "USE_SCHEMA"),
        ("user", "table", "cap_evals.study_specs_v1", "SELECT MODIFY"),
        ("user", "table", "cap_evals.study_calibration_v1", "SELECT"),
        ("user", "volume", "cap_evals.upload_inbox", "READ_VOLUME WRITE_VOLUME"),
        ("user", "volume", "cap_evals.study_config", "READ_VOLUME WRITE_VOLUME"),
        ("user", "schema", "cap_assistant", "USE_SCHEMA"),
        ("user", "table", "cap_assistant.assistant_sessions_v1", "SELECT MODIFY"),
        ("user", "schema", "cap_gateway", "USE_SCHEMA"),
        ("user", "model_service", "cap_gateway.cap_assistant", "EXECUTE"),
        ("user", "schema", "cap_obs", "USE_SCHEMA"),
        ("user", "table", "cap_obs.change_approvals_v1", "SELECT MODIFY"),
        ("app", "schema", "cap_gateway", "USE_SCHEMA READ_METADATA"),
        ("cap-eval", "schema", "cap_evals", "USE_SCHEMA"),
        ("cap-eval", "volume", "cap_evals.evals_code", "READ_VOLUME"),
        ("cap-eval", "volume", "cap_evals.upload_inbox", "READ_VOLUME"),
        ("cap-eval", "volume", "cap_evals.study_config", "READ_VOLUME"),
        ("cap-eval", "volume", "cap_evals.harbor_runs", "READ_VOLUME WRITE_VOLUME"),
        ("cap-eval", "table", "cap_evals.study_specs_v1", "SELECT"),
        ("cap-eval", "schema", "cap_secrets", "USE_SCHEMA"),
        ("cap-eval", "secret", "cap_secrets.cap_trial_oauth", "READ_SECRET"),
        ("cap-trial", "schema", "cap_gateway", "USE_SCHEMA"),
    ]
    # These are independent grants. A successful trial append proves nothing
    # about the runner's ability to publish the corresponding gate or receipt.
    results = [
        ("table", "cap_evals." + name, "SELECT MODIFY")
        for name in (
            "harbor_trials",
            "harbor_gate_results",
            "harbor_gate_metric_results",
            "harbor_quality",
            "harbor_integrity",
            "study_calibration_v1",
        )
    ]
    checks.extend(("cap-eval", *entry) for entry in results)
    for role in ("user", "app", "cap-trial", "cap-eval"):
        checks.append((role, "catalog", "", "USE_CATALOG"))
    for name in sorted(services):
        checks.append(("cap-trial", "model_service", "cap_gateway." + name, "EXECUTE"))
    for role, kind, part, privilege in checks:
        name = catalog + "." + part if part else catalog
        # A principal-filtered result can include inherited group rows. Count
        # an approver grant only after proving direct membership for this user.
        value = _try(
            lambda: _grant(
                ws,
                principals[role],
                kind,
                name,
                privilege,
                member_of=approvers if role == "user" else None,
            )
        )
        report.add(
            role,
            f"{privilege} on {name}",
            value,
            "Have the catalog owner verify this kit grant and its parent permissions.",
        )
    for kind, part, denied in (
        *results,
        ("volume", "cap_evals.harbor_runs", "READ_VOLUME WRITE_VOLUME"),
        ("secret", "cap_secrets.cap_trial_oauth", "READ_SECRET"),
    ):
        isolated = _try(
            lambda: _grant(
                ws,
                principals["cap-trial"],
                kind,
                catalog + "." + part,
                denied,
                forbidden=True,
            )
        )
        report.add(
            "cap-trial",
            "No privileged grant on " + part,
            isolated,
            "Resolve unexpected trial access with the catalog owner before measuring.",
        )


def _runner_group(ws, app, target):
    name = "cap-benchmark-runners-" + target
    groups = list(ws.groups.list(filter=f'displayName eq "{name}"'))
    if not groups:
        return None
    group = ws.groups.get(_single(groups).id)
    if group.display_name == name and any(
        str(m.value) == str(app.service_principal_id) for m in group.members or []
    ):
        return name
    return None


def _check_job(ws, name, principal, group, app_id, trial_task, trial_id):
    job = ws.jobs.get(job_id=_single(list(ws.jobs.list(name=name))).job_id)
    if job.settings.name != name or not principal or not app_id:
        return None
    if job.run_as_user_name != principal:
        return False
    if trial_task:
        if not trial_id or trial_id == principal:
            return False if trial_id else None
        task = _single([t for t in job.settings.tasks if t.task_key == trial_task])
        flags = task.python_wheel_task.parameters or []
        if (
            flags.count("--trial-client-id") != 1
            or flags[flags.index("--trial-client-id") + 1] != trial_id
        ):
            return False
    acl = ws.jobs.get_permissions(job_id=str(job.job_id)).access_control_list
    for entry in acl or []:
        if entry.service_principal_name == app_id or (
            group and entry.group_name == group
        ):
            if any(
                p.permission_level.value in _RUN for p in entry.all_permissions or []
            ):
                return True
    return None if not acl or not group else False


def _direct_approval(ws, target, user_id, wid):
    # Human approval is based on the group pinned to the deployment Job.
    deployment = ws.jobs.get(
        job_id=_single(list(ws.jobs.list(name="cap-deploy-" + target))).job_id
    )
    task = _single([t for t in deployment.settings.tasks if t.python_wheel_task])
    flags = task.python_wheel_task.parameters or []
    group_id = flags[flags.index("--approvers-group") + 1]
    if not re.fullmatch("[0-9]{1,30}", group_id):
        return None
    group = ws.api_client.do("GET", "/api/2.0/account/scim/v2/Groups/" + group_id)
    if (
        group.get("displayName") != f"cap-approvers-{wid}-{target}"
        or "members" not in group
    ):
        return None
    return any(
        str(m.get("value")) == user_id and m.get("$ref", "").startswith("Users/")
        for m in group["members"]
    )


def _warehouse_access(ws, principal):
    warehouse = _single([w for w in ws.warehouses.list() if w.name == "cap-evals"])
    acl = ws.warehouses.get_permissions(warehouse.id).access_control_list
    if not acl or not principal:
        return None
    for entry in acl:
        if entry.service_principal_name == principal and any(
            p.permission_level.value in {"CAN_USE", "CAN_MANAGE", "IS_OWNER"}
            for p in entry.all_permissions or []
        ):
            return True
    return None if any(e.group_name for e in acl) else False


def _trial_resources(report, ws, plan, principal):
    """Use the selected study only. The operator's own access cannot prove Sandbox access."""
    services = set()
    for arm in plan.get("arms", []):
        if arm.get("reader_pair"):
            # The access Job checks those identities after approval.
            continue
        raw = arm.get("mcp_servers")
        if not raw:
            continue
        names = [name.strip() for name in raw.split(",") if name.strip()] if isinstance(raw, str) else []
        if not names or any(not re.fullmatch(r"[A-Za-z0-9_]{1,255}(?:\.[A-Za-z0-9_]{1,255}){2}", name)
                            for name in names):
            report.add("study", "MCP service selection", None, "Review the exact managed service names in the saved plan.")
            return
        services.update(names)
    if len(services) > 32:
        report.add("study", "MCP service selection", None, "Review the complete service inventory with the operator.")
        return
    seen = {}
    for name in sorted(services):
        for kind, resource, privilege in (
            ("catalog", name.split(".")[0], "USE_CATALOG"),
            ("schema", name.rsplit(".", 1)[0], "USE_SCHEMA"),
            ("mcp_service", name, "EXECUTE"),
        ):
            if (kind, resource) in seen:
                continue
            grant = _try(lambda: _grant(ws, principal, kind, resource, privilege))
            seen[kind, resource] = grant
            # Filtered ACLs can omit group grants. No direct entry alone
            # cannot establish that the Sandbox will be denied.
            report.add(
                "cap-trial", f"{privilege} on {resource}", True if grant is True else None,
                "Review direct and inherited MCP service access. Verify tool discovery as the trial identity before measurement.",
            )


def _delegated(report, client, study, catalog, ws=None, trial=None):
    report.add("user", "App access and matching SQL identity", True)
    info = _try(lambda: client.get("/api/cc/studies"))
    report.add(
        "user",
        "Study design and launch role",
        info.get("canEdit") if info else None,
        "Ask an administrator to verify membership in the kit approvers group. Read access may still work.",
    )
    actions = _try(lambda: client.get("/api/cc/actions/status"))
    report.add(
        "user",
        "Launch policy and audit access",
        (
            actions.get("allowEvalLaunch") is True
            and actions.get("auditTableReady") is True
            and not actions.get("problem")
        )
        if actions
        else None,
        "Review the installation's launch policy and access to the audit table. Read-only use remains available.",
    )
    report.add(
        "user",
        "Conversational Studio enabled",
        "studio" in client.features,
        "Ask the operator to check Studio availability in this release.",
    )
    # The two installed Job defaults are required. Astra is optional and
    # checked only for a study that explicitly selects that service.
    services = {"coding_default", "coding_codex"}
    if study:
        path = "/api/cc/studies/" + study_id(study)
        data = _try(lambda: client.get(path))
        saved = (data or {}).get("study", {})
        if saved.get("study_id") != study:
            report.add(
                "study", "Saved study access", None, "Check the study ID and owner."
            )
            return services
        plan = saved.get("arms_plan") or {}
        if ws:
            _trial_resources(report, ws, plan, trial)
        if plan.get("current_model"):
            services.clear()
        elif plan.get("job_key") in ("cap_harbor_regression", "cap_harbor_codex"):
            services = {
                "coding_codex"
                if plan["job_key"] == "cap_harbor_codex"
                else "coding_default"
            }
        for raw in [
            plan.get("current_model"),
            *(arm.get("model") for arm in plan.get("arms", [])),
        ]:
            if raw:
                match = re.fullmatch(
                    rf"(?:openai|anthropic)/{re.escape(catalog)}\.cap_gateway\.([a-z0-9_-]{{1,63}})",
                    raw,
                )
                if match:
                    services.add(match[1])
                else:
                    report.add(
                        "study",
                        "Selected model service",
                        None,
                        "Check the locked model against published services.",
                    )
        if paired_study(saved):
            access = _try(lambda: client.get(path + "/reader-access"))
            matches = (isinstance(access, dict) and access.get("studyId") == study
                       and type(access.get("revision")) is int and access["revision"] == saved.get("revision_num"))
            state = access.get("state") if matches else None
            checked = _try(lambda: current_reader_status(client, access, saved)) if matches else None
            if checked and metastore_blocked(checked):
                report.add("study", "Reader isolation under metastore ownership", False, metastore_message(saved))
                return services
            if checked and (checked.get("controlledQuery") or checked.get("defaultForProtectedQuestions") == CONTROLLED_QUERY_NOTICE):
                report.reader_notice = " " + CONTROLLED_QUERY_NOTICE
            elif checked and checked.get("restrictedSandbox"):
                report.reader_notice = " " + RESTRICTED_SANDBOX_NOTICE
            if state in {"preparing", "checking", "running"}:
                report.add("study", "Reader access already in use", None,
                           f"Follow the active comparison and cleanup with eval watch {study}.")
                return services
            if state in {"attention", "blocked", "released", "cleaning"}:
                report.add(
                    "study", "Reader access ready for another measurement", False,
                    f"Check eval access {study}. Resolve any remaining cleanup before using a fresh study for another measurement.",
                )
                return services
            if state == "approved" and access.get("preflight"):
                check = (checked or {}).get("preflight", {})
                if check.get("state") != "released" or check.get("issue") or check.get("side"):
                    report.add(
                        "study", "Reader verification and cleanup",
                        False if check.get("state") in {"attention", "blocked"} else None,
                        (reader_message(checked) + " " if checked else "") + f"Review eval status {study} before continuing.",
                    )
                    return services
            if checked and state in {"available", "approved"}:
                state = checked["state"]
            if ws and state in {"available", "missing", "approved"}:
                from .reader_group import _inspect as group_setup, warehouse_ready

                assignment = _try(lambda: group_setup(ws, client, saved, access))
                report.add(
                    "study", "Dedicated model group assigned to this workspace",
                    assignment.get("assigned") if assignment else None,
                    f"Have a workspace admin review eval access {study} --connect-group. "
                    "An account group or a model grant alone cannot establish workspace access.",
                )
                if assignment and assignment["assigned"]:
                    report.add(
                        "study", "Dedicated group can use the evaluation warehouse",
                        _try(lambda: warehouse_ready(ws, assignment["groupName"])),
                        "Review the kit's warehouse permissions before registration. Keep user grants separate.",
                    )
            report.add(
                "study",
                "Registered pair for this revision",
                state in {"available", "approved"} and checked is not None if access else None,
                PREPARE_RESTRICTED if state == "missing" and access.get("protectedGrading") is True else
                "Review eval access and confirm the two isolated readers, grading key and expiry with the data owner.",
            )
    return services


def _inspect(args, ws, report):
    actor = _human(ws)
    wid = str(ws.get_workspace_id())
    report.add("user", "Active human workspace profile", True)
    try:
        app = ws.apps.get(name=args.app)
    except NotFound:
        report.add(
            "workspace",
            "Installed Studio app",
            False,
            _BOOTSTRAP + " If already installed, check the app name and CAN_USE.",
        )
        return
    except PermissionDenied:
        report.add(
            "user",
            "CAN_USE on the Studio app",
            False,
            "Ask the operator to verify the Command Center group and CAN_USE.",
        )
        return
    scopes = set(app.effective_user_api_scopes or app.user_api_scopes or [])
    if "files.files" in scopes:
        scopes.add("files")
    report.add(
        "app",
        "SQL, Files, Workspace and Gateway scopes",
        _SCOPES <= scopes if scopes else None,
        "Review the app's user authorization scopes and consent in the workspace.",
    )
    try:
        client = Client(profile=args.profile, app=args.app)
    except HttpError as exc:
        message = (
            "Upgrade to a CLI-compatible HarnessOps release."
            if exc.status == 404
            else (
                "Verify CAN_USE on the app and cap-evals warehouse, then check OAuth consent and scopes."
            )
        )
        report.add(
            "user",
            "App API and delegated access",
            False if exc.status in (401, 403, 404) else None,
            message,
        )
        return
    ctx = client.get("/api/cc/context")
    catalog, target = ctx.get("catalog", ""), ctx.get("target", "")
    if (
        client.user != actor
        or client.workspace_id != wid
        or client.workspace_url != ws.config.host
        or ctx.get("user", "").lower() != actor
        or ctx.get("workspaceId") != wid
        or not re.fullmatch("[a-zA-Z0-9_]{1,255}", catalog)
        or not re.fullmatch("[a-z][a-z0-9-]{0,39}", target)
    ):
        raise CliError(
            "The app and profile no longer match. Check the workspace before continuing."
        )
    group = _try(lambda: _runner_group(ws, app, target))
    principals = {
        key: _principal(ws, report, key) for key in ("cap-eval", "cap-trial", "cap-ci")
    }
    principals["user"] = actor
    principals["app"] = app.service_principal_client_id
    services = _delegated(report, client, args.study, catalog, ws, principals["cap-trial"])
    runner = principals["cap-eval"]
    report.add(
        "cap-eval",
        "App points to the installed evaluation runner",
        runner == ctx.get("evalAppId") if runner else None,
    )
    ids = [
        principals["cap-trial"],
        runner,
        app.service_principal_client_id,
        principals["cap-ci"],
    ]
    report.add(
        "workspace",
        "Distinct deployment, app, evaluation and trial identities",
        len(set(ids)) == len(ids) if all(ids) else None,
    )
    direct = _try(
        lambda: _direct_approval(ws, target, str(ws.current_user.me().id), wid)
    )
    report.add(
        "user",
        "Direct human membership for benchmark installation",
        direct,
        "Ask the approver group owner to check direct membership on this installation's pinned group.",
    )
    for name, task in [*_JOBS.items(), ("cap-deploy-" + target, None)]:
        identity = principals["cap-ci"] if name.startswith("cap-deploy-") else runner
        matched = _try(
            lambda: _check_job(
                ws,
                name,
                identity,
                group,
                app.service_principal_client_id,
                task,
                principals["cap-trial"],
            )
        )
        report.add(
            "app",
            f"{name} runner and CAN_MANAGE_RUN",
            matched,
            "Verify the Job's run-as identity, trial binding and the app's runner permissions with the operator.",
        )
    for role in ("cap-eval", "cap-trial"):
        report.add(
            role,
            "CAN_USE on the kit SQL warehouse",
            _try(lambda: _warehouse_access(ws, principals[role])),
            f"Have the warehouse owner verify direct and inherited CAN_USE on cap-evals for {role}.",
        )
    _uc_checks(
        ws,
        report,
        catalog,
        principals,
        services,
        f"cap-approvers-{wid}-{target}" if direct is True else None,
    )


def setup(args, _client=None):
    report = Report()
    if (
        not args.profile.strip()
        or args.profile.strip() != args.profile
        or not args.profile.isprintable()
        or not _APP.fullmatch(args.app)
    ):
        raise CliError("Specify a named human OAuth profile and an app name.", code=2)
    try:
        with _sdk_call(), closing(_WorkspaceAdapter()) as adapter:
            _inspect(args, _workspace(args.profile, adapter), report)
    except CliError as e:
        report.add("user", "Workspace and app sign-in", None, str(e))
    return report.summary()


def render(result):
    lines = ["HarnessOps setup · " + result["state"].replace("_", " ")]
    for row in result["checks"]:
        lines.append(
            f"  {row['status']} · {row['role']} · {safe_text(row['requirement'])}"
        )
        if row.get("next"):
            lines.append("    " + safe_text(row["next"]))
    lines.append(result["scope"])
    if result["state"] == "checked":
        lines.append("Start with studio, or use eval list for an existing study.")
    return "\n".join(lines)
