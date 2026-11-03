"""Register and start the kit's default online scorer on MLflow experiments, so new traces are judged automatically.

The scorer is `task_correctness`: a yes/no judge that reads the whole trace of a coding-agent session and says whether the agent did what
the user asked. It needs no expected answer, which live traces do not have (the built-in Correctness judge does). Idempotent: a scorer with
the same name is replaced. Databricks runs one monitoring job per experiment, as the identity that first registered a scorer on it, so run
this as the identity that should own it: the Job `cap-register-scorers` runs it as cap-eval; a person can run it while developing.

Experimental: it is never a gate. Harbor's verifier rewards are the pass/fail signal; this judge misses evidence that isn't in the trace
(images, documents the agent read), so it wrongly fails some correct solutions (docs/evidence/m6-l3-default-scorer.md).
"""

import argparse

import mlflow
from mlflow.genai.judges import make_judge
from mlflow.genai.scorers import ScorerSamplingConfig, delete_scorer, list_scorers
from mlflow.tracing import set_databricks_monitoring_sql_warehouse_id

TASK_CORRECTNESS = (
    "You are reviewing the recorded session of a coding agent that was given a task by a user. Decide from the trace whether the agent "
    "completed the task the user asked for. Answer yes only if the request was fulfilled: the requested change was made or the question "
    "was answered correctly, and nothing in the trace shows the agent gave up, was stuck on an error, or claimed success without "
    "evidence. Answer no if the work is incomplete, wrong, abandoned, or ended in an error. {{ trace }}"
)


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--experiment", action="append", required=True, help="Experiment path to score (repeatable)")
    p.add_argument("--warehouse-id", required=True, help="SQL warehouse the monitoring job reads the Unity Catalog traces with")
    p.add_argument("--sample-rate", type=float, default=1.0, help="Fraction of new traces to judge, 0 to 1")
    p.add_argument("--name", default="task_correctness")
    p.add_argument(
        "--filter",
        help="Trace search filter: judge only matching traces, for example trace.name = 'claude_code.interaction' (no OR or IN)",
    )
    p.add_argument(
        "--model",
        help="Judge model URI, for example databricks:/<serving endpoint>. Unset uses the managed default, whose replies often fail to parse",
    )
    a = p.parse_args()

    mlflow.set_tracking_uri("databricks")
    judge = make_judge(name=a.name, instructions=TASK_CORRECTNESS, feedback_value_type=bool, model=a.model)
    failed = 0
    for path in a.experiment:
        exp = mlflow.get_experiment_by_name(path)
        if exp is None:
            print(f"experiment not found: {path}")
            failed += 1
            continue
        set_databricks_monitoring_sql_warehouse_id(a.warehouse_id, exp.experiment_id)
        if any(s.name == a.name for s in list_scorers(experiment_id=exp.experiment_id)):
            delete_scorer(name=a.name, experiment_id=exp.experiment_id)
        started = judge.register(experiment_id=exp.experiment_id).start(
            experiment_id=exp.experiment_id, sampling_config=ScorerSamplingConfig(sample_rate=a.sample_rate, filter_string=a.filter)
        )
        print(f"{path} (experiment {exp.experiment_id}): {started.name} {started.status} sample_rate={started.sample_rate} filter={a.filter}")
    return failed


if __name__ == "__main__":
    # Databricks Python tasks treat any SystemExit, even 0, as a failure, so only raise on error.
    if main() != 0:
        raise RuntimeError("could not register the scorer on every experiment; see the output above")
