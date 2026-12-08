"""Log a Harbor job as one MLflow run in the eval experiment (the eval Jobs' last task).

Harbor's own job telemetry goes to PostHog, so the Jobs turn it off (HARBOR_TELEMETRY=0) and keep the record on Databricks instead: the
variant as params, outcome counts, rewards, Harbor's pass@k and tokens as metrics, and Harbor's job config, lock and result files as
artifacts. Counts come from cap_evals.harbor_trials, so they match the results table. One run per Harbor job: a Job repair doesn't log twice.
A Job run with arms (cap_harbor/arms.py) is one Harbor job per arm, so it gets one MLflow run per arm, tagged with the arm and the comparison.
"""

import argparse
import json
from collections import Counter
from pathlib import Path

import mlflow
from cap_harbor.arms import CURRENT, expand
from pyspark.sql import SparkSession


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--run-id", required=True)
    p.add_argument("--volume", required=True)
    p.add_argument("--table", required=True)
    p.add_argument("--experiment", required=True)
    a = p.parse_args()

    spark = SparkSession.builder.getOrCreate()
    mlflow.set_tracking_uri("databricks")
    experiment = mlflow.set_experiment(a.experiment)
    run_ids = expand(Path(a.volume), [a.run_id])
    # Every arm is logged before any missing one fails the task, so one arm that recorded nothing doesn't hide the others.
    missing = [run_id for run_id in run_ids
               if not log_one(spark, experiment, a, run_id, {} if len(run_ids) == 1 else arm_tags(a.run_id, run_id))]
    if missing:
        raise RuntimeError(f"No rows for {', '.join(missing)} in {a.table}: the harbor task recorded nothing for them (see its output)")


def arm_tags(comparison: str, run_id: str) -> dict:
    return {"arms.comparison": comparison, "arms.arm": CURRENT if run_id == comparison else run_id.removeprefix(f"{comparison}-")}


def log_one(spark, experiment, a, run_id: str, extra_tags: dict) -> bool:
    """One Harbor job as one MLflow run; False when the table has no rows for it."""
    rows = spark.sql(f"SELECT * FROM {a.table} WHERE run_id = :run", args={"run": run_id}).collect()
    if not rows:
        return False
    if done := mlflow.search_runs([experiment.experiment_id], filter_string=f"tags.`harbor.run` = '{run_id}'", output_format="list"):
        print(run_id, "already logged as MLflow run", done[0].info.run_id)
        return True

    first = rows[0]
    valid = [r for r in rows if r.reward_valid]
    passed = [r for r in valid if (r.reward or 0) >= 1]
    tasks = {r.task_name for r in rows}
    # The run directory also holds excluded/ (or excluded-round-NN/) and, for interleaved multi-arm runs, round-01..round-NN.
    job_dirs = [d for d in sorted((Path(a.volume) / run_id).iterdir()) if (d / "config.json").exists()]
    job_dir = job_dirs[0] if job_dirs else None
    locks = [json.loads((d / "lock.json").read_text()) for d in job_dirs if (d / "lock.json").exists()]
    lock = locks[0] if locks else {}
    all_stats = [json.loads((d / "result.json").read_text()).get("stats", {}) for d in job_dirs if (d / "result.json").exists()]
    stats = all_stats[0] if all_stats else {}
    all_lock_trials = [t for lk in locks for t in (lk.get("trials") or [])]

    metrics = {
        "trials": len(rows),
        "tasks": len(tasks),
        "passed": len(passed),
        "failed": len(valid) - len(passed),
        # Not Harbor's reward_valid: sandbox, provider and verifier errors and trials without a reward, never an agent failure (since
        # Harbor v0.26.0 a non-zero agent exit and an unlisted error are graded as the agent's; before, they were excluded too).
        "excluded": len(rows) - len(valid),
        "errored": sum(r.exception_type is not None for r in rows),
        "pass_rate": len(passed) / len(valid) if valid else 0.0,
        "mean_reward": sum(r.reward or 0 for r in valid) / len(valid) if valid else 0.0,
        "input_tokens": sum(r.input_tokens or 0 for r in rows),
        "cache_tokens": sum(r.cache_tokens or 0 for r in rows),
        "output_tokens": sum(r.output_tokens or 0 for r in rows),
        "n_retries": sum(s.get("n_retries", 0) for s in all_stats),
    }
    starts = [r.started_at for r in rows if r.started_at]
    ends = [r.finished_at for r in rows if r.finished_at]
    if starts and ends:
        metrics["duration_sec"] = (max(ends) - min(starts)).total_seconds()
    # Harbor's unbiased pass@k per eval group (agent__model__dataset); it reports k in {2, 4, 5, 8, 10, ...} up to the attempts per task.
    # From v0.26.0 it skips invalid trials and stops counting a missing reward as 0, so compare it only within one harbor.version tag.
    for group, ev in (stats.get("evals") or {}).items():
        for k, value in (ev.get("pass_at_k") or {}).items():
            metrics[f"pass_at_{k}/{group.rsplit('__', 1)[-1]}"] = value

    params = {
        "harness": first.harness,
        "harness_version": first.harness_version,
        "model": first.model,
        "reasoning_effort": first.reasoning_effort,
        "suite": first.suite,
        "suite_digest": first.suite_digest,
        "policy_digest": first.policy_digest,
        "variant": first.variant,
        "kit_commit": first.kit_commit,
        # The lock lists the planned trials; table rows also count excluded attempts.
        "attempts_per_task": max(Counter(t["task"]["name"] for t in all_lock_trials).values()) if all_lock_trials else None,
    }
    tags = {
        "harbor.run": run_id,
        "harbor.version": (lock.get("harbor") or {}).get("version"),
        "harbor.commit": (lock.get("harbor") or {}).get("git_commit_hash"),
        "exception_types": ",".join(sorted({r.exception_type for r in rows if r.exception_type})),
    }
    with mlflow.start_run(run_name=run_id, tags={k: v for k, v in {**tags, **extra_tags}.items() if v}) as run:
        mlflow.log_params({k: v for k, v in params.items() if v is not None})
        mlflow.log_metrics(metrics)
        for name in ("config.json", "lock.json", "result.json"):
            if job_dir and (job_dir / name).exists():
                mlflow.log_artifact(str(job_dir / name), "harbor")
    print(run_id, "logged as MLflow run", run.info.run_id, json.dumps(metrics))
    return True


if __name__ == "__main__":
    main()
