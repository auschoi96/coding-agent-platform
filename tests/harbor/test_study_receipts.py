"""Tests for Studio Phase 4 (P4-2): gate.py study digest verification & append-only study_calibration_v1 receipts.

All tests are strictly local / print-only / mock Spark — ZERO rows written to live append-only UC tables.
"""

from __future__ import annotations

import json
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

import gate
from cap_harbor import arms, study_receipts as sr
from test_gate import Col, Frame, fake_gate_env, usage_row

REPO_ROOT = Path(__file__).resolve().parents[2]
JOBS_YML = REPO_ROOT / "bundles" / "evals" / "resources" / "jobs.yml"
DAY = datetime(2026, 12, 12, tzinfo=timezone.utc)
CARD_DIGEST = "1" * 64
LOCK_DIGEST = "2" * 64
WRONG_DIGEST = "9" * 64
_SDK = {"runtime_image": "kit.cap_images.sdk@sha256:" + "a" * 64, "sdk_package": "example-sdk==1.2"}
_SKILL = {"skills": "skills/release-notes/v2"}
_TOOLS = {"mcp_servers": arms.ONTOLOGY_SERVER, "mcp_tools": arms.ONTOLOGY_TOOLS}
_SERVER = f"{arms.ONTOLOGY_SERVER.replace('.', '-')}=https://ws.example/ai-gateway/mcp-services/{arms.ONTOLOGY_SERVER}"
_PAIR = "a" * 64
_READER_ARM = {"name": "modeled-data", **_TOOLS, "reader_pair": _PAIR}
_READER_PLAN = {
    "job_key": "cap_harbor_codex", "current_model": "openai/kit.cap_gateway.coding_astra", "reasoning_effort": "high",
    "attempts": 1, "n_concurrent": 2, "shipped_components": "none", "arms": [_READER_ARM],
}


def test_study_calibration_schema_16_columns_and_zero_update_delete():
    assert len(sr.STUDY_CALIBRATION_COLUMNS) == 16
    assert sr.STUDY_CALIBRATION_COLUMNS == (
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
    # Append-only invariant: zero UPDATE / DELETE SQL statements in study_receipts.py
    src = Path(sr.__file__).read_text(encoding="utf-8")
    assert not re.search(r"\b(UPDATE\s+\S+\s+SET|DELETE\s+FROM|MERGE\s+INTO)\b", src, re.IGNORECASE)

    # Unknown key refused fail-closed
    bad = sr.build_calibration_receipt(
        calibration_id="cal-1",
        study_id="study-a",
        value_card_digest=CARD_DIGEST,
        study_lock_digest=LOCK_DIGEST,
        suite_digest="a" * 64,
        digest_status="match",
        gate_cal_run_id="job-1",
        known_answer_report=None,
        aa_verdict="safe",
        known_bad_verdict="worse",
    )
    with pytest.raises(ValueError, match="unknown column"):
        sr.validate_calibration_receipt({**bad, "extra_col": "nope"})

    # Null NOT NULL column refused fail-closed
    with pytest.raises(ValueError, match="NOT NULL"):
        sr.validate_calibration_receipt({**bad, "study_lock_digest": ""})


def test_verify_study_digests_and_plan_check_annotation():
    sealed = {
        "study_id": "study-a",
        "revision_num": 3,
        "status": "study_locked",
        "value_card_digest": CARD_DIGEST,
        "study_lock_digest": LOCK_DIGEST,
    }
    # 1. Exact match
    m = sr.verify_study_digests(
        study_id="study-a",
        observed_value_card_digest=CARD_DIGEST,
        observed_study_lock_digest=LOCK_DIGEST,
        latest_spec=sealed,
    )
    assert m["status"] == "match" and m["warning"] is None
    assert sr.annotate_plan_check("none", m) == "study_digest=match(study=study-a,rev=3)"
    assert sr.annotate_plan_check("ok", m) == "ok;study_digest=match(study=study-a,rev=3)"

    # 2. Digest mismatch -> explicit plan_check warning
    mm = sr.verify_study_digests(
        study_id="study-a",
        observed_value_card_digest=CARD_DIGEST,
        observed_study_lock_digest=WRONG_DIGEST,
        latest_spec=sealed,
    )
    assert mm["status"] == "mismatch" and "study_lock_digest" in mm["warning"]
    ann = sr.annotate_plan_check("none", mm)
    assert ann.startswith("study_digest=mismatch;warning=study_digest_mismatch:")

    # 3. Draft / unsealed -> unverified warning
    draft = {**sealed, "status": "draft", "study_lock_digest": None}
    unv = sr.verify_study_digests(
        study_id="study-a",
        observed_value_card_digest=CARD_DIGEST,
        observed_study_lock_digest=LOCK_DIGEST,
        latest_spec=draft,
    )
    assert unv["status"] == "unverified" and "not sealed" in unv["warning"]

    # 4. Missing study -> unverified warning
    miss = sr.verify_study_digests(
        study_id="study-missing",
        observed_value_card_digest=CARD_DIGEST,
        observed_study_lock_digest=LOCK_DIGEST,
        latest_spec=None,
    )
    assert miss["status"] == "unverified" and "not found" in miss["warning"]


def test_overall_trust_status_truth_table():
    # Clean pass
    assert sr.compute_overall_trust_status(
        digest_status="match",
        known_answer_job_run_id=12345,
        fp_upper_bound=0.08,
        reference_pass=1.0,
        nop_pass=0.0,
        aa_verdict="safe",
        known_bad_verdict="worse",
        known_good_verdict="better",
    ) == "pass"

    # Fail cases: digest mismatch, reference < 1.0, nop > 0.0, fp > 0.25, aa false alarm, known-bad missed
    assert sr.compute_overall_trust_status(
        digest_status="mismatch", known_answer_job_run_id=1, fp_upper_bound=0.05,
        reference_pass=1.0, nop_pass=0.0, aa_verdict="safe", known_bad_verdict="worse",
    ) == "fail"
    assert sr.compute_overall_trust_status(
        digest_status="match", known_answer_job_run_id=1, fp_upper_bound=0.05,
        reference_pass=0.9, nop_pass=0.0, aa_verdict="safe", known_bad_verdict="worse",
    ) == "fail"
    assert sr.compute_overall_trust_status(
        digest_status="match", known_answer_job_run_id=1, fp_upper_bound=0.05,
        reference_pass=1.0, nop_pass=0.1, aa_verdict="safe", known_bad_verdict="worse",
    ) == "fail"
    assert sr.compute_overall_trust_status(
        digest_status="match", known_answer_job_run_id=1, fp_upper_bound=0.30,
        reference_pass=1.0, nop_pass=0.0, aa_verdict="safe", known_bad_verdict="worse",
    ) == "fail"
    assert sr.compute_overall_trust_status(
        digest_status="match", known_answer_job_run_id=1, fp_upper_bound=0.05,
        reference_pass=1.0, nop_pass=0.0, aa_verdict="worse", known_bad_verdict="worse",
    ) == "fail"
    assert sr.compute_overall_trust_status(
        digest_status="match", known_answer_job_run_id=1, fp_upper_bound=0.05,
        reference_pass=1.0, nop_pass=0.0, aa_verdict="safe", known_bad_verdict="safe",
    ) == "fail"

    # Warn cases: missing Layer A, moderate FP bound (0.10 < fp <= 0.25), incomplete known-bad
    assert sr.compute_overall_trust_status(
        digest_status="match", known_answer_job_run_id=None, fp_upper_bound=None,
        reference_pass=None, nop_pass=None, aa_verdict="safe", known_bad_verdict="worse",
    ) == "warn"
    assert sr.compute_overall_trust_status(
        digest_status="match", known_answer_job_run_id=1, fp_upper_bound=0.18,
        reference_pass=1.0, nop_pass=0.0, aa_verdict="safe", known_bad_verdict="worse",
    ) == "warn"
    assert sr.compute_overall_trust_status(
        digest_status="match", known_answer_job_run_id=1, fp_upper_bound=0.05,
        reference_pass=1.0, nop_pass=0.0, aa_verdict="safe", known_bad_verdict="incomplete",
    ) == "warn"


def test_missing_study_tables_fail_with_clear_error_when_study_id_set():
    class _MissingSpark:
        def table(self, name: str):
            raise RuntimeError(f"TABLE_OR_VIEW_NOT_FOUND: {name}")

    fake_f = SimpleNamespace(col=lambda c: SimpleNamespace(__eq__=lambda self, v: (c, v)))
    with pytest.raises(sr.StudyTableError, match="missing or unreadable"):
        sr.load_latest_study_spec(_MissingSpark(), fake_f, "c.cap_evals.study_specs_v1", "study-a")
    with pytest.raises(sr.StudyTableError, match="--study-specs-table is required"):
        sr.load_latest_study_spec(_MissingSpark(), fake_f, "", "study-a")

    receipt = sr.build_calibration_receipt(
        calibration_id="cal-1", study_id="study-a", value_card_digest=CARD_DIGEST, study_lock_digest=LOCK_DIGEST,
        suite_digest="a" * 64, digest_status="match", gate_cal_run_id="job-1",
        known_answer_report=None, aa_verdict="safe", known_bad_verdict="worse",
    )
    with pytest.raises(sr.StudyTableError, match="missing or unreadable"):
        sr.append_calibration_receipt(_MissingSpark(), fake_f, "c.cap_evals.study_calibration_v1", receipt, print_only=False)
    # Under print_only=True, never touches Spark and writes zero rows
    assert sr.append_calibration_receipt(_MissingSpark(), fake_f, "c.cap_evals.study_calibration_v1", receipt, print_only=True) is False


def test_gate_main_digest_mismatch_warning_and_calibration_receipt_append(monkeypatch, tmp_path: Path):
    """End-to-end gate.main() with mock Spark (zero live writes):
    1. Digest mismatch sets explicit warning in card.plan_check and gate/report.json['study_digest_check'].
    2. Calibration multi-arm run (current + aa-null + known-bad) writes 0 rows under --print-only,
       and appends 1 exact 16-column immutable row to study_calibration_v1 otherwise (idempotent on re-run).
    """
    suites_dir = tmp_path / "suites"
    suites_dir.mkdir(exist_ok=True)
    (suites_dir / "x.profile.yaml").write_text("margin: 0.10\nanchors: []\n", encoding="utf-8")

    spec_rows = [
        {"study_id": "study-cal", "revision_num": 1, "status": "draft", "value_card_digest": None, "study_lock_digest": None},
        {"study_id": "study-cal", "revision_num": 2, "status": "study_locked", "value_card_digest": CARD_DIGEST, "study_lock_digest": LOCK_DIGEST},
    ]

    def _run_case(*, lock_digest: str, print_only: bool, with_cal_arms: bool, repeat_reward: float | None = None,
                  native_plan: bool = False):
        usage, trials = [], []
        for i in range(6):
            task = f"task-{i:02d}"
            base = {
                **usage_row("job-base", f"{task}__b0", task, 1.0),
                "started_at": DAY,
                "finished_at": DAY + timedelta(minutes=2),
                "recorded_at": DAY + timedelta(minutes=2),
            }
            cur = {
                **usage_row("job-cal", f"{task}__c0", task, 1.0),
                "started_at": DAY + timedelta(days=1),
                "finished_at": DAY + timedelta(days=1, minutes=2),
                "recorded_at": DAY + timedelta(days=1, minutes=2),
            }
            usage.extend([base, cur])
            trials.append({**base, "labels": {"harbor_version": "0.26.0"}})
            trials.append({
                **cur,
                "labels": {
                    "harbor_version": "0.26.0",
                    "study_id": "study-cal",
                    "value_card_digest": CARD_DIGEST,
                    "study_lock_digest": lock_digest,
                },
            })
            if with_cal_arms:
                aa = {
                    **usage_row("job-cal-aa-null", f"{task}__aa0", task, 1.0),
                    "started_at": DAY + timedelta(days=1),
                    "finished_at": DAY + timedelta(days=1, minutes=2),
                    "recorded_at": DAY + timedelta(days=1, minutes=2),
                }
                kb = {
                    **usage_row("job-cal-known-bad", f"{task}__kb0", task, 0.0 if repeat_reward is None else repeat_reward),
                    "started_at": DAY + timedelta(days=1),
                    "finished_at": DAY + timedelta(days=1, minutes=2),
                    "recorded_at": DAY + timedelta(days=1, minutes=2),
                }
                usage.extend([aa, kb])
                trials.append({
                    **aa,
                    "labels": {
                        "harbor_version": "0.26.0",
                        "comparison": "job-cal",
                        "arm": "aa-null",
                        "study_id": "study-cal",
                        "value_card_digest": CARD_DIGEST,
                        "study_lock_digest": lock_digest,
                    },
                })
                trials.append({
                    **kb,
                    "labels": {
                        "harbor_version": "0.26.0",
                        "comparison": "job-cal",
                        "arm": "known-bad",
                        **({"arm_config_digest": "a" * 64} if repeat_reward is None else {}),
                        "study_id": "study-cal",
                        "value_card_digest": CARD_DIGEST,
                        "study_lock_digest": lock_digest,
                    },
                })

        captured_gate_rows: list[dict] = []
        captured_cal_rows: list[dict] = []
        captured_dicts: dict[str, dict] = {}
        cal_store: list[dict] = []
        logged_runs = ["job-base", "job-cal"] + (["job-cal-aa-null", "job-cal-known-bad"] if with_cal_arms else [])
        fake_gate_env(
            monkeypatch,
            {"v": usage, "t": trials, "i": [], "q": [], "r": [], "specs": spec_rows, "cal": cal_store},
            logged_runs=logged_runs,
            captured_rows=captured_gate_rows,
        )
        # Intercept saveAsTable on "cal" vs "r" so calibration receipts are captured with exact 16-column schema!
        spark_cls = sys.modules["pyspark.sql"].SparkSession
        orig_spark = spark_cls.builder.getOrCreate()
        orig_table = orig_spark.table
        orig_cdf = orig_spark.createDataFrame

        class _CalSchema:
            def fieldNames(self):
                return list(sr.STUDY_CALIBRATION_COLUMNS)

        def _wrapped_table(name: str):
            df = orig_table(name)
            if name == "cal":
                return SimpleNamespace(schema=_CalSchema(), where=df.where, collect=df.collect)
            return df

        def _wrapped_cdf(rows_arg, schema=None):
            if isinstance(schema, _CalSchema):
                row_dicts = [dict(zip(schema.fieldNames(), r)) for r in rows_arg]

                class _W:
                    @property
                    def write(self):
                        return self

                    def mode(self, _m):
                        return self

                    def saveAsTable(self, _t):
                        captured_cal_rows.extend(row_dicts)
                        cal_store.extend(row_dicts)

                return _W()
            return orig_cdf(rows_arg, schema)

        orig_spark.table = _wrapped_table
        orig_spark.createDataFrame = _wrapped_cdf
        mlflow_mod = sys.modules["mlflow"]
        mlflow_mod.log_dict = lambda d, path, *a, **k: captured_dicts.__setitem__(path, d)
        argv = [
            "gate.py",
            "--run-id", "job-cal",
            "--baseline-run-ids", "job-base",
            "--trials-table", "t",
            "--usage-view", "v",
            "--results-table", "r",
            "--experiment", "e",
            "--integrity-table", "i",
            "--review-dataset", "q",
            "--study-specs-table", "specs",
            "--study-calibration-table", "cal",
            "--attempts", "1",
            "--code-dir", str(tmp_path),
            "--wait-minutes", "0",
        ]
        if native_plan:
            spec_rows[-1]["arms_plan_json"] = json.dumps({
                "job_key": "cap_harbor_regression", "shipped_components": "none", "attempts": 3,
                "arms": [{"name": "candidate", **_SDK}],
            })
            argv.extend(["--study-run-kind", "calibration"])
        if print_only:
            argv.append("--print-only")
        monkeypatch.setattr(sys, "argv", argv)
        gate.main()
        return captured_gate_rows, captured_cal_rows, captured_dicts

    # 1. Digest mismatch on single-arm study run -> explicit plan_check warning
    g_rows, c_rows, dicts = _run_case(lock_digest=WRONG_DIGEST, print_only=False, with_cal_arms=False)
    assert len(g_rows) == 1
    assert "study_digest=mismatch;warning=study_digest_mismatch:" in g_rows[0]["labels"]["card.plan_check"]
    assert dicts["gate/report.json"]["study_digest_check"]["status"] == "mismatch"
    assert c_rows == []

    # 2. Calibration run under --print-only -> ZERO rows written to study_calibration_v1
    g_rows2, c_rows2, _ = _run_case(lock_digest=LOCK_DIGEST, print_only=True, with_cal_arms=True)
    assert g_rows2 == [] and c_rows2 == []

    # 3. Calibration run (non-print-only) -> 1 exact 16-column immutable receipt appended
    g_rows3, c_rows3, _ = _run_case(lock_digest=LOCK_DIGEST, print_only=False, with_cal_arms=True)
    assert len(c_rows3) == 1
    rec = c_rows3[0]
    assert set(rec.keys()) == sr.STUDY_CALIBRATION_COLUMN_SET
    assert rec["calibration_id"] == "cal-job-cal-study-cal"
    assert rec["study_id"] == "study-cal"
    assert rec["value_card_digest"] == CARD_DIGEST
    assert rec["study_lock_digest"] == LOCK_DIGEST
    assert rec["gate_cal_run_id"] == "job-cal"
    assert rec["aa_verdict"] in ("inconclusive", "no_detectable_change", "safe")
    assert rec["known_bad_verdict"] == "worse"
    # Layer A known_answer_dir not set -> warn (never silently pass without Layer A!)
    assert rec["overall_trust_status"] == "warn"

    # Repeating current with just a different label is inconclusive about sensitivity,
    # whether the repeat passed everything or appeared to regress.
    for reward in (1.0, 0.0):
        _, receipts, _ = _run_case(lock_digest=LOCK_DIGEST, print_only=False, with_cal_arms=True, repeat_reward=reward)
        assert len(receipts) == 1
        assert receipts[0]["known_bad_verdict"] == "unverified"
        assert receipts[0]["overall_trust_status"] == "warn"

    # Calibration uses its own sensitivity arms even when the measurement locks an SDK.
    rows, receipts, _ = _run_case(lock_digest=LOCK_DIGEST, print_only=False, with_cal_arms=True, native_plan=True)
    assert all(r["labels"]["card.study_evidence_status"] == "eligible" for r in rows)
    assert receipts[0]["overall_trust_status"] == "warn"


@pytest.mark.parametrize("digest,aa,reference,expected", [
    ("match", "safe", 1.0, "warn"),
    ("mismatch", "safe", 1.0, "fail"),
    ("match", "better", 1.0, "fail"),
    ("match", "safe", 0.0, "fail"),
])
def test_repeatability_only_cannot_establish_sensitivity_or_clear_failures(digest, aa, reference, expected):
    assert sr.compute_overall_trust_status(
        digest_status=digest, known_answer_job_run_id=111, fp_upper_bound=0.05,
        reference_pass=reference, nop_pass=0.0, aa_verdict=aa, known_bad_verdict="unverified",
    ) == expected


def test_effective_arm_verdict_maps_safe_plus_better_true():
    assert sr.effective_arm_verdict({"card": {"card.verdict": "safe", "card.better": "true"}, "verdict": "no_detectable_change"}) == "better"
    assert sr.effective_arm_verdict({"card": {"card.verdict": "safe", "card.better": "false"}, "verdict": "no_detectable_change"}) == "safe"
    assert sr.effective_arm_verdict({"card": {"card.verdict": "worse", "card.better": "true"}, "verdict": "regression"}) == "worse"
    assert sr.effective_arm_verdict({"card": {}, "verdict": "regression"}) == "regression"
    assert sr.effective_arm_verdict({"verdict": "no_detectable_change"}) == "no_detectable_change"


def test_gate_main_better_arm_shape_fails_aa_and_records_known_good(monkeypatch, tmp_path):
    """Real gate.py emits `card.verdict='safe'` + `card.better='true'` for Better arms; prove A/A fails closed and known-good records 'better'."""
    (tmp_path / "suites").mkdir(parents=True, exist_ok=True)
    (tmp_path / "suites" / "x.profile.yaml").write_text(
        'margin: 0.10\nkind: capability\nmargin_rationale: "calibration better-arm test"\n',
        encoding="utf-8",
    )
    tasks = [f"task-{i}" for i in range(1, 9)]
    spec_rows = [
        {
            "study_id": "study-cal",
            "revision_num": 1,
            "status": "locked",
            "value_card_digest": CARD_DIGEST,
            "study_lock_digest": LOCK_DIGEST,
        }
    ]

    def _run_better_case(*, aa_reward: float, kb_reward: float, kg_reward: float | None):
        usage = []
        trials = []
        for task in tasks:
            # Baseline + current both 0.0 -> any arm passing 8/8 (1.0) produces real gate.py Better (safe + better="true").
            for run_id, day_off, rew in (("job-base", 0, 0.0), ("job-cal", 1, 0.0)):
                r = {
                    **usage_row(run_id, f"{task}__{run_id}", task, rew),
                    "started_at": DAY + timedelta(days=day_off),
                    "finished_at": DAY + timedelta(days=day_off, minutes=2),
                    "recorded_at": DAY + timedelta(days=day_off, minutes=2),
                }
                usage.append(r)
                lbl = {"harbor_version": "0.26.0"}
                if run_id == "job-cal":
                    lbl.update({
                        "comparison": "job-cal",
                        "arm": "current",
                        "study_id": "study-cal",
                        "value_card_digest": CARD_DIGEST,
                        "study_lock_digest": LOCK_DIGEST,
                    })
                trials.append({**r, "labels": lbl})
            arm_specs = [("aa-null", aa_reward), ("known-bad", kb_reward)]
            if kg_reward is not None:
                arm_specs.append(("known-good-oracle-hint", kg_reward))
            for arm_name, rew in arm_specs:
                rid = f"job-cal-{arm_name}"
                r = {
                    **usage_row(rid, f"{task}__{arm_name}", task, rew),
                    "started_at": DAY + timedelta(days=1),
                    "finished_at": DAY + timedelta(days=1, minutes=2),
                    "recorded_at": DAY + timedelta(days=1, minutes=2),
                }
                usage.append(r)
                trials.append({
                    **r,
                    "labels": {
                        "harbor_version": "0.26.0",
                        "comparison": "job-cal",
                        "arm": arm_name,
                        "study_id": "study-cal",
                        "value_card_digest": CARD_DIGEST,
                        "study_lock_digest": LOCK_DIGEST,
                    },
                })

        captured_gate_rows: list[dict] = []
        captured_cal_rows: list[dict] = []
        cal_store: list[dict] = []
        logged_runs = ["job-base", "job-cal", "job-cal-aa-null", "job-cal-known-bad"] + (
            ["job-cal-known-good-oracle-hint"] if kg_reward is not None else []
        )
        fake_gate_env(
            monkeypatch,
            {"v": usage, "t": trials, "i": [], "q": [], "r": [], "specs": spec_rows, "cal": cal_store},
            logged_runs=logged_runs,
            captured_rows=captured_gate_rows,
        )
        spark_cls = sys.modules["pyspark.sql"].SparkSession
        orig_spark = spark_cls.builder.getOrCreate()
        orig_table = orig_spark.table
        orig_cdf = orig_spark.createDataFrame

        class _CalSchema:
            def fieldNames(self):
                return list(sr.STUDY_CALIBRATION_COLUMNS)

        def _wrapped_table(name: str):
            df = orig_table(name)
            if name == "cal":
                return SimpleNamespace(schema=_CalSchema(), where=df.where, collect=df.collect)
            return df

        def _wrapped_cdf(rows_arg, schema=None):
            if isinstance(schema, _CalSchema):
                row_dicts = [dict(zip(schema.fieldNames(), r)) for r in rows_arg]

                class _W:
                    @property
                    def write(self):
                        return self

                    def mode(self, _m):
                        return self

                    def saveAsTable(self, _t):
                        captured_cal_rows.extend(row_dicts)
                        cal_store.extend(row_dicts)

                return _W()
            return orig_cdf(rows_arg, schema)

        orig_spark.table = _wrapped_table
        orig_spark.createDataFrame = _wrapped_cdf
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "gate.py",
                "--run-id", "job-cal",
                "--baseline-run-ids", "job-base",
                "--trials-table", "t",
                "--usage-view", "v",
                "--results-table", "r",
                "--experiment", "e",
                "--integrity-table", "i",
                "--review-dataset", "q",
                "--study-specs-table", "specs",
                "--study-calibration-table", "cal",
                "--attempts", "1",
                "--code-dir", str(tmp_path),
                "--wait-minutes", "0",
            ],
        )
        gate.main()
        return captured_gate_rows, captured_cal_rows

    # Case 1: False-positive A/A Better -> gate emits card.verdict='safe' + card.better='true', receipt MUST record 'better' -> overall_trust_status='fail'!
    g1, c1 = _run_better_case(aa_reward=1.0, kb_reward=0.0, kg_reward=None)
    aa_gate = next(r for r in g1 if r["labels"].get("card.arm") == "aa-null")
    assert aa_gate["labels"]["card.verdict"] == "safe"
    assert aa_gate["labels"]["card.better"] == "true"
    assert len(c1) == 1
    assert c1[0]["aa_verdict"] == "better"
    assert c1[0]["overall_trust_status"] == "fail"

    # Case 2: Truly Better known-good-oracle-hint -> gate emits card.verdict='safe' + card.better='true', receipt MUST record known_good_verdict='better'!
    g2, c2 = _run_better_case(aa_reward=0.0, kb_reward=0.0, kg_reward=1.0)
    kg_gate = next(r for r in g2 if r["labels"].get("card.arm") == "known-good-oracle-hint")
    assert kg_gate["labels"]["card.verdict"] == "safe"
    assert kg_gate["labels"]["card.better"] == "true"
    assert len(c2) == 1
    assert c2[0]["known_good_verdict"] == "better"


def test_jobs_yml_wires_study_tables_to_gate_tasks():
    doc = yaml.safe_load(JOBS_YML.read_text(encoding="utf-8"))
    jobs = doc["resources"]["jobs"]
    study_job_params = (
        "study_id",
        "study_revision",
        "value_card_digest",
        "study_lock_digest",
        "study_suite_digest",
        "study_run_kind",
    )
    for job_key in ("cap_harbor_regression", "cap_harbor_codex", "cap_harbor_terminus"):
        job_spec = jobs[job_key]
        declared = {p["name"]: p.get("default") for p in job_spec.get("parameters", [])}
        for name in study_job_params:
            assert name in declared, f"{job_key} missing job parameter {name}"
            assert declared[name] == "", f"{job_key} parameter {name} must default to empty string"

        harbor_task = next(t for t in job_spec["tasks"] if t["task_key"] == "harbor")
        h_params = harbor_task["python_wheel_task"]["parameters"]
        for name in study_job_params:
            flag = f"--{name.replace('_', '-')}"
            assert flag in h_params
            assert h_params[h_params.index(flag) + 1] == f"{{{{job.parameters.{name}}}}}"

        gate_task = next(t for t in job_spec["tasks"] if t["task_key"] == "gate")
        params = gate_task["python_wheel_task"]["parameters"]
        assert "--study-specs-table" in params and params[params.index("--study-specs-table") + 1] == "${var.catalog}.cap_evals.study_specs_v1"
        assert "--study-calibration-table" in params and params[params.index("--study-calibration-table") + 1] == "${var.catalog}.cap_evals.study_calibration_v1"
        for name in study_job_params:
            flag = f"--{name.replace('_', '-')}"
            assert flag in params
            assert params[params.index(flag) + 1] == f"{{{{job.parameters.{name}}}}}"


def test_g7_verify_study_digests_fail_closed_evidence_status():
    sealed = {
        "study_id": "study-g7",
        "revision_num": 4,
        "status": "study_locked",
        "value_card_digest": CARD_DIGEST,
        "study_lock_digest": LOCK_DIGEST,
        "claims_matrix": {"suite_name": "suites/smoke.yaml"},
        "arms_plan": {
            "attempts": 3,
            "arms": [
                {"name": "current", "model": "anthropic/c.cap_gateway.coding_default"},
                {"name": "cand-a", "model": "anthropic/c.cap_gateway.coding_alt"},
            ],
        },
    }
    suite_d = "a" * 64
    other_d = "b" * 64

    # Clean match -> eligible
    ok = sr.verify_study_digests(
        study_id="study-g7",
        observed_value_card_digest=CARD_DIGEST,
        observed_study_lock_digest=LOCK_DIGEST,
        observed_revision="4",
        observed_suite_digest=suite_d,
        actual_suite_digest=suite_d,
        observed_run_kind="measurement",
        observed_attempts=3,
        observed_candidate_arms=["cand-a"],
        latest_spec=sealed,
    )
    assert ok["status"] == "match"
    assert ok["study_evidence_status"] == "eligible"
    assert ok["study_evidence_reason"] is None

    # Revision mismatch -> ineligible + named reason
    bad_rev = sr.verify_study_digests(
        study_id="study-g7",
        observed_value_card_digest=CARD_DIGEST,
        observed_study_lock_digest=LOCK_DIGEST,
        observed_revision="3",
        observed_suite_digest=suite_d,
        actual_suite_digest=suite_d,
        observed_run_kind="measurement",
        latest_spec=sealed,
    )
    assert bad_rev["status"] == "mismatch"
    assert bad_rev["study_evidence_status"] == "ineligible"
    assert "study_revision" in (bad_rev["study_evidence_reason"] or "")

    # Actual suite digest mismatch -> ineligible
    bad_suite = sr.verify_study_digests(
        study_id="study-g7",
        observed_value_card_digest=CARD_DIGEST,
        observed_study_lock_digest=LOCK_DIGEST,
        observed_revision="4",
        observed_suite_digest=suite_d,
        actual_suite_digest=other_d,
        observed_run_kind="measurement",
        latest_spec=sealed,
    )
    assert bad_suite["status"] == "mismatch"
    assert bad_suite["study_evidence_status"] == "ineligible"
    assert "suite_digest" in (bad_suite["study_evidence_reason"] or "")

    # Attempts mismatch -> ineligible
    bad_attempts = sr.verify_study_digests(
        study_id="study-g7",
        observed_value_card_digest=CARD_DIGEST,
        observed_study_lock_digest=LOCK_DIGEST,
        observed_revision="4",
        observed_suite_digest=suite_d,
        actual_suite_digest=suite_d,
        observed_run_kind="measurement",
        observed_attempts=1,
        observed_candidate_arms=["cand-a"],
        latest_spec=sealed,
    )
    assert bad_attempts["status"] == "mismatch"
    assert bad_attempts["study_evidence_status"] == "ineligible"
    assert "attempts" in (bad_attempts["study_evidence_reason"] or "")

    # Candidate arms mismatch -> ineligible
    bad_arms = sr.verify_study_digests(
        study_id="study-g7",
        observed_value_card_digest=CARD_DIGEST,
        observed_study_lock_digest=LOCK_DIGEST,
        observed_revision="4",
        observed_suite_digest=suite_d,
        actual_suite_digest=suite_d,
        observed_run_kind="measurement",
        observed_attempts=3,
        observed_candidate_arms=["cand-b"],
        latest_spec=sealed,
    )
    assert bad_arms["status"] == "mismatch"
    assert bad_arms["study_evidence_status"] == "ineligible"
    assert "arms" in (bad_arms["study_evidence_reason"] or "")

    # Cross-arm disagreement -> ineligible
    expected_lbls = {
        "study_id": "study-g7",
        "study_revision": "4",
        "value_card_digest": CARD_DIGEST,
        "study_lock_digest": LOCK_DIGEST,
        "study_suite_digest": suite_d,
        "study_run_kind": "measurement",
    }
    cross_err = sr.check_cross_arm_study_labels(
        [
            {"run_id": "job-1", "study_labels": expected_lbls},
            {"run_id": "job-1-cand-a", "study_labels": {**expected_lbls, "study_revision": "5"}},
        ],
        expected_lbls,
    )
    assert len(cross_err) == 1 and "study_revision" in cross_err[0]
    bad_cross = sr.verify_study_digests(
        study_id="study-g7",
        observed_value_card_digest=CARD_DIGEST,
        observed_study_lock_digest=LOCK_DIGEST,
        observed_revision="4",
        observed_suite_digest=suite_d,
        actual_suite_digest=suite_d,
        observed_run_kind="measurement",
        cross_arm_disagreements=cross_err,
        latest_spec=sealed,
    )
    assert bad_cross["status"] == "mismatch"
    assert bad_cross["study_evidence_status"] == "ineligible"
    assert "cross_arm" in (bad_cross["study_evidence_reason"] or "")


def test_g7_rolling_baseline_never_picks_calibration_run(monkeypatch, tmp_path: Path):
    """Verifier pin: rolling baseline selector MUST never pick a study_run_kind='calibration' run."""
    assert gate.is_calibration_run("calibration", None) is True
    assert gate.is_calibration_run("CALIBRATION", None) is True
    assert gate.is_calibration_run("measurement", None) is False
    assert gate.is_calibration_run(None, "cal:aa-null") is True
    assert gate.is_calibration_run(None, None) is False

    suites_dir = tmp_path / "suites"
    suites_dir.mkdir(exist_ok=True)
    (suites_dir / "x.profile.yaml").write_text("margin: 0.10\nanchors: []\n", encoding="utf-8")

    usage, trials = [], []
    for i in range(6):
        task = f"task-{i:02d}"
        # Older normal baseline run (valid rolling baseline)
        good_base = {
            **usage_row("job-good-base", f"{task}__g0", task, 1.0),
            "started_at": DAY,
            "finished_at": DAY + timedelta(minutes=2),
            "recorded_at": DAY + timedelta(minutes=2),
        }
        # Newer calibration run with NO cal:* variant (relies strictly on labels['study_run_kind'] == 'calibration'!)
        cal_run = {
            **usage_row("job-cal-only", f"{task}__c0", task, 0.0),
            "started_at": DAY + timedelta(days=1),
            "finished_at": DAY + timedelta(days=1, minutes=2),
            "recorded_at": DAY + timedelta(days=1, minutes=2),
        }
        # Current candidate run under test (uses rolling baseline — MUST pick job-good-base and NEVER job-cal-only)
        cand = {
            **usage_row("job-cand", f"{task}__n0", task, 1.0),
            "started_at": DAY + timedelta(days=2),
            "finished_at": DAY + timedelta(days=2, minutes=2),
            "recorded_at": DAY + timedelta(days=2, minutes=2),
        }
        usage.extend([good_base, cal_run, cand])
        trials.append({**good_base, "labels": {"harbor_version": "0.26.0"}})
        trials.append({
            **cal_run,
            "labels": {
                "harbor_version": "0.26.0",
                "study_id": "study-cal",
                "study_revision": "2",
                "value_card_digest": CARD_DIGEST,
                "study_lock_digest": LOCK_DIGEST,
                "study_run_kind": "calibration",
            },
        })
        trials.append({**cand, "labels": {"harbor_version": "0.26.0"}})

    captured_gate_rows: list[dict] = []
    fake_gate_env(
        monkeypatch,
        {"v": usage, "t": trials, "i": [], "q": [], "r": []},
        logged_runs=["job-good-base", "job-cal-only", "job-cand"],
        captured_rows=captured_gate_rows,
    )
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "gate.py",
            "--run-id", "job-cand",
            "--trials-table", "t",
            "--usage-view", "v",
            "--results-table", "r",
            "--experiment", "e",
            "--integrity-table", "i",
            "--review-dataset", "q",
            "--attempts", "1",
            "--code-dir", str(tmp_path),
            "--wait-minutes", "0",
        ],
    )
    gate.main()
    assert len(captured_gate_rows) == 1
    assert captured_gate_rows[0]["baseline_run_ids"] == ["job-good-base"]
    assert "job-cal-only" not in captured_gate_rows[0]["baseline_run_ids"]


def test_g7_measurement_run_never_writes_calibration_receipt_and_propagates_study_labels(monkeypatch, tmp_path: Path):
    """Measurement runs MUST propagate card.study_* + card.study_evidence_status on harbor_gate_results.labels,
    bare study_* + study_evidence_status on harbor_gate_metric_results.labels, and NEVER write study_calibration_v1.
    """
    suites_dir = tmp_path / "suites"
    suites_dir.mkdir(exist_ok=True)
    (suites_dir / "x.profile.yaml").write_text("margin: 0.10\nanchors: []\n", encoding="utf-8")

    spec_rows = [
        {
            "study_id": "study-meas",
            "revision_num": 3,
            "status": "study_locked",
            "value_card_digest": CARD_DIGEST,
            "study_lock_digest": LOCK_DIGEST,
            "claims_matrix_json": '{"suite_name": "suites/x.yaml"}',
            "arms_plan_json": '{"attempts": 1, "arms": [{"name": "current"}, {"name": "cand-a"}]}',
        }
    ]

    real_suite_digest = "a" * 64
    usage, trials = [], []
    for i in range(6):
        task = f"task-{i:02d}"
        cur = {
            **usage_row("job-meas", f"{task}__c0", task, 1.0),
            "suite_digest": real_suite_digest,
            "started_at": DAY,
            "finished_at": DAY + timedelta(minutes=2),
            "recorded_at": DAY + timedelta(minutes=2),
        }
        cand = {
            **usage_row("job-meas-cand-a", f"{task}__a0", task, 1.0),
            "suite_digest": real_suite_digest,
            "started_at": DAY,
            "finished_at": DAY + timedelta(minutes=2),
            "recorded_at": DAY + timedelta(minutes=2),
        }
        usage.extend([cur, cand])
        common_labels = {
            "harbor_version": "0.26.0",
            "comparison": "job-meas",
            "study_id": "study-meas",
            "study_revision": "3",
            "value_card_digest": CARD_DIGEST,
            "study_lock_digest": LOCK_DIGEST,
            "study_suite_digest": real_suite_digest,
            "study_run_kind": "measurement",
        }
        trials.append({**cur, "labels": {**common_labels, "arm": "current"}})
        trials.append({**cand, "labels": {**common_labels, "arm": "cand-a"}})

    captured_gate_rows: list[dict] = []
    captured_cal_rows: list[dict] = []
    fake_gate_env(
        monkeypatch,
        {"v": usage, "t": trials, "i": [], "q": [], "r": [], "specs": spec_rows, "cal": []},
        logged_runs=["job-meas", "job-meas-cand-a"],
        captured_rows=captured_gate_rows,
    )
    orig_spark = sys.modules["pyspark.sql"].SparkSession.builder.getOrCreate()
    orig_table = orig_spark.table
    orig_cdf = orig_spark.createDataFrame

    class _CalSchema:
        def fieldNames(self):
            return list(sr.STUDY_CALIBRATION_COLUMNS)

    def _wrapped_table(name: str):
        df = orig_table(name)
        if name == "cal":
            return SimpleNamespace(schema=_CalSchema(), where=df.where, collect=df.collect)
        return df

    def _wrapped_cdf(rows_arg, schema=None):
        if isinstance(schema, _CalSchema):
            captured_cal_rows.extend([dict(zip(schema.fieldNames(), r)) for r in rows_arg])
        return orig_cdf(rows_arg, schema)

    orig_spark.table = _wrapped_table
    orig_spark.createDataFrame = _wrapped_cdf

    monkeypatch.setattr(
        sys,
        "argv",
        [
            "gate.py",
            "--run-id", "job-meas",
            "--trials-table", "t",
            "--usage-view", "v",
            "--results-table", "r",
            "--experiment", "e",
            "--integrity-table", "i",
            "--review-dataset", "q",
            "--study-specs-table", "specs",
            "--study-calibration-table", "cal",
            "--attempts", "1",
            "--code-dir", str(tmp_path),
            "--wait-minutes", "0",
        ],
    )
    gate.main()
    # Zero calibration receipts written for a measurement run
    assert captured_cal_rows == []
    cand_row = next(r for r in captured_gate_rows if r["labels"].get("card.arm") == "cand-a")
    lbl = cand_row["labels"]
    assert lbl["card.study_id"] == "study-meas"
    assert lbl["card.study_revision"] == "3"
    assert lbl["card.value_card_digest"] == CARD_DIGEST
    assert lbl["card.study_lock_digest"] == LOCK_DIGEST
    assert lbl["card.study_run_kind"] == "measurement"
    assert lbl["card.study_evidence_status"] == "eligible"
    assert "card.study_evidence_reason" not in lbl


def test_g7_metric_results_receive_bare_study_labels_and_mismatch_marks_ineligible(monkeypatch, tmp_path: Path):
    """Verifier pin: harbor_gate_metric_results.labels receives bare study_* + study_evidence_* keys,
    and a digest mismatch marks BOTH gate & metric rows study_evidence_status='ineligible' with a named reason."""
    code_dir = tmp_path / "code"
    for name in ("t1", "t2", "t3"):
        tdir = code_dir / "tasks" / name / "tests"
        tdir.mkdir(parents=True)
        (code_dir / "tasks" / name / "task.toml").write_text(f'[task]\nname = "{name}"\n', encoding="utf-8")
        (tdir / "metrics.json").write_text(
            json.dumps({
                "schema_version": 2,
                "tm_score": {"kind": "continuous", "direction": "higher_is_better", "range": [0.0, 1.0], "unit": "score", "tests": ["x"]},
            }),
            encoding="utf-8",
        )
    (code_dir / "suites").mkdir(parents=True)
    (code_dir / "suites" / "fold.yaml").write_text(
        'tasks:\n  - path: "tasks/t1"\n  - path: "tasks/t2"\n  - path: "tasks/t3"\n',
        encoding="utf-8",
    )

    spec_rows = [
        {
            "study_id": "study-metric",
            "revision_num": 2,
            "status": "study_locked",
            "value_card_digest": CARD_DIGEST,
            "study_lock_digest": LOCK_DIGEST,
            "claims_matrix_json": '{"suite_name": "suites/fold.yaml"}',
            "arms_plan_json": '{"attempts": 1, "arms": [{"name": "current"}, {"name": "cand-a"}]}',
        }
    ]
    real_suite_digest = "a" * 64

    def _run_case(bound_suite_digest: str):
        usage, trials = [], []
        for task in ("t1", "t2", "t3"):
            rewards = {"metric.tm_score": 0.75, "integrity": 1.0}
            cur = {
                **usage_row("job-m", f"{task}__c0", task, 1.0),
                "suite": "suites/fold.yaml",
                "suite_digest": real_suite_digest,
                "rewards": rewards,
                "started_at": DAY,
                "finished_at": DAY + timedelta(minutes=2),
                "recorded_at": DAY + timedelta(minutes=2),
            }
            cand = {
                **usage_row("job-m-cand-a", f"{task}__a0", task, 1.0),
                "suite": "suites/fold.yaml",
                "suite_digest": real_suite_digest,
                "rewards": {"metric.tm_score": 0.85, "integrity": 1.0},
                "started_at": DAY,
                "finished_at": DAY + timedelta(minutes=2),
                "recorded_at": DAY + timedelta(minutes=2),
            }
            usage.extend([cur, cand])
            common = {
                "harbor_version": "0.26.0",
                "comparison": "job-m",
                "study_id": "study-metric",
                "study_revision": "2",
                "value_card_digest": CARD_DIGEST,
                "study_lock_digest": LOCK_DIGEST,
                "study_suite_digest": bound_suite_digest,
                "study_run_kind": "measurement",
            }
            trials.append({**cur, "labels": {**common, "arm": "current"}})
            trials.append({**cand, "labels": {**common, "arm": "cand-a"}})

        captured_gate_rows: list[dict] = []
        captured_metric_rows: list[dict] = []
        fake_gate_env(
            monkeypatch,
            {"v": usage, "t": trials, "i": [], "q": [], "r": [], "specs": spec_rows, "cal": []},
            logged_runs=["job-m", "job-m-cand-a"],
            captured_rows=captured_gate_rows,
        )
        monkeypatch.setattr(
            gate,
            "write_metric_ci_rows",
            lambda _spark, _tbl, rows: (captured_metric_rows.extend(rows), len(rows))[1],
        )
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "gate.py",
                "--run-id", "job-m",
                "--trials-table", "t",
                "--usage-view", "v",
                "--results-table", "r",
                "--metric-results-table", "m",
                "--experiment", "e",
                "--integrity-table", "i",
                "--review-dataset", "q",
                "--study-specs-table", "specs",
                "--study-calibration-table", "cal",
                "--attempts", "1",
                "--code-dir", str(code_dir),
                "--wait-minutes", "0",
            ],
        )
        gate.main()
        return captured_gate_rows, captured_metric_rows

    # 1. Exact match -> eligible on both gate and metric tables
    g_ok, m_ok = _run_case(real_suite_digest)
    cand_g_ok = next(r for r in g_ok if r["labels"].get("card.arm") == "cand-a")
    cand_m_ok = next(r for r in m_ok if r["labels"].get("arm") == "cand-a")
    assert cand_g_ok["labels"]["card.study_evidence_status"] == "eligible"
    assert cand_m_ok["labels"]["study_id"] == "study-metric"
    assert cand_m_ok["labels"]["study_revision"] == "2"
    assert cand_m_ok["labels"]["value_card_digest"] == CARD_DIGEST
    assert cand_m_ok["labels"]["study_lock_digest"] == LOCK_DIGEST
    assert cand_m_ok["labels"]["study_suite_digest"] == real_suite_digest
    assert cand_m_ok["labels"]["study_run_kind"] == "measurement"
    assert cand_m_ok["labels"]["study_evidence_status"] == "eligible"
    assert "study_evidence_reason" not in cand_m_ok["labels"]

    # 2. Suite digest mismatch -> fail-closed ineligible with named reason on BOTH tables
    g_bad, m_bad = _run_case("b" * 64)
    cand_g_bad = next(r for r in g_bad if r["labels"].get("card.arm") == "cand-a")
    cand_m_bad = next(r for r in m_bad if r["labels"].get("arm") == "cand-a")
    assert cand_g_bad["labels"]["card.study_evidence_status"] == "ineligible"
    assert "suite_digest" in cand_g_bad["labels"].get("card.study_evidence_reason", "")
    assert cand_m_bad["labels"]["study_evidence_status"] == "ineligible"
    assert "suite_digest" in cand_m_bad["labels"].get("study_evidence_reason", "")


@pytest.mark.parametrize("sealed, launched, change, reason", [
    (_SKILL, _SKILL, {}, None),
    (_SKILL, {"skills": "skills/release-notes/v1"}, {}, "candidate.skills"),
    (_SKILL, {}, {}, "candidate.skills"),
    (_SKILL, _TOOLS, {}, "candidate.skills"),
    (_SKILL, _SKILL, {"skills": []}, "candidate.skills"),
    (_SKILL, _SKILL, {"skills": ["release-notes@sha256:" + "a" * 64]}, "candidate.skills"),
    (_SKILL, _SKILL, {"study_skill_path": None}, "candidate.skills"),
    (_SKILL, _SKILL, {"study_skill_digest": None}, "candidate.skills"),
    (_SDK, _SDK, {}, None),
    (_TOOLS, _TOOLS, {}, None),
    (_SDK, _TOOLS, {}, "sdk_package"),
    (_TOOLS, _SDK, {}, "mcp_tools"),
    (_SDK, {}, {}, "runtime_image"),
    ({}, _SDK, {}, "unexpected sdk_package"),
    ({}, _TOOLS, {}, "unexpected mcp_tools"),
    (_SDK, _SDK, {"runtime_image": _SDK["runtime_image"][:-1] + "b"}, "runtime_image"),
    (_SDK, _SDK, {"sdk_package": "example-sdk==1.3"}, "sdk_package"),
    (_SDK, _SDK, {"absent_sdk_package": None}, "current.absent_sdk_package"),
    (_SDK, _SDK, {"absent_sdk_package": "other==1.2"}, "current.absent_sdk_package"),
    (_SDK, _SDK, {"mcp_tools": arms.ONTOLOGY_TOOLS}, "candidate.mcp_tools"),
    (_TOOLS, _TOOLS, {"mcp_tools": None}, "candidate.mcp_tools"),
    (_TOOLS, _TOOLS, {"mcp_tools": "other"}, "candidate.mcp_tools"),
    (_TOOLS, _TOOLS, {"mcp_servers": []}, "candidate.mcp_servers"),
    (_TOOLS, _TOOLS, {"mcp_servers": [_SERVER, "other"]}, "candidate.mcp_servers"),
    (_TOOLS, _TOOLS, {"mcp_servers": [_SERVER + "-other"]}, "candidate.mcp_servers"),
    (_SDK, _SDK, {"arm_config_digest": "f" * 64}, "inconsistent"),
    (_SDK, _SDK, {"arm": "current"}, "candidate.arm"),
    (_SDK, _SDK, {"comparison": "job-2"}, "candidate.comparison"),
    (_SDK, _SDK, {"study_revision": "2"}, "candidate.study_revision"),
    (_SDK, _SDK, {"harness": "codex"}, "candidate.harness"),
    (_SDK, _SDK, {"variant": "arm:candidate"}, "candidate.variant"),
    (_SDK, _SDK, {"model": "other"}, "model"),
    (_SDK, _SDK, {"configured_primary_model": "other"}, "configured_primary_model"),
    (_SDK, _SDK, {"policy_digest": "changed"}, "policy_digest"),
    (_TOOLS, _TOOLS, {"policy_digest": "changed"}, None),
    (_TOOLS, _TOOLS, {"study_reader_id": "b" * 64}, "candidate.study_reader_id"),
    (_SDK, _SDK, {"study_reader_pair": _PAIR}, "candidate.study_reader_pair"),
    (_TOOLS, _TOOLS, {"sealed_effort": "high"}, "reasoning_effort"),
    (_TOOLS, _TOOLS, {"sealed_effort": "high", "actual_effort": "high"}, None),
    (_SDK, _SDK, {"current_model": "anthropic/model"}, None),
    (_SDK, _SDK, {"current_model": "anthropic/other"}, "model"),
    (_SDK, _SDK, {"skills": ["extra"]}, "skills"),
    (None, None, {}, None),
    (None, None, {"mcp_tools": arms.ONTOLOGY_TOOLS}, "unexpected mcp_tools"),
    (None, None, {"study_reader_pair": ""}, "unexpected study_reader_pair"),
    (None, None, {"study_reader_id": "b" * 64}, "unexpected study_reader_id"),
    (_SDK, None, {}, "missing runner arm"),
])
def test_measurement_runner_binding(monkeypatch, tmp_path, sealed, launched, change, reason):
    """Direct Job params can repeat the sealed digests and arm name with different runner settings."""
    harness = "codex" if sealed == _TOOLS else "claude-code"
    plan = {
        "job_key": "cap_harbor_codex" if harness == "codex" else "cap_harbor_regression",
        "attempts": 1, "shipped_components": "none",
        "arms": [{"name": "candidate", **sealed}] if sealed is not None else [],
    }
    if sealed is None:
        plan["baseline_only"] = True
    if "current_model" in change:
        plan["current_model"] = change["current_model"]
        change = {}
    if "sealed_effort" in change:
        change = dict(change)
        plan["reasoning_effort"] = change.pop("sealed_effort")
    actual_effort = change.pop("actual_effort", None)
    spec = {"study_id": "demo", "revision_num": 1, "status": "study_locked", "value_card_digest": CARD_DIGEST,
            "study_lock_digest": LOCK_DIGEST, "arms_plan_json": json.dumps(plan)}
    study = {"study_id": "demo", "study_revision": "1", "study_run_kind": "measurement",
             "study_suite_digest": "d" * 64, "value_card_digest": CARD_DIGEST, "study_lock_digest": LOCK_DIGEST}
    parsed = arms.parse(
        json.dumps([{"name": "candidate", **launched}]) if launched is not None else "",
        run_id="job-1", model="model", skills=[], mcp_servers=[], agent=harness,
        variant="study:explicit-components", n_concurrent=1, variant_pattern=re.compile(".+"),
    )
    usage, trials = [], []
    for arm in parsed:
        for i in range(3):
            row = usage_row(arm.run_id, f"t{i}__0", f"t{i}", 1.0)
            if actual_effort:
                row["reasoning_effort"] = actual_effort
            row.update(suite_digest=study["study_suite_digest"], harness=harness, model=arm.model,
                       rewards={"metric.score": 1.0}, variant=arm.variant, mcp_servers=[_SERVER] if arm.mcp_tools else [])
            labels = {**study, "arm_config_digest": arms.digest(arm.native_settings()),
                      **{k: v for k, v in arm.native_settings().items() if k != "ontology_control"}}
            if arm.skills:
                labels.update(study_skill_path=arm.skills[0], study_skill_digest="sha256:" + "b" * 64)
                row["skills"] = ["release-notes@" + labels["study_skill_digest"]]
            if launched is not None:  # Older standalone current has neither arm nor comparison.
                labels.update(arm=arm.name, comparison="job-1")
            if arm == (parsed[0] if "absent_sdk_package" in change else parsed[-1]):
                for key, value in change.items():
                    if key in ("model", "variant", "harness", "skills", "mcp_servers", "policy_digest"):
                        row[key] = value
                    elif i == 2:  # Only the last trial disagrees.
                        if value is None:
                            labels.pop(key)
                        else:
                            labels[key] = value
            usage.append(row)
            trials.append({**row, "labels": labels})

    _check_measurement(monkeypatch, tmp_path, spec, study, usage, trials, [arm.run_id for arm in parsed], reason)


def _check_measurement(monkeypatch, tmp_path, spec, study, usage, trials, run_ids, reason):
    gates, metrics = [], []
    fake_gate_env(monkeypatch, {"v": usage, "t": trials, "i": [], "q": [], "r": [], "specs": [spec]},
                  logged_runs=run_ids, captured_rows=gates)
    monkeypatch.setattr(gate, "write_metric_ci_rows", lambda spark, table, rows: (metrics.extend(rows), len(rows))[1])
    monkeypatch.setattr(sys, "argv", [
        "gate.py", "--run-id", "job-1", "--trials-table", "t", "--usage-view", "v", "--results-table", "r",
        "--metric-results-table", "m", "--experiment", "e", "--integrity-table", "i", "--review-dataset", "q",
        "--study-specs-table", "specs", "--attempts", "1", "--code-dir", str(tmp_path), "--wait-minutes", "0",
        *[arg for key, value in study.items() for arg in ("--" + key.replace("_", "-"), value)],
    ])
    gate.main()
    for rows, prefix in ((gates, "card."), (metrics, "")):
        assert {row["run_id"] for row in rows} == set(run_ids)
        for row in rows:
            labels = row["labels"]
            assert labels[prefix + "study_evidence_status"] == ("ineligible" if reason else "eligible")
            if reason:
                assert reason in labels[prefix + "study_evidence_reason"]


def _reader_spec(plan):
    return {"study_id": "demo", "revision_num": 1, "status": "study_locked", "value_card_digest": CARD_DIGEST,
            "study_lock_digest": LOCK_DIGEST, "arms_plan_json": json.dumps(plan)}


def _load_reader_spec(spec):
    spark = SimpleNamespace(table=lambda _: Frame([spec]))
    return sr.load_latest_study_spec(spark, SimpleNamespace(col=Col), "kit.cap_evals.study_specs_v1", "demo")


@pytest.mark.parametrize("override", [
    {"job_key": "cap_harbor_regression"},
    {"current_model": "openai/kit.cap_gateway.coding_codex"},
    {"current_model": "openai/other.cap_gateway.coding_astra"},
    {"current_model": "openai/kit.cap_gateway.coding_astra "},
    {"reasoning_effort": "medium"},
    {"job_key": "cap_harbor_regression", "current_model": "anthropic/kit.cap_gateway.coding_default"},
    {"attempts": True}, {"n_concurrent": 0}, {"shipped_components": "config"},
    {"ontology_domain": "other"}, {"variant": None}, {"report_pair": {}},
    {"arms": [_READER_ARM, {"name": "current"}]},
    {"arms": [{**_READER_ARM, "name": "other"}]},
    {"arms": [{**_READER_ARM, "reader_pair": _PAIR.upper()}]},
    {"arms": [{**_READER_ARM, "reader_pair": None}]},
    {"arms": [{**_READER_ARM, "mcp_tools": arms.ONTOLOGY_TOOLS + ",other"}]},
    {"arms": [{**_READER_ARM, "mcp_servers": "other"}]},
    {"arms": [{**_READER_ARM, "kind": "harness"}]},
    {"arms": [{**_READER_ARM, "model": _READER_PLAN["current_model"]}]},
    {"arms": [{**_READER_ARM, "instructions_file": "discarded-by-projection"}]},
    {"arms": [{"name": "modeled-data", "reader_pair": _PAIR}]},
    {"reader_pair": _PAIR, "arms": [{"name": "modeled-data", **_TOOLS}]},
    "current_model", "reasoning_effort", "n_concurrent", "attempts", "duplicate",
])
def test_reject_reader_overrides_before_summarizing_the_seal(override):
    plan = dict(_READER_PLAN)
    if isinstance(override, dict):
        plan.update(override)
    elif override != "duplicate":
        plan.pop(override)
    spec = _reader_spec(plan)
    if override == "duplicate":
        spec["arms_plan_json"] = '{"arms": [], ' + spec["arms_plan_json"][1:]
    loaded = _load_reader_spec(spec)
    assert sr.measurement_runner_diffs(None, None, "t", ["job-1"], loaded, {}) == ["invalid sealed reader_pair"]
    assert "discarded-by-projection" not in json.dumps(loaded)


def test_reader_measurement_cannot_fall_back_to_legacy_digest_check():
    sealed = _load_reader_spec(_reader_spec(_READER_PLAN))
    assert sealed["arms_plan"]["n_concurrent"] == 2
    observed = {"study_id": "demo", "observed_value_card_digest": CARD_DIGEST, "observed_study_lock_digest": LOCK_DIGEST,
                "observed_suite_digest": "d" * 64, "actual_suite_digest": "d" * 64, "observed_revision": 1,
                "observed_run_kind": "measurement", "observed_attempts": 1, "latest_spec": sealed}
    for missing in ("observed_run_kind", "observed_attempts", "observed_revision"):
        assert sr.verify_study_digests(**{**observed, missing: None})["study_evidence_status"] == "ineligible"
    calibration = {**observed, "observed_run_kind": "calibration", "observed_candidate_arms": ["aa-null", "known-bad"]}
    assert sr.verify_study_digests(**calibration)["study_evidence_status"] == "eligible"


@pytest.mark.parametrize("arm, change, reason", [
    ("current", {}, None),
    ("modeled-data", {"study_reader_pair": WRONG_DIGEST}, "modeled-data.study_reader_pair"),
    ("both", {"study_reader_pair": WRONG_DIGEST}, "study_reader_pair"),
    ("current", {"study_reader_pair": None}, "current.study_reader_pair"),
    ("current", {"study_reader_id": None}, "current.study_reader_id"),
    ("modeled-data", {"study_reader_id": "B" * 64}, "modeled-data.study_reader_id"),
    ("current", {"study_reader_id": "unhashed-identity"}, "current.study_reader_id"),
    ("modeled-data", {"study_reader_id": "b" * 64}, "distinct"),
    ("current", {"mcp_tools": None}, "current.mcp_tools"),
    ("modeled-data", {"mcp_tools": arms.ONTOLOGY_TOOLS + ",other"}, "modeled-data.mcp_tools"),
    ("current", {"mcp_servers": []}, "current.mcp_servers"),
    ("modeled-data", {"mcp_servers": [_SERVER.replace("ws.example", "other.example")]}, "mcp_servers"),
    ("current", {"policy_digest": None}, "policy_digest"),
    ("modeled-data", {"policy_digest": WRONG_DIGEST}, "policy_digest"),
    ("current", {"arm_config_digest": None}, "arm_config_digest"),
    ("modeled-data", {"arm_config_digest": WRONG_DIGEST}, "arm_config_digest"),
    ("modeled-data", {"harness_version": None}, "harness_version"),
    ("current", {"study_skill_path": ""}, "study_skill_path"),
    ("current", {"ontology_control": "true"}, "ontology_control"),
    ("modeled-data", {"byo_artifact_pinning": "requirements_hashes"}, "byo_artifact_pinning"),
    ("modeled-data", {"configured_aux_services": "other"}, "configured_aux_services"),
    ("modeled-data", {"suite_digest": WRONG_DIGEST}, "suite_digest"),
    ("current", {"variant": "arm:current"}, "current.variant"),
    ("modeled-data", {"variant": "study:explicit-components"}, "modeled-data.variant"),
    ("modeled-data", {"reasoning_effort": "medium"}, "reasoning_effort"),
    ("current", {"model": "kit.cap_gateway.coding_codex"}, "model"),
    ("modeled-data", {"harness": "claude-code"}, "harness"),
    ("current", {"study_revision": None}, "current.study_revision"),
    ("modeled-data", {"sdk_package": "extra==1.2"}, "modeled-data.sdk_package"),
    ("modeled-data", {"arm": "current"}, "modeled-data.arm"),
    ("current", {"comparison": "job-2"}, "current.comparison"),
    ("current", {"study_reader_id": "f" * 64, "invalid_only": True}, "inconsistent"),
    ("modeled-data", {"study_reader_pair": None, "invalid_only": True}, "modeled-data.study_reader_pair"),
    ("modeled-data", {"study_reader_id": None, "invalid_only": True}, "modeled-data.study_reader_id"),
    ("both", {"study_reader_id": None}, "study_reader_id"),
    ("both", {"policy_digest": None}, "policy_digest"),
    ("both", {"reasoning_effort": "high"}, "reasoning_effort"),
    ("both", {}, None),
])
def test_reader_evidence_on_both_gate_and_metric_rows(monkeypatch, tmp_path, arm, change, reason, capsys):
    """Every attempt has setup evidence. No tool call is required or inferred from the setup."""
    plan = dict(_READER_PLAN)
    # Cover the Claude model and absence of an effort override in the symmetric cases.
    agent = "claude-code" if arm == "both" else "codex"
    if agent == "claude-code":
        plan.update(job_key="cap_harbor_regression", current_model="anthropic/kit.cap_gateway.coding_default")
        del plan["reasoning_effort"]
    study = {"study_id": "demo", "study_revision": "1", "study_run_kind": "measurement",
             "study_suite_digest": "d" * 64, "value_card_digest": CARD_DIGEST, "study_lock_digest": LOCK_DIGEST}
    usage, trials = [], []
    parsed = arms.parse(json.dumps(plan["arms"]), run_id="job-1", model=plan["current_model"], agent=agent,
                        skills=[], mcp_servers=[], n_concurrent=plan["n_concurrent"], variant="study:explicit-components",
                        variant_pattern=re.compile(".+"))
    for side, identity in zip(parsed, ("b" * 64, "c" * 64), strict=True):
        for i in range(4):
            valid = i != 3
            row = usage_row(side.run_id, f"t{i}__0", f"t{i}", 1.0)
            row.update(suite_digest=study["study_suite_digest"], harness=side.agent,
                       harness_version="1.0", model=side.model.split("/")[1], policy_digest="e" * 64,
                       reward_valid=valid, rewards={"metric.score": 1.0}, reasoning_effort=plan.get("reasoning_effort"),
                       variant=side.variant, mcp_servers=[_SERVER] if side.mcp_servers else [], skills=list(side.skills))
            labels = {**study, "arm": side.name, "comparison": "job-1", "arm_config_digest": arms.digest(side.native_settings()),
                      "mcp_tools": side.mcp_tools, "study_reader_pair": side.reader_pair, "study_reader_id": identity}
            if arm in (side.name, "both") and (not valid or not change.get("invalid_only")):
                for key, value in change.items():
                    if key in row:
                        row[key] = value
                    elif value is None:
                        labels.pop(key)
                    elif key != "invalid_only":
                        labels[key] = value
            usage.append(row)
            trials.append({**row, "labels": labels})
    _check_measurement(monkeypatch, tmp_path, _reader_spec(plan), study, usage, trials,
                       ["job-1", "job-1-modeled-data"], reason)
    output = capsys.readouterr()
    assert "unhashed-identity" not in output.out + output.err

