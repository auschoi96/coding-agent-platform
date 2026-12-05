"""Known-answer tests for the eval code under evals/harbor (the custom-code exception's condition: it is tested). Run from the repository
root: `python -m pytest evals/harbor/tests`. They need Python 3.12 or newer (random.binomialvariate) and, for the integrity and results
tests, Harbor at the Jobs' pin (and databricks-sdk for harbor_job). All data here is synthetic: no run files, no tokens."""

import os
import subprocess
import sys
from pathlib import Path

import pytest

HARBOR_DIR = Path(__file__).resolve().parents[1]
REPO = HARBOR_DIR.parents[1]
sys.path.insert(0, str(HARBOR_DIR))

# What cap_kit_evals.run does after unpacking the wheel's tree: only the script's own folder goes on sys.path. In-process tests can't
# see an import that needs more, because this conftest puts evals/harbor on sys.path (cap-draft-change run 332967781729766).
JOB_RUNNER = """
import importlib.util, os, runpy, sys
if importlib.util.find_spec("cap_harbor") is not None:
    sys.exit("PRECONDITION: cap_harbor is importable before the Job's own path setup, so this check would prove nothing")
script = sys.argv[1]
sys.argv = [script, *sys.argv[2:]]
sys.path.insert(0, os.path.dirname(script))
runpy.run_path(script, run_name="__main__")
"""


@pytest.fixture
def run_like_job(tmp_path):
    """Run a Job script in a fresh isolated interpreter (-I: no PYTHONPATH, no cwd) with the sys.path cap_kit_evals.run gives it."""
    def run(script: Path, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, "-I", "-c", JOB_RUNNER, str(script), *args],
            cwd=tmp_path, capture_output=True, text=True, timeout=180,
            env={"PATH": os.environ.get("PATH", ""), "HOME": str(tmp_path)},
        )
    return run


def synthetic_plan_record(**over) -> dict:
    """A launchable WP0.6 plan record with synthetic sizing (the planner's own runs are in test_plan_suite.py). `over` replaces top-level
    fields before the hashes are computed, so a test can build a record that differs in one pre-registered field."""
    from cap_harbor import plan_suite as ps

    record = {
        "schema": ps.PLAN_RECORD_SCHEMA, "measure": "pass_rate", "claim": "better", "margin": 0.08,
        "margin_rationale": "Pre-registered 8-point value bound.",
        "effect": {"shape": "logit_uniform", "target_gain": 0.05, "target_gain_per_task": None, "c": None, "sd": 0.0},
        "attempts": 5, "power": 0.80, "alpha": 0.05, "sizing_seed": 20261203, "sample_seed": "6026-12-04-seed",
        "frame": {"field": "started_at", "requester_type": "USER", "start": "2026-12-01T00:00:00Z", "end": "2026-12-04T00:00:00Z"},
        "checker_version": None, "judge_version": None, "planned_tasks": 40, "detection_chance": 0.85,
        "detection_curve": [{"tasks": 20, "chance": 0.5}, {"tasks": 40, "chance": 0.85}], "from_stand_in_pool": False, "calibration_tasks": 20,
        **over,
    }
    record["draw_hash"] = ps.plan_draw_hash(record)
    record["launch_hash"] = ps.plan_launch_hash(record)
    return record
