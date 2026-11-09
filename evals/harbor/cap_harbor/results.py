"""Rows for the eval results table, one per Harbor trial (cap_evals.harbor_trials, infra/terraform/workspace/eval_results.tf).

harbor_job.py records each run after copying it to the volume. Run as a script, this records runs that are already in the volume (the
backfill, or a run whose recording failed); trials already in the table are skipped. Runs recorded this way have no kit commit or policy
digest, and their suite comes from the Job run's parameters.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from harbor.models.trial.result import TimingInfo


def digest(roots: list[Path]) -> str | None:
    """SHA-256 over the files under each root (a file or a directory), by path and content."""
    h = hashlib.sha256()
    found = False
    for root in roots:
        for f in sorted([root] if root.is_file() else (x for x in root.rglob("*") if x.is_file())):
            h.update(str(f.relative_to(root.parent)).encode() + b"\0" + f.read_bytes() + b"\0")
            found = True
    return h.hexdigest() if found else None


def session_ids(trial_dir: Path) -> list[str]:
    # Claude Code keeps <session id>.jsonl per project, Codex rollout-<time>-<session id>.jsonl; both IDs are the usage rows' client_session_id.
    claude = [f.stem for f in trial_dir.glob("agent/sessions/projects/*/*.jsonl")]
    codex = [f.stem[-36:] for f in trial_dir.glob("agent/sessions/*/*/*/rollout-*.jsonl")]
    # terminus-2 keeps its session ID in its trajectory and sends it on every model call in the header the gateway records
    # (cap-harbor-terminus's session_id_headers).
    terminus = []
    if not claude and not codex and (path := trial_dir / "agent" / "trajectory.json").is_file():
        trajectory = json.loads(path.read_text())
        if (trajectory.get("agent") or {}).get("name") == "terminus-2" and trajectory.get("session_id"):
            terminus = [trajectory["session_id"]]
    return sorted(claude + codex + terminus)


def run_skills(run_dir: Path) -> list[str]:
    """<name>@<digest> of every skill Harbor installed in the run (its lock.json); the Job gives all trials of a run the same skills."""
    found = set()
    for lock in run_dir.glob("*/lock.json"):
        for trial in json.loads(lock.read_text()).get("trials") or []:
            found |= {f"{s['name']}@{s['digest']}" for s in trial.get("skills") or []}
    return sorted(found)


def mcp_servers(agent) -> list[str]:
    """<name>=<url> of the MCP servers the Job gave the agent: Harbor's own list, and for Codex the servers in its config kwarg
    (harbor_job.py puts them there, with an approval mode Harbor doesn't set)."""
    found = {f"{m.name}={m.url or m.command}" for m in agent.mcp_servers}
    config = agent.kwargs.get("config")
    if isinstance(config, str):
        try:
            config = json.loads(config)
        except ValueError:
            config = None
    if isinstance(config, dict):
        found |= {f"{name}={entry.get('url') or entry.get('command')}" for name, entry in (config.get("mcp_servers") or {}).items()
                  if isinstance(entry, dict)}
    return sorted(found)


def _seconds(phase: TimingInfo | None) -> float | None:
    if not phase or not phase.started_at or not phase.finished_at:
        return None
    return (phase.finished_at - phase.started_at).total_seconds()


def trial_rows(run_dir: Path, run_id: str, suite: str | None, kit_commit: str | None, policy_digest: str | None,
               variant: str | None = None) -> list[dict]:
    # Imported here, so append() works in environments without Harbor (the quality task).
    from harbor.models.trial.error_policy import policy_for
    from harbor.models.trial.result import TrialResult

    # <run>/<job>/<trial>/result.json; harbor_job.py keeps trials that a resume replaced under <run>/excluded/<trial>/, which this glob also finds.
    # Harbor's own model, so a field that changes in a Harbor upgrade fails here instead of landing as NULL.
    found = [(p.parent, TrialResult.model_validate_json(p.read_text())) for p in sorted(run_dir.glob("*/*/result.json"))]
    checksums = sorted({r.task_checksum for _, r in found})
    # Equal digests mean the same tasks at the same content, whatever the suite file is called.
    suite_digest = hashlib.sha256("\n".join(checksums).encode()).hexdigest() if checksums else None
    recorded_at = datetime.now(timezone.utc)
    skills = run_skills(run_dir)
    rows = []
    for trial_dir, r in found:
        usage = r.agent_result
        exc = r.exception_info
        policy = policy_for(exc.exception_type) if exc else None
        rewards = {k: float(v) for k, v in ((r.verifier_result.rewards if r.verifier_result else None) or {}).items()}
        rows.append({
            "run_id": run_id,
            "kit_commit": kit_commit,
            "suite": suite,
            "suite_digest": suite_digest,
            "harness": r.agent_info.name,
            "harness_version": r.agent_info.version,
            "model": r.agent_info.model_info.name if r.agent_info.model_info else None,
            "reasoning_effort": r.config.agent.kwargs.get("reasoning_effort"),
            "policy_digest": policy_digest,
            "trial_id": str(r.id),
            "trial_name": r.trial_name,
            "task_name": r.task_name,
            "task_checksum": r.task_checksum,
            "session_ids": session_ids(trial_dir),
            "reward": rewards.get("reward"),
            "rewards": rewards,
            "exception_type": exc.exception_type if exc else None,
            "exception_message": exc.exception_message[:2000] if exc else None,
            "failure_cause": policy.cause.value if policy else None,
            "retryable": policy.retry if policy else None,
            "reward_valid": policy is None or policy.reward_valid,
            "input_tokens": usage.n_input_tokens if usage else None,
            "cache_tokens": usage.n_cache_tokens if usage else None,
            "output_tokens": usage.n_output_tokens if usage else None,
            "started_at": r.started_at,
            "finished_at": r.finished_at,
            "environment_setup_sec": _seconds(r.environment_setup),
            "agent_setup_sec": _seconds(r.agent_setup),
            "agent_sec": _seconds(r.agent_execution),
            "verifier_sec": _seconds(r.verifier),
            "recorded_at": recorded_at,
            "variant": variant,
            "skills": skills,
            "mcp_servers": mcp_servers(r.config.agent),
        })
    return rows


def append(spark, table: str, rows: list[dict], same: tuple[str, ...] = ()) -> int:
    """Append the rows whose trial isn't in the table yet (with the same values in the `same` columns, e.g. the integrity scan's
    rules_version, which every row shares); returns how many were written."""
    if not rows:
        return 0
    existing = set()
    match = "".join(f" AND {col} = :{col}" for col in same)
    for run_id in sorted({r["run_id"] for r in rows}):
        args = {"run": run_id, **{col: rows[0][col] for col in same}}
        existing |= {x.trial_id for x in spark.sql(f"SELECT trial_id FROM {table} WHERE run_id = :run{match}", args=args).collect()}
    new = [r for r in rows if r["trial_id"] not in existing]
    if not new:
        return 0
    schema = spark.table(table).schema
    if missing := set(new[0]) - set(schema.fieldNames()):
        raise RuntimeError(f"{table} has no column for {sorted(missing)}; add it in infra/terraform/workspace/eval_results.tf first")
    spark.createDataFrame([tuple(r.get(name) for name in schema.fieldNames()) for r in new], schema).write.mode("append").saveAsTable(table)
    return len(new)


def main() -> None:
    from databricks.sdk import WorkspaceClient
    from pyspark.sql import SparkSession

    p = argparse.ArgumentParser()
    p.add_argument("--run-ids", default="", help="Space-separated job-<id> run directories; empty records every run in the volume")
    p.add_argument("--volume", required=True)
    p.add_argument("--table", required=True)
    a = p.parse_args()

    w = WorkspaceClient()
    spark = SparkSession.builder.getOrCreate()
    run_ids = a.run_ids.split() or sorted(d.name for d in Path(a.volume).iterdir() if d.is_dir() and d.name.startswith("job-"))
    for run_id in run_ids:
        try:
            run = w.jobs.get_run(int(run_id.removeprefix("job-")))
            params = {x.name: x.value if x.value is not None else x.default for x in run.job_parameters or []}
        except Exception as e:  # noqa: BLE001 - a run outside the Jobs' history (local, expired) keeps its trials, without a suite
            print(run_id, f"no Job run parameters ({type(e).__name__})")
            params = {}
        # A control run recorded as shipped would become a later product run's baseline.
        rows = trial_rows(Path(a.volume) / run_id, run_id, suite=params.get("suite"), kit_commit=None, policy_digest=None,
                          variant=params.get("variant") or None)
        print(run_id, f"recorded {append(spark, a.table, rows)} of {len(rows)} trials")


if __name__ == "__main__":
    main()
