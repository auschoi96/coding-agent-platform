"""Tests for Next12 Head 2 (G6): metric-provenance.json ingestion into harbor_trials.metric_provenance.

Strictly local / zero live UC writes.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from cap_harbor import results as results_mod
from test_results_rows import result as make_result
from test_results_rows import write as write_trial

REPO_ROOT = Path(__file__).resolve().parents[3]
EVAL_RESULTS_TF = REPO_ROOT / "infra" / "terraform" / "workspace" / "eval_results.tf"


def test_g6_metric_provenance_reader_handles_valid_missing_malformed_and_symlinks(tmp_path: Path):
    # 1. Valid metric-provenance.json -> exact cleaned map
    t_valid = tmp_path / "t-valid"
    (t_valid / "verifier").mkdir(parents=True)
    (t_valid / "verifier" / "metric-provenance.json").write_text(
        json.dumps({
            "cli_gates": "parent-process",
            "latency_ratio": "in-container",
            "oracle_acc": "oracle-recomputed",
            "forged_tier": "untrusted-custom",
            "": "parent-process",
        }),
        encoding="utf-8",
    )
    assert results_mod.metric_provenance(t_valid) == {
        "cli_gates": "parent-process",
        "latency_ratio": "in-container",
        "oracle_acc": "oracle-recomputed",
    }

    # 2. Missing file -> None
    t_missing = tmp_path / "t-missing"
    (t_missing / "verifier").mkdir(parents=True)
    assert results_mod.metric_provenance(t_missing) is None

    # 3. Malformed / non-dict JSON -> None
    t_bad = tmp_path / "t-bad"
    (t_bad / "verifier").mkdir(parents=True)
    (t_bad / "verifier" / "metric-provenance.json").write_text("[1, 2, 3]", encoding="utf-8")
    assert results_mod.metric_provenance(t_bad) is None
    (t_bad / "verifier" / "metric-provenance.json").write_text("{broken json", encoding="utf-8")
    assert results_mod.metric_provenance(t_bad) is None

    # 4. Symlinked metric-provenance.json -> refused fail-closed (None)
    secret = tmp_path / "outside.json"
    secret.write_text(json.dumps({"cli_gates": "parent-process"}), encoding="utf-8")
    t_sym = tmp_path / "t-sym"
    (t_sym / "verifier").mkdir(parents=True)
    (t_sym / "verifier" / "metric-provenance.json").symlink_to(secret)
    assert results_mod.metric_provenance(t_sym) is None


def test_g6_trial_rows_ingests_metric_provenance_and_matches_eval_results_tf(tmp_path: Path):
    run = tmp_path / "job-mp"
    t1_dir = run / "2026-12-13__00-00-00" / "t1__0"
    t2_dir = run / "2026-12-13__00-00-00" / "t2__0"
    write_trial(t1_dir, make_result("t1__0", "task-1", "c1", reward=1.0))
    write_trial(t2_dir, make_result("t2__0", "task-2", "c2", reward=0.0))
    (t1_dir / "verifier").mkdir(parents=True, exist_ok=True)
    (t1_dir / "verifier" / "metric-provenance.json").write_text(
        json.dumps({"cli_gates": "parent-process", "style_score": "in-container"}),
        encoding="utf-8",
    )
    (run / "2026-12-13__00-00-00" / "lock.json").write_text(
        json.dumps({"harbor": {"version": "0.26.0"}, "trials": []}),
        encoding="utf-8",
    )

    rows = results_mod.trial_rows(run, "job-mp", "suites/s.yaml", "a" * 40, "pd")
    by_name = {r["trial_name"]: r for r in rows}
    assert by_name["t1__0"]["metric_provenance"] == {
        "cli_gates": "parent-process",
        "style_score": "in-container",
    }
    assert by_name["t2__0"]["metric_provenance"] is None

    # Verify eval_results.tf defines metric_provenance (map<string,string>) as the LAST column on harbor_trials
    tf_text = EVAL_RESULTS_TF.read_text(encoding="utf-8")
    block = re.search(r'resource "databricks_sql_table" "harbor_trials" \{(.*?)\n\}', tf_text, re.S)
    assert block is not None
    assert "prevent_destroy = true" in block.group(1)
    cols = re.findall(r'column\s*\{\s*name\s*=\s*"([^"]+)"\s*type\s*=\s*"([^"]+)"', block.group(1))
    assert cols[-1] == ("metric_provenance", "map<string,string>")
    assert set(rows[0].keys()) <= {name for name, _ in cols}
