"""Read-only comparison of two retained Codex lookup stops. Never supplies a gate input."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import time
from collections import Counter
from pathlib import Path

from databricks.sdk.service import jobs

from cap_harbor import arms, ontology_access, ontology_lookup

_HASH = re.compile(r"[0-9a-f]{64}")
_ID = re.compile(r"[1-9][0-9]{0,18}")
_SUITE = re.compile(r"envs/[a-z][a-z0-9-]{0,31}/suites/[a-z0-9][a-z0-9_-]{0,63}\.yaml")
_CODES = frozenset({
    "unavailable_round", "incomplete_listing", "trials", "controls", "unreadable_result", "unreadable_setup",
    "wrong_setup", "wrong_trial", "wrong_task_checksum", "invalid_reward", "incomplete_grading",
    "missing_agent_result", "prior_attempt", "eligible", "unreadable_agent", "observation_error",
})


def _require(valid):
    if not valid:
        raise ValueError("Unverified diagnostic scope")


class _Unavailable(Exception):
    pass


@contextlib.contextmanager
def _stage(code):
    try:
        yield
    except Exception:
        raise _Unavailable(code) from None


def _authorize(w, a) -> dict:
    # Only approvers can publish a request in this volume. The runner can
    # read it, but neither the runner nor any trial can write it.
    current = w.jobs.get_run(run_id=int(a.job_run_id))
    deployed = w.jobs.get(job_id=current.job_id)
    wheel, = (t.python_wheel_task for t in deployed.settings.tasks if t.task_key == "known_answer_check")
    argv = wheel.parameters
    _require(deployed.job_id == current.job_id and deployed.settings.name == "cap-known-answer"
             and argv.count("--volume") == 1 and argv[argv.index("--volume") + 1] == a.volume
             and argv.count("--diagnose-lookup={{job.parameters.diagnose_lookup}}") == 1
             and Path(a.code_dir).resolve() == Path(__file__).resolve().parents[1])
    path = Path(a.volume).parent / "study_config" / "lookup-diagnostics" / (a.diagnose_lookup + ".json")
    with w.files.download(str(path)).contents as stream:
        raw = stream.read(4097)
    _require(len(raw) <= 4096 and hashlib.sha256(raw).hexdigest() == a.diagnose_lookup)
    req = ontology_lookup._parse(raw)
    _require(isinstance(req, dict) and set(req) == {
        "version", "workspace_id", "runner_job_id", "source_job_id", "runs", "study_lock_digest",
        "suite", "study_suite_digest", "ontology_access", "issued_at", "expires_at",
    })
    _require(type(req["version"]) is int and req["version"] == 1 and req["workspace_id"] == str(w.get_workspace_id()))
    _require(all(_ID.fullmatch(req[k]) for k in ("source_job_id", "runner_job_id")))
    _require(req["runner_job_id"] != req["source_job_id"] and _HASH.fullmatch(req["study_lock_digest"]))
    _require(req["suite"] == a.suite and req["study_suite_digest"] == a.suite_digest
             and req["ontology_access"] == a.ontology_access)
    ids = req["runs"]
    _require(type(ids) is list and len(ids) == 2 and ids[0] != ids[1] and all(_ID.fullmatch(i) for i in ids))
    start, end = req["issued_at"], req["expires_at"]
    _require(type(start) is int and type(end) is int and start <= time.time() < end <= start + 3600)
    _require(current.job_id == int(req["runner_job_id"]))
    source = w.jobs.get(job_id=int(req["source_job_id"]))
    principal = w.current_user.me().user_name
    _require(source.job_id == int(req["source_job_id"]) and source.settings.name == "cap-harbor-codex"
             and principal and source.run_as_user_name == principal)
    return req


def _candidate(w, req: dict, rid: str) -> arms.Arm:
    # Resolve through the actual governed Job run. A path, a label supplied
    # by a trial, or a caller-supplied result file cannot authorize a read.
    run = w.jobs.get_run(run_id=int(rid))
    _require(run.run_id == int(rid) and run.job_run_id in (None, run.run_id)
             and run.job_id == int(req["source_job_id"]) and run.run_type == jobs.RunType.JOB_RUN
             and run.end_time and run.state.result_state == jobs.RunResultState.FAILED)
    params = {p.name: p.value if p.value is not None else p.default for p in run.job_parameters}
    _require(len(params) == len(run.job_parameters) and all(
        params.get(k) == req[k] for k in ("study_lock_digest", "suite", "study_suite_digest", "ontology_access")
    ))
    _require(params["study_run_kind"] == "measurement" and params["shipped_components"] == "none"
             and params["variant"] == "study:explicit-components" and not params["mcp_servers"] and not params["skills"])
    spec, = ontology_lookup._parse(params["arms"])
    _require(set(spec) == {"name", "mcp_servers", "mcp_tools"} and spec["mcp_servers"] == arms.ONTOLOGY_SERVER
             and spec["mcp_tools"] == arms.ONTOLOGY_TOOLS and re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", spec["name"])
             and spec["name"] != "current")
    trial_task, = (t for t in run.tasks if t.task_key == "harbor")
    _require(trial_task.state.result_state == jobs.RunResultState.FAILED)
    output = w.jobs.get_run_output(run_id=trial_task.run_id)
    lines = (output.logs or "").splitlines()
    _require(not output.logs_truncated and "STUDIO_ONTOLOGY_LOOKUP_UNVERIFIED" in (output.error or output.error_trace or "")
             and [s for s in lines if s.startswith("CAP_ONTOLOGY_LOOKUP_V1 ")] == [f"CAP_ONTOLOGY_LOOKUP_V1 job-{rid} unverified"]
             and f"CAP_ONTOLOGY_ACCESS_V1 {req['ontology_access']} verified" in lines)
    return arms.Arm(name=spec["name"], run_id=f"job-{rid}-{spec['name']}", model=params["model"], skills=(),
                    mcp_servers=(arms.ONTOLOGY_SERVER,), mcp_tools=arms.ONTOLOGY_TOOLS, variant="arm:" + spec["name"])


def _eligibility(trial: Path, arm: arms.Arm, targets: dict[str, str]) -> str:
    from harbor.models.trial.result import TrialResult
    from cap_harbor.benchmark_metrics import incomplete_required_grading

    try:
        result = TrialResult.model_validate_json(ontology_lookup._read(trial / "result.json"))
    except Exception:
        return "unreadable_result"
    settings = result.config.environment.kwargs
    if result.reward_valid:
        # The real gate checks setup receipts on every valid trial, including
        # controls. A control never needs a transcript read.
        try:
            receipt = ontology_lookup._parse(ontology_lookup._read(trial / "runtime-evidence.json"))
        except Exception:
            return "unreadable_setup"
        expected = dict(arm=arm.name, trial=result.trial_name, mcp_servers=list(arm.mcp_servers),
                        mcp_tools=arm.mcp_tools, tools_list_verified=True)
        if receipt != expected or any(settings.get(k) != v for k, v in arm.native_settings().items()):
            return "wrong_setup"
    if result.task_name not in targets:
        return "controls"
    if result.task_checksum != targets[result.task_name]:
        return "wrong_task_checksum"
    if not result.reward_valid:
        return "invalid_reward"
    if not result.verifier_result or incomplete_required_grading(result.verifier_result.rewards or {}):
        return "incomplete_grading"
    if not result.agent_result:
        return "missing_agent_result"
    if result.config.agent.load_trajectory or result.config.source_trial:
        return "prior_attempt"
    if (result.trial_name != trial.name or result.agent_info.name != "codex" or settings.get("trial_arm") != arm.name
            or settings.get("trial_run_id") != arm.run_id):
        return "wrong_trial"
    return "eligible"


def inspect_round(root: Path, arm: arms.Arm, targets: dict[str, str]) -> dict[str, int]:
    from cap_harbor.lookup_observations import OBSERVATION_CODES, inspect_observations

    first = root / "round-01"
    if root.is_symlink() or first.is_symlink() or not first.is_dir():
        return {"unavailable_round": 1}
    counts: Counter[str] = Counter()
    named = []
    with os.scandir(first) as entries:
        for index, entry in enumerate(entries):
            if index >= 256:
                return {"incomplete_listing": 1}
            if entry.is_dir(follow_symlinks=False):
                named.append(Path(entry.path))
    for trial in named:
        if trial.is_symlink() or not (trial / "result.json").is_file():
            continue
        counts["trials"] += 1
        status = _eligibility(trial, arm, targets)
        counts[status] += 1
        if status != "eligible":
            continue
        if (trial / "agent").is_symlink() or not (trial / "agent").is_dir():
            counts["unreadable_agent"] += 1
            continue
        try:
            result = inspect_observations(trial)
            _require(all(k in OBSERVATION_CODES and type(n) is int and n > 0 for k, n in result.items()))
            counts.update(result)
        except Exception:
            counts["observation_error"] += 1
    if not counts:
        return {"unavailable_round": 1}
    _require(set(counts) <= _CODES | OBSERVATION_CODES)
    return dict(counts)


def _run(a) -> list[dict[str, int]]:
    _require(a.dry_run == "true" and a.check_id == "" and _HASH.fullmatch(a.diagnose_lookup)
             and _HASH.fullmatch(a.ontology_access) and _SUITE.fullmatch(a.suite) and _HASH.fullmatch(a.suite_digest)
             and re.fullmatch(r"/Volumes/[a-zA-Z_0-9]+/cap_evals/harbor_runs", a.volume))
    with _stage("job_binding"):
        w = ontology_access.job_workspace(
            a.job_run_id, "cap-known-answer",
            parameters={"ontology_access": a.ontology_access, "suite": a.suite, "check_id": "",
                        "dry_run": "true", "suite_digest": a.suite_digest, "diagnose_lookup": a.diagnose_lookup},
            trial_secret=a.trial_secret, trial_client_id=a.trial_client_id,
        )
    with _stage("permit"):
        req = _authorize(w, a)
    with _stage("source_binding"):
        candidates = [_candidate(w, req, rid) for rid in req["runs"]]
        _require(candidates[0].name == candidates[1].name and candidates[0].model == candidates[1].model)

    from cap_harbor.native_study import validate_suite
    from gate import canaries_of, suite_profile
    from harbor_job import _is_canary_task

    with _stage("suite"):
        profile = suite_profile(a.code_dir, a.suite)[1]
        local = validate_suite(Path(a.code_dir), a.suite, a.suite_digest, lambda p: _is_canary_task(p, profile, canaries_of)[0])
        _require(bool(local))
        targets = {name: checksum for name, (checksum, _, _) in local.items()}
    with _stage("files"):
        _require(time.time() < req["expires_at"])
        return [inspect_round(Path(a.volume) / candidate.run_id, candidate, targets) for candidate in candidates]


def diagnose(a) -> None:
    # Dataset, Files and SDK exceptions can contain records. Keep the entire
    # output surface to a fixed marker and aggregate, allowlisted counters.
    os.environ.update(HARBOR_TELEMETRY="0", LITELLM_LOCAL_MODEL_COST_MAP="True", DATABRICKS_CLI_DISABLE_TELEMETRY="1")
    try:
        with open(os.devnull, "w") as sink, contextlib.redirect_stderr(sink), contextlib.redirect_stdout(sink):
            summary = _run(a)
    except _Unavailable as exc:
        raise RuntimeError("LOOKUP_DIAGNOSTIC_UNAVAILABLE: " + exc.args[0]) from None
    except Exception:
        raise RuntimeError("LOOKUP_DIAGNOSTIC_UNAVAILABLE") from None
    print("CAP_LOOKUP_DIAGNOSTIC_V1 " + json.dumps(summary, sort_keys=True), flush=True)
