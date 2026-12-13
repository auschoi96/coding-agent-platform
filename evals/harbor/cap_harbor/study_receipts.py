"""Studio Phase 4 (P4-2): Pre-registered study digest verification & append-only calibration receipts.

Verifies `value_card_digest` (Step 3 lock) and `study_lock_digest` (Step 7 lock) against the latest revision in
`<catalog>.cap_evals.study_specs_v1` (read-only), surfaces explicit `plan_check` warnings on any mismatch or unsealed
study, and appends immutable Step 8 calibration receipts to `<catalog>.cap_evals.study_calibration_v1` (append-only,
ZERO `UPDATE` or `DELETE` SQL; writer validates strictly against the 16-column Phase 0 schema and refuses unknown keys).
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from typing import Any

STUDY_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
DIGEST_HEX_RE = re.compile(r"^[0-9a-f]{64}$")

# Exact 16-column Phase 0 schema from infra/terraform/workspace/eval_results.tf (bf941fa8).
STUDY_CALIBRATION_COLUMNS: tuple[str, ...] = (
    "calibration_id",
    "study_id",
    "value_card_digest",
    "study_lock_digest",
    "suite_digest",
    "known_answer_job_run_id",
    "known_answer_fp_upper_bound",
    "known_answer_reference_pass",
    "known_answer_nop_pass",
    "gate_cal_run_id",
    "aa_verdict",
    "known_bad_verdict",
    "known_good_verdict",
    "overall_trust_status",
    "recorded_at",
    "recorded_by",
)
STUDY_CALIBRATION_COLUMN_SET: frozenset[str] = frozenset(STUDY_CALIBRATION_COLUMNS)
STUDY_CALIBRATION_NOT_NULL: frozenset[str] = frozenset({
    "calibration_id",
    "study_id",
    "value_card_digest",
    "study_lock_digest",
    "suite_digest",
    "overall_trust_status",
    "recorded_at",
    "recorded_by",
})
TRUST_STATUSES: frozenset[str] = frozenset({"pass", "warn", "fail"})

# Canonical P4-1 non-circular calibration arm names (`bundles/admin/app/server/actions/broker.ts`).
CAL_ARM_AA = "aa-null"
CAL_ARM_KNOWN_BAD = "known-bad"
CAL_ARM_KNOWN_GOOD = "known-good-oracle-hint"

_AA_OK_VERDICTS = frozenset({"safe", "no_breakage", "inconclusive", "no_detectable_change", "pass"})
_AA_FAIL_VERDICTS = frozenset({"worse", "better", "broken", "regression", "improvement"})
_KNOWN_BAD_DETECTED = frozenset({"worse", "broken", "regression"})
_KNOWN_BAD_MISSED = frozenset({"safe", "better", "pass", "improvement"})
_KNOWN_GOOD_WARN = frozenset({"worse", "broken", "incomplete", "regression"})


class StudyTableError(RuntimeError):
    """Raised when `study_id` is set and `study_specs_v1` / `study_calibration_v1` is missing or unreadable."""


def _field(row: Any, key: str) -> Any:
    return row.get(key) if isinstance(row, dict) else getattr(row, key, None)


def _short(digest: str | None) -> str:
    if not digest:
        return "none"
    s = str(digest).strip()
    return f"{s[:12]}..." if len(s) > 12 else s


def load_latest_study_spec(spark, F, specs_table: str, study_id: str) -> dict[str, Any] | None:
    """Read the latest immutable revision for `study_id` from `cap_evals.study_specs_v1`.

    Raises `StudyTableError` if `specs_table` is missing or unreadable (never crashes opaquely or silently passes).
    """
    if not specs_table or not str(specs_table).strip():
        raise StudyTableError(
            f"--study-specs-table is required when study_id={study_id!r} is set "
            "(cannot verify pre-registered value_card_digest / study_lock_digest without study_specs_v1)"
        )
    try:
        rows = spark.table(specs_table).where(F.col("study_id") == study_id).collect()
    except Exception as exc:  # noqa: BLE001 - wrap Spark/UC table-missing errors cleanly
        raise StudyTableError(
            f"study_specs_v1 table {specs_table!r} is missing or unreadable for study_id={study_id!r}: "
            f"{type(exc).__name__}: {exc}"
        ) from exc
    if not rows:
        return None
    latest = max(rows, key=lambda r: int(_field(r, "revision_num") or 0))
    return {
        "study_id": str(_field(latest, "study_id") or study_id),
        "revision_num": int(_field(latest, "revision_num") or 0),
        "status": str(_field(latest, "status") or ""),
        "value_card_digest": (str(_field(latest, "value_card_digest")).strip() or None)
        if _field(latest, "value_card_digest") is not None
        else None,
        "study_lock_digest": (str(_field(latest, "study_lock_digest")).strip() or None)
        if _field(latest, "study_lock_digest") is not None
        else None,
    }


def verify_study_digests(
    *,
    study_id: str,
    observed_value_card_digest: str | None,
    observed_study_lock_digest: str | None,
    latest_spec: dict[str, Any] | None,
) -> dict[str, Any]:
    """Compare observed launch digests against the latest sealed revision in `cap_evals.study_specs_v1`.

    Returns a structured dict with `status` in `{"match", "mismatch", "unverified"}` and an explicit `warning` string
    whenever the study is missing, unsealed (`draft`), missing a digest, or mismatched.
    """
    obs_card = (observed_value_card_digest or "").strip() or None
    obs_lock = (observed_study_lock_digest or "").strip() or None

    base: dict[str, Any] = {
        "study_id": study_id,
        "revision_num": latest_spec.get("revision_num") if latest_spec else None,
        "study_status": latest_spec.get("status") if latest_spec else None,
        "expected_value_card_digest": latest_spec.get("value_card_digest") if latest_spec else None,
        "expected_study_lock_digest": latest_spec.get("study_lock_digest") if latest_spec else None,
        "observed_value_card_digest": obs_card,
        "observed_study_lock_digest": obs_lock,
    }

    if latest_spec is None:
        return {
            **base,
            "status": "unverified",
            "value_card_match": False,
            "study_lock_match": False,
            "warning": f"study_digest_unverified: study_id={study_id!r} not found in study_specs_v1",
        }

    exp_card = base["expected_value_card_digest"]
    exp_lock = base["expected_study_lock_digest"]
    rev = base["revision_num"]
    st = base["study_status"]

    if st == "draft" or not exp_card or not exp_lock:
        return {
            **base,
            "status": "unverified",
            "value_card_match": bool(exp_card and obs_card and exp_card == obs_card),
            "study_lock_match": bool(exp_lock and obs_lock and exp_lock == obs_lock),
            "warning": (
                f"study_digest_unverified: study_id={study_id!r} rev {rev} (status={st!r}) "
                "is not sealed with both value_card_digest and study_lock_digest"
            ),
        }

    if not obs_card or not obs_lock:
        missing = [k for k, v in (("value_card_digest", obs_card), ("study_lock_digest", obs_lock)) if not v]
        return {
            **base,
            "status": "mismatch",
            "value_card_match": bool(obs_card and exp_card == obs_card),
            "study_lock_match": bool(obs_lock and exp_lock == obs_lock),
            "warning": (
                f"study_digest_mismatch: run is missing {', '.join(missing)} "
                f"required by sealed study_id={study_id!r} rev {rev}"
            ),
        }

    card_ok = obs_card == exp_card
    lock_ok = obs_lock == exp_lock
    if card_ok and lock_ok:
        return {
            **base,
            "status": "match",
            "value_card_match": True,
            "study_lock_match": True,
            "warning": None,
        }

    diffs: list[str] = []
    if not card_ok:
        diffs.append(f"value_card_digest(sealed={_short(exp_card)}!=run={_short(obs_card)})")
    if not lock_ok:
        diffs.append(f"study_lock_digest(sealed={_short(exp_lock)}!=run={_short(obs_lock)})")
    return {
        **base,
        "status": "mismatch",
        "value_card_match": card_ok,
        "study_lock_match": lock_ok,
        "warning": f"study_digest_mismatch: {', '.join(diffs)} against study_id={study_id!r} rev {rev}",
    }


def annotate_plan_check(existing_plan_check: str | None, digest_check: dict[str, Any]) -> str:
    """Fold study digest verification status/warning into `card.plan_check` without adding new `CARD_LABEL_KEYS`."""
    status = str(digest_check.get("status") or "unverified")
    rev = digest_check.get("revision_num")
    warning = digest_check.get("warning")
    if status == "match":
        part = f"study_digest=match(study={digest_check['study_id']},rev={rev})"
    else:
        part = f"study_digest={status};warning={warning}"
    cur = (existing_plan_check or "").strip()
    if not cur or cur == "none":
        return part
    return f"{cur};{part}"


def extract_known_answer_metrics(known_answer_report: dict[str, Any] | None) -> dict[str, Any]:
    """Extract Layer A calibration receipt columns from a provenance-verified `cap-known-answer` report dict."""
    if not isinstance(known_answer_report, dict):
        return {
            "known_answer_job_run_id": None,
            "known_answer_fp_upper_bound": None,
            "known_answer_reference_pass": None,
            "known_answer_nop_pass": None,
        }
    from cap_harbor.known_answer import _extract_job_run_id

    job_run_id = _extract_job_run_id(known_answer_report)

    fp_upper: float | None = None
    fp_ci = known_answer_report.get("fp_ci")
    if isinstance(fp_ci, (list, tuple)) and len(fp_ci) == 2 and fp_ci[1] is not None:
        fp_upper = float(fp_ci[1])
    elif int(known_answer_report.get("known_bad") or 0) > 0:
        fp_upper = float(int(known_answer_report.get("fp") or 0)) / float(int(known_answer_report["known_bad"]))

    by_kind = known_answer_report.get("by_kind") if isinstance(known_answer_report.get("by_kind"), dict) else {}

    def _kind_pass_rate(kind: str) -> float | None:
        entry = by_kind.get(kind)
        if not isinstance(entry, dict):
            return None
        tested = int(entry.get("tested") or 0)
        if tested <= 0:
            return None
        return float(int(entry.get("passed") or 0)) / float(tested)

    return {
        "known_answer_job_run_id": job_run_id,
        "known_answer_fp_upper_bound": fp_upper,
        "known_answer_reference_pass": _kind_pass_rate("reference"),
        "known_answer_nop_pass": _kind_pass_rate("nop"),
    }


def effective_arm_verdict(arm_report: dict[str, Any]) -> str:
    """Resolve an arm's effective ladder rung from a `gate.py` arm report.

    `gate.py` never emits `card.verdict == "better"` directly: a Better arm is represented as
    `card.verdict == "safe"` with `card.better == "true"` (`gate.py:1134-1136, 1150-1152, 4673`).
    Map that shape to `"better"` so a false-positive A/A Better fails closed and a truly Better
    `known-good-oracle-hint` arm is labelled `"better"`. Falls back to legacy `verdict`.
    """
    card_obj = arm_report.get("card")
    if isinstance(card_obj, dict):
        rung = str(card_obj.get("card.verdict") or "").strip().lower()
        better = str(card_obj.get("card.better") or "").strip().lower()
        if rung == "safe" and better == "true":
            return "better"
        if rung:
            return rung
    return str(arm_report.get("verdict") or "").strip().lower()


def compute_overall_trust_status(
    *,
    digest_status: str,
    known_answer_job_run_id: int | None,
    fp_upper_bound: float | None,
    reference_pass: float | None,
    nop_pass: float | None,
    aa_verdict: str | None,
    known_bad_verdict: str | None,
    known_good_verdict: str | None = None,
) -> str:
    """Deterministic Step 8 overall trust status (`pass` | `warn` | `fail`), matching P4-3 TrustCheckPanel."""
    aa = (aa_verdict or "").strip().lower() or None
    kb = (known_bad_verdict or "").strip().lower() or None
    kg = (known_good_verdict or "").strip().lower() or None

    # Fail-closed hard blockers:
    if digest_status != "match":
        return "fail"
    if reference_pass is not None and reference_pass < 1.0:
        return "fail"
    if nop_pass is not None and nop_pass > 0.0:
        return "fail"
    if fp_upper_bound is not None and fp_upper_bound > 0.25:
        return "fail"
    if aa in _AA_FAIL_VERDICTS:
        return "fail"
    if kb in _KNOWN_BAD_MISSED:
        return "fail"

    # Warnings (incomplete/missing layer, moderate FP bound, or unexpected known-good):
    if known_answer_job_run_id is None or fp_upper_bound is None or reference_pass is None or nop_pass is None:
        return "warn"
    if fp_upper_bound > 0.10:
        return "warn"
    if aa is None or aa not in _AA_OK_VERDICTS:
        return "warn"
    if kb is None or kb not in _KNOWN_BAD_DETECTED:
        return "warn"
    if kg is not None and kg in _KNOWN_GOOD_WARN:
        return "warn"
    return "pass"


def build_calibration_receipt(
    *,
    calibration_id: str,
    study_id: str,
    value_card_digest: str,
    study_lock_digest: str,
    suite_digest: str,
    digest_status: str,
    gate_cal_run_id: str | None,
    known_answer_report: dict[str, Any] | None,
    aa_verdict: str | None,
    known_bad_verdict: str | None,
    known_good_verdict: str | None = None,
    recorded_by: str = "cap-eval",
    recorded_at: datetime | None = None,
) -> dict[str, Any]:
    """Assemble and validate an exact 16-column row for `<catalog>.cap_evals.study_calibration_v1`."""
    ka = extract_known_answer_metrics(known_answer_report)
    overall = compute_overall_trust_status(
        digest_status=digest_status,
        known_answer_job_run_id=ka["known_answer_job_run_id"],
        fp_upper_bound=ka["known_answer_fp_upper_bound"],
        reference_pass=ka["known_answer_reference_pass"],
        nop_pass=ka["known_answer_nop_pass"],
        aa_verdict=aa_verdict,
        known_bad_verdict=known_bad_verdict,
        known_good_verdict=known_good_verdict,
    )
    row: dict[str, Any] = {
        "calibration_id": calibration_id.strip(),
        "study_id": study_id.strip(),
        "value_card_digest": value_card_digest.strip(),
        "study_lock_digest": study_lock_digest.strip(),
        "suite_digest": suite_digest.strip(),
        "known_answer_job_run_id": ka["known_answer_job_run_id"],
        "known_answer_fp_upper_bound": ka["known_answer_fp_upper_bound"],
        "known_answer_reference_pass": ka["known_answer_reference_pass"],
        "known_answer_nop_pass": ka["known_answer_nop_pass"],
        "gate_cal_run_id": (gate_cal_run_id.strip() or None) if gate_cal_run_id else None,
        "aa_verdict": (aa_verdict.strip() or None) if aa_verdict else None,
        "known_bad_verdict": (known_bad_verdict.strip() or None) if known_bad_verdict else None,
        "known_good_verdict": (known_good_verdict.strip() or None) if known_good_verdict else None,
        "overall_trust_status": overall,
        "recorded_at": recorded_at or datetime.now(timezone.utc),
        "recorded_by": recorded_by.strip(),
    }
    validate_calibration_receipt(row)
    return row


def validate_calibration_receipt(receipt: dict[str, Any]) -> None:
    """Fail-closed validation against the exact 16-column Phase 0 schema (zero unknown keys, zero null NOT NULLs)."""
    unknown = sorted(set(receipt) - STUDY_CALIBRATION_COLUMN_SET)
    if unknown:
        raise ValueError(f"study_calibration_v1 receipt has unknown column(s): {unknown}")
    missing_cols = sorted(STUDY_CALIBRATION_COLUMN_SET - set(receipt))
    if missing_cols:
        raise ValueError(f"study_calibration_v1 receipt is missing column(s): {missing_cols}")
    for col in sorted(STUDY_CALIBRATION_NOT_NULL):
        val = receipt.get(col)
        if val is None or (isinstance(val, str) and not val.strip()):
            raise ValueError(f"study_calibration_v1 NOT NULL column {col!r} must be non-empty")
    if receipt["overall_trust_status"] not in TRUST_STATUSES:
        raise ValueError(f"invalid overall_trust_status {receipt['overall_trust_status']!r}")


def append_calibration_receipt(spark, F, table: str, receipt: dict[str, Any], *, print_only: bool = False) -> bool:
    """Append one immutable calibration receipt to `cap_evals.study_calibration_v1` (NEVER UPDATE/DELETE).

    Returns True if a new row was appended, False if skipped (print_only or duplicate calibration_id).
    Raises `StudyTableError` if `table` is missing/unreadable or its schema lacks any receipt key.
    """
    validate_calibration_receipt(receipt)
    if print_only:
        print(f"print-only: study_calibration_v1 receipt (not written): {json.dumps(receipt, indent=2, default=str)}")
        return False
    if not table or not str(table).strip():
        raise StudyTableError(
            "--study-calibration-table is required to record a Step 8 calibration receipt "
            "(cannot write to cap_evals.study_calibration_v1 without table name)"
        )
    try:
        tbl = spark.table(table)
        schema = tbl.schema
    except Exception as exc:  # noqa: BLE001 - wrap missing/unreadable UC table cleanly
        raise StudyTableError(
            f"study_calibration_v1 table {table!r} is missing or unreadable: {type(exc).__name__}: {exc}"
        ) from exc

    fields = schema.fieldNames()
    if unknown := sorted(set(receipt) - set(fields)):
        raise StudyTableError(
            f"{table} has no column for {unknown}; check infra/terraform/workspace/eval_results.tf first"
        )
    existing = tbl.where(F.col("calibration_id") == receipt["calibration_id"]).collect()
    if existing:
        return False
    row_tuple = tuple(receipt.get(name) for name in fields)
    spark.createDataFrame([row_tuple], schema).write.mode("append").saveAsTable(table)
    return True
