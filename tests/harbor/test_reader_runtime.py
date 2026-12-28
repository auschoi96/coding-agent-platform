"""Offline reader-pair integration. Fake the lease, Harbor subprocess and Spark, use real Job and evidence code."""

import asyncio
import hashlib
import json
import subprocess
import sys
import time
import tomllib
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from threading import Barrier, Event
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock, call

import pytest
from databricks.sdk.errors import NotFound
from harbor.cli.utils import parse_kwargs
from harbor.environments.base import SandboxBuildFailedError
from harbor.models.task.task import Task

import cap_harbor
import harbor_job as job
import test_protected_receipts as protected
from cap_harbor import reader_checks, reader_controller, reader_runtime
from cap_harbor import arms, arms as arms_module, databricks_sandbox as dbx, native_study, reader_policy, results, sandbox_lifecycle, study_receipts
from cap_harbor.sandbox_identity import DRIVER_SCOPES
from test_gate import Col, Frame
from test_native_study import HOST, TASK, fake_sandbox, launch_args, optional_parser as optional_parser, parse
from test_ontology_lookup import CODEX_HEADER, HITS, SEARCH, _claude, _codex
from test_results_rows import result

case, job_settings, installed = protected.case, protected.job_settings, protected.installed

PAIR = "a5" * 32
SPEC = dict(name="modeled-data", mcp_servers=arms.ONTOLOGY_SERVER, mcp_tools=arms.ONTOLOGY_TOOLS, reader_pair=PAIR)
MODELS = {"codex": "openai/cat.cap_gateway.coding_astra", "claude-code": "anthropic/cat.cap_gateway.coding_default"}
# Reverse the order to catch accidental positional assignment.
READERS = {"modeled-data": ("00000000-0000-4000-8000-00000000000b", "private-example-b"),
           "current": ("00000000-0000-4000-8000-00000000000a", "private-example-a")}
PRIVATE = ("synthetic-parent", "synthetic-canary", *(s for pair in READERS.values() for s in pair))


class Identities(dict):
    def __init__(self):
        super().__init__(READERS)
        self.expires_at = int(time.time()) + 120
        self.clients = {
            name: SimpleNamespace(config=SimpleNamespace(host=HOST, client_id=client_id, auth_type="oauth-m2m"), sandbox=Mock())
            for name, (client_id, _) in self.items()
        }


@pytest.mark.parametrize("controlled", [False, True])
def test_scoped_handoff_matches_each_reader_and_cannot_lose_the_binding(tmp_path, monkeypatch, controlled):
    readers = Identities()
    readers.restricted_sandbox = True
    readers.controlled_query = controlled
    readers.visibility = "hidden"
    sides = reader_policy.SIDES
    catalogs = dict(zip(sides, ("original", "modeled"), strict=True))
    readers.grading = ({
        "restricted_sandbox": True, "verified_visibility": "hidden", "warehouse_id": "a" * 16,
        "grading": {"table_id": "12345678-1234-1234-1234-123456789abc"}, "protected": ["private.key.answers"],
        "readers": [{"tables": [catalogs[name] + ".sales.orders"], "application_id": READERS[name][0]} for name in sides],
    }, 1)
    if controlled:
        readers.grading[0].update(controlled_query=True, model=MODELS["codex"])
    for name, client in readers.clients.items():
        client.config.client_secret = readers[name][1]
        client.config.get_scopes = lambda: list(DRIVER_SCOPES)
    @contextmanager
    def acquire(*args):
        yield readers
    monkeypatch.setattr(reader_runtime, "acquire", acquire)
    workspace = SimpleNamespace(config=SimpleNamespace(host=HOST))
    args = SimpleNamespace(protected_questions=["q"], trial_client_id="trial", code_dir=str(tmp_path), agent="codex")
    arms = [SimpleNamespace(name=name, mcp_tools=SPEC["mcp_tools"], reader_pair=PAIR) for name in sides]
    plans = []
    for arm in arms:
        root = tmp_path / arm.name
        managed, tier = root / "codex-settings", root / "codex-policy-tier"
        managed.mkdir(parents=True)
        tier.mkdir()
        (managed / "managed_config.toml").write_text(job.codex_managed_config(
            HOST, dbx.SANDBOX_TOKEN_COMMAND, job.trial_mcp(HOST, [arms_module.ONTOLOGY_SERVER]), mcp_tools=SPEC["mcp_tools"]))
        (tier / "requirements.toml").write_text('allowed_sandbox_modes = ["workspace-write"]\n')
        plans.append(SimpleNamespace(arm=arm, local_out=root, settings_dirs=[str(managed), str(tier)]))
    paths = []
    with job._reader_environments(workspace, args, {}, arms, plans, "", {}) as (envs, _, reader):
        assert all(p.verify_codex_sql and getattr(p, "controlled_query", False) is controlled for p in plans)
        assert len({results.digest([Path(d) for d in p.settings_dirs]) for p in plans}) == 1
        for name, env in envs.items():
            source = env["CAP_STUDIO_SOURCE"]
            scope = json.loads(source)
            digest = scope.pop("controlled_query", None)
            assert scope == {"catalog": catalogs[name], "warehouse": "a" * 16} and (digest is not None) is controlled
            assert "private.key" not in str(env) and env["CAP_STUDIO_RESTRICTED_SANDBOX"] == "1"
            marker = Path(env["CAP_READER_LEASE_DIR"]).parent / "restricted-sandbox"
            assert marker.read_bytes() == source.encode() and marker.stat().st_mode & 0o777 == 0o600
            paths.append(marker.parent)
            with pytest.raises(reader_policy.ReaderError, match="sandbox_scope"):
                reader.check_handoff(name, {k: v for k, v in env.items() if not k.startswith("CAP_STUDIO_")})
            with pytest.raises(reader_policy.ReaderError, match="reader"):
                reader.check_handoff(name, envs[next(other for other in sides if other != name)])
            if controlled:
                private = marker.with_name("controlled-query")
                raw = private.read_bytes()
                assert hashlib.sha256(raw).hexdigest() == digest and private.stat().st_mode & 0o777 == 0o600
                assert catalogs[name] in raw.decode() and not any(c in raw.decode() for n, c in catalogs.items() if n != name)
                assert "sales.orders" not in str(env)  # Table names never enter the process environment.
                private.write_bytes(raw.replace(b"orders", b"others"))
                with pytest.raises(reader_policy.ReaderError, match="sandbox_scope"):
                    reader.check_handoff(name, env)
                private.write_bytes(raw)
    assert not any(path.exists() for path in paths)
    readers.clients[sides[0]].config.get_scopes = lambda: ["all-apis"]
    with pytest.raises(reader_policy.ReaderError, match="sandbox_scope"):
        with job._reader_environments(workspace, args, {}, arms, [], "", {}):
            pytest.fail("unexpected authorization")


@pytest.fixture
def synthetic_pilot(installed, monkeypatch):
    return _protected_pilot(installed, monkeypatch, restricted=False)


@pytest.fixture(params=[False, True], ids=["v4", "v5"])
def restricted_pilot(installed, monkeypatch, request):
    return _protected_pilot(installed, monkeypatch, restricted=True, controlled=request.param)


def _protected_pilot(s, monkeypatch, *, restricted, controlled=False, **window):
    """Reseal the real protected fixture with the new profile bytes, retaining its offline Jobs and grader."""
    s.restricted, s.controlled = restricted, controlled
    req, files = s.request, s.workspace.files
    path = f"{req.root}/profiles/{req.study}.json"
    profile = reader_policy.decode(files[path])
    profile.update(window)
    if controlled:
        profile["controlled_query"] = True
    profile["restricted_sandbox" if restricted else "allow_synthetic_names"] = True
    files[path] = reader_policy.encode(profile)
    pair = reader_policy.sha(files[path])
    s.plan["arms"][0]["reader_pair"] = pair
    lock = s.binding["study_lock_digest"] = protected.reseal(s.row, s.matrix, s.plan)
    s.bind()
    s.request = replace(req, pair=pair, lock=lock)
    s.approval = (s.request.controlled_approval if controlled else
                  s.request.restricted_approval if restricted else s.request.synthetic_approval)
    s.flags = {"restricted": restricted, "controlled": controlled, "synthetic": not restricted}
    files[s.approval] = reader_policy.encode(s.request.consent(protected.readers.OWNER, protected=True, **s.flags))
    s.visibility = "hidden" if restricted else "names_only"
    s.dispatches = []

    def dispatch(w, spark, request, job_id, key, owner, params, *, protected, synthetic, restricted, controlled):
        assert controlled is s.controlled
        assert protected is True and restricted is s.restricted and synthetic is (not restricted)
        assert owner == s.row["owner_user"]
        assert request.pair == pair and request.lock == lock
        assert key == ("cap_known_answer" if request.preflight else "cap_harbor_codex")
        assert not {"allow_synthetic_names", "synthetic_names", "restricted_sandbox", "controlled_query"} & params.keys()
        s.dispatches.append(key)

    def provision(access, checked):
        assert checked == (profile if access.lease["request"]["preflight"] else
                           dict(profile, verified_visibility=s.receipted))
        assert access.lease.get("restricted_sandbox", False) is restricted
        assert access.lease.get("controlled_query", False) is controlled
        s.events.append("open")
        access.lease["items"] = [{"app": r["application_id"]} for r in checked["readers"]]
        access.persist()

    def clients(w, request, ticket, scoped):
        assert scoped is restricted and ticket["run"] == request.run
        assert ticket.get("controlledQuery", False) is controlled and ticket.get("restrictedSandbox", False) is controlled
        assert ticket["readers"] == [r["application_id"] for r in profile["readers"]]
        return tuple(ticket["readers"]), {}

    def check(clients, **kwargs):
        assert clients == (protected.readers.LEFT, protected.readers.RIGHT)
        assert kwargs["restricted_sandbox"] is restricted and kwargs["allow_synthetic_names"] is (not restricted)
        assert kwargs["witnessed_keys"] is True and kwargs.get("controlled_query", False) is controlled
        assert kwargs["protected"] == tuple(profile["protected"])
        s.events.append("checked")
        return s.visibility

    monkeypatch.setattr(reader_controller, "_confirm_dispatch", dispatch)
    monkeypatch.setattr(reader_controller.WorkspaceAccess, "provision", provision)
    monkeypatch.setattr(reader_runtime, "_clients", clients)
    monkeypatch.setattr(reader_checks, "check_pair", check)
    return s


def _checked_measurement(s, monkeypatch, visibility):
    """Issue the real model-free receipt, then offer exactly that receipt to the measurement Job."""
    s.visibility = s.receipted = visibility
    protected.ka.main(s.argv)
    receipt, = s.spark.records
    assert receipt["known_answer_job_run_id"] == int(s.request.run)
    assert s.events == ["open", "grader", "checked", "pinned", "ungrade", "released"]
    assert s.dispatches == ["cap_known_answer"] * 2
    assert s.request.checked(s.workspace, receipt["known_answer_job_run_id"], **s.flags) == visibility
    assert s.request.activation not in s.workspace.files and s.request.measurement_status not in s.workspace.files
    s.events.clear()
    s.dispatches.clear()
    req = replace(s.request, run="37", preflight=False)
    params = dict(protected.readers.setup().params, **s.binding)
    params.update(study_revision=str(req.revision), suite=s.matrix["suite_name"], attempts=str(s.plan["attempts"]),
                  arms=reader_policy.encode(s.plan["arms"]).decode())
    # Only one row. Keep the real receipt filters and verify_study, including repeated reads during activation.
    monkeypatch.setattr(Col, "desc", lambda col: col.name, raising=False)
    monkeypatch.setattr(Frame, "orderBy", lambda frame, key: frame, raising=False)
    monkeypatch.setattr(Frame, "collect", lambda frame: frame.rows)
    monkeypatch.setattr(sys.modules["pyspark.sql"].functions, "col", Col)
    monkeypatch.setattr(s.spark, "table", lambda name: {protected.grader.TABLE: Frame(s.spark.records)}[name])
    run = deepcopy(s.run)
    run.run_id, run.job_id, run.tasks[0].task_key = 37, 31, "harbor"
    run.job_parameters = [SimpleNamespace(name=k, value=v) for k, v in params.items()]
    job = SimpleNamespace(job_id=31, run_as_user_name=protected.grader.EVAL,
                          settings=SimpleNamespace(name="cap-harbor-codex"))
    s.control.args.codex, s.control.args.claude = "31", "32"
    s.workspace.jobs = SimpleNamespace(get_run=lambda run_id, include_history: {37: run}[run_id],
                                       get=lambda job_id: {31: job}[job_id])
    monkeypatch.setattr(reader_runtime, "_binding", lambda *_: (req, params, protected.grader.EVAL))
    args = SimpleNamespace(trial_client_id=protected.grader.TRIAL, agent="codex", agent_kwarg=["reasoning_effort=high"],
                           protected_questions=study_receipts.protected_questions(s.matrix))
    return req, args


def test_restricted_check_then_measurement_waits_for_its_own_withdrawal(restricted_pilot, monkeypatch):
    s = restricted_pilot
    req, args = _checked_measurement(s, monkeypatch, "hidden")
    files = s.workspace.files
    preflight = files[req.check_status]
    with reader_runtime.acquire(s.workspace, args, {}, ()) as readers:
        assert readers.restricted_sandbox is True and readers.controlled_query is s.controlled
        assert readers.visibility == readers.grading[0]["verified_visibility"] == "hidden"
        s.control.process()
        status = reader_policy.decode(files[req.status])
        assert status == req.status_record("running", status["seconds"], visibility="hidden", **s.flags)
        assert req.activation in files
    assert s.dispatches == ["cap_harbor_codex"] * 2
    assert s.events == ["open", "grader", "checked", "pinned", "ungrade", "released"]
    status = reader_policy.decode(files[req.status])
    assert status == req.status_record("released", status["seconds"], visibility="hidden", **s.flags)
    assert req.activation not in files and files[req.check_status] == preflight
    assert s.request.checked(s.workspace, int(s.request.run), **s.flags) == "hidden"
    with pytest.raises(reader_policy.ReaderError):
        s.request.checked(s.workspace, int(s.request.run), restricted=True, controlled=not s.controlled)


@pytest.mark.parametrize("defect", ["agent", "effort", "consent", "v4", "numeric", "missing-restriction"])
def test_controlled_measurement_refuses_downgrade_before_activation(installed, monkeypatch, defect):
    s = _protected_pilot(installed, monkeypatch, restricted=True, controlled=True)
    req, args = _checked_measurement(s, monkeypatch, "hidden")
    files = s.workspace.files
    if defect == "agent":
        args.agent = "claude-code"
    elif defect == "effort":
        args.agent_kwarg = ["reasoning_effort=medium"]
    elif defect == "consent":
        del files[req.controlled_approval]
        files[req.restricted_approval] = reader_policy.encode(
            req.consent(protected.readers.OWNER, protected=True, restricted=True))
    else:
        record = reader_policy.decode(files[req.check_status])
        if defect == "numeric":
            record["controlledQuery"] = 1
        else:
            record.pop("controlledQuery" if defect == "v4" else "restrictedSandbox")
        files[req.check_status] = reader_policy.encode(record)
    with pytest.raises(reader_policy.ReaderError):
        with reader_runtime.acquire(s.workspace, args, {}, ()):
            pytest.fail("unverified controlled policy reached measurement")
    assert not s.dispatches and not s.events and req.activation not in files and req.status not in files
    assert f"{s.control.queue}/open-{req.run}.json" not in files


@pytest.mark.parametrize("expiry", [None, "before_close", "during_recheck"])
def test_paid_pair_uses_original_window_until_actual_close(installed, monkeypatch, tmp_path, expiry):
    now = int(time.time())
    monkeypatch.setattr(time, "time", lambda: now)
    s = _protected_pilot(installed, monkeypatch, restricted=True, minutes=120, expires_at=now + 150 * 60)
    req, args = _checked_measurement(s, monkeypatch, "hidden")
    files = s.workspace.files
    binding = reader_runtime._binding
    args.run_id, args.volume, args.results_table = "job-37", s.volume, "kit.cap_evals.harbor_trials"
    append = Mock(return_value=2)
    monkeypatch.setattr(results, "append", append)

    def measure():
        nonlocal now
        with reader_runtime.acquire(s.workspace, args, {}, ()) as readers:
            assert readers.expires_at == now + 120 * 60
            s.control.process()
            assert reader_policy.decode(files[req.status])["state"] == "running"
            now += 40 * 60
            # A new lease cannot start, but the existing one may still finish.
            with pytest.raises(reader_policy.ReaderError, match="timeout"):
                req.profile(s.workspace)
            if expiry == "before_close":
                now = readers.expires_at
            elif expiry == "during_recheck":
                def expire_during_binding(*args):
                    nonlocal now
                    now = readers.expires_at
                    return binding(*args)
                monkeypatch.setattr(reader_runtime, "_binding", expire_during_binding)
        assert s.events[-2:] == ["ungrade", "released"] and req.activation not in files
        assert reader_policy.decode(files[req.status])["state"] == "released"
        plans, rows = [], []
        for name in reader_policy.SIDES:
            arm = arms.Arm(name, f"job-37-{name}", s.plan["current_model"], (), (), "", reader_pair=req.pair)
            output = tmp_path / name
            output.mkdir()
            plans.append(job.ArmPlan(arm, output, [], [], [], [], []))
            rows.append(dict(run_id=arm.run_id, labels={"arm_config_digest": "config"}, policy_digest="policy",
                             model=arm.model, harness_version="test"))
        job._publish_reader_pair(args, plans, rows, Mock(), s.spark)

    if expiry is None:
        measure()
        append.assert_called_once()
        assert append.call_args.kwargs == {"fresh": True}
        assert arms.manifest_path(s.volume, args.run_id).exists()
    else:
        with pytest.raises(reader_policy.ReaderError, match="timeout"):
            measure()
        s.control.process()
        append.assert_not_called()
        assert not arms.manifest_path(s.volume, args.run_id).exists()
        assert req.activation not in files and reader_policy.decode(files[req.status])["issue"] == "timeout"


@pytest.mark.parametrize("preflight", [True, False])
@pytest.mark.parametrize("visibility", [None, "names_only", True])
def test_restricted_requires_hidden_before_grading_or_launch(restricted_pilot, monkeypatch, preflight, visibility):
    s = restricted_pilot
    req = s.request
    if not preflight:
        req, args = _checked_measurement(s, monkeypatch, "hidden")
    s.visibility = visibility
    with pytest.raises(reader_policy.ReaderError, match="sandbox_scope"):
        if preflight:
            protected.ka.main(s.argv)
        else:
            with reader_runtime.acquire(s.workspace, args, {}, ()):
                pytest.fail("unverified reader reached measurement")
    s.control.process()
    assert s.events == ["open", "grader", "checked", "ungrade", "released"]
    assert req.activation not in s.workspace.files
    status = reader_policy.decode(s.workspace.files[req.status])
    assert status == req.status_record("blocked", issue="sandbox_scope", **s.flags)
    if preflight:
        assert not s.results and not s.spark.records


@pytest.mark.parametrize("change", ["v3", "other-policy", "visibility", "activation"])
def test_restricted_receipt_rechecks_withdrawal_after_controls(restricted_pilot, monkeypatch, change):
    s = restricted_pilot
    run = protected.ka.run_known_answer_check

    def drift(**kwargs):
        report = run(**kwargs)
        req, files = s.request, s.workspace.files
        if change == "activation":
            files[req.activation] = b"{}"
        elif change == "v3":
            files[req.status] = reader_policy.encode(req.status_record("released", synthetic=True, visibility="hidden"))
        elif change == "other-policy":
            files[req.status] = reader_policy.encode(
                req.status_record("released", restricted=True, controlled=not s.controlled, visibility="hidden"))
        else:
            files[req.status] = reader_policy.encode(dict(reader_policy.decode(files[req.status]), visibility="names_only"))
        return report

    monkeypatch.setattr(protected.ka, "run_known_answer_check", drift)
    with pytest.raises(RuntimeError, match="verified grader"):
        protected.ka.main(s.argv)
    assert s.results and not s.spark.records


@pytest.mark.parametrize("change", ["approval", "receipt", "ticket"])
def test_restricted_measurement_rechecks_bindings_before_close(restricted_pilot, monkeypatch, change):
    s = restricted_pilot
    req, args = _checked_measurement(s, monkeypatch, "hidden")
    files = s.workspace.files
    with pytest.raises(reader_policy.ReaderError):
        with reader_runtime.acquire(s.workspace, args, {}, ()):
            if change == "approval":
                del files[s.approval]
            elif change == "receipt":
                files[req.check_status] = reader_policy.encode(
                    s.request.status_record("released", synthetic=True, visibility="hidden"))
            else:
                files[req.activation] = reader_policy.encode(dict(reader_policy.decode(files[req.activation]), version=True))
    s.control.process()
    assert req.activation not in files and reader_policy.decode(files[req.status])["state"] == "blocked"
    assert s.events[-2:] == ["ungrade", "released"]


@pytest.mark.parametrize("change", ["v3", "other-policy", "visibility", "activation", "attention", "other-run"])
def test_restricted_measurement_cannot_publish_on_incomplete_cleanup(restricted_pilot, monkeypatch, change):
    s = restricted_pilot
    req, args = _checked_measurement(s, monkeypatch, "hidden")
    files = s.workspace.files
    finish = s.control.finish

    def finish_with_bad_evidence(*args):
        finish(*args)
        record = reader_policy.decode(files[req.status])
        if change == "activation":
            files[req.activation] = b"{}"
        elif change == "v3":
            record = req.status_record("released", synthetic=True, visibility="hidden")
        elif change == "other-policy":
            record = req.status_record("released", restricted=True, controlled=not s.controlled, visibility="hidden")
        elif change == "visibility":
            record["visibility"] = "names_only"
        elif change == "attention":
            record.update(state="attention", issue="cleanup")
        else:
            record["run"] = s.request.run
        files[req.status] = reader_policy.encode(record)

    monkeypatch.setattr(s.control, "finish", finish_with_bad_evidence)
    with pytest.raises(reader_policy.ReaderError, match="cleanup"):
        with reader_runtime.acquire(s.workspace, args, {}, ()):
            assert req.activation in files
    assert s.events[-2:] == ["ungrade", "released"]


@pytest.mark.parametrize("visibility", ["hidden", "names_only"])
def test_synthetic_preflight_then_measurement_rechecks_visibility_and_releases(synthetic_pilot, monkeypatch, visibility):
    s = synthetic_pilot
    req, args = _checked_measurement(s, monkeypatch, visibility)
    files = s.workspace.files
    check = files[req.check_status]
    with reader_runtime.acquire(s.workspace, args, {}, ()) as identities:
        assert identities.visibility == visibility
        assert identities.grading[0]["verified_visibility"] == visibility
        s.control.process()
        assert reader_policy.decode(files[req.status])["visibility"] == visibility
    s.control.process()
    assert s.events == ["open", "grader", "checked", "pinned", "ungrade", "released"]
    assert s.dispatches == ["cap_harbor_codex"] * 2
    assert req.activation not in files and files[req.check_status] == check
    status = reader_policy.decode(files[req.status])
    assert status == req.status_record("released", status["seconds"], synthetic=True, visibility=visibility)
    assert "run" not in status and "verified_visibility" not in req.profile(s.workspace)
    with pytest.raises(reader_policy.ReaderError):
        with reader_runtime.acquire(s.workspace, args, {}, ()):
            pytest.fail("replayed measurement")
    assert s.events.count("open") == 1


@pytest.mark.parametrize("verified,observed", [
    ("hidden", "names_only"), ("names_only", "hidden"), ("names_only", None), ("hidden", "other"),
])
def test_visibility_drift_stops_before_grader_or_paid_trials(synthetic_pilot, monkeypatch, verified, observed):
    s = synthetic_pilot
    req, args = _checked_measurement(s, monkeypatch, verified)
    s.visibility = observed
    with pytest.raises(reader_policy.ReaderError, match="metadata"):
        with reader_runtime.acquire(s.workspace, args, {}, ()):
            pytest.fail("unverified visibility reached paid trials")
    s.control.process()
    assert s.events == ["open", "grader", "checked", "ungrade", "released"]
    assert req.activation not in s.workspace.files
    assert reader_policy.decode(s.workspace.files[req.status]) == req.status_record("blocked", issue="metadata", synthetic=True)
    assert s.request.checked(s.workspace, int(s.request.run), synthetic=True) == verified


@pytest.mark.parametrize("defect", ["missing-mode", "missing-visibility", "stale-run", "cleanup", "approval"])
def test_incomplete_synthetic_evidence_stops_before_paid_lease(synthetic_pilot, monkeypatch, defect):
    s = synthetic_pilot
    req, args = _checked_measurement(s, monkeypatch, "names_only")
    files = s.workspace.files
    record = reader_policy.decode(files[req.check_status])
    if defect == "missing-mode":
        del record["allowSyntheticNames"]
    elif defect == "missing-visibility":
        del record["visibility"]
    elif defect == "stale-run":
        record["run"] = req.run
    elif defect == "cleanup":
        record.update(state="attention", issue="cleanup")
    else:
        del files[req.synthetic_approval]
        files[req.protected_approval] = reader_policy.encode(req.consent(protected.readers.OWNER, protected=True))
    files[req.check_status] = reader_policy.encode(record)
    with pytest.raises(reader_policy.ReaderError):
        with reader_runtime.acquire(s.workspace, args, {}, ()):
            pytest.fail("incomplete approval or check evidence reached paid trials")
    assert not s.dispatches and not s.events
    assert req.activation not in files and req.status not in files
    assert f"{s.control.queue}/open-{req.run}.json" not in files


@pytest.mark.parametrize("issue", ["metadata", "definition"])
def test_synthetic_denial_closes_both_readers_and_grader_before_any_control(synthetic_pilot, monkeypatch, issue, capsys):
    s = synthetic_pilot

    def denied(*args, **kwargs):
        raise reader_checks.ReaderCheckError(issue, "modeled-data")

    monkeypatch.setattr(reader_checks, "check_pair", denied)
    with pytest.raises(reader_policy.ReaderError, match=issue) as exc:
        protected.ka.main(s.argv)
    assert exc.value.side == "modeled-data"
    s.control.process()
    req = s.request
    assert s.events == ["open", "grader", "ungrade", "released"]
    assert not s.results and not s.spark.records and req.activation not in s.workspace.files
    assert reader_policy.decode(s.workspace.files[req.status]) == dict(
        req.status_record("blocked", issue=issue, synthetic=True), side="modeled-data")
    captured = capsys.readouterr()
    assert all(value not in captured.out + captured.err for value in
               (protected.readers.LEFT, protected.readers.RIGHT, "private.sales.test", "preflight_released"))


@pytest.mark.parametrize("override", [
    {"name": "other"}, {"reader_pair": ""}, {"reader_pair": None}, {"reader_pair": PAIR.upper()},
    {"reader_pair": PAIR + "\n"}, {"reader_pair": PAIR[1:]}, {"reader_pair": ["digest"]},
    {"mcp_servers": arms.ONTOLOGY_SERVER + ",other"}, {"mcp_tools": "ontology_search"},
    {"model": MODELS["codex"]}, {"agent": "codex"}, {"kind": "harness"}, {"variant": "custom"},
    {"skills": ""}, {"runtime_image": ""}, {"instructions_file": ""}, {"command_argv_json": ""},
    {"trial_client_id": "untrusted"}, {"secret": "untrusted"},
])
def test_only_exact_pin_can_select_readers(override):
    with pytest.raises(ValueError):
        parse({**SPEC, **override}, model=MODELS["codex"])


def test_reader_arm_cannot_mix_or_shadow_pins():
    for spec in ({"name": "modeled-data", "reader_pair": PAIR}, {**SPEC, "mcp_tools": None}):
        with pytest.raises(ValueError):
            parse(spec)
    with pytest.raises(ValueError):
        parse(SPEC, {"name": "other"})
    with pytest.raises(ValueError, match="duplicate"):
        arms.parse('[' + json.dumps(SPEC).replace('{', '{"reader_pair":"ignored",') + ']',
                   run_id="job-1", model=MODELS["codex"], skills=[], mcp_servers=[], variant="study:explicit-components",
                   agent="codex", n_concurrent=1, variant_pattern=job.VARIANT)


def _args(tmp_path, harness):
    argv = launch_args(tmp_path, harness, SPEC)
    for flag, value in (("--model", MODELS[harness]), ("--attempts", "2"), ("--n-concurrent", "2"),
                        ("--volume", str(tmp_path / "volume"))):
        argv[argv.index(flag) + 1] = value
    if harness == "codex":
        argv[argv.index("--agent-kwarg") + 1] = "reasoning_effort=high"
    return argv


@pytest.mark.parametrize("flag,value", [
    ("--ontology-access", "tools"), ("--study-id", ""), ("--study-run-kind", "calibration"),
    ("--study-lock-digest", ""), ("--study-suite-digest", "e" * 64), ("--shipped-components", "config"),
    ("--model", "openai/cat.cap_gateway.coding_codex"), ("--model", "openai/another.cap_gateway.coding_astra"),
    ("--agent-kwarg", "reasoning_effort=low"), ("--attempts", "0"), ("--n-concurrent", "5"),
    ("--dataset", "example"), ("--suite", "suites/calibrated.yaml"), ("--mcp-servers", arms.ONTOLOGY_SERVER),
    ("--skills", "added"), ("--claude-settings", "overlay"), ("--command-env-allowlist", "EXTRA=1"),
])
def test_refuse_unsealed_or_modified_launch_before_access(tmp_path, monkeypatch, flag, value):
    def unexpected(*args):
        pytest.fail("reached workspace")

    monkeypatch.setattr(cap_harbor, "reader_runtime", SimpleNamespace(job_workspace=unexpected), raising=False)
    monkeypatch.setattr(job, "WorkspaceClient", unexpected)
    argv = _args(tmp_path, "codex")
    if flag == "--agent-kwarg":
        argv[argv.index(flag) + 1] = value
    else:
        argv.append(f"{flag}={value}")
    with pytest.raises(SystemExit):
        job.main(argv)


@pytest.fixture
def run(tmp_path, monkeypatch):
    volume, scratch = tmp_path / "volume", tmp_path / "scratch"
    volume.mkdir()
    state = SimpleNamespace(volume=volume, scratch=scratch, readers=Identities(), events=[], paths={}, calls=[],
                            harness="codex", defect="", retry=False, rows=[], scrubbed=[], processes=[], issue=None, bad_pin={})
    client = SimpleNamespace(config=SimpleNamespace(host=HOST, authenticate=lambda: {"Authorization": "Bearer " + PRIVATE[0]}))

    @contextmanager
    def acquire(w, a, labels, pair):
        assert w is client and (a, labels, pair) == workspace.call_args.args
        if getattr(a, "protected_questions", None):
            assert labels["study_measurement_mode"] == "pilot"
        else:
            assert set(labels) == set(reader_policy.FIELDS)
        assert labels["study_run_kind"] == "measurement" and not a.ontology_access
        assert tuple(arm.name for arm in pair) == reader_policy.SIDES
        assert all(arm.reader_pair == PAIR and not arm.ontology_control for arm in pair)
        if state.defect == "preflight":
            raise RuntimeError("unverified")
        state.events.append("acquire")
        try:
            yield state.readers
        except reader_policy.ReaderError as exc:
            state.issue = exc.issue
            raise
        finally:
            assert all(not path.parent.exists() for path in state.paths.values())
            state.events.append("release")
            if state.defect == "release":
                raise RuntimeError("unconfirmed release")

    workspace = Mock(return_value=client)
    state.workspace = workspace
    monkeypatch.setattr(cap_harbor, "reader_runtime", SimpleNamespace(job_workspace=workspace, acquire=acquire), raising=False)
    monkeypatch.setattr(job, "Path", lambda p: scratch if str(p) == "/tmp/harbor-jobs" else Path(p))
    monkeypatch.setattr(job.tempfile, "tempdir", str(tmp_path))
    monkeypatch.setattr(job, "STAGGER_POLL_SEC", .001)
    def stage(*args, suite, **kwargs):
        path = tmp_path / "staged-canary"
        path.mkdir()
        return path, suite, None, {"demo/canary": PRIVATE[1]}

    monkeypatch.setattr(job, "stage_canaries", stage)
    for module, name in ((job, "WorkspaceClient"), (job, "verified_trial_client"), (job, "run_arms"),
                         (native_study, "sealed_lookups")):
        monkeypatch.setattr(module, name, lambda *a, **k: pytest.fail("unexpected legacy path"))
    routing = Mock(return_value={"lookup_ok": True, "primary": "synthetic-primary", "fallbacks": []})
    state.routing = routing
    monkeypatch.setattr(job, "resolve_configured_routing", routing)
    monkeypatch.setitem(sys.modules, "pyspark.sql", SimpleNamespace(SparkSession=MagicMock(), functions=MagicMock()))

    def append(spark, table, rows, fresh):
        assert fresh and table == "cat.cap_evals.harbor_trials" and state.events[-1] == "release"
        assert not list(scratch.iterdir())
        state.events.append("append")
        if state.defect == "append":
            raise RuntimeError("append refused")
        state.rows.extend(rows)
        return len(rows)

    scrub = job.scrub

    def scrub_both(path, *sensitive, reader=False):
        assert reader
        assert set(PRIVATE) <= set(sensitive)
        state.scrubbed.append(path)
        if state.defect == "scrub" and len(state.scrubbed) == 1:
            raise OSError("scrub failed")
        return scrub(path, *sensitive, reader=reader)

    monkeypatch.setattr(job, "scrub", scrub_both)
    monkeypatch.setattr(results, "append", append)
    task = Task(TASK)
    checksum = task.checksum

    def harbor(cmd, *, env, stdout, **kwargs):
        resume = "resume" in cmd
        if resume:
            root = Path(cmd[cmd.index("-p") + 1])
            kw, agent = json.loads((root / "config.json").read_text())
        else:
            root = Path(cmd[cmd.index("-o") + 1]) / cmd[cmd.index("--job-name") + 1]
            root.mkdir(parents=True)
            kw, agent = (parse_kwargs([v for i, v in enumerate(cmd) if cmd[i-1] == flag]) for flag in ("--ek", "--ak"))
            dbx.DatabricksSandboxEnvironment.preflight(kw)
            (root / "config.json").write_text(json.dumps([kw, agent]))
            (root / "lock.json").write_text("{}")
            assert cmd[cmd.index("-m") + 1] == MODELS[state.harness] and cmd[cmd.index("-k") + 1] == "1"
        name = kw["trial_arm"]
        assert state.events == ["acquire"]
        assert kw["reader_pair"] == PAIR and kw["mcp_servers"] == job.trial_mcp(HOST, [arms.ONTOLOGY_SERVER])
        assert kw["mcp_tools"] == arms.ONTOLOGY_TOOLS and "ontology_control" not in kw
        client_id, secret = READERS[name]
        path = Path(env["CAP_TRIAL_CLIENT_SECRET_FILE"])
        assert env["CAP_TRIAL_CLIENT_ID"] == client_id and dbx._read_secret_file(str(path)) == secret
        assert path.parent.stat().st_mode & 0o777 == 0o700 and path.stat().st_mode & 0o777 == 0o600
        assert state.paths.setdefault(name, path) == path
        journal = Path(env["CAP_READER_LEASE_DIR"])
        assert journal == path.parent / "leases" and journal.stat().st_mode & 0o777 == 0o700
        assert not list(journal.iterdir()) and str(journal) not in str(cmd)
        assert not any(s in str(cmd) or (s != client_id and s in str(env)) for s in PRIVATE)
        marker = journal.parent / "restricted-sandbox"
        if getattr(state.readers, "restricted_sandbox", False):
            assert marker.read_bytes() == env["CAP_STUDIO_SOURCE"].encode("ascii")
            assert marker.stat().st_mode & 0o777 == 0o600 and marker.stat().st_nlink == 1
            assert env["CAP_STUDIO_RESTRICTED_SANDBOX"] == "1"
        else:
            assert not marker.exists() and "CAP_STUDIO_RESTRICTED_SANDBOX" not in env
        if not getattr(state.readers, "grading", None):
            assert "CAP_STUDIO_SOURCE" not in env
        state.calls.append((root.name, kw, resume))
        stdout.write(" ".join(PRIVATE) + f" {journal} untrusted transcript " + SEARCH + "\n")
        stdout.write("sandboxes/harbor-" + "0" * 32 + " harbor-trial-" + "1" * 32 + "\n")
        _simulate_trial(state, root, kw, agent, task.name, checksum, resume)
        failure = state.defect == "nonzero" or (state.defect == "resume" and resume)
        return SimpleNamespace(returncode=int(failure and name == "modeled-data"))

    class Process:
        def __init__(self, cmd, **kwargs):
            self.cmd, self.kwargs = cmd, kwargs
            self.returncode = None
            self.killed = self.reaped = False
            state.processes.append(self)

        def wait(self, timeout=None):
            if self.killed:
                self.reaped = True
                self.returncode = -9
            else:
                assert 0 < timeout <= 0.5
                self.returncode = harbor(self.cmd, **self.kwargs).returncode
            return self.returncode

        def kill(self):
            self.killed = True

    state.process = Process
    monkeypatch.setattr(job.subprocess, "Popen", Process)
    monkeypatch.setattr(job.subprocess, "run", lambda *a, **k: pytest.fail("unexpected unbounded subprocess"))
    state.launch = lambda: job.main(_args(tmp_path, state.harness))
    return state


def _simulate_trial(state, root, kw, agent, task, checksum, resume):
    name = kw["trial_arm"]
    defect = state.defect if name == "modeled-data" else ""
    if defect == "crash":
        raise RuntimeError(PRIVATE[-1])
    if defect == "interrupt":
        raise KeyboardInterrupt
    if defect == "missing-round" and root.name == "round-02":
        return
    trial = root / ("sample-" + name)
    trial.mkdir(exist_ok=True)
    invalid = state.retry and root.name == "round-01" and not resume
    if defect == "canary":
        task = "demo/canary"
    r = result(trial.name, task, checksum, harness=state.harness, reward=None if invalid else 0,
               exc="SandboxBuildFailedError" if invalid else None, message=" ".join(PRIVATE))
    r.config.agent.kwargs = agent
    r.config.environment.kwargs = kw
    if getattr(state.readers, "grading", None) and not invalid:
        r.verifier_result.rewards.update({"reward": 1, "metric.answer_correct": 1, "integrity": 1})
        folder = trial / "artifacts/app"
        folder.mkdir(parents=True)
        (folder / "answer.json").write_text('{"question_id":"q","answer":1}')
    if invalid and name == "modeled-data":
        r.config.environment.kwargs.update(state.bad_pin)
    r.agent_info.model_info.name = MODELS[state.harness].split("/")[1]
    if defect == "wrong-model":
        r.agent_info.model_info.name = "unexpected"
    if defect == "wrong-service":
        r.config.environment.kwargs["mcp_servers"] = job.trial_mcp(HOST, ["other"])
    if defect == "wrong-run":
        r.config.environment.kwargs["trial_run_id"] = "job-999"
    if defect == "incomplete":
        r.verifier_result.rewards["studio_incomplete"] = 1
    (trial / "result.json").write_text(r.model_dump_json())
    if invalid or (defect == "missing-receipt" and root.name == "round-02"):
        return
    (trial / "runtime-evidence.json").write_text(json.dumps({
        "arm": name, "trial": trial.name, "mcp_servers": [arms.ONTOLOGY_SERVER],
        "mcp_tools": arms.ONTOLOGY_TOOLS, "tools_list_verified": True,
    }))
    if state.defect != "missing-" + name and root.name == "round-01":
        if state.harness == "codex":
            data = {"isError": True, "message": "denied"} if defect == "denied" else HITS
            _codex(trial, output=CODEX_HEADER + json.dumps(data))
        else:
            _claude(trial)


def _clean(run, tmp_path):
    assert not list(tmp_path.glob("cap-trial-auth-*"))
    assert not (tmp_path / "staged-canary").exists()
    assert not list(run.scratch.glob("*"))


def _stopped(run, tmp_path, issue):
    with pytest.raises(reader_policy.ReaderError) as exc:
        run.launch()
    assert exc.value.issue == run.issue == issue
    assert run.events == ["acquire", "release"] and not run.rows and not list(run.volume.iterdir())
    _clean(run, tmp_path)


@pytest.mark.parametrize("route", [
    {}, {"lookup_ok": False, "primary": "model"}, {"lookup_ok": True}, {"lookup_ok": True, "primary": " "},
    {"lookup_ok": True, "primary": None}, {"lookup_ok": 1, "primary": "model"},
])
def test_unknown_route_prevents_identity_request(run, tmp_path, route):
    run.routing.return_value = route
    with pytest.raises(reader_policy.ReaderError) as exc:
        run.launch()
    assert exc.value.issue == "model" and not run.events and not run.processes
    _clean(run, tmp_path)


@pytest.mark.parametrize("expiry", ["missing", None, True, "12345", 1.1, 0, 1])
def test_only_a_live_integer_expiry_can_start_a_reader(run, tmp_path, expiry):
    if expiry == "missing":
        run.readers = READERS.copy()
    else:
        run.readers.expires_at = expiry
    _stopped(run, tmp_path, "timeout")
    assert not run.processes


@pytest.fixture
def clock(run, monkeypatch):
    timer = SimpleNamespace(now=99.75, elapsed=0.0)
    run.readers.expires_at = 100 + job.READER_CLEANUP_GRACE
    monkeypatch.setattr(job, "time", SimpleNamespace(time=lambda: timer.now, monotonic=lambda: timer.elapsed, sleep=time.sleep))
    return timer


def test_access_inside_cleanup_reserve_never_launches_harbor(run, tmp_path, clock):
    run.readers.expires_at = int(clock.now) + job.READER_CLEANUP_GRACE
    _stopped(run, tmp_path, "timeout")
    assert not run.processes


@pytest.mark.parametrize("resume", [False, True])
@pytest.mark.parametrize("outstanding", [False, True])
def test_deadline_kills_and_reaps_active_process_and_prioritizes_cleanup(
    run, tmp_path, monkeypatch, clock, resume, outstanding,
):
    run.retry = resume
    wait = run.process.wait

    def blocked(process, timeout=None):
        if process.killed or ("resume" in process.cmd) != resume:
            return wait(process, timeout)
        assert timeout == .25
        if outstanding:
            (Path(process.kwargs["env"]["CAP_READER_LEASE_DIR"]) / "unconfirmed").touch()
        clock.now = 100
        raise subprocess.TimeoutExpired(process.cmd, timeout)

    monkeypatch.setattr(run.process, "wait", blocked)
    _stopped(run, tmp_path, "cleanup" if outstanding else "timeout")
    assert any(p.killed for p in run.processes)
    assert all(p.reaped for p in run.processes if p.killed)
    assert all("round-02" not in p.cmd for p in run.processes)


@pytest.mark.parametrize("phase", ["resume", "next-round", "clock-reset"])
def test_expired_budget_never_launches_another_process(run, tmp_path, monkeypatch, clock, phase):
    from cap_harbor import resume_guard

    def expire(*args, **kwargs):
        if phase == "clock-reset":
            clock.now, clock.elapsed = 80, .25
        else:
            clock.now = 100
        return set()

    run.retry = phase == "resume"
    if run.retry:
        monkeypatch.setattr(resume_guard, "verify_resume_fingerprint", expire)
    else:
        monkeypatch.setattr(job, "evaluate_round_fallback_stop", expire)
    _stopped(run, tmp_path, "timeout")
    assert run.calls and all(rnd == "round-01" and not resume for rnd, _, resume in run.calls)
    assert all("resume" not in p.cmd and "round-02" not in p.cmd for p in run.processes)


def test_interrupted_parent_cancels_both_workers_before_releasing_identities(run, tmp_path, monkeypatch):
    waiting = set()
    ready = Event()
    wait = run.process.wait

    def blocked(process, timeout=None):
        if process.killed:
            return wait(process, timeout)
        if process not in waiting:
            root = Path(process.cmd[process.cmd.index("-o") + 1]) / "round-01"
            root.mkdir()
            (root / "lock.json").touch()
            waiting.add(process)
            if len(waiting) == 2:
                ready.set()
        time.sleep(.001)
        raise subprocess.TimeoutExpired(process.cmd, timeout)

    def interrupt(_):
        assert ready.wait(5)
        raise KeyboardInterrupt

    monkeypatch.setattr(run.process, "wait", blocked)
    monkeypatch.setattr(job, "as_completed", interrupt)
    with pytest.raises(KeyboardInterrupt):
        run.launch()
    assert len(waiting) == 2 and all(p.killed and p.reaped for p in waiting)
    assert run.events == ["acquire", "release"] and not list(run.volume.iterdir())
    _clean(run, tmp_path)


@pytest.mark.parametrize("bad", ["missing", "wrong-arm", "host", "auth"])
def test_work_requires_bound_recovery_clients(run, tmp_path, bad):
    clients = run.readers.clients
    if bad == "missing":
        del run.readers.clients
    elif bad == "wrong-arm":
        clients["current"] = clients["modeled-data"]
    elif bad == "host":
        clients["current"].config.host = "https://other.invalid"
    else:
        clients["current"].config.auth_type = "runtime"
    _stopped(run, tmp_path, "reader")
    assert not run.processes and not any(c.sandbox.mock_calls for c in clients.values())


@pytest.mark.parametrize("expiry", [True, False])
def test_parent_reclaims_only_its_running_sandbox_after_harbor_dies_mid_command(
    run, tmp_path, monkeypatch, clock, expiry, capsys,
):
    """Exercise the provider's real detached-command branch with every remote action faked."""
    api = run.readers.clients["current"].sandbox
    other = run.readers.clients["modeled-data"].sandbox
    active = {"sandboxes/unrelated"}
    captured = {}
    wait = run.process.wait
    monkeypatch.setattr(sandbox_lifecycle, "time", SimpleNamespace(monotonic=lambda: 0, sleep=Mock()))

    async def remote_trial(env):
        await env.start(False)
        captured.update(name=env._lease.name, label=env._lease.label)
        running = asyncio.Event()

        async def command(script, **kw):
            if "setsid nohup" in script:
                active.add(env._lease.name)
                running.set()
            else:
                assert ".rc" in script
            return 0, "", ""

        env._write_text = AsyncMock()
        env._raw = command
        pending = asyncio.create_task(dbx.DatabricksSandboxEnvironment.exec(env, "synthetic", timeout_sec=600))
        await asyncio.wait_for(running.wait(), 2)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        # No provider.stop(). The remote command is still running at process death.

    def blocked(process, timeout=None):
        if process.killed:
            return wait(process, timeout)
        host_env = process.kwargs["env"]
        with monkeypatch.context() as driver:
            for key in ("CAP_READER_LEASE_DIR", "CAP_TRIAL_CLIENT_SECRET_FILE", "DATABRICKS_HOST"):
                driver.setenv(key, host_env[key])
            kw = parse_kwargs([v for i, v in enumerate(process.cmd) if process.cmd[i-1] == "--ek"])
            env, _ = fake_sandbox(driver, tmp_path / "driver", kw, reported=None)
            driver.setenv("CAP_TRIAL_CLIENT_ID", host_env["CAP_TRIAL_CLIENT_ID"])
            asyncio.run(remote_trial(env))
        if expiry:
            clock.now = 100
            raise subprocess.TimeoutExpired(process.cmd, timeout)
        raise KeyboardInterrupt

    def get(name):
        assert all(p.reaped for p in run.processes) and run.events == ["acquire"]
        assert name == captured["name"]
        if name not in active:
            raise NotFound("gone")
        return SimpleNamespace(name=name, display_name=captured["label"], create_time=1)

    api.get_sandbox.side_effect = get
    api.delete_sandbox.side_effect = active.remove
    monkeypatch.setattr(run.process, "wait", blocked)
    if expiry:
        _stopped(run, tmp_path, "timeout")
        assert run.readers.expires_at - clock.now == 90
    else:
        with pytest.raises(KeyboardInterrupt):
            run.launch()
        assert run.events == ["acquire", "release"] and run.issue is None
        _clean(run, tmp_path)
    name = captured["name"]
    assert api.mock_calls == [call.get_sandbox(name), call.delete_sandbox(name), call.get_sandbox(name)]
    assert not other.mock_calls and active == {"sandboxes/unrelated"}
    assert not run.rows and not list(run.volume.iterdir())
    output = str(capsys.readouterr())
    assert name not in output and captured["label"] not in output


@pytest.mark.parametrize("failure", [
    "label", "name", "reader", "different-arm", "modified", "link", "unobserved", "expired", "still-present",
    "expired-during-get",
])
def test_parent_refuses_unverified_teardown(run, tmp_path, monkeypatch, clock, failure):
    api = run.readers.clients["current"].sandbox
    remote_id, label = "harbor-" + "a" * 32, "harbor-trial-" + "b" * 32
    name = "sandboxes/" + remote_id
    wait = run.process.wait
    monkeypatch.setattr(sandbox_lifecycle, "time", SimpleNamespace(monotonic=lambda: 0, sleep=Mock()))

    def blocked(process, timeout=None):
        if process.killed:
            return wait(process, timeout)
        env = process.kwargs["env"]
        client_id = READERS["modeled-data"][0] if failure == "different-arm" else env["CAP_TRIAL_CLIENT_ID"]
        journal = sandbox_lifecycle.ReaderJournal(Path(env["CAP_READER_LEASE_DIR"]), HOST, client_id)
        marker = journal.record(remote_id, label)
        if failure == "reader":
            run.readers.clients["current"].config.client_id = READERS["modeled-data"][0]
        if failure == "modified":
            marker.write_text(marker.read_text().replace("a" * 32, "c" * 32))
        if failure == "link":
            marker.unlink()
            marker.symlink_to("../lease-key")
        clock.now = run.readers.expires_at if failure == "expired" else 100
        raise subprocess.TimeoutExpired(process.cmd, timeout)

    monkeypatch.setattr(run.process, "wait", blocked)
    api.get_sandbox.return_value = SimpleNamespace(
        name="sandboxes/other" if failure == "name" else name,
        display_name="unrelated" if failure == "label" else label,
    )
    if failure == "unobserved":
        api.get_sandbox.side_effect = NotFound("not yet visible")
    if failure == "expired-during-get":
        def too_late(_):
            clock.now = run.readers.expires_at
            return api.get_sandbox.return_value
        api.get_sandbox.side_effect = too_late
    _stopped(run, tmp_path, "cleanup")
    if failure == "still-present":
        api.delete_sandbox.assert_called_once_with(name)
    else:
        api.delete_sandbox.assert_not_called()
    api.stop_sandbox.assert_not_called()
    api.list_sandboxes.assert_not_called()
    if failure in {"reader", "different-arm", "modified", "link", "expired"}:
        api.get_sandbox.assert_not_called()
    assert not run.readers.clients["modeled-data"].sandbox.mock_calls


def test_one_unverified_marker_does_not_strand_other_reader_or_authorize_a_sweep(run, tmp_path, monkeypatch):
    wait = run.process.wait
    monkeypatch.setattr(sandbox_lifecycle, "time", SimpleNamespace(monotonic=lambda: 0, sleep=Mock()))
    names = {}

    def hold(process, timeout=None):
        rc = wait(process, timeout)
        env = process.kwargs["env"]
        arm = "current" if env["CAP_TRIAL_CLIENT_ID"] == READERS["current"][0] else "modeled-data"
        journal = sandbox_lifecycle.ReaderJournal(Path(env["CAP_READER_LEASE_DIR"]), HOST, env["CAP_TRIAL_CLIENT_ID"])
        sandbox_id = "harbor-" + ("c" if arm == "current" else "d") * 32
        label = "harbor-trial-" + "a" * 32
        journal.record(sandbox_id, label)
        names[arm] = "sandboxes/" + sandbox_id
        api = run.readers.clients[arm].sandbox
        match = SimpleNamespace(name=names[arm], display_name=label, create_time=1)
        if arm == "current":
            api.get_sandbox.side_effect = [match, match, match, match, NotFound("gone")]
            api.delete_sandbox.side_effect = [TimeoutError(), TimeoutError(), None]
        else:
            api.get_sandbox.return_value = SimpleNamespace(name=names[arm], display_name="unrelated")
        # Complete both simulated subprocesses before either worker can cancel its peer.
        ready.wait(timeout=3)
        return rc

    ready = Barrier(2)
    monkeypatch.setattr(run.process, "wait", hold)
    _stopped(run, tmp_path, "cleanup")
    name = names["current"]
    assert run.readers.clients["current"].sandbox.mock_calls == [
        call.get_sandbox(name), call.delete_sandbox(name), call.get_sandbox(name), call.delete_sandbox(name),
        call.get_sandbox(name), call.stop_sandbox(name), call.get_sandbox(name), call.delete_sandbox(name), call.get_sandbox(name),
    ]
    assert run.readers.clients["modeled-data"].sandbox.mock_calls == [call.get_sandbox(names["modeled-data"])]


@pytest.mark.parametrize("defect", ["orphan", "crash", "interrupt", "missing", "replaced"])
def test_private_journal_checked_on_every_exit(run, tmp_path, monkeypatch, defect):
    wait = run.process.wait

    def leave_marker(process, timeout=None):
        rc = wait(process, timeout)
        if process.kwargs["env"]["CAP_TRIAL_CLIENT_ID"] == READERS["modeled-data"][0]:
            journal = Path(process.kwargs["env"]["CAP_READER_LEASE_DIR"])
            if defect == "missing":
                journal.rmdir()
            elif defect == "replaced":
                journal.rmdir()
                journal.mkdir(mode=0o700)
            else:
                (journal / "unconfirmed").touch()
                if defect == "crash":
                    raise RuntimeError(PRIVATE[-1])
                if defect == "interrupt":
                    raise KeyboardInterrupt
        return rc

    monkeypatch.setattr(run.process, "wait", leave_marker)
    _stopped(run, tmp_path, "cleanup")
    assert all(rnd == "round-01" for rnd, _, _ in run.calls)


@pytest.mark.parametrize("bad_pin", [
    {"trial_arm": "current"}, {"trial_run_id": "job-111"}, {"reader_pair": "b" * 64}, {"reader_pair": None},
    {"mcp_tools": "ontology_search"}, {"mcp_servers": []}, {"ontology_control": True},
])
def test_successful_retry_does_not_mask_an_excluded_trial_with_wrong_settings(run, tmp_path, bad_pin):
    run.retry, run.bad_pin = True, bad_pin
    with pytest.raises(RuntimeError, match="STUDIO_ONTOLOGY_LOOKUP_UNVERIFIED"):
        run.launch()
    assert len(run.calls) == 4 and sum(resume for _, _, resume in run.calls) == 2
    assert not run.rows and not list(run.volume.iterdir())
    _clean(run, tmp_path)


@pytest.mark.parametrize("harness", list(MODELS))
def test_interleaved_pair_uses_two_private_environments_and_one_append(run, harness, tmp_path, capsys):
    run.harness, run.retry = harness, True
    assert run.launch() == 0
    assert run.events == ["acquire", "release", "append"]
    run.workspace.assert_called_once()
    assert run.routing.call_args.args[0] is run.workspace.return_value
    assert len({p.parent for p in run.paths.values()}) == 2
    assert len(set(run.scrubbed)) == 2
    _clean(run, tmp_path)
    manifest = json.loads((run.volume / "job-111.arms.json").read_text())
    assert len(run.rows) == 6 and len({r["labels"]["arm_config_digest"] for r in run.rows}) == 1
    assert len({r["policy_digest"] for r in run.rows}) == 1
    for arm in manifest["arms"]:
        name = arm["name"]
        calls = [(rnd, resume) for rnd, kw, resume in run.calls if kw["trial_arm"] == name]
        assert calls == [("round-01", False), ("round-01", True), ("round-02", False)]
        assert arm["reader_pair"] == PAIR and arm["mcp_tools"] == SPEC["mcp_tools"]
        rows = [r for r in run.rows if r["run_id"] == arm["run_id"]]
        assert sorted(r["reward_valid"] for r in rows) == [False, True, True]
        for row in rows:
            labels = row["labels"]
            assert labels["study_reader_pair"] == PAIR and labels["arm"] == name
            assert labels["study_reader_id"] == hashlib.sha256(READERS[name][0].encode()).hexdigest()
        root = run.volume / arm["run_id"]
        fingerprint = json.loads((root / "round-01/resume_fingerprint.json").read_text())
        cfg = fingerprint["inputs"]["arm_config"]
        assert cfg["reader_pair"] == PAIR and arms.digest(cfg) == arm["digest"]
        assert job.arm_runtime_config_digest({**cfg, "reader_pair": "1" * 64}) != labels["arm_config_digest"]
        if harness == "codex":
            managed = tomllib.loads((root / "codex-settings/managed_config.toml").read_text())
            server, = managed["mcp_servers"].values()
            assert server["enabled_tools"] == arms.ONTOLOGY_TOOLS.split(",")
        else:
            permissions = json.loads((root / "trial-settings/59-native-permissions.json").read_text())
            assert [x for x in permissions["permissions"]["allow"] if x.startswith("mcp__")] == [
                f"mcp__{job.mcp_name(arms.ONTOLOGY_SERVER)}__{t}" for t in arms.ONTOLOGY_TOOLS.split(",")]
    output = str(capsys.readouterr())
    assert "untrusted transcript" not in output and "job-111 observed" in output
    saved = "".join(path.read_text() for path in run.volume.rglob("*") if path.is_file())
    assert not any(s in output + saved + str(run.rows)
                   for s in (*PRIVATE, "cap-trial-auth-", "harbor-" + "0" * 32, "harbor-trial-" + "1" * 32))
    # Exercise the gate's actual projection of the locked plan and all written attempts.
    a, study, pair = run.workspace.call_args.args
    assert set(study) == set(study_receipts.STUDY_LABEL_KEYS)
    plan = dict(job_key="cap_harbor_regression", current_model=a.model, attempts=a.attempts,
                n_concurrent=a.n_concurrent, shipped_components="none", arms=[SPEC])
    if harness == "codex":
        plan.update(job_key="cap_harbor_codex", reasoning_effort="high")
    spec = dict(study, revision_num=1, status="study_locked", arms_plan_json=json.dumps(plan))
    spark = SimpleNamespace(table=lambda name: Frame(run.rows if name == a.results_table else [spec]))
    functions = SimpleNamespace(col=Col)
    loaded = study_receipts.load_latest_study_spec(spark, functions, "cat.cap_evals.study_specs_v1", a.study_id)
    assert study_receipts.measurement_runner_diffs(spark, functions, a.results_table, [p.run_id for p in pair],
                                                   loaded, study) == []


@pytest.mark.parametrize("defect", [
    "missing-current", "missing-modeled-data", "denied", "canary", "incomplete", "nonzero", "crash",
    "missing-receipt", "wrong-model", "wrong-service", "missing-round", "release", "copy", "append",
    "resume", "interrupt", "scrub", "fallback", "wrong-run",
])
def test_failure_never_records_a_single_arm(run, tmp_path, monkeypatch, capsys, defect):
    run.defect = defect
    run.retry = defect == "resume"
    if defect == "fallback":
        monkeypatch.setattr(job, "evaluate_round_fallback_stop", lambda **kw: {"modeled-data"})
    if defect == "copy":
        copyfile = job.shutil.copyfile

        def fail_copy(src, dst, **kwargs):
            if "job-111-modeled-data" in Path(dst).parts:
                raise OSError("copy interrupted")
            return copyfile(src, dst, **kwargs)

        monkeypatch.setattr(job.shutil, "copyfile", fail_copy)
    with pytest.raises(KeyboardInterrupt if defect == "interrupt" else (RuntimeError, OSError, ValueError)) as err:
        run.launch()
    if defect in {"missing-current", "missing-modeled-data", "denied", "canary", "incomplete", "wrong-run"}:
        assert "STUDIO_ONTOLOGY_LOOKUP_UNVERIFIED" in str(err.value)
        assert len(run.calls) == 2
    assert run.events == ["acquire", "release"] + (["append"] if defect == "append" else [])
    assert not run.rows and not list(run.volume.iterdir()) and len(set(run.scrubbed)) == 2
    _clean(run, tmp_path)
    output = str(capsys.readouterr()) + str(err.value)
    assert not any(s in output for s in (*PRIVATE, "untrusted transcript"))


@pytest.mark.parametrize("defect", ["workspace", "preflight"])
def test_job_binding_and_reader_preflight_are_mandatory(run, defect, tmp_path):
    run.defect = defect
    if defect == "workspace":
        run.workspace.side_effect = RuntimeError("unverified")
    with pytest.raises(RuntimeError, match="unverified"):
        run.launch()
    assert not run.events and not run.calls and not list(run.volume.iterdir())
    _clean(run, tmp_path)


@pytest.mark.parametrize("harness", list(MODELS))
def test_mismatched_managed_tool_settings_rejected_before_lease(run, harness, tmp_path, monkeypatch):
    run.harness = harness
    plan_arm = job.plan_arm

    def change_settings(*args, **kwargs):
        plan = plan_arm(*args, **kwargs)
        if plan.arm.name == "modeled-data":
            file = "codex-settings/managed_config.toml" if harness == "codex" else "trial-settings/59-native-permissions.json"
            path = plan.local_out / file
            path.write_text(path.read_text().replace("ontology_search", "other"))
        return plan

    monkeypatch.setattr(job, "plan_arm", change_settings)
    with pytest.raises(ValueError, match="settings changed"):
        run.launch()
    assert not run.events and not run.calls and not list(run.volume.iterdir())
    _clean(run, tmp_path)


@pytest.mark.parametrize("defect", ["missing", "extra", "empty", "duplicate", "kit", "secret", "partial"])
def test_bad_lease_or_second_file_failure_cleans_first_before_release(run, monkeypatch, tmp_path, defect):
    if defect == "missing":
        del run.readers["current"]
    elif defect == "extra":
        run.readers["other"] = ("another", "example")
    elif defect == "partial":
        write_secret = job.write_secret_file

        def fail_second(value):
            if value == READERS["current"][1]:
                raise OSError("second secret file failed")
            return write_secret(value)

        monkeypatch.setattr(job, "write_secret_file", fail_second)
    else:
        client_id = {"empty": " ", "duplicate": READERS["modeled-data"][0].upper(),
                     "kit": "11111111-1111-1111-1111-111111111111"}.get(defect, READERS["current"][0])
        run.readers["current"] = (client_id, "" if defect == "secret" else READERS["current"][1])
    with pytest.raises((RuntimeError, OSError)):
        run.launch()
    assert run.events == ["acquire", "release"] and not run.calls and not list(run.volume.iterdir())
    _clean(run, tmp_path)


@pytest.fixture
def journal(tmp_path, monkeypatch):
    auth = tmp_path / "auth"
    auth.mkdir(mode=0o700)
    leases = auth / "leases"
    sandbox_lifecycle.ReaderJournal(leases, HOST, "synthetic-trial", create=True)
    monkeypatch.setenv("DATABRICKS_HOST", HOST)
    monkeypatch.setenv("CAP_TRIAL_CLIENT_SECRET_FILE", str(auth / "secret"))
    monkeypatch.setenv("CAP_READER_LEASE_DIR", str(leases))
    monkeypatch.setattr(sandbox_lifecycle, "time", SimpleNamespace(monotonic=lambda: 0, sleep=Mock()))
    return leases


def _options(arm):
    return dict(arm.native_settings(), trial_arm=arm.name, trial_run_id=arm.run_id, claude_settings_dirs="policy",
                mcp_servers=job.trial_mcp(HOST, list(arm.mcp_servers)))


@pytest.mark.parametrize("verifier", [False, True])
@pytest.mark.parametrize("stage", ["normal", "lost-create", "startup", "cancelled"])
def test_journal_precedes_agent_and_verifier_creation_until_confirmed_absence(
    monkeypatch, tmp_path, journal, verifier, stage,
):
    env, api = fake_sandbox(monkeypatch, tmp_path, _options(parse(SPEC)[0]), verifier=verifier,
                            reported="wrong" if stage == "startup" else None)
    create, get = api.create_sandbox.side_effect, api.get_sandbox.side_effect
    markers, reads_after_delete = [], []

    def start(**kwargs):
        marker, = journal.iterdir()
        assert marker.stat().st_mode & 0o777 == 0o600
        assert marker.read_text().splitlines() == [kwargs["sandbox_id"], kwargs["sandbox"].display_name]
        assert kwargs["sandbox_id"] not in marker.name and kwargs["sandbox"].display_name not in marker.name
        markers.append(marker)
        if stage == "lost-create":
            raise TimeoutError("lost create")
        return create(**kwargs)

    def inspect(name):
        assert markers[0].exists()
        if api.delete_sandbox.called:
            reads_after_delete.append(name)
            if len(reads_after_delete) == 2:
                raise NotFound("gone")
        return get(name)

    api.create_sandbox.side_effect = start
    api.get_sandbox.side_effect = inspect
    if stage == "normal":
        asyncio.run(env.start(False))
        assert markers[0].exists()
        asyncio.run(env.stop(True))
    else:
        if stage == "cancelled":
            env._raw.side_effect = asyncio.CancelledError()
        with pytest.raises(asyncio.CancelledError if stage == "cancelled" else SandboxBuildFailedError):
            asyncio.run(env.start(False))
    assert len(markers) == 1 and not list(journal.iterdir()) and env._lease is None
    name = "sandboxes/" + api.create_sandbox.call_args.kwargs["sandbox_id"]
    api.delete_sandbox.assert_called_once_with(name)
    assert reads_after_delete == [name, name]


@pytest.mark.parametrize("failure", [
    "still-visible", "not-yet-visible", "gone-before-delete", "replacement", "stop-only", "read-error",
])
def test_unconfirmed_removal_keeps_its_marker_and_never_targets_a_replacement(monkeypatch, tmp_path, journal, failure):
    env, api = fake_sandbox(monkeypatch, tmp_path, _options(parse(SPEC)[1]), reported=None)
    if failure == "not-yet-visible":
        api.create_sandbox.side_effect = TimeoutError("lost")
        api.get_sandbox.side_effect = NotFound("not observed")
        with pytest.raises(SandboxBuildFailedError):
            asyncio.run(env.start(False))
        api.delete_sandbox.assert_not_called()
    else:
        asyncio.run(env.start(False))
        if failure == "replacement":
            api.get_sandbox.side_effect = lambda name: SimpleNamespace(name=name, display_name="unrelated")
        elif failure == "gone-before-delete":
            api.get_sandbox.side_effect = NotFound("not verified after deletion")
        elif failure == "stop-only":
            api.delete_sandbox.side_effect = TimeoutError("no confirmation")
        elif failure == "read-error":
            api.delete_sandbox.side_effect = lambda name: setattr(api.get_sandbox, "side_effect", TimeoutError("unknown"))
        asyncio.run(env.stop(True))
        assert api.delete_sandbox.call_count == {"replacement": 0, "gone-before-delete": 0, "stop-only": 2}.get(failure, 1)
    assert env._lease is not None and len(list(journal.iterdir())) == 1
    assert api.stop_sandbox.call_count == int(failure == "stop-only")


@pytest.mark.parametrize("change", ["missing", "public", "linked", "outside"])
def test_paired_provider_requires_private_journal_next_to_credentials(monkeypatch, tmp_path, journal, change):
    if change == "missing":
        monkeypatch.delenv("CAP_READER_LEASE_DIR")
    elif change == "public":
        journal.chmod(0o755)
    elif change == "linked":
        moved = journal.rename(journal.with_name("other"))
        journal.symlink_to(moved, target_is_directory=True)
    else:
        monkeypatch.setenv("CAP_READER_LEASE_DIR", str(tmp_path))
    with pytest.raises(ValueError, match="lease directory"):
        fake_sandbox(monkeypatch, tmp_path, _options(parse(SPEC)[0]), reported=None)


def test_both_provider_roles_require_live_discovery_and_exact_service(tmp_path, monkeypatch, journal):
    for arm in parse(SPEC, model=MODELS["codex"]):
        kw = _options(arm)
        env, api = fake_sandbox(monkeypatch, tmp_path, kw, reported=None)
        asyncio.run(env.start(force_build=False))
        receipt = json.loads((env.trial_paths.trial_dir / "runtime-evidence.json").read_text())
        assert receipt["tools_list_verified"] and receipt["mcp_tools"] == arms.ONTOLOGY_TOOLS
        api.delete_sandbox.side_effect = lambda name: setattr(api.get_sandbox, "side_effect", NotFound("absent"))
        asyncio.run(env.stop(True))
        assert not list(journal.iterdir())
        for change in ({"reader_pair": PAIR.upper()}, {"trial_arm": "other"}, {"ontology_control": True},
                       {"mcp_servers": job.trial_mcp(HOST, ["other"])}, {"mcp_tools": ""}, {"keep_sandbox": True}):
            with pytest.raises(ValueError):
                dbx.DatabricksSandboxEnvironment.preflight({**kw, **change})
