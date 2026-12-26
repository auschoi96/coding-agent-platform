"""Bind the structural verifier and the independent reference to the same submission.

Run in the trusted Job only, after Harbor returns and before the reader
lease closes. Never put a reference in either Sandbox or in an artifact.
"""
from __future__ import annotations

import os
import stat
from pathlib import Path

from cap_harbor import protected_answers as scorer
from cap_harbor.reader_policy import ReaderError, require


def _answer(trial: Path) -> bytes | None:
    # Harbor downloads the declared /app directory directly. Packing for
    # Volume storage happens later, after both setups have been verified.
    if any(not stat.S_ISDIR(os.lstat(d).st_mode) for d in (trial, trial / "artifacts", trial / "artifacts/app")):
        raise ReaderError("grader")
    try:
        fd = os.open(trial / "artifacts/app/answer.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as f:
        info = os.fstat(f.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "grader")
        return f.read(scorer.MAX_ANSWER_BYTES + 1)


def grade_submissions(w, grading, questions, plans, expected):
    """Return only task-bound booleans. Missing infrastructure is not a wrong answer."""
    from harbor.models.trial.result import TrialResult
    from pyspark.sql import SparkSession

    try:
        profile, version = grading
        answers, identities = {}, {}
        require(len(plans) == 2 and questions.keys() == {name.split("/")[-1] for name in expected})
        for plan in plans:
            for path in sorted(plan.local_out.glob("*/*/result.json")):
                require(not path.is_symlink() and path.resolve().is_relative_to(plan.local_out.resolve()))
                trial = TrialResult.model_validate_json(path.read_bytes())
                tid = str(trial.id)
                require(tid not in identities and expected[trial.task_name] == trial.task_checksum)
                identity = plan.arm.run_id, trial.task_name, trial.task_checksum
                identities[tid] = identity
                if trial.reward_valid:
                    rewards = trial.verifier_result.rewards
                    contract = 0 if integrity_failure(rewards) else rewards.get("metric.answer_correct")
                    require(contract in (0, 1) and rewards.get("reward") in (0, 1))
                    answer = _answer(path.parent) if contract else None
                    require(not contract or answer is not None)
                    answers[tid] = (trial.task_name.split("/")[-1], answer)
        require(answers)
        matched = scorer.matches(SparkSession.builder.getOrCreate(), profile, questions, version, answers, w=w)
        require(matched.keys() == answers.keys())
        return {key: (identity, matched.get(key), version) for key, identity in identities.items()}
    except Exception:
        pass
    raise ReaderError("grader")


def integrity_failure(rewards):
    return rewards.get("reward") == 0 and rewards.get("integrity") == 0


def apply_grades(rows, grades):
    """A match can never rescue a failed contract or an invalid trial."""
    require(len(rows) == len(grades) > 0 and {r["trial_id"] for r in rows} == grades.keys(), "grader")
    for row in rows:
        identity, matched, version = grades[row["trial_id"]]
        require(identity == (row["run_id"], row["task_name"], row["task_checksum"]), "grader")
        if not row["reward_valid"]:
            continue
        original = row["rewards"]
        # A failed integrity check may stop the verifier before it emits a
        # metric. Keep the finding for review and never give answer credit.
        contract = 0 if integrity_failure(original) else original.get("metric.answer_correct")
        require(type(matched) is bool and row["reward"] in (0, 1)
                and original["reward"] == row["reward"] and contract in (0, 1), "grader")
        accepted = float(bool(row["reward"] and contract and matched))
        row["labels"] = {**row["labels"], "protected_grade": "verified", "reference_version": str(version)}
        row["reward"] = accepted
        row["rewards"] = {**original, "reward": accepted, "metric.answer_correct": accepted}
