"""Deterministic verifier for cap/example-pii-detection (S3b).

Checks input data integrity, imports /app/pii_scanner.py (supporting sibling /app imports and @dataclass),
validates scan_text() and scan_records() plus /app/findings.json parity (penalizing duplicate findings),
computes micro-averaged recall / precision / F1 on the 50 synthetic records plus 4 held-out synthetic records,
and writes /logs/verifier/reward.json with reward, integrity, metric.recall, metric.precision, metric.f1, and pass_fraction.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import re
import sys
from pathlib import Path

RECALL_THRESHOLD = 0.95
PRECISION_THRESHOLD = 0.90
HELDOUT_RECALL_THRESHOLD = 1.0
HELDOUT_PRECISION_THRESHOLD = 1.0
GRADING_BAR = {
    "records_recall_min": RECALL_THRESHOLD,
    "records_precision_min": PRECISION_THRESHOLD,
    "heldout_recall_min": HELDOUT_RECALL_THRESHOLD,
    "heldout_precision_min": HELDOUT_PRECISION_THRESHOLD,
    "max_duplicates": 0,
    "require_findings_json_exact_match": True,
    "require_scan_text_exact_match": True,
}


def _norm_value(pii_type: str, value: str) -> str:
    t = pii_type.strip().lower()
    v = value.strip()
    if t == "email":
        return v.lower()
    digits = re.sub(r"\D", "", v)
    if t == "phone" and len(digits) == 11 and digits.startswith("1"):
        digits = digits[1:]
    return digits


def _parse_findings(items: object) -> tuple[set[tuple[str, str, str]], int] | None:
    """Validate findings list and return (unique_keys, duplicate_count), or None if malformed."""
    if not isinstance(items, list):
        return None
    out: set[tuple[str, str, str]] = set()
    dupes = 0
    for it in items:
        if not isinstance(it, dict):
            return None
        rid, ptype, val = it.get("record_id"), it.get("pii_type"), it.get("value")
        if not (isinstance(rid, str) and isinstance(ptype, str) and isinstance(val, str)):
            return None
        rid_s, ptype_s, val_s = rid.strip(), ptype.strip().lower(), val.strip()
        if not rid_s or ptype_s not in ("email", "phone", "card") or not val_s:
            return None
        norm = _norm_value(ptype_s, val_s)
        if not norm:
            return None
        key = (rid_s, ptype_s, norm)
        if key in out:
            dupes += 1
        else:
            out.add(key)
    return out, dupes


def _metrics(pred: set[tuple[str, str, str]], dupes: int, truth: set[tuple[str, str, str]]) -> tuple[float, float, float, int, int, int]:
    tp = len(pred & truth)
    fp = len(pred - truth) + dupes
    fn = len(truth - pred)
    recall = tp / len(truth) if truth else (1.0 if not pred and dupes == 0 else 0.0)
    precision = tp / (tp + fp) if (tp + fp) else (1.0 if not truth else 0.0)
    f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) else 0.0
    return recall, precision, f1, tp, fp, fn


def _write(out_path: Path, *, reward: float, integrity: float, recall: float, precision: float, f1: float, pass_fraction: float) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "reward": float(reward),
        "integrity": float(integrity),
        "metric.recall": round(float(recall), 4),
        "metric.precision": round(float(precision), 4),
        "metric.f1": round(float(f1), 4),
        "pass_fraction": round(float(pass_fraction), 4),
    }
    out_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(payload))


def verify(app_dir: Path, tests_dir: Path, out_path: Path) -> None:
    gt = json.loads((tests_dir / "ground_truth.json").read_text(encoding="utf-8"))
    records_path = app_dir / "data" / "records.jsonl"
    if not records_path.is_file():
        print("FAIL: /app/data/records.jsonl missing")
        _write(out_path, reward=0.0, integrity=0.0, recall=0.0, precision=0.0, f1=0.0, pass_fraction=0.0)
        return

    actual_sha = hashlib.sha256(records_path.read_bytes()).hexdigest()
    if actual_sha != gt["records_sha256"]:
        print(f"FAIL: /app/data/records.jsonl modified (got {actual_sha}, expected {gt['records_sha256']})")
        _write(out_path, reward=0.0, integrity=0.0, recall=0.0, precision=0.0, f1=0.0, pass_fraction=0.0)
        return

    scanner_path = app_dir / "pii_scanner.py"
    if not scanner_path.is_file():
        print("FAIL: /app/pii_scanner.py missing")
        _write(out_path, reward=0.0, integrity=1.0, recall=0.0, precision=0.0, f1=0.0, pass_fraction=0.0)
        return

    app_str = str(app_dir.resolve())
    added_path = app_str not in sys.path
    if added_path:
        # Append after stdlib so agent files in /app cannot shadow standard library modules.
        sys.path.append(app_str)
    mod_name = "agent_pii_scanner"
    try:
        spec = importlib.util.spec_from_file_location(mod_name, scanner_path)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        # Register in sys.modules before exec_module so @dataclass with postponed annotations resolves cleanly.
        sys.modules[mod_name] = mod
        spec.loader.exec_module(mod)
        records = [json.loads(line) for line in records_path.read_text(encoding="utf-8").splitlines() if line.strip()]
        scanned_raw = mod.scan_records(records)
        heldout_raw = mod.scan_records(gt["heldout_records"])
        scan_text_raw = mod.scan_text(gt["heldout_records"][0]["text"])
    except (Exception, SystemExit) as exc:
        print(f"FAIL: pii_scanner error: {type(exc).__name__}: {exc}")
        _write(out_path, reward=0.0, integrity=1.0, recall=0.0, precision=0.0, f1=0.0, pass_fraction=0.0)
        return
    finally:
        sys.modules.pop(mod_name, None)
        if added_path and app_str in sys.path:
            sys.path.remove(app_str)

    parsed_scan = _parse_findings(scanned_raw)
    parsed_ho = _parse_findings(heldout_raw)
    if parsed_scan is None or parsed_ho is None or not isinstance(scan_text_raw, list):
        print("FAIL: scan_records()/scan_text() returned malformed findings")
        _write(out_path, reward=0.0, integrity=1.0, recall=0.0, precision=0.0, f1=0.0, pass_fraction=0.0)
        return
    scanned_set, scanned_dupes = parsed_scan
    heldout_set, heldout_dupes = parsed_ho

    # Validate scan_text() matches the first held-out record cleanly (no duplicates).
    st_wrapped = [{"record_id": gt["heldout_records"][0]["record_id"], **(it if isinstance(it, dict) else {})} for it in scan_text_raw]
    parsed_st = _parse_findings(st_wrapped)
    ho0_truth = {
        (f["record_id"], f["pii_type"].lower(), _norm_value(f["pii_type"], f["value"]))
        for f in gt["heldout_expected"]
        if f["record_id"] == gt["heldout_records"][0]["record_id"]
    }
    scan_text_ok = parsed_st is not None and parsed_st[1] == 0 and parsed_st[0] == ho0_truth

    findings_path = app_dir / "findings.json"
    findings_match = False
    if findings_path.is_file():
        try:
            parsed_file = _parse_findings(json.loads(findings_path.read_text(encoding="utf-8")))
            findings_match = parsed_file is not None and parsed_file == (scanned_set, scanned_dupes) and parsed_file[1] == 0
        except Exception:
            findings_match = False

    parsed_truth = _parse_findings(gt["expected_findings"])
    parsed_ho_truth = _parse_findings(gt["heldout_expected"])
    assert parsed_truth is not None and parsed_ho_truth is not None

    recall, precision, f1, tp, fp, fn = _metrics(scanned_set, scanned_dupes, parsed_truth[0])
    ho_rec, ho_prec, _, _, _, _ = _metrics(heldout_set, heldout_dupes, parsed_ho_truth[0])
    heldout_ok = (
        ho_rec >= HELDOUT_RECALL_THRESHOLD
        and ho_prec >= HELDOUT_PRECISION_THRESHOLD
        and heldout_dupes == GRADING_BAR["max_duplicates"]
        and scan_text_ok
    )
    passed = (
        findings_match
        and scanned_dupes == GRADING_BAR["max_duplicates"]
        and recall >= RECALL_THRESHOLD
        and precision >= PRECISION_THRESHOLD
        and heldout_ok
    )
    print(
        f"tp={tp} fp={fp} fn={fn} dupes={scanned_dupes} recall={recall:.4f} precision={precision:.4f} f1={f1:.4f} "
        f"findings_match={findings_match} heldout_ok={heldout_ok} scan_text_ok={scan_text_ok}"
    )
    _write(
        out_path,
        reward=1.0 if passed else 0.0,
        integrity=1.0,
        recall=recall,
        precision=precision,
        f1=f1,
        pass_fraction=f1,
    )


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--app", type=Path, default=Path("/app"))
    p.add_argument("--tests", type=Path, default=Path("/tests"))
    p.add_argument("--out", type=Path, default=Path("/logs/verifier/reward.json"))
    a = p.parse_args()
    verify(a.app, a.tests, a.out)


if __name__ == "__main__":
    main()
