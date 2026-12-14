"""Report one locked comparison without changing either candidate's normal gate result."""

from __future__ import annotations

import json
import re
from uuid import uuid4

from cap_harbor.study_receipts import STUDY_LABEL_KEYS


def trial_identity(rows, signals, study, arm, comparison):
    """Require one runtime and one checksum per task across every trial, not just scored ones."""
    expected = {**study, "arm": arm, "comparison": comparison}
    digests = set()
    tasks = {}
    for row in rows:
        labels = signals[row.trial_id].labels or {}
        if row.harness == "command" and labels.get("byo_artifact_pinning") != "requirements_hashes":
            return None
        if any(not v or labels.get(k) != v for k, v in expected.items()):
            return None
        if not row.task_checksum or tasks.setdefault(row.task_name, row.task_checksum) != row.task_checksum:
            return None
        digests.add(tuple(labels.get(k) or "" for k in (
            "arm_config_digest", "byo_requirements_digest", "byo_wheelhouse_digest", "byo_config_digest", "byo_artifact_pinning",
        )))
    if len(digests) != 1:
        return None
    runtime, lock, wheels, config, pin = digests.pop()
    if not runtime or any(v and not re.fullmatch("[a-f0-9]{64}", v) for v in (runtime, lock, wheels, config)):
        return None
    if pin and (pin != "requirements_hashes" or not lock):
        return None
    return {"runtime": runtime, "requirements": lock, "wheelhouse": wheels, "config": config, "checksums": tasks}


def evaluate_pair(current, candidates, evaluate):
    """Run the existing judge read-only. Bind both copies to this exact evaluation, including on re-gate."""
    spec = current.get("study_latest_spec") or {}
    plan = spec.get("arms_plan") or {}
    pair = plan.get("report_pair")
    study = current.get("study_labels") or {}
    if not pair or study.get("study_run_kind") != "measurement" or current["card"].get("card.study_evidence_status") != "eligible":
        return {}
    comparison = current["run_id"]
    names = plan["candidate_arm_names"]
    if sorted(candidates) != sorted(f"{comparison}-{name}" for name in names):
        return {}
    reference, candidate = pair["reference"], pair["candidate"]
    if reference == candidate or any(names.count(name) != 1 for name in (reference, candidate)):
        return {}
    ref_id, cand_id = (f"{comparison}-{name}" for name in (reference, candidate))
    ref = evaluate(ref_id, None)
    if ref["verdict"] != "no_baseline" or ref.get("crashed") or ref["metrics"].get("gate/hack_trials"):
        return {}
    cand = evaluate(cand_id, ref_id)
    for report, arm in ((ref, reference), (cand, candidate)):
        if (report["card"].get("card.study_evidence_status") != "eligible"
                or report["card"].get("card.arm") != arm or report["card"].get("card.comparison") != comparison
                or any(not study.get(k) or report["study_labels"].get(k) != study[k] for k in STUDY_LABEL_KEYS)
                or not report.get("pair_identity") or report["study_latest_spec"] != spec):
            return {}
    left, right = ref["pair_identity"], cand["pair_identity"]
    if left["checksums"] != right["checksums"] or left["runtime"] == right["runtime"]:
        return {}
    card = cand["card"]
    rung = card["card.verdict"]
    if rung in {"incomplete", "not_tested", "broken"} or cand["baseline_run_ids"] != [ref_id]:
        return {}
    metrics = cand["metrics"]
    matched = len(card["differences"])
    if matched < 2:
        return {}
    result = {
        "id": uuid4().hex,
        "reference": reference, "candidate": candidate,
        "referenceRun": ref_id, "candidateRun": cand_id,
        "left": {k: v for k, v in left.items() if k != "checksums"},
        "right": {k: v for k, v in right.items() if k != "checksums"},
        "verdict": "better" if rung == "safe" and card["card.better"] == "true" else rung,
        "tasks": matched, "margin": cand["margin"],
        "delta": metrics["gate/delta"], "low": metrics.get("gate/ci_low"), "high": metrics.get("gate/ci_high"),
        "metrics": [{k: row[k] for k in (
            "metric_name", "direction", "unit", "ci_status", "n_tasks", "cand_trials", "baseline_trials",
            "baseline_mean", "arm_mean", "delta", "ci_low", "ci_high",
        )} for row in cand["metric_cis"]],
        "metricsUnavailable": bool(cand.get("metric_cis_error")),
    }
    payload = json.dumps(result, separators=(",", ":"), allow_nan=False)
    return {ref_id: payload, cand_id: payload}
