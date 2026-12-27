"""Model-free checks of explicit dependencies in a sealed Studio pilot.

The caller supplies the verified Job binding, never a URL, shell command or
credential from the study. Data readers and pinned tool subsets already have
their own checks. Do not provision a second Sandbox for those checks.
"""
from __future__ import annotations

import re
import shlex
from dataclasses import dataclass
from pathlib import Path

from databricks.sdk.errors import NotFound
from databricks.sdk.service import jobs

from cap_harbor import arms, native_probe, ontology_access, pilot_receipt, reader_policy as policy, sandbox_check
from cap_harbor.databricks_sandbox import SANDBOX_TOKEN_COMMAND, _ROOT_RUNNER, image_environment, sdk_check_command
from cap_harbor.sandbox_lifecycle import TrialSandbox


@dataclass(frozen=True)
class Dependencies:
    services: tuple[str, ...] = ()
    image: str = ""
    package: str = ""


def requirements(plan, schema):
    """Use the union of explicit services. Never broaden a restricted tool selection."""
    services = {}
    for arm in plan["arms"]:
        if "reader_pair" in arm or "mcp_tools" in arm:
            if (len(plan["arms"]) != 1 or plan.get("shipped_components") != "none"
                    or arm.get("mcp_servers") != arms.ONTOLOGY_SERVER or arm.get("mcp_tools") != arms.ONTOLOGY_TOOLS
                    or "runtime_image" in arm or "sdk_package" in arm):
                raise ValueError("Invalid restricted tool selection")
            return Dependencies()
        if "runtime_image" in arm or "sdk_package" in arm:
            image, package = arm.get("runtime_image"), arm.get("sdk_package")
            arms.validate_package(package)
            if (len(plan["arms"]) != 1 or plan.get("shipped_components") != "none" or arms.image_schema(image) != schema
                    or "mcp_servers" in arm or arm.get("agent") == "command"):
                raise ValueError("Invalid runtime selection")
            return Dependencies(image=image, package=package)
        if "mcp_servers" in arm:
            raw = arm["mcp_servers"]
            if not isinstance(raw, str) or arm.get("agent") == "command":
                raise ValueError("Invalid service selection")
            names = [part.strip() for part in raw.split(",") if part.strip()]
            if not names or len(set(name.lower() for name in names)) != len(names):
                raise ValueError("Missing or repeated service name")
            for name in names:
                if not re.fullmatch(r"[A-Za-z0-9_]{1,255}(?:\.[A-Za-z0-9_]{1,255}){2}", name):
                    raise ValueError("Invalid service name")
                services[name] = None
    if len(services) > 32:
        raise ValueError("Too many services for a bounded check")
    return Dependencies(tuple(services))


class _BindingChanged(Exception):
    pass


class CheckJournal:
    """Only cap-eval can write here. Reconcile interrupted checks without listing trial Sandboxes."""

    def __init__(self, pilot, trial):
        self.w, self.trial = pilot.workspace, trial
        self.job, self.run, _ = pilot.run
        suite = pilot.binding["study_suite_digest"]
        policy.require(policy.PIN.fullmatch(suite) and policy.KIT_CATALOG.fullmatch(pilot.catalog))
        self.root = f"/Volumes/{pilot.catalog}/cap_evals/harbor_runs/_known_answer/_environment/{suite}"
        self.path = f"{self.root}/{self.run}.json"
        self.binding = {"job": self.job, "trial": trial.config.client_id, "workspace": str(self.w.get_workspace_id())}

    def _entry(self, lease):
        return {**self.binding, "id": lease.name.removeprefix("sandboxes/"), "label": lease.label}

    def reserve(self):
        lease = TrialSandbox.for_check(self.trial.sandbox, str(self.run))
        policy.write(self.w, self.path, self._entry(lease))
        return lease

    def acknowledge(self, lease, path=None):
        target = path or self.path
        entry = self._entry(lease)
        policy.require(lease.delete_accepted and policy.read(self.w, target, limit=1024) == policy.encode(entry))
        policy.write(self.w, target, dict(entry, deletion_accepted=True), replace=True)

    def clear(self, lease, *, rejected):
        entry = self._entry(lease)
        if not rejected:
            entry["deletion_accepted"] = True
        policy.require(policy.read(self.w, self.path, limit=1024) == policy.encode(entry))
        self.w.files.delete(self.path)

    def reconcile(self):
        # The deployed Job is serialized. Verify the previous run, workspace,
        # exact generated name and independent label before a bounded cleanup.
        self.w.files.create_directory(self.root)
        for index, entry in enumerate(self.w.files.list_directory_contents(self.root)):
            if index >= 4:
                raise ValueError
            key = re.fullmatch(r"([1-9][0-9]{0,18})\.json", entry.name)
            policy.require(key and not entry.is_directory and entry.path == f"{self.root}/{entry.name}")
            old = key[1]
            previous = self.w.jobs.get_run(run_id=int(old))
            policy.require(previous.run_id == int(old) != self.run and previous.job_id == self.job
                           and previous.run_type == jobs.RunType.JOB_RUN and previous.state
                           and previous.state.life_cycle_state in (jobs.RunLifeCycleState.TERMINATED,
                                                                  jobs.RunLifeCycleState.INTERNAL_ERROR)
                           and previous.end_time and len(previous.tasks) == 1
                           and previous.tasks[0].task_key == "known_answer_check")
            data = policy.read(self.w, entry.path, limit=1024)
            lease = TrialSandbox.for_check(self.trial.sandbox, old, saved=policy.decode(data))
            record = self._entry(lease)
            accepted = dict(record, deletion_accepted=True)
            if data == policy.encode(accepted):
                # A successful delete was already recorded. Do not replay it.
                lease.delete_accepted = True
            else:
                policy.require(data == policy.encode(record))
                try:
                    policy.require(lease.matches(lease.get()))
                except NotFound:
                    # No observation or acknowledged deletion. Keep the
                    # marker for an operator to reconcile against the audit.
                    raise ValueError from None
                policy.require(lease.release() == "released")
                self.acknowledge(lease, entry.path)
            sandbox_check._confirm_removed(lease)
            policy.require(policy.read(self.w, entry.path, limit=1024) == policy.encode(accepted))
            self.w.files.delete(entry.path)


def _check(trial, deps, before_exec, journal):
    source = Path(native_probe.__file__).read_text(encoding="utf-8")
    if deps.services:
        command = shlex.join(["/usr/bin/python3", "-I", "-S", "-c", source, "services",
                              ontology_access._host(trial), *deps.services])
        script = ("set -o pipefail\ncd / || exit 1\nmkdir /tmp/cap-service-check || exit 1\n"
                  f"{SANDBOX_TOKEN_COMMAND} | {command}")
        status = ontology_access._run_check(trial, script, before_exec=before_exec, journal=journal,
                                            confirm_removed=sandbox_check._confirm_removed)
        if status != "verified":
            return "mcp"
    if deps.image:
        # Use the same distribution metadata check as the measured provider.
        # The default environment must lack the candidate SDK.
        for image, mode in ((None, "absent"), (deps.image, "present")):
            body = image_environment(bool(image)) + "cd / || exit 1\n" + sdk_check_command(deps.package, mode)
            script = _ROOT_RUNNER + " -c " + shlex.quote(body)
            try:
                status = ontology_access._run_check(trial, script, image=image, sdk=True, before_exec=before_exec, journal=journal,
                                                    confirm_removed=sandbox_check._confirm_removed)
            except (ontology_access.UnconfirmedSandboxCleanup, _BindingChanged):
                raise
            except Exception:
                status = "unavailable"
            if status != "verified":
                return "image_package" if image else "control_package"
    return "verified"


def check(pilot, args):
    """Before grading, verify the installed Job and the same seal, then discard all probe output."""
    from harbor_job import verified_trial_client

    def recheck():
        try:
            if pilot_receipt._live(pilot.workspace, args, pilot.catalog, pilot.argv) != pilot.run:
                raise ValueError
            _, _, current = pilot_receipt._study(pilot.spark, args, pilot.catalog, pilot.binding, pilot.checksums)
            if current != pilot.plan:
                raise ValueError
        except Exception:
            raise _BindingChanged from None

    stage = "binding"
    try:
        with sandbox_check._quiet():
            recheck()
            deps = requirements(pilot.plan, args.image_schema)
            stage = "identity"
            trial, _ = verified_trial_client(pilot.workspace, args, environment_check=True)
            stage = "cleanup"
            journal = CheckJournal(pilot, trial)
            journal.reconcile()
            stage = "image_package" if deps.image else "mcp"
            stage = _check(trial, deps, recheck, journal)
    except ontology_access.UnconfirmedSandboxCleanup:
        stage = "cleanup"
    except _BindingChanged:
        stage = "binding"
    except Exception:
        pass
    print(f"CAP_STUDY_ENVIRONMENT_V1 {pilot.run[1]} {stage}", flush=True)
    if stage != "verified":
        raise RuntimeError(f"Studio environment check stopped ({stage}). No model request was made.") from None
