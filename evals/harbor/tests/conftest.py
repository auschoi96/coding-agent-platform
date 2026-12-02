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
