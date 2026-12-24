"""Run-bound maintenance checks for disposable synthetic resources."""

from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import time
from pathlib import Path

from databricks.sdk.errors import NotFound
from databricks.sdk.service import jobs, sandbox as sb
from google.protobuf.duration_pb2 import Duration

from cap_harbor import ontology_access, ontology_lookup
from cap_harbor.sandbox_lifecycle import IDLE_MINUTES, TrialSandbox


def _require(condition):
    if not condition:
        raise ValueError("Unverified maintenance check")


def _workspace(a):
    _require(a.sandbox_check in ontology_access.MAINTENANCE_CHECKS and a.dry_run == "false"
             and a.suite == a.suite_digest == a.check_id == a.ontology_access == a.diagnose_lookup == ""
             and re.fullmatch(r"/Volumes/[a-zA-Z_0-9]+/cap_evals/harbor_runs", a.volume)
             and Path(a.code_dir).resolve() == Path(__file__).resolve().parents[1])
    return ontology_access.job_workspace(
        a.job_run_id, "cap-known-answer",
        parameters={"sandbox_check": a.sandbox_check, "dry_run": "false", "suite": "", "suite_digest": "",
                    "ontology_access": "", "check_id": "", "diagnose_lookup": ""},
        trial_secret=a.trial_secret, trial_client_id=a.trial_client_id,
    )


def _running(w, a):
    run = w.jobs.get_run(run_id=int(a.job_run_id), include_history=True)
    task, = run.tasks
    _require(str(run.run_id) == a.job_run_id and run.trigger == jobs.TriggerType.ONE_TIME
             and run.run_type == jobs.RunType.JOB_RUN and run.job_run_id in (None, run.run_id)
             and run.attempt_number in (None, 0) and task.attempt_number == 0 and task.run_id
             and task.task_key == "known_answer_check"
             and all(item.type == jobs.RepairHistoryItemType.ORIGINAL for item in run.repair_history or []))
    for item in (run, task):
        _require(item.status and item.status.state == jobs.RunLifecycleStateV2State.RUNNING
                 and (not item.state or item.state.life_cycle_state in (None, jobs.RunLifeCycleState.RUNNING)))
    return run.job_id, task.run_id


def _read_permit(w, a):
    # Bind the permit to the actual initial attempt, not a reusable Job parameter.
    job_id, task_id = _running(w, a)
    job = w.jobs.get(job_id=job_id)
    configured, = job.settings.tasks
    argv = configured.python_wheel_task.parameters
    _require(job.job_id == job_id and job.settings.name == "cap-known-answer"
             and configured.task_key == "known_answer_check" and configured.max_retries in (None, 0)
             and configured.disable_auto_optimization is True
             and argv.count("--volume") == 1 and argv[argv.index("--volume") + 1] == a.volume
             and argv.count("--sandbox-check={{job.parameters.sandbox_check}}") == 1
             and argv.count("--job-run-id={{job.run_id}}") == 1)

    # An approver stages the short-lived permit immediately after Jobs assigns a run ID.
    # cap-eval has read-only access. No path comes from the supplied permit.
    path = Path(a.volume).parent / "study_config" / f"sandbox-cleanup-{a.job_run_id}.json"
    for attempt in range(6):
        try:
            with w.files.download(str(path)).contents as stream:
                raw = stream.read(1025)
            break
        except NotFound:
            if attempt == 5:
                raise
            time.sleep(2)
    _require(len(raw) <= 1024)
    permit = ontology_lookup._parse(raw)
    start, end = permit["issued_at"], permit["expires_at"]
    fixture = {}
    if a.sandbox_check == ontology_access.CATALOG_CHECK:
        fixture = {"fixture": permit["fixture"], "table_ids": permit["table_ids"]}
    _require(permit == {
        "purpose": a.sandbox_check, "workspace_id": str(w.get_workspace_id()), "job_id": str(job_id),
        "run_id": a.job_run_id, "issued_at": start, "expires_at": end, **fixture,
    } and type(start) is int and type(end) is int and start <= time.time() < end <= start + 900)
    return permit, (job_id, task_id)


def _permit(w, a):
    _require(a.sandbox_check in ("cleanup-v1", "readers-v1"))
    permit, attempt = _read_permit(w, a)
    return permit["expires_at"], attempt


def _recheck(w, a, expires_at, attempt):
    _require(time.time() < expires_at and _running(w, a) == attempt and time.time() < expires_at)


def _counts(api) -> dict[str, int]:
    counts = {key: 0 for key in ("running", "pending", "stopping", "stopped", "other")}
    for index, item in enumerate(api.list_sandboxes(page_size=1000)):
        _require(index < 5000)
        state = item.status.state if item.status else None
        key = state.value.removeprefix("SANDBOX_STATE_").lower() if isinstance(state, sb.SandboxState) else "other"
        counts[key if key in counts else "other"] += 1
    return counts


def _exercise(api, expires_at: int) -> None:
    lease = TrialSandbox(api)
    idle = Duration(seconds=IDLE_MINUTES * 60)
    _require(time.time() < expires_at)
    try:
        lease.create(sb.SandboxSpec(compute=sb.ComputeSpec(inactivity_timeout=idle)))
        deadline = time.monotonic() + 180
        for _ in range(60):
            current = lease.get()
            _require(lease.matches(current) and time.monotonic() < deadline)
            if current.status.state == sb.SandboxState.SANDBOX_STATE_RUNNING:
                _require(current.spec.compute.inactivity_timeout == idle)
                break
            _require(current.status.state == sb.SandboxState.SANDBOX_STATE_PENDING)
            time.sleep(3)
        else:
            raise TimeoutError
    finally:
        _require(lease.release() == "released")
    _confirm_removed(lease)


def _confirm_removed(lease: TrialSandbox) -> None:
    _require(lease.delete_accepted)
    # List omits deleting resources. Only Get returning NOT_FOUND proves removal.
    deadline = time.monotonic() + 120
    for _ in range(60):
        try:
            _require(time.monotonic() < deadline)
            _require(lease.matches(lease.get()))
        except NotFound:
            return
        time.sleep(2)
    raise TimeoutError


@contextlib.contextmanager
def _quiet():
    os.environ.update(HARBOR_TELEMETRY="0", LITELLM_LOCAL_MODEL_COST_MAP="True", DATABRICKS_CLI_DISABLE_TELEMETRY="1")
    # The standalone wheel task owns this process. SDK handlers may have
    # captured stderr before redirection and can print secrets in debug mode.
    previous = logging.root.manager.disable
    try:
        logging.disable(max(previous, logging.CRITICAL))
        with open(os.devnull, "w") as sink, contextlib.redirect_stderr(sink), contextlib.redirect_stdout(sink):
            yield
    finally:
        logging.disable(previous)


def check(a) -> None:
    """Return fixed aggregate counts only. Never expose raw SDK errors, names or command output."""
    if a.sandbox_check == ontology_access.CATALOG_CHECK:
        from cap_harbor import reader_catalogs

        return reader_catalogs.check(a)
    if a.sandbox_check == "readers-v1":
        from cap_harbor import reader_smoke

        return reader_smoke.check(a)
    stage = "job_binding"
    try:
        with _quiet():
            w = _workspace(a)
            stage = "permit"
            expires_at, attempt = _permit(w, a)
            _recheck(w, a, expires_at, attempt)
            stage = "trial_identity"
            from harbor_job import verified_trial_client

            trial = verified_trial_client(w, a)[0]
            stage = "inventory"
            before = _counts(trial.sandbox)
            stage = "teardown"
            _require(_running(w, a) == attempt)
            _exercise(trial.sandbox, expires_at)
            stage = "recount"
            after = _counts(trial.sandbox)
    except Exception:
        raise RuntimeError(f"SANDBOX_CHECK_UNAVAILABLE: {stage}") from None
    summary = {"before": before, "after": after, "removed": 1, "idle_minutes": IDLE_MINUTES}
    print("CAP_SANDBOX_CHECK_V1 " + json.dumps(summary, sort_keys=True), flush=True)
