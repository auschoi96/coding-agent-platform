"""WP2.1 faithfulness check: how often the grader disagrees with a person, per setup. Report only.

After a measurement (the current run and its arms, or one run alone), sample graded attempts in cells (each setup x grader pass or fail:
20 per cell, a deterministic seed). Each sampled attempt becomes a record of the MLflow evaluation dataset
<catalog>.cap_evals.faithfulness_review and an item in the eval experiment's review queue faithfulness-review, which asks one question:
does the change do what the task asked, to the company's standard? The record holds the task's instruction and the change, scrubbed of
run, trial, comparison, model and arm ids and of tokens. It holds no grader verdict and no setup. Its sample_key is a hash of the trial
id, so the analysis joins each answer back to harbor_trials, which gives the setup and the grader's verdict.

Per setup: the false-pass rate (grader pass, person no, over the grader-pass answers) and the false-fail rate (grader fail, person yes,
over the grader-fail answers), each with an exact Clopper-Pearson 95% interval. Only human answers count. Unsure, unanswered and
automated answers are counted apart and never enter a rate. gate.py (--faithfulness-dataset) puts the summary on the run's gate row as
card.faithfulness (label_of) and never changes a verdict or a rung. Live traces are never read (#147).

Run as a script (the cap_faithfulness_sample Job): --run-id names the measured run; --dry-run plans the sample and writes nothing.
"""

import argparse
import difflib
import hashlib
import json
import math
import random
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

QUEUE = "faithfulness-review"
QUESTION = "faithfulness_verdict"
OPTIONS = ["yes", "no", "unsure"]
INSTRUCTION = (
    "Does the change do what the task asked, to the company's standard? yes: it does what was asked and is good enough to merge. "
    "no: it doesn't do what was asked, or it is wrong or unsafe. unsure: you can't tell from the task and the change."
)
QUESTIONS = ((QUESTION, OPTIONS, INSTRUCTION),)
GRADERS = ("pass", "fail")
PER_CELL = 20
ALPHA = 0.05
MIN_TERM_CHARS = 4
MAX_INSTRUCTION_CHARS = 20_000
MAX_DIFF_CHARS = 60_000


def sample_key(trial_id: str) -> str:
    """The record's key for an attempt: a hash of its trial id, so the record names no id and the analysis can still join it."""
    return hashlib.sha256(f"faithfulness:{trial_id}".encode()).hexdigest()[:32]


def grader_of(reward) -> str:
    return "pass" if reward is not None and reward >= 1 else "fail"


def setup_of(run_id: str, comparison_id: str | None, arm: str | None) -> str:
    """A run's setup: its arm label, else current for the comparison's own run (the same name gate.py gives card.arm)."""
    if arm:
        return str(arm)
    if comparison_id is None or run_id == comparison_id:
        return "current"
    return run_id.removeprefix(f"{comparison_id}-")


def _solve(f, target: float, *, increasing: bool) -> float:
    lo, hi = 0.0, 1.0
    for _ in range(200):
        mid = (lo + hi) / 2
        if (f(mid) < target) == increasing:
            lo = mid
        else:
            hi = mid
    return (lo + hi) / 2


def _pmf(k: int, n: int, p: float) -> float:
    return math.exp(math.lgamma(n + 1) - math.lgamma(k + 1) - math.lgamma(n - k + 1)
                    + k * math.log(p) + (n - k) * math.log1p(-p))


def clopper_pearson(x: int, n: int, alpha: float = ALPHA) -> tuple[float, float] | None:
    """The exact two-sided (1 - alpha) interval for x successes in n trials, by bisection on the binomial tails. Standard library only:
    the eval venv has no scipy. None when n is 0."""
    if n <= 0:
        return None
    if not 0 <= x <= n:
        raise ValueError(f"x={x} is outside 0..{n}")
    half = alpha / 2
    lo = 0.0 if x == 0 else _solve(lambda p: sum(_pmf(k, n, p) for k in range(x, n + 1)), half, increasing=True)
    hi = 1.0 if x == n else _solve(lambda p: sum(_pmf(k, n, p) for k in range(0, x + 1)), half, increasing=False)
    return lo, hi


def sample_cells(attempts: list[dict], setups, per_cell: int, seed: str) -> tuple[list[dict], dict[str, dict]]:
    """Draw up to per_cell attempts from each setup x grader cell, reproducibly: the same attempts and seed give the same sample. A short
    cell gives all it has, and its shortfall is recorded. `attempts` are the eligible ones (setup, grader, sample_key)."""
    if per_cell < 1:
        raise ValueError(f"per_cell must be >= 1, got {per_cell}")
    groups: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for a in attempts:
        groups[(a["setup"], a["grader"])].append(a)
    sampled, cells = [], {}
    for setup in sorted(setups):
        for grader in GRADERS:
            pool = sorted(groups.get((setup, grader), []), key=lambda a: a["sample_key"])
            k = min(per_cell, len(pool))
            sampled += random.Random(f"{seed}|{setup}|{grader}").sample(pool, k)
            cells[f"{setup}/{grader}"] = {"setup": setup, "grader": grader, "population": len(pool), "requested": per_cell,
                                          "sampled": k, "shortfall": per_cell - k}
    return sorted(sampled, key=lambda a: a["sample_key"]), cells


def scrub(text: str, terms) -> str:
    """Replace each identifying term that stands as a whole token (a run, trial, comparison, model or arm id), then the secret tokens."""
    from cap_harbor.integrity import redact

    for term in sorted({t for t in terms if isinstance(t, str) and len(t) >= MIN_TERM_CHARS}, key=len, reverse=True):
        text = re.sub(rf"(?<![\w.-]){re.escape(term)}(?![\w-])", "<redacted>", text)
    return redact(text)


def change_of(export: Path) -> list[tuple[str, str, str]]:
    """The attempt's change, from the quality export the from-pr and from-session verifiers save (verifier/quality/): one
    (status, path, unified diff) per changed file. A file that is binary, not UTF-8 or over quality.MAX_FILE_BYTES gets a placeholder,
    and at most that many bytes of it are read."""
    from cap_harbor import quality

    changes = []
    for line in (export / "changed.txt").read_text(encoding="utf-8").splitlines():
        if " " not in line:
            continue
        status, path = line.split(" ", 1)
        if not quality.inside_export(path):
            changes.append((status, path, f"Path outside the trial, not shown: {path}\n"))
            continue
        old, new = quality._lines(export / "base" / path), quality._lines(export / "agent" / path)
        if old is None or new is None:
            diff = f"Not shown (binary, not UTF-8, or larger than {quality.MAX_FILE_BYTES} bytes): {path}\n"
        else:
            diff = "\n".join(difflib.unified_diff(old, new, fromfile=f"a/{path}", tofile=f"b/{path}", lineterm="", n=3)) + "\n"
        changes.append((status, path, diff))
    return changes


def instruction_of(task_dir: Path | None) -> str | None:
    path = task_dir / "instruction.md" if task_dir is not None else None
    return path.read_text(encoding="utf-8", errors="replace") if path is not None and path.is_file() else None


def blind_record(*, key: str, instruction: str, changes: list[tuple[str, str, str]], terms, queued_at: str | None = None) -> dict:
    """The record a reviewer sees: the instruction and the change. It names no run, trial, comparison, model or arm, and no grader verdict."""
    diff = scrub("".join(d for _, _, d in changes), terms)
    inputs = {
        "sample_key": key,
        "instruction": scrub(instruction, terms)[:MAX_INSTRUCTION_CHARS],
        "changed_files": [{"status": s, "path": scrub(p, terms)} for s, p, _ in changes],
        "diff": diff[:MAX_DIFF_CHARS],
        "truncated": len(diff) > MAX_DIFF_CHARS,
    }
    if queued_at is not None:
        inputs["queued_at"] = queued_at
    return {"inputs": inputs}


def trial_exports(run_dir: Path, code_dir: Path | None) -> dict[str, tuple[Path, Path | None]]:
    """trial_id -> (its quality export folder, its task folder) for each counted trial of a run. A first attempt that was re-run
    (<run>/excluded/<trial>/) is left out."""
    out = {}
    for result in sorted(run_dir.glob("*/*/result.json")):
        if result.parent.parent.name == "excluded":
            continue
        r = json.loads(result.read_text(encoding="utf-8"))
        task = ((r.get("config") or {}).get("task") or {}).get("path")
        task_dir = None
        if task and code_dir is not None:
            task_dir = Path(task) if Path(task).is_absolute() else code_dir / task
        out[str(r["id"])] = (result.parent / "verifier" / "quality", task_dir)
    return out


def _trial_rows(spark, F, trials_table: str, *, run_ids=None, comparison: str | None = None) -> list[dict]:
    where = (F.col("labels").getItem("comparison") == comparison) if comparison else F.col("run_id").isin(list(run_ids or []))
    cols = ["run_id", "trial_id", "trial_name", "task_name", "reward", "reward_valid", "model", "variant", "suite_digest",
            F.col("labels").getItem("arm").alias("arm"), F.col("labels").getItem("comparison").alias("comparison")]
    return [r.asDict() for r in spark.table(trials_table).where(where).select(*cols).collect()]


def comparison_of(rows: list[dict]) -> str | None:
    """The comparison the rows belong to (labels.comparison is the current run's ID), when they name exactly one."""
    comparisons = {r["comparison"] for r in rows if r.get("comparison")}
    return next(iter(comparisons)) if len(comparisons) == 1 else None


def attempts_of(rows: list[dict], comparison_id: str | None) -> list[dict]:
    """The graded attempts of rows: setup, grader and sample_key. Ungraded trials (no reward, or reward not valid) are left out."""
    return [
        {"run_id": r["run_id"], "trial_id": str(r["trial_id"]), "setup": setup_of(r["run_id"], comparison_id, r.get("arm")),
         "grader": grader_of(r["reward"]), "sample_key": sample_key(str(r["trial_id"]))}
        for r in rows if r.get("reward_valid") and r.get("reward") is not None
    ]


def _answer_rank(rec: dict) -> tuple:
    """Which of a key's records counts: a person's answer over an automated one over none, then the later queued_at. Two records can share
    a key (a re-run queued it again), and the unanswered copy must never hide the person's answer."""
    from cap_harbor.review import is_human_answered_by

    answered = rec["value"] in OPTIONS
    return (answered and is_human_answered_by(rec["answered_by"]), answered, rec["queued_at"] or "")


def read_records(spark, F, dataset: str | None, keys) -> dict[str, dict]:
    """sample_key -> the record that counts for it (value, answered_by, queued_at), for the keys that have a record (see _answer_rank)."""
    if not dataset or not spark.catalog.tableExists(dataset):
        return {}
    wanted = set(keys)
    rows = spark.table(dataset).select(
        F.get_json_object("inputs", "$.sample_key").alias("sample_key"),
        F.get_json_object("inputs", "$.queued_at").alias("queued_at"),
        F.get_json_object("expectations", f"$.{QUESTION}.value").alias("value"),
        F.get_json_object("expectations", f"$.{QUESTION}.answered_by").alias("answered_by"),
    ).collect()
    out: dict[str, dict] = {}
    for r in rows:
        if r.sample_key not in wanted:
            continue
        cand = {"value": r.value, "answered_by": r.answered_by, "queued_at": r.queued_at}
        prev = out.get(r.sample_key)
        if prev is None or _answer_rank(cand) >= _answer_rank(prev):
            out[r.sample_key] = cand
    return out


def measurement_observations(spark, F, *, trials_table: str, dataset: str | None, run_id: str) -> dict:
    """The answers on a measurement's sampled attempts. A measurement is the runs labelled with the run's comparison (the current run and
    its arms), or the run alone. Only sampled attempts (those with a record) are observations."""
    from cap_harbor.review import is_human_answered_by

    own = _trial_rows(spark, F, trials_table, run_ids=[run_id])
    comparison_id = comparison_of(own)
    rows = _trial_rows(spark, F, trials_table, comparison=comparison_id) if comparison_id else own
    # None when the runs disagree on the suite digest: the gate omits the label rather than stop (see label_for_measurement).
    digests = {r["suite_digest"] for r in rows}
    suite_digest = next(iter(digests)) if len(digests) == 1 else None
    attempts = attempts_of(rows, comparison_id)
    records = read_records(spark, F, dataset, [a["sample_key"] for a in attempts])
    observations = [
        {"measurement": comparison_id or run_id, "suite_digest": suite_digest, "sample_key": a["sample_key"],
         "setup": a["setup"], "grader": a["grader"], "value": records[a["sample_key"]]["value"],
         "human": is_human_answered_by(records[a["sample_key"]]["answered_by"])}
        for a in attempts if a["sample_key"] in records
    ]
    return {"measurement": comparison_id or run_id, "comparison_id": comparison_id, "suite_digest": suite_digest,
            "observations": observations}


def _outcome(o: dict) -> str:
    if o["value"] not in OPTIONS:
        return "unanswered"
    return o["value"] if o["human"] else "automated"


def summarize(observations) -> dict[str, dict]:
    """Per setup: the false-pass and false-fail counts with their exact intervals, the human answers that count, and the answers counted
    apart (unsure, unanswered, automated). A false pass is a grader pass the person marked no, over the grader passes answered; a false fail
    is a grader fail the person marked yes, over the grader fails answered."""
    observations = list(observations)
    counts = Counter((o["setup"], o["grader"], _outcome(o)) for o in observations)
    sampled = Counter(o["setup"] for o in observations)
    out = {}
    for setup in sorted(sampled):
        def c(grader: str, outcome: str) -> int:
            return counts[(setup, grader, outcome)]
        fp, fp_n = c("pass", "no"), c("pass", "yes") + c("pass", "no")
        fn, fn_n = c("fail", "yes"), c("fail", "yes") + c("fail", "no")
        out[setup] = {
            "sampled": sampled[setup], "human": fp_n + fn_n,
            "unsure": c("pass", "unsure") + c("fail", "unsure"),
            "unanswered": c("pass", "unanswered") + c("fail", "unanswered"),
            "automated": c("pass", "automated") + c("fail", "automated"),
            "fp": fp, "fp_n": fp_n, "fp_ci": clopper_pearson(fp, fp_n),
            "fn": fn, "fn_n": fn_n, "fn_ci": clopper_pearson(fn, fn_n),
        }
    return out


def label_for_measurement(spark, F, *, dataset: str | None, trials_table: str, run_id: str) -> str | None:
    """card.faithfulness for the measurement run_id belongs to (see label_of). None when nothing was sampled or the runs don't share one
    suite digest."""
    found = measurement_observations(spark, F, trials_table=trials_table, dataset=dataset, run_id=run_id)
    if not found["observations"] or found["suite_digest"] is None:
        return None
    return label_of(summarize(found["observations"]))


def pooled(observations) -> dict[str, dict]:
    """summarize over several measurements of one suite. Refused across suite digests: different tasks or graders are not one instrument."""
    observations = list(observations)
    digests = {o["suite_digest"] for o in observations}
    if len(digests) > 1:
        raise ValueError(f"measurements of {len(digests)} suite digests can't be pooled; pool within one suite digest")
    unique = {(o["measurement"], o["sample_key"]): o for o in observations}
    return summarize(unique.values())


def _ci(interval: tuple[float, float] | None) -> str:
    return "na" if interval is None else f"{interval[0]:.3f}-{interval[1]:.3f}"


def _clean(name: str) -> str:
    return re.sub(r"[;|=\s]", "_", name)


def label_of(summary: dict[str, dict]) -> str | None:
    """card.faithfulness: one group per setup, groups joined by " | ", keys joined by ";" in this order:
    setup, sampled (records), human (counted yes or no answers), unsure, unanswered, automated (non-human answers, never counted),
    fp=<false passes>/<grader-pass answers>, fp_ci=<lo>-<hi> (95% Clopper-Pearson, fractions; na when no answers),
    fn=<false fails>/<grader-fail answers>, fn_ci=<lo>-<hi>. None (the label is omitted) when no attempt of the measurement was sampled;
    a sampled but unanswered measurement reads human=0 with na intervals, so a pending review shows as pending."""
    if not summary:
        return None
    groups = []
    for setup in sorted(summary):
        s = summary[setup]
        groups.append(";".join([
            f"setup={_clean(setup)}", f"sampled={s['sampled']}", f"human={s['human']}", f"unsure={s['unsure']}",
            f"unanswered={s['unanswered']}", f"automated={s['automated']}", f"fp={s['fp']}/{s['fp_n']}", f"fp_ci={_ci(s['fp_ci'])}",
            f"fn={s['fn']}/{s['fn_n']}", f"fn_ci={_ci(s['fn_ci'])}",
        ]))
    return " | ".join(groups)


def identifying_terms(rows: list[dict]) -> list[str]:
    terms = set()
    for r in rows:
        terms |= {r.get("run_id"), r.get("trial_id"), r.get("trial_name"), r.get("comparison"), r.get("model"), r.get("variant"),
                  r.get("arm")}
    return sorted(t for t in terms if isinstance(t, str) and t)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--run-id", required=True, help="The measured run (job-<id>); its measurement is the runs labelled with its comparison")
    p.add_argument("--trials-table", required=True, help="cap_evals.harbor_trials")
    p.add_argument("--volume", required=True, help="/Volumes/<catalog>/cap_evals/harbor_runs")
    p.add_argument("--code-dir", required=True, help="evals/harbor, for the task folders and the cap_harbor package")
    p.add_argument("--dataset", required=True, help="<catalog>.cap_evals.faithfulness_review")
    p.add_argument("--experiment", required=True)
    p.add_argument("--reviewers", default="", help="Comma-separated users assigned to the review queue")
    p.add_argument("--per-cell", type=int, default=PER_CELL, help="Attempts per setup x grader cell (default 20)")
    p.add_argument("--seed", default="", help="The sample's seed (empty: the run ID)")
    p.add_argument("--pool-run-ids", default="", help="Current runs of other measurements of the same suite, to pool the report with")
    p.add_argument("--dry-run", choices=("true", "false"), default="false", help="Plan the sample and print it; write nothing")
    a = p.parse_args()
    if a.per_cell < 1:
        p.error("--per-cell must be >= 1")
    sys.path.insert(0, a.code_dir)

    from cap_harbor.review import bound_retries, dataset_for

    bound_retries()
    from pyspark.sql import SparkSession
    from pyspark.sql import functions as F

    from cap_harbor.session_review import enqueue_value_sample_batched

    spark = SparkSession.builder.getOrCreate()
    spark.conf.set("spark.sql.session.timeZone", "UTC")
    dry_run = a.dry_run == "true"
    volume, code_dir = Path(a.volume), Path(a.code_dir)

    own = _trial_rows(spark, F, a.trials_table, run_ids=[a.run_id])
    if not own:
        raise RuntimeError(f"{a.run_id} has no trials in {a.trials_table}")
    comparison_id = comparison_of(own)
    rows = _trial_rows(spark, F, a.trials_table, comparison=comparison_id) if comparison_id else own
    digests = {r["suite_digest"] for r in rows}
    if len(digests) != 1:
        raise RuntimeError(f"{comparison_id or a.run_id} spans {len(digests)} suite digests; a measurement has one")

    exports: dict[str, tuple[Path, Path | None]] = {}
    for run_id in sorted({r["run_id"] for r in rows}):
        exports.update(trial_exports(volume / run_id, code_dir))
    graded = attempts_of(rows, comparison_id)
    setups = {setup_of(r["run_id"], comparison_id, r.get("arm")) for r in rows}
    skipped: Counter = Counter()
    eligible = []
    for att in graded:
        export, task_dir = exports.get(att["trial_id"], (None, None))
        if export is None or not (export / "changed.txt").is_file():
            skipped["no_change_export"] += 1
        elif instruction_of(task_dir) is None:
            skipped["no_instruction"] += 1
        else:
            eligible.append({**att, "export": export, "task_dir": task_dir})
    seed = a.seed or a.run_id
    sampled, cells = sample_cells(eligible, setups, a.per_cell, seed)

    # A sampled attempt already in the dataset keeps its record and any answer: a re-run with the same seed queues only the new ones.
    existing = read_records(spark, F, a.dataset, [att["sample_key"] for att in sampled])
    new = [att for att in sampled if att["sample_key"] not in existing]
    report = {
        "run_id": a.run_id, "comparison_id": comparison_id, "suite_digest": next(iter(digests)), "per_cell": a.per_cell, "seed": seed,
        "graded": len(graded), "eligible": len(eligible), "skipped": dict(skipped), "cells": cells,
        "sampled": len(sampled), "already_in_dataset": len(sampled) - len(new), "to_queue": len(new), "dry_run": dry_run,
    }
    reviewers = [u.strip() for u in a.reviewers.split(",") if u.strip()]
    if not dry_run:
        import mlflow

        terms = identifying_terms(rows)
        queued_at = datetime.now(timezone.utc).isoformat()
        records = [
            blind_record(key=att["sample_key"], instruction=instruction_of(att["task_dir"]) or "", changes=change_of(att["export"]),
                         terms=terms, queued_at=queued_at)
            for att in new
        ]
        mlflow.set_tracking_uri("databricks")
        experiment_id = mlflow.set_experiment(a.experiment).experiment_id
        dataset = dataset_for(a.dataset, experiment_id, spark, reviewers)
        added, n, queues = enqueue_value_sample_batched(
            dataset, records, [att["sample_key"] for att in new], experiment_id, reviewers,
            base_queue_name=QUEUE, key="sample_key", questions=QUESTIONS,
        ) if new else (0, 0, [])
        report["queued"] = {"items": added, "records": n, "queues": [{"name": q, "queue_id": qid, "items": c} for q, qid, c in queues]}
        manifest_dir = volume / a.run_id / "faithfulness"
        manifest_dir.mkdir(parents=True, exist_ok=True)
        (manifest_dir / "sample_manifest.json").write_text(json.dumps(report, indent=2, sort_keys=True, default=str) + "\n", encoding="utf-8")

    if a.pool_run_ids.split():
        observations = measurement_observations(spark, F, trials_table=a.trials_table, dataset=a.dataset, run_id=a.run_id)["observations"]
        for other in a.pool_run_ids.split():
            observations += measurement_observations(spark, F, trials_table=a.trials_table, dataset=a.dataset, run_id=other)["observations"]
        report["pooled"] = pooled(observations)
    print(json.dumps(report, indent=2, sort_keys=True, default=str))


if __name__ == "__main__":
    main()
