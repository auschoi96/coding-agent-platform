"""Studio Phase 4 (P4-2): Pre-registered study digest verification & append-only calibration receipts.

Verifies `value_card_digest` (Step 3 lock) and `study_lock_digest` (Step 7 lock) against the latest revision in
`<catalog>.cap_evals.study_specs_v1` (read-only), surfaces explicit `plan_check` warnings on any mismatch or unsealed
study, and appends immutable Step 8 calibration receipts to `<catalog>.cap_evals.study_calibration_v1` (append-only,
ZERO `UPDATE` or `DELETE` SQL; writer validates strictly against the 16-column Phase 0 schema and refuses unknown keys).
"""

from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timezone
from typing import Any

STUDY_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
DIGEST_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
STUDY_RUN_KINDS: frozenset[str] = frozenset({"calibration", "measurement"})
RUNNER_PINS = ("runtime_image", "sdk_package", "absent_sdk_package", "mcp_tools")
READER_LABELS = ("study_reader_pair", "study_reader_id")
_READER_CONFLICTS = (
    "ontology_control", "ontology_domain", "ontology_access", "byo_artifact_pinning",
    "byo_requirements_digest", "byo_config_digest", "byo_wheelhouse_digest",
)
VERSIONED_SKILL = re.compile(r"skills/([a-z0-9][a-z0-9-]{0,62})/v[1-9][0-9]{0,2}")
STUDY_LABEL_KEYS: tuple[str, ...] = (
    "study_id",
    "study_revision",
    "value_card_digest",
    "study_lock_digest",
    "study_suite_digest",
    "study_run_kind",
)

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


def _valid_reader_plan(plan: Any, specs_table: str) -> bool:
    """Check the original sealed JSON before projecting away any unrecognized settings."""
    from cap_harbor import arms

    if not isinstance(plan, dict):
        return False
    keys = {"job_key", "current_model", "attempts", "n_concurrent", "shipped_components", "arms"}
    if plan.get("job_key") == "cap_harbor_codex":
        keys.add("reasoning_effort")
        if plan.get("reasoning_effort") != "high":
            return False
        model = r"openai/([a-z0-9_]{1,255})\.cap_gateway\.coding_astra"
    elif plan.get("job_key") == "cap_harbor_regression":
        model = r"anthropic/([a-z0-9_]{1,255})\.cap_gateway\.coding_default"
    else:
        return False
    if (set(plan) != keys or plan["shipped_components"] != "none"
            or type(plan["attempts"]) is not int or not 1 <= plan["attempts"] <= 5
            or type(plan["n_concurrent"]) is not int or not 1 <= plan["n_concurrent"] <= 4
            or not isinstance(plan["current_model"], str)):
        return False
    service = re.fullmatch(model, plan["current_model"])
    if not service or (specs_table.count(".") == 2 and specs_table.partition(".")[0] != service[1]):
        return False
    candidates = plan["arms"]
    if not isinstance(candidates, list) or len(candidates) != 1 or not isinstance(candidates[0], dict):
        return False
    pair = candidates[0].get("reader_pair")
    return (isinstance(pair, str) and arms.READER_PAIR_RE.fullmatch(pair) is not None
            and candidates[0] == {"name": arms.MODELED_DATA, "mcp_servers": arms.ONTOLOGY_SERVER,
                                  "mcp_tools": arms.ONTOLOGY_TOOLS, "reader_pair": pair})


def pilot_setup_digest(candidates: list[dict], ontology_access: str) -> str:
    """Match the broker's named-arm comparison without putting any command settings into the gate report."""
    from cap_harbor import reader_policy as policy

    projected = []
    for candidate in candidates:
        arm = {k: v for k, v in candidate.items() if k != "kind" and v}
        for k in ("skills", "mcp_servers"):
            if k in arm:
                arm[k] = sorted(x.strip() for x in arm[k].split(",") if x.strip())
        if "command_env_allowlist" in arm:
            arm["command_env_allowlist"] = sorted(arm["command_env_allowlist"])
        projected.append(arm)
    return policy.sha(policy.encode({"arms": sorted(projected, key=lambda a: a["name"]), "ontology_access": ontology_access}))


def protected_questions(matrix: dict) -> dict[str, dict]:
    """Return only public answer descriptors. A partially marked suite is never an ordinary study."""
    rows = matrix.get("rows", []) if isinstance(matrix, dict) else None
    if (not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows)
            or (not rows and matrix.get("measurement_mode") == "pilot")):
        raise StudyTableError("Invalid Studio question rows")
    if not any("protected_answer" in row for row in rows):
        return {}
    if matrix.get("measurement_mode") != "pilot" or not 1 <= len(rows) <= 25:
        raise StudyTableError("Protected questions require a bounded Studio pilot")
    questions, ids = {}, set()
    for row in rows:
        slug, answer = row.get("task_slug"), row.get("protected_answer")
        if (not isinstance(slug, str) or not STUDY_ID_RE.fullmatch(slug) or slug in questions
                or row.get("required_metrics") != ["answer_correct"] or row.get("report_only_metrics") != []
                or row.get("gating_reward_rule") != "answer_correct == 1" or "lookup" in row
                or not isinstance(answer, dict) or set(answer) != {"question_id", "answer_type", "decimals", "source_digest"}):
            raise StudyTableError("Invalid protected pilot task")
        qid, kind = answer["question_id"], answer["answer_type"]
        decimals, source = answer["decimals"], answer["source_digest"]
        if (not isinstance(qid, str) or not STUDY_ID_RE.fullmatch(qid) or qid in ids
                or kind not in ("integer", "number", "string") or type(decimals) is not int
                or not 0 <= decimals <= (12 if kind == "number" else 0)
                or not isinstance(source, str) or not DIGEST_HEX_RE.fullmatch(source)):
            raise StudyTableError("Invalid protected pilot question")
        ids.add(qid)
        questions[slug] = answer.copy()
    return questions


def _protected_metric(raw) -> bool:
    from cap_harbor import reader_policy as policy

    metrics = json.loads(raw, object_pairs_hook=policy._unique)
    if not isinstance(metrics, list) or len(metrics) != 1 or not isinstance(metrics[0], dict):
        return False
    metric = metrics[0]
    bounds = metric.get("range", [0, 1])
    return (metric.get("name") == "answer_correct" and metric.get("kind") == "gating" and metric.get("source") == "tests"
            and metric.get("direction", "higher_is_better") == "higher_is_better"
            and bounds == [0, 1] and all(type(v) in (float, int) for v in bounds)
            and all(metric.get(k) is None for k in ("gating_threshold", "provenance", "command", "parse")))


def _pilot_spec(row, specs_table: str = "") -> dict[str, Any]:
    """Recheck the seal over the original canonical strings. Never expose command settings in the report."""
    from cap_harbor import arms, reader_policy as policy

    try:
        payload = {k: _field(row, k) for k in (
            "value_card_digest", "metrics_json", "claims_matrix_json", "environment_json", "arms_plan_json",
        )}
        card_json = _field(row, "value_card_json")
        card = policy.decode(card_json)
        matrix = policy.decode(payload["claims_matrix_json"])
        plan = policy.decode(payload["arms_plan_json"])
        purpose = _field(row, "purpose_brief_json")
        execution = policy.decode(purpose).get("execution", {}) if purpose else {}
        if (_field(row, "status") not in ("study_locked", "calibrated", "running", "completed")
                or type(_field(row, "revision_num")) is not int or _field(row, "revision_num") < 1
                or policy.sha(card_json.encode()) != payload["value_card_digest"]
                or policy.sha(policy.encode(payload)) != _field(row, "study_lock_digest")):
            raise ValueError
        candidates = plan["arms"]
        slugs = [case["task_slug"] for case in matrix["rows"]]
        names = [arm["name"] for arm in candidates]
        harness = {"cap_harbor_codex": "codex", "cap_harbor_regression": "claude-code"}[plan["job_key"]]
        questions = protected_questions(matrix)
        if questions:
            if (execution.get("kind") != "data" or execution.get("verification") != "live_workspace"
                    or execution.get("harness") != harness or not _valid_reader_plan(plan, specs_table)
                    or policy.decode(payload["environment_json"]).get("mode") != "default_ubuntu"
                    or not _protected_metric(payload["metrics_json"])):
                raise ValueError
        elif execution.get("kind") == "data" or "reader_pair" in plan or any("reader_pair" in arm for arm in candidates):
            raise ValueError
        if (matrix["measurement_mode"] != "pilot" or not policy.SUITE.fullmatch(matrix["suite_name"])
                or not DIGEST_HEX_RE.fullmatch(matrix["sealed_suite_digest"])
                or not slugs or len(set(slugs)) != len(slugs) or not all(STUDY_ID_RE.fullmatch(s) for s in slugs)
                or type(plan["attempts"]) is not int or plan["attempts"] not in (1, 2)
                or type(card["planned_attempts"]) is not int or card["planned_attempts"] != plan["attempts"]
                or not card["claims"] or any(c["estimand"] != "fixed_suite" for c in card["claims"])):
            raise ValueError
        if (not isinstance(candidates, list) or (plan.get("baseline_only") is True) != (not candidates)
                or any(arm.get("agent", harness) not in (harness, "command") for arm in candidates)
                or len(names) > arms.MAX_CANDIDATES or len(set(names)) != len(names)
                or any(not arms.NAME.fullmatch(n) or n in ("current", CAL_ARM_AA, CAL_ARM_KNOWN_BAD, CAL_ARM_KNOWN_GOOD)
                       for n in names)):
            raise ValueError
        if "report_pair" in plan:
            pair = plan["report_pair"]
            if pair["reference"] == pair["candidate"] or not {pair["reference"], pair["candidate"]} <= set(names):
                raise ValueError
        shipped = plan.get("shipped_components", "config")
        variant = "study:explicit-components" if shipped == "none" else ""
        model = plan.get("current_model") or None
        setups = {"current": {"harness": harness, "model": model, "variant": variant or None}}
        for arm in candidates:
            name = arm["name"]
            setups[name] = {
                "harness": arm.get("agent", harness), "model": arm.get("model", model),
                "variant": "+".join(filter(None, (variant, arm.get("variant", f"arm:{name}")))),
            }
        scope = ""
        if (not questions and len(candidates) == 1 and shipped == "none" and candidates[0].get("mcp_servers") == arms.ONTOLOGY_SERVER
                and candidates[0].get("mcp_tools") == arms.ONTOLOGY_TOOLS):
            scope = policy.sha(plan["ontology_domain"].lower().encode()) if "ontology_domain" in plan else "tools"
        return {
            "measurement_mode": "pilot", "sealed_suite_digest": matrix["sealed_suite_digest"],
            "task_slugs": sorted(slugs), "pilot_setups": setups, "pilot_setup_digest": pilot_setup_digest(candidates, scope),
            "shipped_components": shipped, "n_concurrent": plan.get("n_concurrent"),
            **({"protected_questions": questions} if questions else {}),
        }
    except (AttributeError, KeyError, TypeError, ValueError, policy.ReaderError):
        raise StudyTableError("Invalid sealed Studio pilot or unsupported pilot setup") from None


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
    claims_matrix_raw = _field(latest, "claims_matrix_json")
    pilot = {}
    suite_name: str | None = None
    if isinstance(claims_matrix_raw, str) and claims_matrix_raw.strip():
        try:
            cm = json.loads(claims_matrix_raw)
            cases = cm.get("rows") if isinstance(cm, dict) else None
            marked = isinstance(cases, list) and any(isinstance(r, dict) and "protected_answer" in r for r in cases)
            if isinstance(cm, dict) and ("measurement_mode" in cm or marked):
                pilot = _pilot_spec(latest, specs_table)
            if isinstance(cm, dict) and isinstance(cm.get("suite_name"), str) and cm["suite_name"].strip():
                suite_name = cm["suite_name"].strip()
        except ValueError:
            if '"measurement_mode"' in claims_matrix_raw or '"protected_answer"' in claims_matrix_raw:
                raise StudyTableError("Invalid Studio measurement mode") from None
            suite_name = None
    if any(r is not latest and _field(r, "revision_num") == _field(latest, "revision_num")
           and (pilot or '"measurement_mode"' in str(_field(r, "claims_matrix_json"))) for r in rows):
        raise StudyTableError("Ambiguous Studio pilot revision")
    # The receipt schema has no revision column. A repeated seal needs a time boundary as well.
    if pilot.get("protected_questions") and any(
        r is not latest and _field(r, "study_lock_digest") == _field(latest, "study_lock_digest") for r in rows
    ):
        created = _field(latest, "created_at")
        if not isinstance(created, datetime):
            raise StudyTableError("Ambiguous protected pilot revision")
        pilot["revision_created_at"] = created.isoformat()

    arms_plan_raw = _field(latest, "arms_plan_json")
    arms_plan: dict[str, Any] | None = None
    if isinstance(arms_plan_raw, str) and arms_plan_raw.strip():
        # A duplicate field must not hide a reader binding or an override.
        reader = duplicate = False

        def plan_object(pairs):
            nonlocal reader, duplicate
            obj = dict(pairs)
            reader = reader or "reader_pair" in obj
            duplicate = duplicate or len(obj) != len(pairs)
            return obj

        try:
            ap = json.loads(arms_plan_raw, object_pairs_hook=plan_object)
            if reader and (duplicate or not _valid_reader_plan(ap, specs_table)):
                arms_plan = {"invalid_reader_plan": True}
            elif isinstance(ap, dict):
                raw_arms = ap.get("arms") if isinstance(ap.get("arms"), list) else []
                cand_names = [
                    str(item.get("name")).strip()
                    for item in raw_arms
                    if isinstance(item, dict)
                    and isinstance(item.get("name"), str)
                    and item["name"].strip()
                    and item["name"].strip() != "current"
                ]
                arms_plan = {
                    "job_key": str(ap.get("job_key") or "").strip() or None,
                    "attempts": int(ap["attempts"]) if isinstance(ap.get("attempts"), int) and not isinstance(ap.get("attempts"), bool) else None,
                    "current_model": str(ap.get("current_model") or "").strip() or None,
                    "candidate_arm_names": sorted(cand_names),
                    **({"reasoning_effort": ap["reasoning_effort"]} if "reasoning_effort" in ap else {}),
                    **({"n_concurrent": ap["n_concurrent"]} if reader else {}),
                }
                # This summary goes into the gate report. Keep command settings out.
                native = [s for s in raw_arms if isinstance(s, dict) and any(k in s for k in RUNNER_PINS)]
                # A single versioned skill on an otherwise unchanged harness is
                # also an isolated setup. Keep multi-component workflows separate.
                if (not native and ap.get("shipped_components") == "none" and len(raw_arms) == 1
                        and isinstance(raw_arms[0], dict) and VERSIONED_SKILL.fullmatch(str(raw_arms[0].get("skills")))
                        and set(raw_arms[0]) <= {"name", "kind", "agent", "model", "skills"}):
                    native = raw_arms
                if native:
                    keys = ("name", "agent", "model", "variant", "mcp_servers", "skills", "reader_pair", *RUNNER_PINS)
                    arms_plan["native_arms"] = [{k: s[k] for k in keys if k in s} for s in native]
                    arms_plan["shipped_components"] = ap.get("shipped_components")
                pair = ap.get("report_pair")
                if isinstance(pair, dict) and all(isinstance(pair.get(k), str) for k in ("reference", "candidate")):
                    arms_plan["report_pair"] = {k: pair[k] for k in ("reference", "candidate")}
        except ValueError:
            arms_plan = {"invalid_reader_plan": True} if reader or '"reader_pair"' in arms_plan_raw else None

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
        "suite_name": suite_name,
        "arms_plan": arms_plan,
        **pilot,
    }


def require_pilot_receipt(spark, F, table: str, spec: dict, recorded_by: str = "") -> int:
    """Require the newest unambiguous grader-only receipt for this seal. Older successes cannot mask a failure."""
    if not table or spec.get("measurement_mode") != "pilot":
        raise StudyTableError("Studio pilot requires the sealed study and study_calibration_v1")
    try:
        rows = (spark.table(table).where(
            (F.col("study_id") == spec["study_id"]) &
            (F.col("value_card_digest") == spec["value_card_digest"]) &
            (F.col("study_lock_digest") == spec["study_lock_digest"])
        ).collect())
        receipts = [row if isinstance(row, dict) else row.asDict() for row in rows]
        latest = max(receipts, key=lambda r: r["recorded_at"])
        validate_calibration_receipt(latest)
        job = latest["known_answer_job_run_id"]
        upper = latest["known_answer_fp_upper_bound"]
        if (not isinstance(latest["recorded_at"], datetime) or not isinstance(latest["recorded_by"], str)
                or ("revision_created_at" in spec and latest["recorded_at"] <= datetime.fromisoformat(spec["revision_created_at"]))
                or sum(r["recorded_at"] == latest["recorded_at"] for r in receipts) != 1
                or sum(r["calibration_id"] == latest["calibration_id"] for r in receipts) != 1
                or type(job) is not int or not 0 < job < 2**53 or latest["calibration_id"] != f"pilot-{job}"
                or latest["suite_digest"] != spec["sealed_suite_digest"] or latest["overall_trust_status"] != "warn"
                or (recorded_by and latest["recorded_by"] != recorded_by)
                or any(latest[key] is not None for key in ("gate_cal_run_id", "aa_verdict", "known_bad_verdict", "known_good_verdict"))
                or type(upper) not in (int, float) or not 0 <= upper <= 0.25
                or any(type(latest[key]) not in (int, float) or latest[key] != value
                       for key, value in (("known_answer_reference_pass", 1), ("known_answer_nop_pass", 0)))):
            raise ValueError
        return job
    except Exception:
        raise StudyTableError("Studio pilot requires a verified known-answer receipt for this exact seal and suite") from None


def check_cross_arm_study_labels(
    arms: list[dict[str, Any]],
    expected_labels: dict[str, str],
) -> list[str]:
    """Ensure every arm (`current` + every sibling candidate arm) carries identical study provenance labels."""
    if not expected_labels.get("study_id"):
        return []
    disagreements: list[str] = []
    for arm in arms:
        run_id = str(arm.get("run_id") or "arm")
        arm_labels = arm.get("study_labels")
        if not isinstance(arm_labels, dict):
            disagreements.append(f"{run_id}: missing study_labels")
            continue
        for key in STUDY_LABEL_KEYS:
            want = str(expected_labels.get(key) or "").strip()
            got = str(arm_labels.get(key) or "").strip()
            if want and got != want:
                disagreements.append(f"{run_id}.{key}({got or 'missing'}!={_short(want)})")
            elif not want and got:
                disagreements.append(f"{run_id}.{key}(unexpected={_short(got)})")
    return disagreements


def pilot_suite_digest(checksums) -> str:
    """Use Harbor's suite digest, over distinct non-canary task checksums (results.trial_rows)."""
    return hashlib.sha256("\n".join(sorted(set(checksums))).encode()).hexdigest()


def _pilot_readers_match(spec: dict) -> bool:
    from cap_harbor import arms

    plan = spec.get("arms_plan") or {}
    native = plan.get("native_arms", [])
    if not spec.get("protected_questions"):
        return not any("reader_pair" in arm for arm in native)
    return (len(native) == 1 and native[0].get("name") == arms.MODELED_DATA and "reader_pair" in native[0]
            and plan.get("candidate_arm_names") == [arms.MODELED_DATA]
            and set(spec.get("pilot_setups", {})) == {arms.CURRENT, arms.MODELED_DATA}
            and pilot_setup_digest(native, "") == spec.get("pilot_setup_digest"))


def _pilot_runner_diffs(trials, run_ids, spec, labels, canaries) -> list[str]:
    """Verify every arm and every attempt, including excluded trials, before the first gate write."""
    from cap_harbor import arms
    from gate import is_counted_trial

    if not run_ids or not arms.RUN_ID.fullmatch(run_ids[0]):
        return ["missing pilot comparison"]
    protected = bool(spec.get("protected_questions"))
    if not _pilot_readers_match(spec):
        return ["invalid pilot reader pair"]
    if protected and (labels.get("study_id") != spec["study_id"] or labels.get("study_revision") != str(spec["revision_num"])
                      or labels.get("study_suite_digest") != spec["sealed_suite_digest"]
                      or any(labels.get(k) != spec[k] for k in ("value_card_digest", "study_lock_digest"))):
        return ["protected pilot study binding"]
    comparison = run_ids[0]
    expected = {comparison if n == "current" else f"{comparison}-{n}": n for n in spec["pilot_setups"]}
    if set(run_ids) != set(expected):
        return ["pilot arm roster"]
    rows = trials.select("run_id", "trial_id", "trial_name", "task_name", "task_checksum", "suite", "suite_digest", "labels",
                         "variant", "harness", "model", "reasoning_effort", "round_id", "reward_valid", "reward", "exception_type",
                         *(["rewards"] if protected else [])).collect()
    plan = spec["arms_plan"]
    observed = {rid: {} for rid in expected}
    trials_seen, attempts, setups, stopped = set(), {}, {}, set()
    reference_versions = set()
    for row in rows:
        arm = expected[row.run_id]
        setup = spec["pilot_setups"][arm]
        actual = row.labels or {}
        want = {**labels, "study_measurement_mode": "pilot", "arm": arm, "comparison": comparison}
        if (any(not want.get(k) for k in STUDY_LABEL_KEYS) or any(actual.get(k) != v for k, v in want.items())
                or (not protected and any(k in actual for k in (*READER_LABELS, "protected_grade")))
                or actual.get("measurement_group") or actual.get("pre_registered_claim")
                or row.suite != spec["suite_name"] or row.suite_digest != spec["sealed_suite_digest"]
                or not row.trial_id or row.trial_id in trials_seen):
            return ["pilot trial binding"]
        trials_seen.add(row.trial_id)
        model = setup["model"]
        runtime = actual.get("arm_config_digest")
        if (row.harness != setup["harness"] or row.variant != setup["variant"]
                or (model and row.harness != "command" and row.model not in (model, model.split("/", 1)[-1]))
                or ("reasoning_effort" in plan and row.harness != "command" and row.reasoning_effort != plan["reasoning_effort"])
                or not DIGEST_HEX_RE.fullmatch(runtime or "") or setups.setdefault(arm, runtime) != runtime):
            return ["pilot runner setup"]
        if protected:
            rewards = row.rewards or {}
            if row.reward_valid:
                version = actual.get("reference_version")
                if not isinstance(version, str) or not re.fullmatch(r"0|[1-9][0-9]{0,18}", version):
                    return ["missing protected reference version"]
                reference_versions.add(version)
                if len(reference_versions) != 1:
                    return ["changed protected reference version"]
            elif "protected_grade" in actual or "reference_version" in actual:
                return ["unscored protected trial marked verified"]
            if (type(row.round_id) is not int or row.task_name in canaries
                    or type(row.reward_valid) is not bool or not isinstance(rewards, dict)
                    or any(k.startswith("metric.") and k != "metric.answer_correct" for k in rewards)
                    or ("protected_grade" in actual and actual["protected_grade"] != "verified")):
                return ["protected pilot trial"]
            if row.reward_valid and (actual.get("protected_grade") != "verified" or type(row.reward) not in (int, float)
                                     or row.reward not in (0, 1) or rewards.get("metric.answer_correct") != row.reward
                                     or rewards.get("reward", row.reward) != row.reward):
                return ["unverified protected pilot grade"]
        if row.task_name in canaries:
            continue
        slug = (row.task_name or "").split("/")[-1]
        roster = observed[row.run_id]
        identity = (row.task_name, row.task_checksum)
        if (not DIGEST_HEX_RE.fullmatch(row.task_checksum or "") or roster.setdefault(slug, identity) != identity):
            return ["pilot task identity"]
        # An infra retry can replace an excluded trial in a round. A second scored result cannot.
        rounds = attempts.setdefault((arm, slug), {})
        if row.round_id is not None and not 1 <= row.round_id <= plan["attempts"]:
            return ["pilot round"]
        key = row.round_id or row.trial_name
        if not key or (rounds.get(key) and is_counted_trial(row)):
            return ["pilot attempts"]
        rounds[key] = rounds.get(key, False) or is_counted_trial(row)
        if not protected and actual.get("early_stop_reason") == "early_stop_fallback_exhaustion":
            stopped.add(arm)
    if any(len(rounds) > plan["attempts"] or (len(rounds) < plan["attempts"] and arm not in stopped)
           for (arm, _), rounds in attempts.items()):
        return ["pilot attempts"]
    tasks = observed[comparison]
    checksums = {checksum for _, checksum in tasks.values()}
    if (sorted(tasks) != spec["task_slugs"] or len(checksums) != len(tasks)
            or any(roster != tasks for roster in observed.values())
            or pilot_suite_digest(checksums) != spec["sealed_suite_digest"]):
        return ["pilot sealed tasks"]
    return []


def measurement_runner_diffs(spark, F, trials_table: str, run_ids: list[str], latest_spec: dict | None,
                             study_labels: dict[str, str], *, canaries=frozenset()) -> list[str]:
    """Compare every distinct trial setup with the sealed plan before any results are appended."""
    from cap_harbor import arms

    plan = (latest_spec or {}).get("arms_plan") or {}
    if plan.get("invalid_reader_plan"):
        return ["invalid sealed reader_pair"]
    native = plan.get("native_arms")
    trials = spark.table(trials_table).where(F.col("run_id").isin(run_ids))
    if (latest_spec or {}).get("measurement_mode") == "pilot":
        if diffs := _pilot_runner_diffs(trials, run_ids, latest_spec, study_labels, canaries):
            return diffs

    def label(key):
        return F.col("labels").getItem(key).alias(key)

    if not native:
        # Legacy studies (including unlabelled standalone controls) have no native setup contract.
        forbidden = (*RUNNER_PINS, *READER_LABELS, "protected_grade")
        pins = trials.select(*(label(k) for k in forbidden)).distinct().collect()
        return [f"unexpected {k}" for k in forbidden if any(_field(row, k) is not None for row in pins)]

    spec = native[0]
    paired = "reader_pair" in spec
    candidate = spec.get("name")
    harness = {"cap_harbor_regression": "claude-code", "cap_harbor_codex": "codex"}.get(plan.get("job_key"))
    model = plan.get("current_model")
    if (len(native) != 1 or plan["candidate_arm_names"] != [candidate] or not harness
            or plan.get("shipped_components") != "none" or spec.get("agent", harness) != harness
            or spec.get("model", model) != model or "variant" in spec or "absent_sdk_package" in spec):
        return ["invalid sealed native arm"]
    control = {}
    if "skills" in spec:
        if not VERSIONED_SKILL.fullmatch(str(spec["skills"])) or "mcp_servers" in spec or any(k in spec for k in RUNNER_PINS):
            return ["invalid sealed skill"]
    elif "mcp_tools" in spec:
        if (spec["mcp_tools"] != arms.ONTOLOGY_TOOLS or spec.get("mcp_servers") != arms.ONTOLOGY_SERVER
                or "runtime_image" in spec or "sdk_package" in spec):
            return ["invalid sealed mcp_tools"]
        if paired:
            # Both readers have the same tools available. These settings say nothing about calls made.
            control = spec
    else:
        if "mcp_servers" in spec:
            return ["unexpected sealed mcp_servers"]
        try:
            arms.image_schema(spec.get("runtime_image"))
            arms.validate_package(spec.get("sdk_package"))
        except ValueError as exc:
            return [str(exc)]
        control["absent_sdk_package"] = spec["sdk_package"]

    if not run_ids:
        return ["missing runner arm"]
    comparison = run_ids[0]
    variant = "study:explicit-components"
    expected = {
        comparison: ("current", control, variant),
        f"{comparison}-{candidate}": (candidate, spec, f"{variant}+arm:{candidate}"),
    }
    shared_labels = ("configured_primary_model", "configured_fallback_models", "configured_routing")
    keys = ("arm", "comparison", "arm_config_digest", "study_skill_path", "study_skill_digest",
            *STUDY_LABEL_KEYS, *RUNNER_PINS, *READER_LABELS)
    shared = ("model", "harness_version", "reasoning_effort")
    common: dict[str, Any] = {**study_labels, "comparison": comparison, "harness": harness}
    if latest_spec.get("measurement_mode") == "pilot" and latest_spec.get("protected_questions"):
        keys += ("study_measurement_mode",)
        common["study_measurement_mode"] = "pilot"
    else:
        keys += ("protected_grade",)
        common["protected_grade"] = None
    if paired:
        if (study_labels.get("study_run_kind") != "measurement"
                or any(not study_labels.get(k) for k in STUDY_LABEL_KEYS)
                or any(not DIGEST_HEX_RE.fullmatch(study_labels[k])
                       for k in ("value_card_digest", "study_lock_digest", "study_suite_digest"))):
            return ["missing or invalid reader study labels"]
        if not arms.RUN_ID.fullmatch(comparison) or run_ids != list(expected):
            return ["missing runner arm" if len(run_ids) < 2 else "unexpected runner arm"]
        shared_labels += ("configured_aux_services", "harbor_version")
        shared += ("suite_digest", "kit_commit")
        keys += _READER_CONFLICTS
        common.update(dict.fromkeys(_READER_CONFLICTS), study_reader_pair=spec["reader_pair"],
                      suite_digest=study_labels["study_suite_digest"], study_skill_path=None, study_skill_digest=None, skills=[])
    else:
        common.update(dict.fromkeys(READER_LABELS))
    if paired or "reasoning_effort" in plan:
        common["reasoning_effort"] = plan.get("reasoning_effort")
    # Include every distinct setup, even on excluded or invalid attempts. Project scalar labels before distinct.
    rows = trials.select("run_id", "harness", "variant", "skills", "mcp_servers", "policy_digest", *shared,
                         *(label(k) for k in (*keys, *shared_labels))).distinct().collect()
    diffs = set()
    seen = set()
    readers = {}
    for row in rows:
        if row.run_id not in expected:
            diffs.add("unexpected runner arm")
            continue
        name, settings, want_variant = expected[row.run_id]
        if row.run_id in seen:
            diffs.add(f"{name}.inconsistent runner settings")
        seen.add(row.run_id)
        want = {**common, "arm": name, "variant": want_variant, **{k: settings.get(k) for k in RUNNER_PINS}}
        if paired:
            for key in ("study_reader_id", "policy_digest", "arm_config_digest"):
                value = _field(row, key)
                if not isinstance(value, str) or not DIGEST_HEX_RE.fullmatch(value):
                    diffs.add(f"{name}.{key}")
            if not isinstance(row.harness_version, str) or not row.harness_version.strip():
                diffs.add(f"{name}.harness_version")
            if readers.setdefault(name, row.study_reader_id) != row.study_reader_id:
                diffs.add(f"{name}.inconsistent study_reader_id")
        for key, value in want.items():
            if _field(row, key) != value:
                diffs.add(f"{name}.{key}")
        if skill := settings.get("skills"):
            # Harbor records the installed content in lock.json. A name alone
            # cannot identify the selected version, nor prove it was installed.
            skill_name = skill.split("/")[1]
            reported = _field(row, "study_skill_digest")
            if (_field(row, "study_skill_path") != skill or not re.fullmatch(r"sha256:[0-9a-f]{64}", reported or "")
                    or row.skills != [f"{skill_name}@{reported}"]):
                diffs.add(f"{name}.skills")
        elif row.skills or _field(row, "study_skill_path") or _field(row, "study_skill_digest"):
            diffs.add(f"{name}.skills")
        servers = row.mcp_servers or []
        if server := settings.get("mcp_servers"):
            pattern = rf"{re.escape(server.replace('.', '-'))}=https://[\w.-]+/ai-gateway/mcp-services/{re.escape(server)}"
            if len(servers) != 1 or not re.fullmatch(pattern, servers[0] or "", re.ASCII if paired else 0):
                diffs.add(f"{name}.mcp_servers")
        elif servers:
            diffs.add(f"{name}.mcp_servers")
    if seen != set(expected):
        diffs.add("missing runner arm")
    if paired:
        if readers.get("current") and readers.get("current") == readers.get(candidate):
            diffs.add("study_reader_id must be distinct across arms")
        # The runner hashes the setup separately from the reader identity.
        shared += ("mcp_servers", "arm_config_digest")
    # Only adding tools to one arm changes the managed MCP settings.
    if paired or "mcp_tools" not in spec:
        shared += ("policy_digest",)
    for key in (*shared, *shared_labels):
        if any(_field(row, key) != _field(rows[0], key) for row in rows[1:]):
            diffs.add(f"arms differ in {key}")
    # Harbor may record the model ID without the provider prefix from the Job parameter.
    if any(not row.model or (model and row.model not in (model, model.split("/", 1)[-1])) for row in rows):
        diffs.add("model")
    return sorted(diffs)


def verify_study_digests(
    *,
    study_id: str,
    observed_value_card_digest: str | None,
    observed_study_lock_digest: str | None,
    latest_spec: dict[str, Any] | None,
    observed_revision: int | str | None = None,
    observed_suite_digest: str | None = None,
    actual_suite_digest: str | None = None,
    observed_run_kind: str | None = None,
    observed_attempts: int | str | None = None,
    observed_candidate_arms: list[str] | tuple[str, ...] | None = None,
    cross_arm_disagreements: list[str] | None = None,
) -> dict[str, Any]:
    """Compare observed launch provenance against the latest sealed revision in `cap_evals.study_specs_v1`.

    Fails closed (`status` in `{"mismatch", "unverified"}`, `study_evidence_status="ineligible"`, and explicit
    `study_evidence_reason` / `warning`) on any missing/mismatched `value_card_digest`, `study_lock_digest`,
    `study_revision`, `study_suite_digest` vs actual `suite_digest`, invalid `study_run_kind`, non-calibration arms
    on a calibration run, changed locked `arms_plan` (`attempts` / candidate arms), or cross-arm label disagreements.
    """
    obs_card = (observed_value_card_digest or "").strip().lower() or None
    obs_lock = (observed_study_lock_digest or "").strip().lower() or None
    obs_suite = (observed_suite_digest or "").strip().lower() or None
    act_suite = (actual_suite_digest or "").strip().lower() or None
    obs_kind = (observed_run_kind or "").strip().lower() or None
    obs_rev_str = str(observed_revision).strip() if observed_revision is not None else ""
    obs_rev: int | None = int(obs_rev_str) if obs_rev_str.isdigit() and int(obs_rev_str) > 0 else None
    obs_rev_invalid = bool(obs_rev_str) and obs_rev is None

    base: dict[str, Any] = {
        "study_id": study_id,
        "revision_num": latest_spec.get("revision_num") if latest_spec else None,
        "observed_revision": obs_rev,
        "study_status": latest_spec.get("status") if latest_spec else None,
        "expected_value_card_digest": latest_spec.get("value_card_digest") if latest_spec else None,
        "expected_study_lock_digest": latest_spec.get("study_lock_digest") if latest_spec else None,
        "observed_value_card_digest": obs_card,
        "observed_study_lock_digest": obs_lock,
        "observed_suite_digest": obs_suite,
        "actual_suite_digest": act_suite,
        "observed_run_kind": obs_kind,
    }

    if latest_spec is None:
        warn = f"study_digest_unverified: study_id={study_id!r} not found in study_specs_v1"
        return {
            **base,
            "status": "unverified",
            "study_evidence_status": "ineligible",
            "study_evidence_reason": warn,
            "value_card_match": False,
            "study_lock_match": False,
            "revision_match": False,
            "suite_digest_match": False,
            "plan_match": False,
            "warning": warn,
        }

    exp_card = base["expected_value_card_digest"]
    exp_lock = base["expected_study_lock_digest"]
    rev = base["revision_num"]
    st = base["study_status"]

    if st in ("draft", "card_locked") or not exp_card or not exp_lock:
        warn = (
            f"study_digest_unverified: study_id={study_id!r} rev {rev} (status={st!r}) "
            "is not sealed with both value_card_digest and study_lock_digest"
        )
        return {
            **base,
            "status": "unverified",
            "study_evidence_status": "ineligible",
            "study_evidence_reason": warn,
            "value_card_match": bool(exp_card and obs_card and exp_card == obs_card),
            "study_lock_match": bool(exp_lock and obs_lock and exp_lock == obs_lock),
            "revision_match": bool(obs_rev is not None and rev == obs_rev),
            "suite_digest_match": bool(obs_suite and act_suite and obs_suite == act_suite),
            "plan_match": False,
            "warning": warn,
        }

    if not obs_card or not obs_lock:
        missing = [k for k, v in (("value_card_digest", obs_card), ("study_lock_digest", obs_lock)) if not v]
        warn = (
            f"study_digest_mismatch: run is missing {', '.join(missing)} "
            f"required by sealed study_id={study_id!r} rev {rev}"
        )
        return {
            **base,
            "status": "mismatch",
            "study_evidence_status": "ineligible",
            "study_evidence_reason": warn,
            "value_card_match": bool(obs_card and exp_card == obs_card),
            "study_lock_match": bool(obs_lock and exp_lock == obs_lock),
            "revision_match": bool(obs_rev is None or rev == obs_rev),
            "suite_digest_match": bool(not obs_suite or (act_suite and obs_suite == act_suite)),
            "plan_match": False,
            "warning": warn,
        }

    card_ok = obs_card == exp_card
    lock_ok = obs_lock == exp_lock
    diffs: list[str] = []
    if not card_ok:
        diffs.append(f"value_card_digest(sealed={_short(exp_card)}!=run={_short(obs_card)})")
    if not lock_ok:
        diffs.append(f"study_lock_digest(sealed={_short(exp_lock)}!=run={_short(obs_lock)})")

    rev_ok = True
    if obs_rev_invalid:
        rev_ok = False
        diffs.append(f"study_revision(invalid={obs_rev_str!r})")
    elif obs_rev is not None and rev != obs_rev:
        rev_ok = False
        diffs.append(f"study_revision(sealed={rev}!=run={obs_rev})")

    suite_ok = True
    if obs_suite is not None:
        if not DIGEST_HEX_RE.fullmatch(obs_suite):
            suite_ok = False
            diffs.append(f"study_suite_digest(invalid={_short(obs_suite)})")
        elif not act_suite or obs_suite != act_suite:
            suite_ok = False
            diffs.append(f"suite_digest(bound={_short(obs_suite)}!=actual={_short(act_suite)})")
    elif obs_kind == "measurement":
        suite_ok = False
        diffs.append("missing study_suite_digest for measurement run")

    plan_ok = True
    if obs_kind is not None and obs_kind not in STUDY_RUN_KINDS:
        plan_ok = False
        diffs.append(f"invalid study_run_kind={obs_kind!r}")

    if obs_kind == "calibration" and observed_candidate_arms is not None:
        allowed_cal = {CAL_ARM_AA, CAL_ARM_KNOWN_BAD, CAL_ARM_KNOWN_GOOD}
        bad_cal = sorted(n for n in observed_candidate_arms if n not in allowed_cal)
        if bad_cal:
            plan_ok = False
            diffs.append(f"non-calibration arm(s) in calibration run: {','.join(bad_cal)}")

    arms_plan = latest_spec.get("arms_plan") if isinstance(latest_spec.get("arms_plan"), dict) else None
    if latest_spec.get("measurement_mode") == "pilot":
        if (observed_run_kind != "measurement" or not arms_plan
                or st not in ("study_locked", "calibrated", "running", "completed")
                or arms_plan.get("attempts") not in (1, 2)
                or str(observed_attempts) != str(arms_plan.get("attempts"))
                or arms_plan.get("invalid_reader_plan")
                or not _pilot_readers_match(latest_spec)):
            plan_ok = False
            diffs.append("invalid pilot measurement plan")
        if observed_value_card_digest != exp_card or observed_study_lock_digest != exp_lock:
            plan_ok = False
            diffs.append("pilot lock must match exactly")
        if not obs_rev or obs_rev_str != str(rev) or (latest_spec.get("protected_questions")
                and (study_id != latest_spec.get("study_id") or str(observed_revision) != str(rev))):
            rev_ok = False
            diffs.append("missing or invalid pilot revision")
        if not obs_suite or observed_suite_digest != latest_spec.get("sealed_suite_digest") or actual_suite_digest != obs_suite:
            suite_ok = False
            diffs.append("pilot suite differs from sealed tasks")
    # The caller only runs the per-trial guard for an explicit measurement.
    # A missing kind must not fall through to the legacy digest-only check.
    reader_plan = arms_plan and (arms_plan.get("invalid_reader_plan") or any(
        "reader_pair" in arm for arm in arms_plan.get("native_arms", ())
    ))
    if reader_plan and obs_kind is None:
        plan_ok = False
        diffs.append("missing study_run_kind for reader comparison")
    if obs_kind == "measurement" and arms_plan is not None:
        locked_attempts = arms_plan.get("attempts")
        att_str = str(observed_attempts).strip() if observed_attempts is not None else ""
        if reader_plan:
            if arms_plan.get("invalid_reader_plan") or st not in ("study_locked", "calibrated", "running", "completed"):
                plan_ok = False
                diffs.append("invalid sealed reader_pair")
            if obs_rev_str != str(rev) or not obs_rev:
                rev_ok = False
                diffs.append("missing or invalid study_revision for reader comparison")
            if not att_str:
                plan_ok = False
                diffs.append("missing attempts for reader comparison")
        if locked_attempts is not None and att_str:
            if not att_str.isdigit() or int(att_str) != int(locked_attempts):
                plan_ok = False
                diffs.append(f"attempts(locked={locked_attempts}!=run={att_str})")
        locked_arms = arms_plan.get("candidate_arm_names")
        if locked_arms is None and isinstance(arms_plan.get("arms"), list):
            locked_arms = sorted(
                str(item.get("name")).strip()
                for item in arms_plan["arms"]
                if isinstance(item, dict)
                and str(item.get("name") or "").strip()
                and str(item.get("name") or "").strip() != "current"
            )
        if locked_arms is not None and observed_candidate_arms is not None:
            got_arms = (list(observed_candidate_arms) if latest_spec.get("protected_questions") else
                        sorted(str(n).strip() for n in observed_candidate_arms if str(n).strip() and str(n).strip() != "current"))
            if got_arms != sorted(locked_arms):
                plan_ok = False
                diffs.append(f"arms(locked={locked_arms}!=run={got_arms})")

    if cross_arm_disagreements:
        plan_ok = False
        diffs.append(f"cross_arm_provenance({'; '.join(cross_arm_disagreements)})")

    if card_ok and lock_ok and rev_ok and suite_ok and plan_ok and not diffs:
        return {
            **base,
            "status": "match",
            "study_evidence_status": "eligible",
            "study_evidence_reason": None,
            "value_card_match": True,
            "study_lock_match": True,
            "revision_match": True,
            "suite_digest_match": True,
            "plan_match": True,
            "warning": None,
        }

    warn = f"study_digest_mismatch: {', '.join(diffs)} against study_id={study_id!r} rev {rev}"
    return {
        **base,
        "status": "mismatch",
        "study_evidence_status": "ineligible",
        "study_evidence_reason": warn,
        "value_card_match": card_ok,
        "study_lock_match": lock_ok,
        "revision_match": rev_ok,
        "suite_digest_match": suite_ok,
        "plan_match": plan_ok,
        "warning": warn,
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
