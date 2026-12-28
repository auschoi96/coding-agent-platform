"""Closed, serial, operator-owned lifecycle Job for explicitly enrolled studies.

A file-arrival event is only a wake-up. Only a live
approved parent Job can acquire access. The app has no run permission here.
The existing daily retention Job can request recovery, never create access.
"""
from __future__ import annotations

import argparse
import contextlib
import logging
import os
import re
import sys
import time
from dataclasses import asdict, replace
from pathlib import Path

from databricks.sdk import WorkspaceClient
from databricks.sdk.core import Config
from databricks.sdk.errors import NotFound
from databricks.sdk.service import jobs

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from cap_harbor import grader_access, reader_policy as policy
from cap_harbor.reader_grants import WorkspaceAccess, model_group
from cap_harbor.reader_policy import ReaderError, Request, require

_EVENTS = re.compile(r"(open|running|close|sweep|" + "|".join(policy.ISSUES) + r")-([1-9][0-9]{0,18})\.json")
_PENDING = re.compile(r"([1-9][0-9]{0,18})\.json")


def _files(w, directory, pattern):
    try:
        for item in w.files.list_directory_contents(directory):
            if not item.is_directory and item.path == f"{directory}/{item.name}" and (match := pattern.fullmatch(item.name)):
                yield match.groups()
    except NotFound:
        return


def _verify_controller(w, args):
    run = policy.live_run(w, args.run)
    job = w.jobs.get(job_id=run.job_id)
    require(job.job_id == run.job_id and job.settings.name == "cap-studio-reader-access"
            and job.settings.max_concurrent_runs == 1 and not run.job_parameters
            and run.trigger == jobs.TriggerType.FILE_ARRIVAL
            and job.run_as_user_name == args.ci_id == w.current_user.me().user_name
            and all(policy.is_uuid(s) for s in (args.ci_id, args.eval_id, args.trial_id))
            and len({args.ci_id, args.eval_id, args.trial_id}) == 3)
    require(policy.ID.fullmatch(args.codex) and policy.ID.fullmatch(args.claude) and args.codex != args.claude
            and policy.ENV.fullmatch(args.env) and policy.KIT_CATALOG.fullmatch(args.catalog)
            and re.fullmatch(r"[0-9a-f]{16}", args.warehouse))
    wheel, = (t.python_wheel_task for t in job.settings.tasks if t.task_key == "manage")
    require(wheel.package_name == "cap_kit_evals" and wheel.entry_point == "run"
            and wheel.parameters[0] == "evals/harbor/cap_harbor/reader_controller.py")
    for key, expected in vars(args).items():
        flag = "--" + key.replace("_", "-")
        require(wheel.parameters.count(flag) == 1 and
                wheel.parameters[wheel.parameters.index(flag) + 1] == ("{{job.run_id}}" if key == "run" else expected))


def _verify_authors(w, req, owner, versions, history):
    """Trust the append authors and their ordering, never a writable user column."""
    require(all(type(n) is int and n >= 0 for n in versions) and versions[0] < versions[1] < versions[2])
    require(len(history) == 3 and {c.version for c in history} == set(versions))
    require(all(c.operation == "WRITE" and c.operationParameters.get("mode") == "Append"
                and c.userName == owner for c in history))
    user_id, = {str(c.userId) for c in history}
    require(policy.ID.fullmatch(user_id))
    user = w.api_client.do("GET", "/api/2.0/preview/scim/v2/Users/" + user_id)
    require(user.get("userName") == owner and user.get("active") is True)
    group = f"cap-approvers-{w.get_workspace_id()}-{req.env}"
    endpoint = "/api/2.0/account/scim/v2/Groups"
    response = w.api_client.do("GET", endpoint, query={"filter": f'displayName eq "{group}"', "attributes": "id,displayName"})
    entry, = response["Resources"]
    require(entry["displayName"] == group and policy.ID.fullmatch(entry["id"]))
    info = w.api_client.do("GET", endpoint + "/" + entry["id"])
    require(info["displayName"] == group and any(
        str(m.get("value")) == user_id and (m.get("$ref") or "").startswith("Users/") for m in info["members"]
    ))


def _confirm_dispatch(w, spark, req, job_id, job_key, owner, params, *, protected=False, synthetic=False, restricted=False,
                      controlled=False):
    from pyspark.sql import functions as F

    table = req.catalog + ".cap_obs.app_actions_v1"
    audit = spark.table(table).select("action_name", "action_id", "target_resource", "status", "params_summary",
                                      "params_sha256", "clicked_by", "result_run_id",
                                      F.col("_metadata.row_commit_version").alias("commit"))
    consent = req.consent(owner, protected=protected, synthetic=synthetic, restricted=restricted, controlled=controlled)
    digest = policy.sha(policy.encode(consent))
    action = "launch_known_answer" if req.preflight else "launch_eval_run"
    approval, = (audit.where((F.col("action_id") == digest) & (F.col("params_sha256") == digest)
                             & (F.col("action_name") == "approve_reader_access")
                             & (F.col("status") == "approved") & (F.col("target_resource") == "studio-readers"))
                 .limit(2).collect())
    launch, = (audit.where((F.col("result_run_id") == req.run) & (F.col("action_name") == action)
                           & (F.col("status") == "succeeded") & (F.col("target_resource") == f"{job_key}:{job_id}"))
               .limit(2).collect())
    start, = (audit.where((F.col("action_id") == launch.action_id) & (F.col("action_name") == action)
                          & (F.col("status") == "started") & (F.col("target_resource") == launch.target_resource))
              .limit(2).collect())
    require(approval.clicked_by == start.clicked_by == launch.clicked_by == owner and
            start.params_summary == launch.params_summary and start.params_sha256 == launch.params_sha256)
    versions = [approval.commit, start.commit, launch.commit]
    history = spark.sql(f"DESCRIBE HISTORY `{req.catalog}`.cap_obs.app_actions_v1").where(F.col("version").isin(versions)).limit(4).collect()
    _verify_authors(w, req, owner, versions, history)
    fields = launch.params_summary.split()
    # Legacy approvals had no policy markers. V5 requires both decisions to disclose the tool change.
    if controlled:
        require(approval.params_summary ==
                "verify access before launch and one measurement restricted_sandbox=true controlled_query=true")
    else:
        require(not any(f.startswith("controlled_query=") for f in (approval.params_summary or "").split()))
    for key, enabled in (("synthetic_names", synthetic), ("restricted_sandbox", restricted), ("controlled_query", controlled)):
        require([f for f in fields if f.startswith(key + "=")] == ([key + "=true"] if enabled else []))
    operation = ({"verify_before_launch": "true", "dry_run": "false"} if req.preflight else
                 {"study_run_kind": "measurement", "study_suite": params["study_suite_digest"][:12],
                  "arms": "current,modeled-data", "model": params["model"]})
    for k, v in {"job": job_key, "study": req.study, "study_rev": req.revision, "study_lock": req.lock[:12],
                 "suite": params["suite"], "isolated_readers": req.pair, **operation}.items():
        require([x for x in fields if x.startswith(k + "=")] == [f"{k}={v}"])


def _authorize_preflight(w, args, run, params, spark):
    """The same known-answer Job, exact owner-authored launch and separate recorded check consent."""
    from cap_harbor import pilot_receipt

    listed, = w.jobs.list(name="cap-known-answer")
    job = w.jobs.get(job_id=run.job_id)
    policy.live_task(run, preflight=True)
    require(listed.job_id == job.job_id == run.job_id and job.settings.name == "cap-known-answer"
            and job.settings.max_concurrent_runs == 1 and job.run_as_user_name == args.eval_id
            and not job.has_more and not job.next_page_token
            and run.original_attempt_run_id in (None, run.run_id) and not run.has_more and not run.next_page_token
            and not (run.overriding_parameters and run.overriding_parameters.as_dict())
            and not run.schedule and not (run.trigger_info and run.trigger_info.as_dict())
            and len(run.repair_history or []) <= 1)
    live, = run.tasks
    task, = job.settings.tasks
    require(live.task_key == task.task_key == "known_answer_check" and live.attempt_number == 0
            and all(t.max_retries in (None, 0) and not t.retry_on_timeout for t in (live, task))
            and live.disable_auto_optimization is not False and task.disable_auto_optimization is True
            and task.python_wheel_task.package_name == "cap_kit_evals" and task.python_wheel_task.entry_point == "run"
            and task.python_wheel_task.parameters[0] == pilot_receipt._SCRIPT
            and len(job.settings.parameters) == len(pilot_receipt._DEFAULTS)
            and {p.name:p.default for p in job.settings.parameters} == pilot_receipt._DEFAULTS
            and params == dict(pilot_receipt._DEFAULTS, suite=params["suite"], study_pilot=params["study_pilot"]))
    req, profile, owner, _ = policy.preflight_study(w, spark, args.catalog, args.env, str(run.run_id),
                                                   params["study_pilot"], params["suite"])
    require(profile["warehouse_id"] == args.warehouse, "warehouse")
    _confirm_dispatch(w, spark, req, job.job_id, "cap_known_answer", owner, params,
                      protected=True, **policy.reader_flags(profile))
    return req, profile


def _authorize(w, args, run_id):
    from pyspark.sql import SparkSession

    run = policy.live_run(w, run_id)
    params = policy.run_params(run)
    if params.get("study_pilot"):
        return _authorize_preflight(w, args, run, params, SparkSession.builder.getOrCreate())
    policy.live_task(run)
    req = policy.request_for(run_id, args.catalog, params)
    job = w.jobs.get(job_id=run.job_id)
    codex = str(job.job_id) == args.codex
    key = "cap_harbor_codex" if codex else "cap_harbor_regression"
    require(job.job_id == run.job_id and str(job.job_id) in {args.claude, args.codex} and req.env == args.env
            and job.settings.name == key.replace("_", "-") and job.run_as_user_name == args.eval_id
            and (params.get("agent", "codex") == ("codex" if codex else "claude-code"))
            and params["model"].startswith("openai/" if codex else "anthropic/"))
    spark = SparkSession.builder.getOrCreate()
    profile, owner = policy.verify_study(w, req, params, spark)
    _confirm_dispatch(w, spark, req, job.job_id, key, owner, params,
                      protected="grading" in profile, **policy.reader_flags(profile))
    require(profile["warehouse_id"] == args.warehouse, "warehouse")
    # Only existence, never a table definition, a reference value or a row.
    # The two readers independently witness one another's positive tables.
    return req, profile


def _terminal(w, run_id):
    run = w.jobs.get_run(run_id=int(run_id))
    require(run.run_id == int(run_id))
    # A parent can spend a while in the gate after the Harbor task exits.
    key = "known_answer_check" if len(run.tasks) == 1 and run.tasks[0].task_key == "known_answer_check" else "harbor"
    task, = (t for t in run.tasks if t.task_key == key)
    for entry in (run, task):
        if entry.status and entry.status.state in (jobs.RunLifecycleStateV2State.TERMINATING,
                                                  jobs.RunLifecycleStateV2State.TERMINATED):
            return True
        if entry.state and entry.state.life_cycle_state in (jobs.RunLifeCycleState.TERMINATED, jobs.RunLifeCycleState.SKIPPED,
                                                            jobs.RunLifeCycleState.INTERNAL_ERROR, jobs.RunLifeCycleState.TERMINATING):
            return True
    return False


class Controller:
    def __init__(self, w, args):
        self.w = w
        self.args = args
        self.root = f"/Volumes/{args.catalog}/cap_ops/inputs/_studio_readers/{args.env}"
        self.queue = policy.inbox(args.catalog)

    def _access(self, req, lease):
        def persist():
            policy.write(self.w, f"{self.root}/pending/{req.run}.json", lease, replace=True)

        require(re.fullmatch(r"[0-9a-f]{16}", lease["warehouse"]), "warehouse")
        return WorkspaceAccess(self.w, req, lease, persist, eval_id=self.args.eval_id,
                               excluded=(self.args.ci_id, self.args.trial_id, self.args.eval_id), warehouse_id=lease["warehouse"])

    def _status(self, req, lease, state, issue=None):
        status = req.status_record(state, lease.get("ready_seconds", 0), issue,
                                   synthetic=lease.get("synthetic", False), visibility=lease.get("visibility"),
                                   restricted=lease.get("restricted_sandbox", False), controlled=lease.get("controlled_query", False))
        if req.preflight and issue and issue == lease.get("issue") and lease.get("side") in policy.SIDES:
            status["side"] = lease["side"]
        if not req.preflight and len(lease["items"]) == 2 and all("needed" in item for item in lease["items"]):
            status["needed"] = [item["needed"] for item in lease["items"]]
        if state in ("released", "blocked") and any(i.get("deactivated") for i in lease["items"]):
            status["handoff"] = req.run
        policy.write(self.w, req.status, status, replace=True)

    def finish(self, req, lease, issue=None):
        # Cleanup is independent of profile validity, study visibility and
        # Job status. Revoking the profile must never strand an active lease.
        access = self._access(req, lease)
        lease["closing"] = True
        # The driver may report a generic handoff or approval error after
        # seeing the controller close. Keep the original setup diagnosis.
        if issue and not lease.get("issue"):
            lease["issue"] = issue
        if lease.get("synthetic") and lease.get("visibility") not in policy.VISIBILITY:
            lease.setdefault("issue", "handoff")
        if lease.get("restricted_sandbox") and lease.get("visibility") != "hidden":
            lease.pop("visibility", None)
            lease.setdefault("issue", "sandbox_scope")
        try:
            access.persist()
            self._status(req, lease, "cleaning")
        finally:
            try:
                try:
                    if lease.get("protected_grading") or "grading" in lease:
                        grader_access.release(self.w, self.args.eval_id, lease, access.persist)
                finally:
                    access.release()
            except Exception:
                self._status(req, lease, "attention", "cleanup")
                raise ReaderError("cleanup") from None
        with contextlib.suppress(NotFound):
            self.w.files.delete(req.activation)
        require(policy.read(self.w, req.activation, optional=True) is None, "cleanup")
        lease["released"] = int(time.time())
        # Private handoff for the account admin. Never delete an account,
        # never include an existing reader or any credential values.
        retired = [{"name": i["name"], "application_id": i["app"], "id": i["id"]}
                   for i in lease["items"] if i.get("deactivated")]
        if retired:
            policy.write(self.w, f"{self.root}/handoffs/{req.run}.json",
                         {"workspace": lease["workspace"], "run": req.run, "deactivated": retired}, replace=True)
        policy.write(self.w, f"{self.root}/history/{req.run}.json", lease, replace=True)
        state = "attention" if lease.get("issue") == "cleanup" else "blocked" if lease.get("issue") else "released"
        self._status(req, lease, state, lease.get("issue"))
        self.w.files.delete(f"{self.root}/pending/{req.run}.json")

    def start(self, run_id, active, *, timed_out=False):
        req, profile = _authorize(self.w, self.args, run_id)
        flags = policy.reader_flags(profile)
        synthetic, restricted = flags["synthetic"], flags["restricted"]
        if restricted and not req.preflight:
            require(profile.get("verified_visibility") == "hidden", "sandbox_scope")
        previous = policy.read(self.w, req.status, optional=True, limit=2048)
        if previous:
            if not req.preflight:
                return  # Measurement approval is single-use.
            record = policy.decode(previous)
            prior = record.get("run")
            if prior == req.run:
                return
            require(isinstance(prior, str) and policy.ID.fullmatch(prior)
                    and record.get("allowSyntheticNames", False) is synthetic
                    and record.get("restrictedSandbox", False) is restricted
                    and record.get("controlledQuery", False) is flags["controlled"]
                    and (not restricted or record.get("visibility") == "hidden"
                         or ("visibility" not in record and record.get("state") == "blocked")), "cleanup")
            old = replace(req, run=prior)
            seconds, issue = record.get("seconds"), record.get("issue")
            require(type(seconds) is int and 0 <= seconds <= 14400
                    and ((record.get("state") == "blocked" and issue in policy.ISSUES and issue != "cleanup")
                         or (record.get("state") == "released" and not issue
                             and (not synthetic or record.get("visibility") in policy.VISIBILITY))), "cleanup")
            expected = old.status_record(record["state"], seconds, issue, **flags, visibility=record.get("visibility"))
            if issue and record.get("side") in policy.SIDES:
                expected["side"] = record["side"]
            require(policy.encode(record) == policy.encode(expected)
                    and policy.read(self.w, old.activation, optional=True) is None
                    and policy.read(self.w, f"{self.root}/pending/{prior}.json", optional=True) is None, "cleanup")
        # A retry must have a fresh run ID even after another attempt has
        # replaced the visible status. Never adopt a prior activation.
        require(policy.read(self.w, req.activation, optional=True) is None
                and all(policy.read(self.w, f"{self.root}/{folder}/{req.run}.json", optional=True) is None
                        for folder in ("pending", "history")), "cleanup")
        if timed_out:
            require(req.preflight, "cleanup")
            policy.write(self.w, req.status, req.status_record("blocked", issue="timeout", **flags), replace=bool(previous))
            return
        if any(spec.get("application_id") in active for spec in profile["readers"]):
            policy.write(self.w, req.status, req.status_record("blocked", issue="reader", **flags), replace=bool(previous))
            return
        grading = "grading" in profile
        if grading and self.args.eval_id in active:
            policy.write(self.w, req.status, req.status_record("blocked", issue="grader", **flags), replace=bool(previous))
            return
        now = int(time.time())
        lease = {"request": asdict(req), "started": now, "expires": now + profile["minutes"] * 60, "warehouse": self.args.warehouse,
                 "workspace": profile["workspace_id"], "model": profile["model"], "items": []}
        if grading:
            lease["protected_grading"] = True
        if synthetic:
            lease["synthetic"] = True
        if restricted:
            lease["restricted_sandbox"] = True
        if flags["controlled"]:
            lease["controlled_query"] = True
        policy.write(self.w, f"{self.root}/pending/{req.run}.json", lease)
        try:
            policy.write(self.w, req.status, req.status_record("preparing", **flags), replace=bool(previous))
            # Keep controller-only observations out of the approved profile and journal.
            prepared = dict(profile)
            self._prepare(req, prepared)
            policy.arm_watch(self.w, req.catalog)
            access = self._access(req, lease)
            access.provision(prepared)
            if grading:
                require(not _terminal(self.w, req.run) and time.time() < lease["expires"], "timeout")
                grader_access.acquire(self.w, profile, self.args.eval_id, lease, access.persist)
            # A cancelled or changed study cannot receive a late activation.
            same, checked = _authorize(self.w, self.args, run_id)
            require(same == req and checked == profile and time.time() < lease["expires"])
            self._prepare(req, prepared, access)
            require(not _terminal(self.w, req.run) and time.time() < lease["expires"], "timeout")
            ids = [item["app"] for item in lease["items"]]
            require(len(set(ids)) == len(ids) == 2 and all(
                spec.get("application_id", app) == app for spec, app in zip(profile["readers"], ids, strict=True)), "identity")
            self._status(req, lease, "checking")
            policy.write(self.w, req.activation, {"version": 1, "run": run_id, "pair": req.pair, "lock": req.lock,
                                                  "expires": lease["expires"], "readers": ids,
                                                  **(policy.CONTROLLED_MARKERS if flags["controlled"] else {})})
            active.update(ids)
            if grading:
                active.add(self.args.eval_id)
        except Exception as exc:
            issue = exc.issue if isinstance(exc, ReaderError) else "access"
            if isinstance(exc, ReaderError) and exc.side:
                lease["side"] = exc.side
            self.finish(req, lease, issue)
            raise ReaderError(issue) from None

    def _prepare(self, req, profile, access=None):
        if access is None:
            store = policy.reader_metastore(self.w, profile["workspace_id"], restricted=profile.get("restricted_sandbox", False))
            profile["verified_store"] = (store.metastore_id, store.owner)
        try:
            require(all(self.w.tables.exists(full_name=name).table_exists is True for name in profile["protected"]), "access")
        except Exception:
            raise ReaderError("access") from None
        try:
            role = model_group(self.w, req, profile["model"], self.args.kit_folder, self.args.eval_id)
        except Exception:
            raise ReaderError("model") from None
        if access is None:
            profile["model_group"] = role
        else:
            require(role == profile["model_group"], "model")
            access.revalidate(profile)

    def process(self):
        for folder in ("pending", "leases", "status", "history", "handoffs"):
            self.w.files.create_directory(f"{self.root}/{folder}")
        events = {}
        for event, run in _files(self.w, self.queue, _EVENTS):
            events.setdefault(run, set()).add(event)
        # Always reconcile the existing journal first, even after a hard
        # cancellation with no closing event. Never authorize via an event.
        active, seen, failed = set(), set(), set()
        failures = 0
        for (run,) in _files(self.w, self.root + "/pending", _PENDING):
            seen.add(run)
            try:
                lease = policy.decode(policy.read(self.w, f"{self.root}/pending/{run}.json"))
                req = Request(**lease["request"])
                require(req.root == self.root and req.run == run and str(self.w.get_workspace_id()) == lease["workspace"])
                signals = events.get(run, set())
                issue = next((i for i in policy.ISSUES if i in signals), None)
                if "running" in signals and not lease.get("closing"):
                    # Unsigned driver timing is display-only. It cannot
                    # select an identity, release a grant or extend access.
                    restricted = lease.get("restricted_sandbox") is True
                    verified = False
                    with contextlib.suppress(Exception):
                        marker = policy.decode(policy.read(self.w, f"{self.queue}/running-{run}.json", limit=128))
                        if (type(marker.get("version")) is int and marker["version"] == 1
                                and type(marker.get("seconds")) is int and 0 <= marker["seconds"] <= 14400):
                            first = "ready_seconds" not in lease
                            lease.setdefault("ready_seconds", marker["seconds"])
                            markers = policy.CONTROLLED_MARKERS if lease.get("controlled_query") else {}
                            if (set(marker) == {"version", "seconds", "visibility", *markers}
                                    and all(marker[k] is True for k in markers)):
                                if restricted and marker["visibility"] == "hidden":
                                    lease["visibility"] = "hidden"
                                    verified = True
                                elif first and lease.get("synthetic") and marker["visibility"] in policy.VISIBILITY:
                                    lease["visibility"] = marker["visibility"]
                    if restricted and not verified:
                        lease.pop("visibility", None)
                        issue = issue or "sandbox_scope"
                if req.preflight and issue and not lease.get("closing"):
                    with contextlib.suppress(Exception):
                        notice = policy.decode(policy.read(self.w, f"{self.queue}/{issue}-{run}.json", limit=128))
                        if notice.get("side") in policy.SIDES:
                            lease["side"] = notice["side"]
                if lease["expires"] <= time.time():
                    issue = issue or "timeout"
                if not issue and "close" not in signals and not lease.get("closing") and _terminal(self.w, run):
                    issue = "cleanup"
                if issue or "close" in signals or lease.get("closing"):
                    self.finish(req, lease, issue)
                elif policy.read(self.w, req.activation, optional=True) is None:
                    self.finish(req, lease, "handoff")
                else:
                    active.update(item["app"] for item in lease["items"])
                    if lease.get("protected_grading"):
                        active.add(self.args.eval_id)
                    if "running" in signals:
                        self._access(req, lease).persist()
                        self._status(req, lease, "running")
            except Exception:
                failures += 1
                failed.add(run)
                continue
        # A broken journal might hide an existing reader. Keep new runs out.
        stopped = failures != 0
        for run, signals in events.items():
            if run in failed:
                continue  # Retain a close request through transient recovery failure.
            try:
                if "open" in signals and run not in seen and not (signals - {"open", "sweep", "timeout"}):
                    if stopped:
                        continue
                    try:
                        self.start(run, active, timed_out="timeout" in signals)
                    except (ReaderError, NotFound, KeyError, TypeError, ValueError):
                        # A stale or unauthorized wake-up never overrides
                        # another approved run or replays its own approval.
                        failures += 1
                        if policy.read(self.w, f"{self.root}/pending/{run}.json", optional=True):
                            stopped = True
                            continue
                for signal in signals:
                    with contextlib.suppress(NotFound):
                        self.w.files.delete(f"{self.queue}/{signal}-{run}.json")
            except Exception:
                stopped = True
                failures += 1
        require(not failures, "cleanup")


def build_parser():
    parser = argparse.ArgumentParser()
    for flag in ("run", "catalog", "env", "ci-id", "eval-id", "trial-id", "warehouse", "codex", "claude", "kit-folder"):
        parser.add_argument("--" + flag, required=True)
    return parser


def main():
    args = build_parser().parse_args()
    # Never surface a permissions reply, secret response, SDK error or data
    # identifier through a Job's log/error handler.
    failed = False
    logging.disable(logging.CRITICAL)
    try:
        with open(os.devnull, "w") as sink, contextlib.redirect_stderr(sink), contextlib.redirect_stdout(sink):
            w = WorkspaceClient(config=Config(auth_type="runtime", retry_timeout_seconds=1, http_timeout_seconds=20))
            _verify_controller(w, args)
            Controller(w, args).process()
    except Exception:
        failed = True
    if failed:
        raise RuntimeError("Studio reader access or cleanup needs operator review.")


if __name__ == "__main__":
    main()
