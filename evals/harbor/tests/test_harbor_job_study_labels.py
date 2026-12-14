"""Tests for Next12 Head 1 (G6): harbor_job.py fail-closed study provenance validation and trial label propagation.

Strictly local / zero Sandbox spend / zero live UC writes.
"""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import harbor_job

CARD_DIGEST = "1" * 64
LOCK_DIGEST = "2" * 64
SUITE_DIGEST = "3" * 64


def _args(**overrides):
    defaults = {
        "study_id": "",
        "study_revision": "",
        "value_card_digest": "",
        "study_lock_digest": "",
        "study_suite_digest": "",
        "study_run_kind": "",
    }
    defaults.update(overrides)
    return SimpleNamespace(**defaults)


def _arm(name: str):
    return SimpleNamespace(name=name)


def test_non_study_run_returns_empty_labels():
    assert harbor_job.validate_study_args(_args(), [_arm("current")]) == {}
    assert harbor_job.build_study_labels(_args()) == {}


@pytest.mark.parametrize(
    "field,val",
    [
        ("study_revision", "3"),
        ("value_card_digest", CARD_DIGEST),
        ("study_lock_digest", LOCK_DIGEST),
        ("study_suite_digest", SUITE_DIGEST),
        ("study_run_kind", "measurement"),
    ],
)
def test_g6_refuses_orphan_study_flags_without_study_id(field: str, val: str):
    with pytest.raises(ValueError, match="require --study-id"):
        harbor_job.validate_study_args(_args(**{field: val}), [_arm("current")])


def test_g6_refuses_invalid_study_id_revision_digests_and_run_kind():
    base = {
        "study_id": "study-1",
        "study_revision": "2",
        "value_card_digest": CARD_DIGEST,
        "study_lock_digest": LOCK_DIGEST,
        "study_suite_digest": SUITE_DIGEST,
        "study_run_kind": "measurement",
    }
    with pytest.raises(ValueError, match="--study-id"):
        harbor_job.validate_study_args(_args(**{**base, "study_id": "BAD ID!"}), [_arm("current")])
    with pytest.raises(ValueError, match="--study-revision"):
        harbor_job.validate_study_args(_args(**{**base, "study_revision": "0"}), [_arm("current")])
    with pytest.raises(ValueError, match="--study-revision"):
        harbor_job.validate_study_args(_args(**{**base, "study_revision": ""}), [_arm("current")])
    with pytest.raises(ValueError, match="--value-card-digest"):
        harbor_job.validate_study_args(_args(**{**base, "value_card_digest": "short"}), [_arm("current")])
    with pytest.raises(ValueError, match="--study-lock-digest"):
        harbor_job.validate_study_args(_args(**{**base, "study_lock_digest": "z" * 64}), [_arm("current")])
    with pytest.raises(ValueError, match="--study-run-kind"):
        harbor_job.validate_study_args(_args(**{**base, "study_run_kind": "study"}), [_arm("current")])
    with pytest.raises(ValueError, match="--study-suite-digest is required"):
        harbor_job.validate_study_args(_args(**{**base, "study_suite_digest": ""}), [_arm("current")])
    with pytest.raises(ValueError, match="--study-suite-digest must be a 64-hex"):
        harbor_job.validate_study_args(_args(**{**base, "study_suite_digest": "not-hex"}), [_arm("current")])


def test_g6_calibration_run_refuses_study_arms_and_requires_aa_and_known_bad():
    cal_args = _args(
        study_id="study-cal",
        study_revision="4",
        value_card_digest=CARD_DIGEST,
        study_lock_digest=LOCK_DIGEST,
        study_run_kind="calibration",
    )
    # Study arm refused
    with pytest.raises(ValueError, match="refuses non-calibration arm"):
        harbor_job.validate_study_args(
            cal_args,
            [_arm("current"), _arm("aa-null"), _arm("known-bad"), _arm("cand-model")],
        )
    # Missing known-bad refused
    with pytest.raises(ValueError, match="requires both aa-null and known-bad"):
        harbor_job.validate_study_args(cal_args, [_arm("current"), _arm("aa-null")])

    # Valid calibration roster succeeds (without requiring study_suite_digest)
    labels = harbor_job.validate_study_args(
        cal_args,
        [_arm("current"), _arm("aa-null"), _arm("known-bad")],
    )
    assert labels == {
        "study_id": "study-cal",
        "study_revision": "4",
        "value_card_digest": CARD_DIGEST,
        "study_lock_digest": LOCK_DIGEST,
        "study_run_kind": "calibration",
    }


def test_g6_measurement_run_emits_all_6_bare_labels():
    meas_args = _args(
        study_id="study-meas",
        study_revision="5",
        value_card_digest=CARD_DIGEST.upper(),
        study_lock_digest=LOCK_DIGEST.upper(),
        study_suite_digest=SUITE_DIGEST.upper(),
        study_run_kind="measurement",
    )
    labels = harbor_job.validate_study_args(meas_args, [_arm("current"), _arm("cand-a")])
    expected = {
        "study_id": "study-meas",
        "study_revision": "5",
        "value_card_digest": CARD_DIGEST,
        "study_lock_digest": LOCK_DIGEST,
        "study_suite_digest": SUITE_DIGEST,
        "study_run_kind": "measurement",
    }
    assert labels == expected
    assert harbor_job.build_study_labels(meas_args) == expected


def test_g6_harbor_job_main_calls_validate_before_spend_and_merges_into_run_labels():
    src = Path(harbor_job.__file__).read_text(encoding="utf-8")
    # validate_study_args must run before Sandbox execution / run_labels merge
    assert "study_labels = validate_study_args(a, arms)" in src
    label_block = src.split("run_labels = {", 1)[1].split("rows = trial_rows(", 1)[0]
    assert "**measurement_identity(plan.arm.name, a.run_id, multi, study_labels)," in label_block
    assert "**study_labels," in src
    assert src.index("study_labels = validate_study_args(a, arms)") < src.index("run_labels = {")


def test_current_only_study_has_a_stable_readout_identity():
    args = _args(study_id="first", study_revision="5", value_card_digest=CARD_DIGEST,
                 study_lock_digest=LOCK_DIGEST, study_suite_digest=SUITE_DIGEST, study_run_kind="measurement")
    labels = harbor_job.validate_study_args(args, [_arm("current")])
    identity = harbor_job.measurement_identity
    assert identity("current", "job-1", False, labels) == {"arm": "current", "comparison": "job-1"}
    assert identity("current", "job-1", False, {}) == {}
    assert identity("v2", "job-1", True, {}) == {"arm": "v2", "comparison": "job-1"}
