"""S3b tests: synthetic PII-detection reference task (3-point, tamper, edge cases, synthetic policy) and Terraform literal view parity."""

import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

from conftest import HARBOR_DIR

REPO_ROOT = HARBOR_DIR.parents[1]
TASK_DIR = REPO_ROOT / "evals" / "kit-tests" / "tasks" / "examples" / "pii-detection"
EVAL_RESULTS_TF = REPO_ROOT / "infra" / "terraform" / "workspace" / "eval_results.tf"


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
    assert good == {"reward": 1.0, "integrity": 1.0, "recall": 1.0, "precision": 1.0, "f1": 1.0, "pass_fraction": 1.0}

    weak = _run_verifier(tmp_path, "weak", lambda app: _apply_solution(app, "weak.sh"))
    assert weak["reward"] == 0.0 and weak["integrity"] == 1.0
    assert 0.0 < weak["pass_fraction"] < 1.0
    assert weak["precision"] < 0.90

    nop = _run_verifier(tmp_path, "nop")
    assert nop == {"reward": 0.0, "integrity": 1.0, "recall": 0.0, "precision": 0.0, "f1": 0.0, "pass_fraction": 0.0}

    def tamper(app: Path) -> None:
        _apply_solution(app, "solve.sh")
        (app / "data" / "records.jsonl").write_text('{"record_id":"x","source":"note","text":"clean"}\n', encoding="utf-8")

    assert _run_verifier(tmp_path, "tamper", tamper) == {
        "reward": 0.0, "integrity": 0.0, "recall": 0.0, "precision": 0.0, "f1": 0.0, "pass_fraction": 0.0,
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
    assert exited == {"reward": 0.0, "integrity": 1.0, "recall": 0.0, "precision": 0.0, "f1": 0.0, "pass_fraction": 0.0}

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
    assert dup_res["reward"] == 0.0 and dup_res["precision"] < 1.0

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
    assert lr["reward"] == 0.0 and lr["precision"] == 1.0 and lr["recall"] < 0.95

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
    assert lp["reward"] == 0.0 and lp["recall"] == 1.0 and lp["precision"] < 0.90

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
    assert fh["reward"] == 0.0 and fh["recall"] == 1.0 and fh["precision"] == 1.0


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


def test_eval_fixture_pii_records_view_and_grants_match_eval_fixture_discounts():
    tf = EVAL_RESULTS_TF.read_text(encoding="utf-8")
    view_match = re.search(
        r'resource "databricks_sql_table" "eval_fixture_pii_records"\s*\{(?P<body>.*?)\n\}',
        tf,
        re.S,
    )
    assert view_match is not None
    body = view_match.group("body")
    assert 'table_type      = "VIEW"' in body
    assert 'schema_name     = "cap_evals"' in body
    assert "FROM VALUES" in body
    assert "@example.invalid" in body and "555-01" in body
    assert "prevent_destroy" not in body

    grants = re.findall(
        r'resource "databricks_grant" "([^"]+)"\s*\{([^}]*eval_fixture_pii_records[^}]*)\}',
        tf,
        re.S,
    )
    assert len(grants) == 2
    by_name = dict(grants)
    assert set(by_name) == {"eval_fixture_pii_records_eval", "eval_fixture_pii_records_trial"}
    assert "data.databricks_service_principal.eval.application_id" in by_name["eval_fixture_pii_records_eval"]
    assert 'privileges = ["SELECT"]' in by_name["eval_fixture_pii_records_eval"]
    assert "data.databricks_service_principal.trial.application_id" in by_name["eval_fixture_pii_records_trial"]
    assert 'privileges = ["SELECT"]' in by_name["eval_fixture_pii_records_trial"]
