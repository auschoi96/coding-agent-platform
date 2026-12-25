"""Allow running the offline suite directly from a checkout."""

import sys
from pathlib import Path

src = str(Path(__file__).resolve().parents[2] / "clients" / "harnessops" / "src")
if src not in sys.path:
    sys.path.insert(0, src)
