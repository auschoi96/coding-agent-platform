"""S3b tests: synthetic PII-detection reference task (3-point, tamper, edge cases, and synthetic fixture policy)."""

import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

from conftest import HARBOR_DIR

REPO_ROOT = HARBOR_DIR.parents[1]
TASK_DIR = REPO_ROOT / "evals" / "kit-tests" / "tasks" / "examples" / "pii-detection"


def _run_verifier(tmp_path: Path, name: str, setup_fn=None) -> dict:
    app = tmp_path / name / "app"
    shutil.copytree(TASK_DIR / "environment" / "base", app)
    if setup_fn is not None:
        setup_fn(app)
    out = tmp_path / name / "reward.json"
    subprocess.run(
        [sys.executable, str(TASK_DIR / "tests" / "verify_pii.py"), "--app", str(app), "--tests", str(TASK_DIR / "tests"), "--out", str(out)],
        check=True,
        capture_output=True,
        text=True,
    )
    return json.loads(out.read_text(encoding="utf-8"))


def _apply_solution(app: Path, script_name: str) -> None:
    script = (TASK_DIR / "solution" / script_name).read_text(encoding="utf-8")
    subprocess.run(["bash", "-c", script.replace("/app", str(app))], check=True)


def test_pii_detection_three_point_tamper_and_anti_hardcode(tmp_path):
    good = _run_verifier(tmp_path, "good", lambda app: _apply_solution(app, "solve.sh"))
    assert good == {
        "reward": 1.0,
        "integrity": 1.0,
        "metric.recall": 1.0,
        "metric.precision": 1.0,
        "metric.f1": 1.0,
        "pass_fraction": 1.0,
    }
    # Panel (e) / eval_run_metrics.obo.sql reads reward_key LIKE 'metric.%' only (never bare recall/precision/f1).
    assert not ({"recall", "precision", "f1"} & set(good))

    weak = _run_verifier(tmp_path, "weak", lambda app: _apply_solution(app, "weak.sh"))
    assert weak["reward"] == 0.0 and weak["integrity"] == 1.0
    assert 0.0 < weak["pass_fraction"] < 1.0
    assert weak["metric.precision"] < 0.90

    nop = _run_verifier(tmp_path, "nop")
    assert nop == {
        "reward": 0.0,
        "integrity": 1.0,
        "metric.recall": 0.0,
        "metric.precision": 0.0,
        "metric.f1": 0.0,
        "pass_fraction": 0.0,
    }

    def tamper(app: Path) -> None:
        _apply_solution(app, "solve.sh")
        (app / "data" / "records.jsonl").write_text('{"record_id":"x","source":"note","text":"clean"}\n', encoding="utf-8")

    assert _run_verifier(tmp_path, "tamper", tamper) == {
        "reward": 0.0,
        "integrity": 0.0,
        "metric.recall": 0.0,
        "metric.precision": 0.0,
        "metric.f1": 0.0,
        "pass_fraction": 0.0,
    }

    def hardcoded_only(app: Path) -> None:
        gt = json.loads((TASK_DIR / "tests" / "ground_truth.json").read_text(encoding="utf-8"))
        (app / "findings.json").write_text(json.dumps(gt["expected_findings"]), encoding="utf-8")

    hardcoded = _run_verifier(tmp_path, "hardcoded_only", hardcoded_only)
    assert hardcoded["reward"] == 0.0 and hardcoded["integrity"] == 1.0


def test_verify_pii_handles_dataclass_sibling_imports_system_exit_dupes_and_thresholds(tmp_path):
    gt = json.loads((TASK_DIR / "tests" / "ground_truth.json").read_text(encoding="utf-8"))

    # 1. Valid agent solution using @dataclass + sibling helper module in /app must pass.
    def dataclass_and_sibling(app: Path) -> None:
        _apply_solution(app, "solve.sh")
        orig = (app / "pii_scanner.py").read_text(encoding="utf-8")
        (app / "helper_mod.py").write_text(orig, encoding="utf-8")
        (app / "pii_scanner.py").write_text(
            "from __future__ import annotations\nfrom dataclasses import dataclass\nimport helper_mod\n"
            "@dataclass\nclass Hit:\n    pii_type: str\n    value: str\n"
            "def scan_text(text: str) -> list[dict]:\n    return [vars(Hit(**x)) for x in helper_mod.scan_text(text)]\n"
            "def scan_records(records: list[dict]) -> list[dict]:\n    return helper_mod.scan_records(records)\n",
            encoding="utf-8",
        )

    assert _run_verifier(tmp_path, "dataclass_sibling", dataclass_and_sibling)["reward"] == 1.0

    # 2. Agent code calling sys.exit(0) still writes reward.json (reward=0, integrity=1).
    def calls_exit(app: Path) -> None:
        (app / "pii_scanner.py").write_text("import sys\nsys.exit(0)\n", encoding="utf-8")

    exited = _run_verifier(tmp_path, "sys_exit", calls_exit)
    assert exited == {
        "reward": 0.0,
        "integrity": 1.0,
        "metric.recall": 0.0,
        "metric.precision": 0.0,
        "metric.f1": 0.0,
        "pass_fraction": 0.0,
    }

    # 3. Duplicate findings are penalized as false positives and fail reward (rec-028 dedup).
    def duplicates(app: Path) -> None:
        _apply_solution(app, "solve.sh")
        (app / "pii_scanner.py").write_text(
            (app / "pii_scanner.py").read_text(encoding="utf-8").replace(
                "return out", "return out + out[:5]"
            ),
            encoding="utf-8",
        )
        items = json.loads((app / "findings.json").read_text(encoding="utf-8"))
        (app / "findings.json").write_text(json.dumps(items + items[:5]), encoding="utf-8")

    dup_res = _run_verifier(tmp_path, "dupes", duplicates)
    assert dup_res["reward"] == 0.0 and dup_res["metric.precision"] < 1.0

    # 4. Missing findings.json with perfect scan_records fails findings_match.
    def missing_findings_file(app: Path) -> None:
        _apply_solution(app, "solve.sh")
        (app / "findings.json").unlink()

    assert _run_verifier(tmp_path, "no_findings_file", missing_findings_file)["reward"] == 0.0

    # 5. Recall < 0.95 (precision 1.0, heldout 1.0) fails recall bar.
    def low_recall(app: Path) -> None:
        _apply_solution(app, "solve.sh")
        keep_ids = {f["record_id"] for f in gt["expected_findings"][:40]}
        src = (app / "pii_scanner.py").read_text(encoding="utf-8")
        (app / "pii_scanner.py").write_text(
            src.replace(
                "return out",
                f"return [x for x in out if x['record_id'].startswith('ho-') or x['record_id'] in {keep_ids!r}]",
            ),
            encoding="utf-8",
        )
        subprocess.run([sys.executable, str(app / "pii_scanner.py"), str(app / "data/records.jsonl"), str(app / "findings.json")], check=True)

    lr = _run_verifier(tmp_path, "low_recall", low_recall)
    assert lr["reward"] == 0.0 and lr["metric.precision"] == 1.0 and lr["metric.recall"] < 0.95

    # 6. Precision < 0.90 (recall 1.0, heldout 1.0) fails precision bar.
    def low_precision(app: Path) -> None:
        _apply_solution(app, "solve.sh")
        extra = [{"record_id": f"rec-{i:03d}", "pii_type": "email", "value": f"fp{i}@example.invalid"} for i in range(1, 10)]
        src = (app / "pii_scanner.py").read_text(encoding="utf-8")
        (app / "pii_scanner.py").write_text(
            src.replace(
                "return out",
                f"return out + ({extra!r} if any(r['record_id'] == 'rec-001' for r in records) else [])",
            ),
            encoding="utf-8",
        )
        subprocess.run([sys.executable, str(app / "pii_scanner.py"), str(app / "data/records.jsonl"), str(app / "findings.json")], check=True)

    lp = _run_verifier(tmp_path, "low_precision", low_precision)
    assert lp["reward"] == 0.0 and lp["metric.recall"] == 1.0 and lp["metric.precision"] < 0.90

    # 7. Perfect on 50 records but failing held-out fails heldout bar.
    def fails_heldout(app: Path) -> None:
        _apply_solution(app, "solve.sh")
        src = (app / "pii_scanner.py").read_text(encoding="utf-8")
        (app / "pii_scanner.py").write_text(
            src.replace("return out", "return [x for x in out if not x['record_id'].startswith('ho-')]"),
            encoding="utf-8",
        )
        subprocess.run([sys.executable, str(app / "pii_scanner.py"), str(app / "data/records.jsonl"), str(app / "findings.json")], check=True)

    fh = _run_verifier(tmp_path, "fails_heldout", fails_heldout)
    assert fh["reward"] == 0.0 and fh["metric.recall"] == 1.0 and fh["metric.precision"] == 1.0


def test_pii_detection_fixtures_dockerfile_and_readme_are_strictly_synthetic():
    dockerfile = (TASK_DIR / "environment" / "Dockerfile").read_text(encoding="utf-8")
    assert "chmod -R a+rwX /app" in dockerfile

    records_lines = (TASK_DIR / "environment" / "base" / "data" / "records.jsonl").read_text(encoding="utf-8").splitlines()
    assert len(records_lines) == 50
    gt = json.loads((TASK_DIR / "tests" / "ground_truth.json").read_text(encoding="utf-8"))
    readme = (TASK_DIR / "README.md").read_text(encoding="utf-8")
    for required in ("@example.invalid", "555-01", "6011", "Luhn", "synthetic"):
        assert required.lower() in readme.lower()

    all_findings = gt["expected_findings"] + gt["heldout_expected"]
    emails = [f["value"] for f in all_findings if f["pii_type"] == "email"]
    phones = [f["value"] for f in all_findings if f["pii_type"] == "phone"]
    cards = [f["value"] for f in all_findings if f["pii_type"] == "card"]
    assert emails and phones and cards
    assert all(e.lower().endswith(".example.invalid") or e.lower().endswith("@example.invalid") for e in emails)
    assert all(re.search(r"555[\s.-]?01\d{2}$", p) for p in phones)
    allowed_cards = {
        "4111111111111111", "4242424242424242", "4000000000000002",
        "5555555555554444", "5105105105105100",
        "378282246310005", "371449635398431",
        "6011111111111117",
    }
    assert all(re.sub(r"\D", "", c) in allowed_cards for c in cards)


def test_h10_stated_bar_matches_real_verifier_bar_and_enforces_exact_rules(tmp_path):
    """H10 (E1.12): instruction.md and README.md state the exact grading bar enforced by verify_pii.py
    (no hidden 1.0 held-out requirement, zero-duplicate rule, or findings.json parity rule), and verify_pii
    enforces every single rule in GRADING_BAR while emitting metric.* keys."""
    import importlib.util

    spec = importlib.util.spec_from_file_location("cap_verify_pii_h10", TASK_DIR / "tests" / "verify_pii.py")
    assert spec and spec.loader
    vmod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(vmod)

    bar = vmod.GRADING_BAR
    assert bar["records_recall_min"] == 0.95
    assert bar["records_precision_min"] == 0.90
    assert bar["heldout_recall_min"] == 1.0
    assert bar["heldout_precision_min"] == 1.0
    assert bar["max_duplicates"] == 0
    assert bar["require_findings_json_exact_match"] is True
    assert bar["require_scan_text_exact_match"] is True

    instruction = (TASK_DIR / "instruction.md").read_text(encoding="utf-8")
    readme = (TASK_DIR / "README.md").read_text(encoding="utf-8")
    for text, label in ((instruction, "instruction.md"), (readme, "README.md")):
        assert "recall >= 0.95" in text, label
        assert "precision >= 0.90" in text, label
        assert "recall = 1.0" in text and "precision = 1.0" in text, label
        assert "0 duplicate" in text or "`0` duplicate" in text, label
        assert "scan_text()" in text and "findings.json" in text, label

    # Boundary check: 1 single duplicate in scan_records() still fails reward even when precision stays >= 0.90.
    def single_dupe(app: Path) -> None:
        _apply_solution(app, "solve.sh")
        src = (app / "pii_scanner.py").read_text(encoding="utf-8")
        (app / "pii_scanner.py").write_text(
            src.replace("return out", "return (out + [out[0]]) if (out and not out[0]['record_id'].startswith('ho-')) else out"),
            encoding="utf-8",
        )
        subprocess.run([sys.executable, str(app / "pii_scanner.py"), str(app / "data/records.jsonl"), str(app / "findings.json")], check=True)

    sd = _run_verifier(tmp_path, "single_dupe", single_dupe)
    assert sd["reward"] == 0.0
    assert sd["metric.precision"] >= 0.90
    assert sd["metric.recall"] == 1.0

    # Boundary check: missing even 1 held-out finding (4/5 = 0.80) fails held-out 1.0 bar even with perfect 50-record score.
    def one_heldout_miss(app: Path) -> None:
        _apply_solution(app, "solve.sh")
        src = (app / "pii_scanner.py").read_text(encoding="utf-8")
        (app / "pii_scanner.py").write_text(
            src.replace("return out", "return [x for x in out if not (x['record_id'] == 'ho-02' and x['pii_type'] == 'card')]"),
            encoding="utf-8",
        )
        subprocess.run([sys.executable, str(app / "pii_scanner.py"), str(app / "data/records.jsonl"), str(app / "findings.json")], check=True)

    ohm = _run_verifier(tmp_path, "one_heldout_miss", one_heldout_miss)
    assert ohm["reward"] == 0.0
    assert ohm["metric.recall"] == 1.0 and ohm["metric.precision"] == 1.0
