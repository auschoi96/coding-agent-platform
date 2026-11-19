"""Known-answer tests for the eval code under evals/harbor (the custom-code exception's condition: it is tested). Run from the repository
root: `python -m pytest evals/harbor/tests`. They need Python 3.12 or newer (random.binomialvariate) and, for the integrity and results
tests, Harbor at the Jobs' pin (and databricks-sdk for harbor_job). All data here is synthetic: no run files, no tokens."""

import sys
from pathlib import Path

HARBOR_DIR = Path(__file__).resolve().parents[1]
REPO = HARBOR_DIR.parents[1]
sys.path.insert(0, str(HARBOR_DIR))
