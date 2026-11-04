"""Attach each Harbor trial's verifier rewards to its Claude Code trace as MLflow feedback (the eval Job's second task).

Trials are matched to traces through the Claude Code session: Harbor keeps each trial's session file
(agent/sessions/projects/<cwd>/<session-id>.jsonl), and every span carries session.id plus the Job's harbor.run.
"""

import argparse
import json
import os
import time
from pathlib import Path

import mlflow
from mlflow.entities import AssessmentSource, AssessmentSourceType
from pyspark.sql import SparkSession

SOURCE = AssessmentSource(source_type=AssessmentSourceType.CODE, source_id="harbor-verifier")


def trials(run_dir: Path):
    for result in sorted(run_dir.glob("*/*/result.json")):
        r = json.loads(result.read_text())
        sessions = sorted(f.stem for f in result.parent.glob("agent/sessions/projects/*/*.jsonl"))
        rewards = (r.get("verifier_result") or {}).get("rewards") or {}
        yield r["trial_name"], r.get("task_name"), rewards, sessions, result.parent


def session_traces(spark, spans_table: str, run_id: str) -> dict[str, list[str]]:
    rows = spark.sql(
        f"SELECT DISTINCT trace_id, attributes:['session.id']::string AS session_id FROM {spans_table} "
        "WHERE resource.attributes:['harbor.run']::string = :run AND name = 'claude_code.interaction'",
        args={"run": run_id},
    ).collect()
    traces: dict[str, list[str]] = {}
    for row in rows:
        traces.setdefault(row.session_id, []).append(row.trace_id)
    return traces


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--run-id", required=True)
    p.add_argument("--volume", required=True, help="Volume holding the Harbor outputs, one directory per run")
    p.add_argument("--trace-location", required=True, help="catalog.schema.prefix of the experiment's UC trace location")
    p.add_argument("--warehouse-id", required=True, help="SQL warehouse MLflow uses for UC-stored traces")
    p.add_argument("--wait-min", type=int, default=15, help="How long to wait for the trials' spans to be ingested")
    p.add_argument("--max-missing", type=float, default=0.1,
                   help="Fail when more than this share of the sessions has no trace after the wait (all missing always fails)")
    a = p.parse_args()
    os.environ["MLFLOW_TRACING_SQL_WAREHOUSE_ID"] = a.warehouse_id

    found = list(trials(Path(a.volume) / a.run_id))
    wanted = {s for *_, sessions, _ in found for s in sessions}
    print(f"{len(found)} trials, {len(wanted)} Claude Code sessions")
    spark = SparkSession.builder.getOrCreate()
    deadline = time.monotonic() + a.wait_min * 60
    while True:
        traces = session_traces(spark, f"{a.trace_location}_otel_spans", a.run_id)
        missing = wanted - traces.keys()
        if not missing or time.monotonic() > deadline:
            break
        print(f"waiting for the traces of {len(missing)} sessions")
        time.sleep(30)

    mlflow.set_tracking_uri("databricks")
    logged = 0
    for trial, task, rewards, sessions, trial_dir in found:
        stdout = trial_dir / "verifier" / "test-stdout.txt"
        rationale = stdout.read_text()[-400:] if stdout.exists() else None
        trace_ids = [f"trace:/{a.trace_location}/{t}" for s in sessions for t in traces.get(s, [])]
        for trace_id in trace_ids:
            # Re-running the task (Job repair) must not duplicate feedback.
            existing = {x.name for x in mlflow.get_trace(trace_id).info.assessments}
            for key, value in rewards.items():
                if f"harbor_{key}" in existing:
                    continue
                mlflow.log_feedback(
                    trace_id=trace_id,
                    name=f"harbor_{key}",
                    value=value,
                    source=SOURCE,
                    rationale=rationale,
                    metadata={"harbor.trial": trial, "harbor.task": task, "harbor.run": a.run_id},
                )
                logged += 1
        print("trial", trial, "task", task, "rewards", json.dumps(rewards), "traces", trace_ids)
    print(f"logged {logged} feedback values")
    if missing:
        # Claude Code can exit before its exporter flushes (1 of 131 sessions on 2026-11-04, a 4-second session): that trial only loses its
        # feedback, and its rewards are in harbor_trials anyway. Many missing, or all, means tracing is broken.
        message = f"No trace after {a.wait_min} min for {len(missing)} of {len(wanted)} sessions: {sorted(missing)}"
        if len(missing) == len(wanted) or len(missing) > a.max_missing * len(wanted):
            raise RuntimeError(message)
        print(f"WARNING: {message}")


if __name__ == "__main__":
    main()
