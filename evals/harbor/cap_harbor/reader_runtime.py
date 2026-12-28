"""Reader activation in a governed Harbor measurement. No privileged client in this process."""
from __future__ import annotations

import contextlib
import re
import time

from databricks.sdk import WorkspaceClient
from databricks.sdk.core import Config

from cap_harbor import reader_policy as policy
from cap_harbor.reader_policy import ReaderError, require
from cap_harbor.sandbox_lifecycle import SandboxTransport


class ReaderIdentities(dict):
    """The dispatcher must apply this wall-clock deadline to every child."""

    def __init__(self, identities, expires_at, clients, *, controlled_query=False):
        super().__init__(identities)
        self.controlled_query = controlled_query
        self.expires_at = expires_at
        self.clients = dict(zip(policy.SIDES, clients, strict=True))


def _binding(w, a, labels, arms):
    require(re.fullmatch(r"job-[1-9][0-9]{0,18}", a.run_id))
    run = policy.live_run(w, a.run_id[4:])
    policy.live_task(run)
    job = w.jobs.get(job_id=run.job_id)
    params = policy.run_params(run)
    catalog = a.results_table.split(".")[0]
    req = policy.request_for(str(run.run_id), catalog, params)
    runner_id = w.current_user.me().user_name
    codex = a.agent == "codex"
    require(job.job_id == run.job_id and policy.is_uuid(runner_id) and job.run_as_user_name == runner_id
            and runner_id != a.trial_client_id and a.agent in ("codex", "claude-code")
            and job.settings.name == ("cap-harbor-codex" if codex else "cap-harbor-regression"))
    require(len(arms) == 2 and tuple(arm.name for arm in arms) == policy.SIDES
            and all(arm.reader_pair == req.pair and arm.model == params["model"] for arm in arms)
            and a.results_table == f"{catalog}.cap_evals.harbor_trials"
            and a.volume == f"/Volumes/{catalog}/cap_evals/harbor_runs"
            and all(params[key] == labels[key] for key in policy.FIELDS)
            and params["suite"] == a.suite and params["arms"] == a.arms
            and params["attempts"] == str(a.attempts) and params["n_concurrent"] == str(a.n_concurrent))
    task, = (t for t in job.settings.tasks if t.task_key == "harbor")
    whl = task.python_wheel_task
    argv = whl.parameters
    require(whl.package_name == "cap_kit_evals" and whl.entry_point == "run" and argv[0] == "evals/harbor/harbor_job.py")
    for flag, value in (("--trial-client-id", a.trial_client_id), ("--trial-secret", a.trial_secret),
                        ("--run-id", "job-{{job.run_id}}"), ("--volume", a.volume), ("--results-table", a.results_table),
                        ("--arms", "{{job.parameters.arms}}"), ("--kit-commit", a.kit_commit)):
        require(value and argv.count(flag) == 1 and argv[argv.index(flag) + 1] == value)
    root = f"/Volumes/{catalog}/cap_gateway/clients/policies"
    if codex:
        require(a.agent_kwarg == ["reasoning_effort=high"] and params["reasoning_effort"] == "high"
                and a.policy_tier == f"{root}/codex/{req.env}")
    else:
        require(params["agent"] == a.agent and a.developer_settings == f"{root}/claude/{req.env}/managed-settings.d")
    return req, params, runner_id


def job_workspace(a, study_labels, arms):
    try:
        w = WorkspaceClient(config=Config(auth_type="runtime", http_timeout_seconds=20, retry_timeout_seconds=3))
        _binding(w, a, study_labels, arms)
        return w
    except Exception:
        raise ReaderError() from None


def _ready(w, req, started, *, controlled=False):
    # The operator Job serializes leases. A stale status or another run's
    # successful preflight can never substitute for our run-specific receipt.
    deadline = started + 300
    while time.monotonic() < deadline:
        raw = policy.read(w, req.activation, optional=True, limit=2048)
        if raw:
            ticket = policy.decode(raw)
            markers = policy.CONTROLLED_MARKERS if controlled else {}
            require(set(ticket) == {"version", "run", "pair", "lock", "expires", "readers", *markers}
                    and all(ticket[k] is True for k in markers)
                    and type(ticket["version"]) is int and ticket["version"] == 1 and ticket["run"] == req.run
                    and ticket["lock"] == req.lock and ticket["pair"] == req.pair)
            return ticket
        state = policy.read(w, req.status, optional=True, limit=2048)
        if state:
            doc = policy.decode(state)
            if (not req.preflight or doc.get("run") == req.run) and doc["state"] not in ("preparing", "checking", "cleaning"):
                raise ReaderError(doc.get("issue", "approval"), doc.get("side"))
        time.sleep(4)
    raise ReaderError("timeout")


def _check_ticket(ticket, profile, forbidden):
    ids = ticket["readers"]
    now = time.time()
    require(type(ticket["expires"]) is int and now < ticket["expires"] < profile["expires_at"]
            and ticket["expires"] <= now + profile["minutes"] * 60, "timeout")
    require(isinstance(ids, list) and len(ids) == 2 and all(policy.is_uuid(i) for i in ids)
            and len(set(ids)) == 2 and set(ids).isdisjoint(forbidden), "reader")
    for client_id, role in zip(ids, profile["readers"], strict=True):
        require(role.get("application_id", client_id) == client_id, "reader")


def _clients(w, req, ticket, restricted=False):
    # Only the approved controller may create these two expiring UC secrets.
    # A recipe, Job parameter or file can never supply a secret name.
    from cap_harbor.sandbox_identity import DRIVER_SCOPES, private_sdk_call

    policy.live(w)
    require(type(restricted) is bool, "sandbox_scope")
    host = w.config.host.rstrip("/")
    clients, creds = [], {}
    scopes = DRIVER_SCOPES if restricted else policy.READER_SCOPES
    for index, client_id in enumerate(ticket["readers"]):
        issue = "credential"
        try:
            secret = private_sdk_call(w.secrets_uc.get_secret, req.secret(index), include_value=True).effective_value
            require(isinstance(secret, str) and secret and secret == secret.strip() and secret.isprintable(), issue)
            if restricted:
                require(all(secret != other for _, other in creds.values()), issue)
            config = private_sdk_call(Config, host=host, client_id=client_id, client_secret=secret, auth_type="oauth-m2m",
                                      scopes=list(scopes), http_timeout_seconds=55, retry_timeout_seconds=1,
                                      http_adapter=SandboxTransport())
            if restricted:
                issue = "sandbox_scope"
                require(sorted(config.get_scopes()) == sorted(scopes), issue)
            client = private_sdk_call(WorkspaceClient, config=config)
            issue = "identity"
            require(client.config.host.rstrip("/") == host and client.config.auth_type == "oauth-m2m"
                    and client.config.client_id == client_id and not client.config.group_id, issue)
            if restricted:
                issue = "sandbox_scope"
                require(sorted(client.config.get_scopes()) == sorted(scopes), issue)
            issue = "identity"
            me = private_sdk_call(client.current_user.me)
            require(me.user_name == client_id and not me.roles
                    and not any((g.display or "").lower() == "admins" for g in me.groups or []), issue)
        except Exception:
            pass
        else:
            clients.append(client)
            creds[policy.SIDES[index]] = (client_id, secret)
            continue
        # Do not attach the SDK exception, which may include sensitive details.
        raise ReaderError(issue, policy.SIDES[index])
    return tuple(clients), creds


def _verify(w, req, params, admitted_at=None):
    from pyspark.sql import SparkSession

    return policy.verify_study(w, req, params, SparkSession.builder.getOrCreate(), admitted_at=admitted_at)[0]


@contextlib.contextmanager
def acquire(w, a, study_labels, arms):
    """Acquire once for the comparison. The control and treatment never share an environment."""
    started = time.monotonic()
    print("CAP_READER_ACCESS_V1 preparing", flush=True)
    try:
        req, params, runner = _binding(w, a, study_labels, arms)
        profile = _verify(w, req, params)
        flags = policy.reader_flags(profile)
        if flags["controlled"]:
            require(a.agent == "codex" and a.agent_kwarg == ["reasoning_effort=high"], "model")
        require(policy.read(w, req.status, optional=True, limit=2048) is None)
    except Exception:
        raise ReaderError() from None

    def recheck(admitted_at):
        require(_verify(w, req, params, admitted_at) == profile)
        require(_binding(w, a, study_labels, arms) == (req, params, runner))

    with _access(w, a, req, runner, profile, getattr(a, "protected_questions", None), started, recheck) as readers:
        yield readers
    if flags["restricted"]:
        # The controller has a separate, single-use status for measurement.
        # A successful preflight alone cannot certify this lease's cleanup.
        _wait_released(w, req, readers.visibility, restricted=True, controlled=flags["controlled"])


def preflight_binding(pilot, a, *, admitted_at=None):
    """New runs and receipt publication need a fresh window. Only an active ticket pins admission."""
    from cap_harbor import pilot_receipt

    require(pilot.questions and pilot_receipt._live(pilot.workspace, a, pilot.catalog, pilot.argv) == pilot.run)
    req, profile, _, questions = policy.preflight_study(
        pilot.workspace, pilot.spark, pilot.catalog, a.environment, a.job_run_id, a.study_pilot, a.suite,
        admitted_at=admitted_at,
    )
    require(questions == pilot.questions and req.preflight)
    return req, profile


def _wait_released(w, req, visibility=None, restricted=False, controlled=False):
    # Publication is blocked until the controller has withdrawn the temporary rights.
    deadline = time.monotonic() + 600
    while time.monotonic() < deadline:
        raw = policy.read(w, req.status, optional=True, limit=2048)
        if raw:
            status = policy.decode(raw)
            require(status.get("pair") == req.pair
                    and status.get("lock") == req.lock and status.get("revision") == req.revision, "cleanup")
            if req.preflight and status.get("run") != req.run:
                time.sleep(5)
                continue
            if status["state"] == "released":
                if req.preflight:
                    observed = req.checked(w, int(req.run), synthetic=visibility is not None and not restricted,
                                           restricted=restricted, controlled=controlled)
                    require(observed == visibility, "sandbox_scope" if restricted else "metadata")
                else:
                    require(restricted is True and visibility == "hidden", "sandbox_scope")
                    seconds = status.get("seconds")
                    require(type(seconds) is int and 0 <= seconds <= 14400, "cleanup")
                    expected = req.status_record("released", seconds, restricted=True, controlled=controlled, visibility="hidden")
                    # The controller can include display-only grant diagnostics on measurements.
                    status.pop("needed", None)
                    require(policy.encode(status) == policy.encode(expected), "cleanup")
                require(policy.read(w, req.activation, optional=True) is None, "cleanup")
                return
            if status["state"] in ("attention", "blocked"):
                raise ReaderError(status.get("issue", "cleanup"), status.get("side"))
        time.sleep(5)
    raise ReaderError("cleanup")


def preflight(pilot, a):
    """Use the ordinary controller, restrictions and cleanup inside the model-free grader Job."""
    try:
        started = time.monotonic()
        req, profile = preflight_binding(pilot, a)
        flags = policy.reader_flags(profile)

        def recheck(admitted_at):
            require(preflight_binding(pilot, a, admitted_at=admitted_at) == (req, profile))

        try:
            with _access(pilot.workspace, a, req, a.eval_application_id, profile, pilot.questions, started, recheck) as readers:
                visibility = readers.visibility  # No model invocation or trial rows.
        except ReaderError as error:
            # Keep the signed parent live for a delayed controller to verify
            # the timeout and record whether temporary access was issued.
            if error.issue == "timeout":
                _wait_released(pilot.workspace, req, restricted=flags["restricted"], controlled=flags["controlled"])
            raise
        _wait_released(pilot.workspace, req, visibility, restricted=flags["restricted"], controlled=flags["controlled"])
        print("CAP_READER_ACCESS_V1 preflight_released", flush=True)
        return
    except ReaderError as error:
        issue, side = error.issue, error.side
    except Exception:
        issue, side = "approval", None
    raise ReaderError(issue, side) from None


@contextlib.contextmanager
def _access(w, a, req, runner, profile, questions, started, recheck):
    from cap_harbor.reader_checks import ReaderCheckError, check_pair

    event, side = "approval", None
    try:
        try:
            flags = policy.reader_flags(profile)
            restricted, synthetic, controlled = flags["restricted"], flags["synthetic"], flags["controlled"]
            require(bool(questions) == ("grading" in profile), "grader")
            if restricted and not req.preflight:
                require(profile.get("verified_visibility") == "hidden", "sandbox_scope")
            req.notice(w, "open")
            ticket = _ready(w, req, started, controlled=controlled)
            event = "reader"
            _check_ticket(ticket, profile, {runner, a.trial_client_id})
            # Controller.start fixes expiry at admission plus the sealed duration.
            admitted_at = ticket["expires"] - profile["minutes"] * 60
            event = "identity"
            clients, creds = _clients(w, req, ticket, restricted)
            event = "access"
            role = f"cap-study-model-{profile['workspace_id']}-{req.env}-{profile['model'].split('.')[-1]}"
            visibility = check_pair(
                clients, warehouse_id=profile["warehouse_id"], witnessed_keys=True,
                group=role, expires_at=ticket["expires"], allow_synthetic_names=synthetic, restricted_sandbox=restricted,
                tables=tuple(tuple(r["tables"]) for r in profile["readers"]),
                protected=tuple(profile["protected"]), domains=tuple(r["domain"] for r in profile["readers"]),
                **({"controlled_query": True} if controlled else {}),
            )
            if restricted:
                require(visibility == "hidden", "sandbox_scope")
            elif synthetic:
                require(visibility in policy.VISIBILITY and
                        (req.preflight or profile.get("verified_visibility") == visibility), "metadata")
            else:
                require(visibility is None, "metadata")
            grading = None
            if questions:
                from pyspark.sql import SparkSession

                from cap_harbor.protected_answers import pin_reference

                event = "grader"
                version = pin_reference(SparkSession.builder.getOrCreate(), profile, questions, w=w)
                require(type(version) is int and version >= 0, "grader")
                grading = profile, version
            recheck(admitted_at)
            require(policy.encode(policy.decode(policy.read(w, req.activation))) == policy.encode(ticket))
            require(time.time() < ticket["expires"], "timeout")
            req.notice(w, "running", seconds=time.monotonic() - started, visibility=visibility, controlled=controlled)
        except (ReaderError, ReaderCheckError) as exc:
            event, side = exc.issue, getattr(exc, "side", None)
            raise ReaderError(event, side) from None
        except Exception:
            raise ReaderError(event) from None
        print(f"CAP_READER_ACCESS_V1 verified seconds={int(time.monotonic() - started)}", flush=True)
        event = "close"
        try:
            identities = ReaderIdentities(creds, ticket["expires"], clients, controlled_query=controlled)
            identities.grading = grading
            identities.visibility = visibility
            identities.restricted_sandbox = restricted
            yield identities
        except ReaderError as exc:
            event = exc.issue
            raise
        except BaseException:
            # A cancelled trial can lose its provider-side cleanup callbacks.
            # Never convert an interrupted handoff into verified teardown.
            event = "cleanup" if time.time() >= ticket["expires"] else "handoff"
            raise
        if time.time() >= ticket["expires"]:
            event = "timeout"
            raise ReaderError(event)
        try:
            if restricted:
                recheck(admitted_at)
            require(policy.encode(policy.decode(policy.read(w, req.activation))) == policy.encode(ticket), "access")
            require(time.time() < ticket["expires"], "timeout")
        except ReaderError as exc:
            event = exc.issue
            raise
        except Exception:
            event = "access"
            raise ReaderError(event) from None
    finally:
        try:
            req.notice(w, event, **({"side": side} if side is not None else {}))
            print("CAP_READER_ACCESS_V1 cleanup_requested", flush=True)
        except Exception:
            # Recovery rechecks the live Job and deadline. A missing delivery
            # cannot become a positive cleanup receipt.
            raise ReaderError("cleanup") from None
