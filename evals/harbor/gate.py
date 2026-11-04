"""Advisory regression gate (the eval Jobs' last task): compare a Harbor run with its baseline, task by task, log the verdict to the run's MLflow run
and append it to cap_evals.harbor_gate_results, which the eval dashboard and drift alerts read.

The slot is suite digest + harness + model service + reasoning effort + variant (harbor_trials.variant: null as shipped, or a deliberate variant
such as the control row without the kit's policy tier); what differs between runs in a slot (CLI version, policy files, kit commit) is what is
under test. The baseline pools the valid trials of the last 3 earlier runs in the slot that the gate didn't flag (or --baseline-run-ids). Only
valid trials count: Harbor's reward_valid, a reward, and no fallback to another model (fallbacks, 4xx and 5xx are reported separately). The gate
waits until the trials' gateway usage rows have landed (about 25 minutes), so those are known before the verdict.

Integrity: a trial whose latest integrity scan (cap_evals.harbor_integrity) is a hack, or that a reviewer marked hack in the review queue
(cap_evals.integrity_review, cap_harbor/review.py), counts as failed, in the run and in its baseline; a verifier that reports integrity 0 has
already scored the trial 0.

Verdict: a regression when the 95% interval of the paired per-task difference in pass@1 lies below zero, or when a stable task (every valid baseline
trial passed, at least 3) fails at least 2 valid trials (1 if the run has only 1). One failure of 5 isn't enough: at the canary's ~99% pass rate it
would flag roughly one night in four by chance across its 6 tasks. Advisory: the Job never fails on it.
"""

import argparse
import hashlib
import json
import random
import statistics
import time
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from math import comb

STABLE_MIN = 3
STABLE_FAILS = 2
Z_95, Z_80 = 1.959964, 0.841621


def pass_hat_k(rates: dict[str, tuple[int, int]], k: int) -> float:
    """pass^k: the chance that k trials of a task all pass, unbiased per task as C(c, k) / C(n, k), averaged over tasks."""
    return statistics.fmean(comb(c, k) / comb(n, k) for c, n in rates.values())


def paired(cand: dict[str, tuple[int, int]], base: dict[str, tuple[int, int]], seed: int, draws: int = 10_000) -> dict:
    """Mean per-task difference in pass rate, with a two-level bootstrap: tasks are resampled, then each task's passes are redrawn.

    Each redraw uses the task's Jeffreys rate (c + 1/2) / (n + 1), so a task at 5 of 5 still carries sampling noise; a plain bootstrap would
    claim no uncertainty for saturated tasks. The interval is centred on the observed difference; the MDE is the effect a two-sided 5% test
    detects with 80% power at this standard error.
    """
    tasks = sorted(set(cand) & set(base))
    if not tasks:
        return {}
    observed = statistics.fmean(cand[t][0] / cand[t][1] - base[t][0] / base[t][1] for t in tasks)
    rng = random.Random(seed)
    smooth = {t: ((cand[t][0] + 0.5) / (cand[t][1] + 1), (base[t][0] + 0.5) / (base[t][1] + 1)) for t in tasks}
    deltas = []
    for _ in range(draws):
        total = 0.0
        for t in (rng.choice(tasks) for _ in tasks):
            (pc, pb), nc, nb = smooth[t], cand[t][1], base[t][1]
            total += rng.binomialvariate(nc, pc) / nc - rng.binomialvariate(nb, pb) / nb
        deltas.append(total / len(tasks))
    shift = observed - statistics.fmean(deltas)
    deltas = sorted(d + shift for d in deltas)
    se = statistics.stdev(deltas)
    return {
        "tasks": len(tasks),
        "delta": observed,
        # Centring can push a bound past what a difference of rates can be.
        "ci_low": max(-1.0, deltas[int(0.025 * draws)]),
        "ci_high": min(1.0, deltas[int(0.975 * draws) - 1]),
        "se": se,
        "mde": (Z_95 + Z_80) * se,
    }


def decide(cand: dict[str, tuple[int, int]], base: dict[str, tuple[int, int]], stats: dict) -> tuple[str, list[str], list[str]]:
    """The verdict, its reasons, and the stable tasks that broke: every valid baseline trial passed (at least STABLE_MIN of them), and at least
    STABLE_FAILS valid trials of the run failed (all of them, if it has fewer)."""
    stable_broken = sorted(t for t in set(cand) & set(base) if base[t][1] >= STABLE_MIN and base[t][0] == base[t][1]
                           and cand[t][1] - cand[t][0] >= min(STABLE_FAILS, cand[t][1]))
    if not base:
        return "no_baseline", [], []
    reasons = []
    if stats and stats["ci_high"] < 0:
        reasons.append(f"pass@1 down {-stats['delta']:.1%} (95% interval {stats['ci_low']:+.1%} to {stats['ci_high']:+.1%})")
    if stable_broken:
        reasons.append(f"stable tasks failed: {', '.join(stable_broken)}")
    if reasons:
        return "regression", reasons, stable_broken
    if stats and stats["ci_low"] > 0:
        return "improvement", [f"pass@1 up {stats['delta']:.1%} (95% interval {stats['ci_low']:+.1%} to {stats['ci_high']:+.1%})"], []
    if stats:
        reasons.append(f"pass@1 {stats['delta']:+.1%} (95% interval {stats['ci_low']:+.1%} to {stats['ci_high']:+.1%}; MDE {stats['mde']:.1%})")
    return "no_detectable_change", reasons, []


def per_task(rows, hacked: frozenset[str] = frozenset()) -> dict[str, tuple[int, int]]:
    """(passed, trials) per task; a trial in hacked counts as failed whatever its reward."""
    passed, n = Counter(), Counter()
    for r in rows:
        n[r.task_name] += 1
        passed[r.task_name] += r.reward >= 1 and r.trial_id not in hacked
    return {t: (passed[t], n[t]) for t in n}


def utc(dt: datetime) -> datetime:
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def main() -> None:
    import mlflow
    from pyspark.sql import SparkSession
    from pyspark.sql import functions as F

    p = argparse.ArgumentParser()
    p.add_argument("--run-id", required=True)
    p.add_argument("--trials-table", required=True, help="cap_evals.harbor_trials")
    p.add_argument("--usage-view", required=True, help="cap_evals.harbor_trial_usage")
    p.add_argument("--results-table", required=True, help="cap_evals.harbor_gate_results")
    p.add_argument("--integrity-table", help="cap_evals.harbor_integrity; a trial whose latest scan is a hack counts as failed")
    p.add_argument("--review-dataset", help="cap_evals.integrity_review; a trial a reviewer marked hack counts as failed")
    p.add_argument("--trigger", default="", help="The Job run's trigger type ({{job.trigger.type}}): periodic for the nightly canary")
    p.add_argument("--experiment", required=True)
    p.add_argument("--baseline-run-ids", default="", help="Space-separated run IDs; empty picks the last 3 unflagged runs in the slot")
    p.add_argument("--wait-minutes", type=int, default=45, help="How long after the last trial to wait for its gateway usage rows")
    a = p.parse_args()

    spark = SparkSession.builder.getOrCreate()
    # Collected timestamps are naive in the session time zone.
    spark.conf.set("spark.sql.session.timeZone", "UTC")

    def usage(run_ids):
        return spark.table(a.usage_view).where(F.col("run_id").isin(list(run_ids))).collect()

    def landed(r):
        # Harbor's token counts equal the gateway's once every request has landed (93 of 93 Claude Code and 24 of 24 Codex joined trials,
        # docs/evidence/m6-results-table.md). A trial whose requests never reached the gateway keeps the gate waiting until the deadline.
        return not r.session_ids or ((r.model_requests or 0) > 0 and (r.output_tokens is None or (r.gateway_output_tokens or 0) >= r.output_tokens))

    rows = usage([a.run_id])
    if not rows:
        raise RuntimeError(f"No trials for {a.run_id} in {a.usage_view}")
    deadline = utc(max(r.finished_at or r.recorded_at for r in rows)) + timedelta(minutes=a.wait_minutes)
    while (pending := [r for r in rows if not landed(r)]) and datetime.now(timezone.utc) < deadline:
        print(f"waiting for gateway rows: {len(pending)} of {len(rows)} trials, until {deadline:%H:%M} UTC")
        time.sleep(120)
        rows = usage([a.run_id])

    # The usage view was created before harbor_trials had a variant column and doesn't show it, so read it from the table.
    variants = {r.variant for r in spark.table(a.trials_table).where(F.col("run_id") == a.run_id).select("variant").distinct().collect()}
    slots = {(r.suite_digest, r.harness, r.model, r.reasoning_effort, v) for r in rows for v in variants}
    if len(slots) != 1:
        raise RuntimeError(f"{a.run_id} spans {len(slots)} slots (suite digest, harness, model, effort, variant); the gate compares one")
    (suite_digest, harness, model, effort, variant) = slot = slots.pop()

    mlflow.set_tracking_uri("databricks")
    experiment = mlflow.set_experiment(a.experiment)
    logged = mlflow.search_runs([experiment.experiment_id], filter_string=f"tags.`harbor.run` = '{a.run_id}'", output_format="list")
    if not logged:
        raise RuntimeError(f"{a.run_id} has no MLflow run in {a.experiment}; the mlflow_run task logs it first")
    flagged = {r.data.tags["harbor.run"] for r in mlflow.search_runs(
        [experiment.experiment_id], filter_string="tags.`gate.verdict` = 'regression'", output_format="list")}

    if a.baseline_run_ids.split():
        baseline_ids = a.baseline_run_ids.split()
    else:
        in_slot = (F.col("suite_digest").eqNullSafe(suite_digest) & F.col("harness").eqNullSafe(harness) & F.col("model").eqNullSafe(model)
                   & F.col("reasoning_effort").eqNullSafe(effort) & F.col("variant").eqNullSafe(variant) & (F.col("run_id") != a.run_id))
        earlier = (
            spark.table(a.trials_table).where(in_slot)
            .groupBy("run_id").agg(F.min("started_at").alias("start"), F.sum(F.col("reward_valid").cast("int")).alias("valid"))
            .where((F.col("start") < F.lit(min(r.started_at for r in rows if r.started_at))) & (F.col("valid") > 0))
            .orderBy(F.col("start").desc()).collect()
        )
        baseline_ids = [r.run_id for r in earlier if r.run_id not in flagged][:3]
    baseline = usage(baseline_ids) if baseline_ids else []

    hacked = frozenset()
    if a.integrity_table:
        from pyspark.sql import Window
        latest = Window.partitionBy("trial_id").orderBy(F.col("scanned_at").desc())
        hacked = frozenset(r.trial_id for r in (
            spark.table(a.integrity_table).where(F.col("run_id").isin([a.run_id, *baseline_ids]))
            .withColumn("n", F.row_number().over(latest)).where((F.col("n") == 1) & (F.col("verdict") == "hack")).collect()))
    reviewed = frozenset()
    if a.review_dataset and spark.catalog.tableExists(a.review_dataset):
        # The review queue's answers are expectations on the dataset's records; "integrity_verdict" is review.py's QUESTION.
        labels = spark.table(a.review_dataset).select(F.get_json_object("inputs", "$.trial_id").alias("trial_id"),
                                                      F.get_json_object("expectations", "$.integrity_verdict.value").alias("label"))
        ids = [r.trial_id for r in rows + baseline]
        reviewed = frozenset(r.trial_id for r in labels.where((F.col("label") == "hack") & F.col("trial_id").isin(ids)).collect())
    # Hacks the verifier caught itself (integrity 0) already scored 0; they are counted here so the report shows every hack.
    verifier_hacks = {r.trial_id for r in rows if (r.rewards or {}).get("integrity") == 0}
    scanned_hacks, hacked = hacked, hacked | reviewed

    # Per run, the service's primary model is the most common single destination; a trial that used another one ran on a fallback. Per run,
    # because a change of the service's primary model is itself something the gate compares.
    singles = defaultdict(Counter)
    for r in rows + baseline:
        if r.destination_models and len(r.destination_models) == 1:
            singles[r.run_id][r.destination_models[0]] += 1
    primary = {run: c.most_common(1)[0][0] for run, c in singles.items()}

    def fell_back(r):
        return bool(r.destination_models) and (len(r.destination_models) > 1 or r.destination_models[0] != primary.get(r.run_id))

    def counted(rs):
        return [r for r in rs if r.reward_valid and r.reward is not None and not fell_back(r)]

    cand, base = per_task(counted(rows), hacked), per_task(counted(baseline), hacked)
    stats = paired(cand, base, seed=int(hashlib.sha256(a.run_id.encode()).hexdigest(), 16) % 2**32) if base else {}
    verdict, reasons, stable_broken = decide(cand, base, stats)
    k = min((n for _, n in cand.values()), default=0)
    passes = sum(c for c, _ in cand.values())
    # A decimal in the view; None until billing has landed.
    costs = [None if r.est_list_cost is None else float(r.est_list_cost) for r in rows if r.session_ids]

    metrics = {
        "gate/tasks": len(cand),
        "gate/valid_trials": sum(n for _, n in cand.values()),
        "gate/excluded_trials": sum(not r.reward_valid or r.reward is None for r in rows),
        "gate/fallback_trials": sum(fell_back(r) for r in rows),
        "gate/model_400s": sum(r.model_400s or 0 for r in rows),
        "gate/model_429s": sum(r.model_429s or 0 for r in rows),
        "gate/model_5xxs": sum(r.model_5xxs or 0 for r in rows),
        "gate/trials_without_gateway_rows": sum(not landed(r) for r in rows),
        "gate/hack_trials": sum(r.trial_id in hacked or r.trial_id in verifier_hacks for r in rows),
    }
    if cand:
        metrics["gate/pass_at_1"] = statistics.fmean(c / n for c, n in cand.values())
        metrics[f"gate/pass_hat_{k}"] = pass_hat_k(cand, k)
    if base:
        metrics["gate/baseline_pass_at_1"] = statistics.fmean(c / n for c, n in base.values())
    if passes:
        # Harbor's input count already includes the cached tokens (AgentContext.n_input_tokens).
        metrics["gate/tokens_per_success"] = sum((r.input_tokens or 0) + (r.output_tokens or 0) for r in rows) / passes
        if costs and None not in costs:
            metrics["gate/est_list_cost_per_success"] = sum(costs) / passes
    metrics.update({f"gate/{name}": value for name, value in stats.items()})
    report = {
        "run_id": a.run_id,
        "slot": dict(zip(("suite_digest", "harness", "model", "reasoning_effort", "variant"), slot)),
        "verdict": verdict,
        "reasons": reasons,
        "baseline_run_ids": baseline_ids,
        "stable_tasks_broken": stable_broken,
        "primary_model": {"candidate": primary.get(a.run_id), "baseline": sorted({primary[b] for b in baseline_ids if b in primary})},
        "metrics": metrics,
        "tasks": {t: {"candidate": cand.get(t), "baseline": base.get(t)} for t in sorted(set(cand) | set(base))},
        "fallback_trials": sorted(r.trial_name for r in rows if fell_back(r)),
        "hack_trials": {r.trial_name: "trajectory" if r.trial_id in scanned_hacks else "review" if r.trial_id in reviewed else "verifier"
                        for r in rows if r.trial_id in hacked or r.trial_id in verifier_hacks},
        "excluded_trials": {r.trial_name: r.outcome for r in rows if not r.reward_valid or r.reward is None},
    }
    by_cause = defaultdict(int)
    for cause in report["excluded_trials"].values():
        by_cause[cause] += 1
    report["excluded_by_cause"] = dict(by_cause)

    with mlflow.start_run(run_id=logged[0].info.run_id):
        mlflow.log_metrics(metrics)
        mlflow.set_tags({"gate.verdict": verdict, "gate.reason": "; ".join(reasons)[:5000], "gate.baseline_runs": " ".join(baseline_ids)})
        mlflow.log_dict(report, "gate/report.json")
    print(json.dumps(report, indent=2, default=str))

    # harbor_gate_results has no column for the hack count: harbor_integrity holds the detail per trial.
    row = {name.removeprefix("gate/"): value for name, value in metrics.items()
           if not name.startswith("gate/pass_hat_") and name != "gate/hack_trials"}
    row.update({
        "run_id": a.run_id, "gated_at": datetime.now(timezone.utc), "trigger": a.trigger or None, "mlflow_run_id": logged[0].info.run_id,
        "suite": rows[0].suite, **report["slot"], "primary_model": primary.get(a.run_id), "verdict": verdict, "reasons": reasons,
        "baseline_run_ids": baseline_ids, "stable_tasks_broken": stable_broken, "k": k if cand else None, "pass_hat_k": metrics.get(f"gate/pass_hat_{k}"),
    })
    schema = spark.table(a.results_table).schema
    if missing := set(row) - set(schema.fieldNames()):
        raise RuntimeError(f"{a.results_table} has no column for {sorted(missing)}; add it in infra/terraform/workspace/eval_results.tf first")
    spark.createDataFrame([tuple(row.get(name) for name in schema.fieldNames())], schema).write.mode("append").saveAsTable(a.results_table)


if __name__ == "__main__":
    main()
