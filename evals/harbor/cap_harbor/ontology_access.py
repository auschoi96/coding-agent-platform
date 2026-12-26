"""Job-only, model-free Ontology preflight. No trial output becomes evidence or a receipt."""

import os
import re
import shlex
import time
import uuid
from pathlib import Path
from typing import Callable, NoReturn

from databricks.sdk import WorkspaceClient
from databricks.sdk.core import Config
from databricks.sdk.service import jobs, sandbox as sb
from google.protobuf.duration_pb2 import Duration

from cap_harbor import arms, native_probe
from cap_harbor.databricks_sandbox import SANDBOX_TOKEN_COMMAND
from cap_harbor.sandbox_lifecycle import TrialSandbox

ACCESS_ERROR = "Could not verify Ontology access as the trial identity"
CATALOG_CHECK = "reader-catalogs-v1"
MAINTENANCE_CHECKS = ("cleanup-v1", "readers-v1", CATALOG_CHECK)
_FAILURES = {
    "tools_unavailable\n": "tools_unavailable",
    "domain_not_visible\n": "domain_not_visible",
    "ambiguous_domain\n": "ambiguous_domain",
}


def validate_scope(scope: str) -> None:
    # Never normalize, echo or forward arbitrary text supplied by the caller.
    if scope != "tools" and not re.fullmatch(r"[0-9a-f]{64}", scope):
        raise ValueError("Invalid --ontology-access scope")


def _log(scope: str, status: str) -> None:
    print(f"CAP_ONTOLOGY_ACCESS_V1 {scope} {status}", flush=True)


def failed_setup(scope: str) -> NoReturn:
    """Job or identity setup failed before a Sandbox could be created."""
    validate_scope(scope)
    _log(scope, "started")
    _log(scope, "unavailable")
    raise RuntimeError(ACCESS_ERROR) from None


def _host(client: WorkspaceClient) -> str:
    match = re.fullmatch(r"https://([A-Za-z0-9.-]+)/?", client.config.host)
    if not match:
        raise ValueError
    return match[1]


def job_workspace(run_id: str, job_name: str, *, parameters: dict[str, str],
                  trial_secret: str, trial_client_id: str) -> WorkspaceClient:
    """Bind the runtime identity and Job inputs before allowing a scoped secret read.

    Unlike retrospective report provenance, this requires a running parent Job, the
    caller's own runtime credentials, and the deployed wheel's fixed trial arguments.
    """
    scope = parameters["ontology_access"]
    mode = parameters.get("sandbox_check")
    maintenance = mode in MAINTENANCE_CHECKS and not scope and job_name == "cap-known-answer"
    if not maintenance:
        validate_scope(scope)
    try:
        if not os.environ.get("DATABRICKS_RUNTIME_VERSION") or not re.fullmatch(r"[1-9][0-9]{0,18}", run_id):
            raise ValueError
        # No laptop profile, token or auth fallback.
        if maintenance:
            w = WorkspaceClient(config=Config(auth_type="runtime", http_timeout_seconds=10 if mode == "cleanup-v1" else 55,
                                              retry_timeout_seconds=1))
        else:
            w = WorkspaceClient(auth_type="runtime")
        if w.config.auth_type != "runtime":
            raise ValueError
        _host(w)
        run = w.jobs.get_run(run_id=int(run_id))
        state = run.status.state if run.status else None
        legacy = run.state.life_cycle_state if run.state else None
        if (run.run_id != int(run_id) or run.job_run_id not in (None, run.run_id)
                or run.run_type != jobs.RunType.JOB_RUN or type(run.job_id) is not int or run.job_id <= 0
                or not (state or legacy) or state not in (None, jobs.RunLifecycleStateV2State.RUNNING)
                or legacy not in (None, jobs.RunLifeCycleState.RUNNING)):
            raise ValueError
        params = {p.name: p.value if p.value is not None else p.default for p in run.job_parameters}
        if len(params) != len(run.job_parameters) or any(params.get(k) != v for k, v in parameters.items()):
            raise ValueError
        # Older known-answer Jobs omit this parameter. Only its empty default
        # is equivalent to omission for maintenance and standalone probes.
        if job_name == "cap-known-answer" and "study_pilot" not in parameters:
            if params.pop("study_pilot", "") != "":
                raise ValueError
        if maintenance and params != parameters:
            raise ValueError
        job = w.jobs.get(job_id=run.job_id)
        settings = job.settings
        principal = w.current_user.me().user_name
        # The SDK documents settings.run_as as write-only. Jobs GET also exposes
        # run_as_user_name (an email for a user, application UUID for an SP).
        if (job.job_id != run.job_id or settings.name != job_name or not principal or principal == trial_client_id
                or job.run_as_user_name not in (None, principal)):
            raise ValueError
        if identity := settings.run_as:
            if identity.user_name or identity.group_name or identity.service_principal_name != principal:
                raise ValueError
        elif job.run_as_user_name != principal or str(uuid.UUID(principal)) != principal:
            raise ValueError
        key, script = {
            "cap-known-answer": ("known_answer_check", "evals/harbor/cap_harbor/known_answer.py"),
            "cap-harbor-regression": ("harbor", "evals/harbor/harbor_job.py"),
            "cap-harbor-codex": ("harbor", "evals/harbor/harbor_job.py"),
        }[job_name]
        wheel, = (task.python_wheel_task for task in settings.tasks if task.task_key == key)
        argv = wheel.parameters
        if (wheel.package_name != "cap_kit_evals" or wheel.entry_point != "run" or argv[0] != script
                or "--ontology-access={{job.parameters.ontology_access}}" not in argv):
            raise ValueError
        for flag, value in (("--trial-secret", trial_secret), ("--trial-client-id", trial_client_id)):
            if not value or argv.count(flag) != 1 or argv[argv.index(flag) + 1] != value:
                raise ValueError
        return w
    except Exception:
        if maintenance:
            raise RuntimeError("Unverified Sandbox maintenance Job") from None
        failed_setup(scope)


class UnconfirmedSandboxCleanup(RuntimeError):
    """No caller should mistake an unresolved resource for a missing tool."""


def _probe(trial: WorkspaceClient, scope: str, *, confirm_removed: Callable[[TrialSandbox], None] | None = None,
           before_exec: Callable[[], None] | None = None) -> str:
    if not os.environ.get("DATABRICKS_RUNTIME_VERSION") or trial.config.auth_type != "oauth-m2m":
        return "unavailable"
    command = shlex.join([
        "/usr/bin/python3", "-I", "-S", "-c", Path(native_probe.__file__).read_text(encoding="utf-8"),
        "access", _host(trial), f"/ai-gateway/mcp-services/{arms.ONTOLOGY_SERVER}", arms.ONTOLOGY_TOOLS, scope,
    ])
    # Fence a transparent SDK transport retry. Only one process in this fresh Sandbox
    # can open the pipe, even if the first exec-sync response is lost.
    script = ("set -o pipefail\ncd / || exit 1\nmkdir /tmp/cap-ontology-access || exit 1\n"
              f"{SANDBOX_TOKEN_COMMAND} | {command}")
    api = trial.sandbox
    lease = TrialSandbox(api, ontology=True)
    spec = sb.SandboxSpec(compute=sb.ComputeSpec(inactivity_timeout=Duration(seconds=600)))
    try:
        name = lease.create(spec)
        deadline = time.monotonic() + 180
        while True:
            current = lease.get()
            if not lease.matches(current) or time.monotonic() >= deadline:
                return "unavailable"
            state = current.status.state
            if state == sb.SandboxState.SANDBOX_STATE_RUNNING:
                break
            if state != sb.SandboxState.SANDBOX_STATE_PENDING:
                return "unavailable"
            time.sleep(3)
        if current.spec and current.spec.environment and current.spec.environment.image_uri:
            return "unavailable"
        if before_exec is not None:
            before_exec()
        result = api.execute_command_sync(name, "/bin/bash", args=["-c", script], execution_timeout=Duration(seconds=40))
        if (result.status != sb.ExecuteCommandStatus.EXECUTE_COMMAND_STATUS_COMPLETED
                or result.truncated or result.stderr not in (None, "") or type(result.exit_code) is not int):
            return "unavailable"
        if result.exit_code == 0 and result.stdout == "verified\n":
            return "verified"
        if result.exit_code == 1:
            return _FAILURES.get(result.stdout, "unavailable")
        return "unavailable"
    finally:
        # A failed deletion invalidates even a successful probe.
        try:
            released = lease.release() == "released"
        except Exception:
            released = False
        if not released:
            raise UnconfirmedSandboxCleanup("Unconfirmed Ontology Sandbox deletion") from None
        if confirm_removed is not None:
            confirm_removed(lease)


def require_access(scope: str, trial: WorkspaceClient) -> None:
    """Use the verified cap-trial client once. Only allowlisted markers leave the driver."""
    validate_scope(scope)
    _log(scope, "started")
    try:
        status = _probe(trial, scope)
    except Exception:
        status = "unavailable"
    _log(scope, status)
    if status != "verified":
        raise RuntimeError(ACCESS_ERROR)
