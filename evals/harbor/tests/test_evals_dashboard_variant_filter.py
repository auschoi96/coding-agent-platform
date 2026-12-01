"""Contract tests for the evals Lakeview dashboard variant filter (IV-5)."""

from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parents[3]
DASHBOARD_PATH = REPO_ROOT / "bundles" / "evals" / "src" / "evals.lvdash.json"
ALERTS_PATH = REPO_ROOT / "bundles" / "evals" / "resources" / "alerts.yml"

TARGET_TABLES = (
    "harbor_gate_results",
    "harbor_trial_usage",
    "harbor_trials",
)
EXTRA_VARIANT_DATASETS = ("trial_sessions",)
NORMALIZED_VARIANT_RE = re.compile(
    r"coalesce\s*\(\s*nullif\s*\(\s*variant\s*,\s*''\s*\)\s*,\s*'\(default\)'\s*\)\s+AS\s+variant",
    re.IGNORECASE,
)


def _load_dashboard() -> dict:
    return json.loads(DASHBOARD_PATH.read_text(encoding="utf-8"))


def _dataset_sql(ds: dict) -> str:
    if "queryLines" in ds:
        return "".join(ds["queryLines"])
    return ds.get("query", "")


def _boxes_overlap(a: dict, b: dict) -> bool:
    ax1, ay1 = a["x"], a["y"]
    ax2, ay2 = ax1 + a["width"], ay1 + a["height"]
    bx1, by1 = b["x"], b["y"]
    bx2, by2 = bx1 + b["width"], by1 + b["height"]
    return ax1 < bx2 and bx1 < ax2 and ay1 < by2 and by1 < ay2


def test_dashboard_valid_json_unique_names_and_zero_grid_overlaps() -> None:
    data = _load_dashboard()
    datasets = data.get("datasets", [])
    pages = data.get("pages", [])
    assert datasets, "dashboard must define datasets"
    assert pages, "dashboard must define pages"

    ds_names = [ds["name"] for ds in datasets]
    assert len(ds_names) == len(set(ds_names)), "dataset names must be unique"

    all_widget_names: list[str] = []
    for page in pages:
        layout = page.get("layout", [])
        positions: list[tuple[str, dict]] = []
        for item in layout:
            widget = item["widget"]
            name = widget["name"]
            all_widget_names.append(name)
            pos = item["position"]
            assert pos["width"] > 0 and pos["height"] > 0, f"{name} must have positive size"
            assert pos["x"] >= 0 and pos["y"] >= 0, f"{name} must have non-negative coords"
            for prev_name, prev_pos in positions:
                assert not _boxes_overlap(pos, prev_pos), (
                    f"grid overlap on page {page['name']}: {name} {pos} vs {prev_name} {prev_pos}"
                )
            positions.append((name, pos))

    assert len(all_widget_names) == len(set(all_widget_names)), "widget names must be unique"


def _is_target_dataset(ds: dict) -> bool:
    sql = _dataset_sql(ds)
    return any(tbl in sql for tbl in TARGET_TABLES) or ds["name"] in EXTRA_VARIANT_DATASETS


def test_all_eval_datasets_expose_normalized_variant() -> None:
    data = _load_dashboard()
    target_datasets = []
    for ds in data["datasets"]:
        sql = _dataset_sql(ds)
        if _is_target_dataset(ds):
            target_datasets.append(ds["name"])
            assert NORMALIZED_VARIANT_RE.search(sql), (
                f"dataset {ds['name']} must expose coalesce(nullif(variant, ''), '(default)') AS variant"
            )
            # Grouped datasets must also include variant in GROUP BY
            if re.search(r"\bGROUP\s+BY\b", sql, re.IGNORECASE):
                group_match = re.search(r"\bGROUP\s+BY\s+([^\n]+)", sql, re.IGNORECASE)
                assert group_match and "variant" in group_match.group(1), (
                    f"grouped dataset {ds['name']} must include variant in GROUP BY"
                )

    assert set(target_datasets) == {
        "gate",
        "latest",
        "runs",
        "tasks",
        "task_summary",
        "excluded",
        "integrity",
        "phases",
        "trial_sessions",
    }

    unfiltered_datasets = [ds["name"] for ds in data["datasets"] if not _is_target_dataset(ds)]
    assert set(unfiltered_datasets) == {
        "sessions",
        "session_outcomes",
        "component_use",
        "tool_signals",
    }
    assert len(data["datasets"]) == 13


_FILTER_CLAUSE_START_RE = re.compile(r"\b(WHERE|HAVING|QUALIFY)\b", re.IGNORECASE)
_FILTER_CLAUSE_END_RE = re.compile(
    r"\b(?:WHERE|GROUP\s+BY|ORDER\s+BY|HAVING|QUALIFY|LIMIT|LATERAL\s+VIEW|UNION|INTERSECT|EXCEPT|WINDOW|VALUES|SET)\b",
    re.IGNORECASE,
)


def _extract_filter_clauses(sql: str) -> list[tuple[str, str]]:
    """Return every (clause_kind, body) for WHERE, HAVING, and QUALIFY at matched paren depth."""
    clauses: list[tuple[str, str]] = []
    n = len(sql)
    i = 0
    in_line_comment = False
    in_block_comment = False
    in_quote = False

    def _skip_non_code(idx: int) -> int:
        nonlocal in_line_comment, in_block_comment, in_quote
        if in_line_comment:
            if sql[idx] == "\n":
                in_line_comment = False
            return idx + 1
        if in_block_comment:
            if sql[idx : idx + 2] == "*/":
                in_block_comment = False
                return idx + 2
            return idx + 1
        if in_quote:
            if sql[idx : idx + 2] == "''":
                return idx + 2
            if sql[idx] == "\\":
                return min(idx + 2, n)
            if sql[idx] == "'":
                in_quote = False
            return idx + 1
        if sql[idx : idx + 2] == "--":
            in_line_comment = True
            return idx + 2
        if sql[idx : idx + 2] == "/*":
            in_block_comment = True
            return idx + 2
        if sql[idx] == "'":
            in_quote = True
            return idx + 1
        return -1

    while i < n:
        nxt = _skip_non_code(i)
        if nxt != -1:
            i = nxt
            continue
        if i == 0 or not (sql[i - 1].isalnum() or sql[i - 1] == "_"):
            start_m = _FILTER_CLAUSE_START_RE.match(sql, i)
            if start_m:
                kind = start_m.group(1).upper()
                after = start_m.end()
                j = after
                depth = 0
                q = False
                lc = False
                bc = False
                while j < n:
                    if lc:
                        if sql[j] == "\n":
                            lc = False
                        j += 1
                        continue
                    if bc:
                        if sql[j : j + 2] == "*/":
                            bc = False
                            j += 2
                        else:
                            j += 1
                        continue
                    if q:
                        if sql[j : j + 2] == "''":
                            j += 2
                        elif sql[j] == "\\":
                            j = min(j + 2, n)
                        elif sql[j] == "'":
                            q = False
                            j += 1
                        else:
                            j += 1
                        continue
                    if sql[j : j + 2] == "--":
                        lc = True
                        j += 2
                        continue
                    if sql[j : j + 2] == "/*":
                        bc = True
                        j += 2
                        continue
                    if sql[j] == "'":
                        q = True
                        j += 1
                        continue
                    ch = sql[j]
                    if ch == "(":
                        depth += 1
                    elif ch == ")":
                        if depth == 0:
                            break
                        depth -= 1
                    elif depth == 0:
                        if ch == ";":
                            break
                        if j == 0 or not (sql[j - 1].isalnum() or sql[j - 1] == "_"):
                            if _FILTER_CLAUSE_END_RE.match(sql, j):
                                break
                    j += 1
                clauses.append((kind, sql[after:j]))
                i = after
                continue
        i += 1
    return clauses


def _assert_no_where_variant(ds_name: str, sql: str) -> None:
    for kind, body in _extract_filter_clauses(sql):
        assert not re.search(r"\bvariant\b", body, re.IGNORECASE), (
            f"dataset {ds_name} must not filter on variant in a {kind} clause (D5): {body!r}"
        )


def test_no_ambiguous_variant_column_and_no_where_variant_drop() -> None:
    """Pin DBSQL non-ambiguity (EXCEPT (variant)) and D5 (no WHERE filtering on variant)."""
    data = _load_dashboard()
    select_star_without_except = re.compile(r"\bSELECT\s+\*(?!\s+EXCEPT\s*\(\s*variant\s*\))", re.IGNORECASE)

    for ds in data["datasets"]:
        if not _is_target_dataset(ds):
            continue
        sql = _dataset_sql(ds)
        # Must not do `SELECT *` without `EXCEPT (variant)` alongside `AS variant`
        assert not select_star_without_except.search(sql), (
            f"dataset {ds['name']} has SELECT * without EXCEPT (variant), causing AMBIGUOUS_REFERENCE in DBSQL"
        )
        # Strictly one `AS variant` projection (in CTE or top-level SELECT)
        as_variant_matches = re.findall(r"\bAS\s+variant\b", sql, re.IGNORECASE)
        assert len(as_variant_matches) == 1, (
            f"dataset {ds['name']} must define AS variant exactly once, found {len(as_variant_matches)}"
        )
        # D5: no WHERE clause filtering on variant (must not drop NULL/empty variant rows)
        _assert_no_where_variant(ds["name"], sql)


def test_where_clause_variant_guard_catches_filters_after_parens() -> None:
    """Regression test: WHERE guard must inspect past function/subquery parens like current_date()."""
    import pytest

    n2_sql = (
        "SELECT * FROM t WHERE started_at >= current_date() - INTERVAL 90 DAYS AND variant <> 'x' GROUP BY 1"
    )
    with pytest.raises(AssertionError, match="D5"):
        _assert_no_where_variant("synthetic_n2", n2_sql)

    cte_sql = (
        "WITH c AS (SELECT * FROM t WHERE started_at >= current_date() - INTERVAL 90 DAYS AND variant IS NOT NULL) "
        "SELECT * FROM c"
    )
    with pytest.raises(AssertionError, match="D5"):
        _assert_no_where_variant("synthetic_cte", cte_sql)

    clean_sql = (
        "SELECT * FROM t WHERE started_at >= current_date() - INTERVAL 90 DAYS "
        "GROUP BY variant HAVING count(*) > 0 "
        "QUALIFY row_number() OVER (PARTITION BY slot ORDER BY started_at DESC) = 1"
    )
    _assert_no_where_variant("synthetic_clean", clean_sql)

    having_sql = "SELECT variant, count(*) FROM t GROUP BY variant HAVING variant = 'x'"
    with pytest.raises(AssertionError, match=r"HAVING clause \(D5\)"):
        _assert_no_where_variant("synthetic_having", having_sql)

    having_after_parens_sql = (
        "SELECT variant, count(*) FROM t GROUP BY variant HAVING count(*) > 0 AND variant = 'x' ORDER BY 1"
    )
    with pytest.raises(AssertionError, match=r"HAVING clause \(D5\)"):
        _assert_no_where_variant("synthetic_having_parens", having_after_parens_sql)

    qualify_sql = "SELECT * FROM t QUALIFY variant <> 'y'"
    with pytest.raises(AssertionError, match=r"QUALIFY clause \(D5\)"):
        _assert_no_where_variant("synthetic_qualify", qualify_sql)

    qualify_after_parens_sql = (
        "SELECT * FROM t QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1 AND variant <> 'y'"
    )
    with pytest.raises(AssertionError, match=r"QUALIFY clause \(D5\)"):
        _assert_no_where_variant("synthetic_qualify_parens", qualify_after_parens_sql)


def test_dashboard_notes_unfiltered_datasets() -> None:
    """Dashboard must explicitly document the 4 datasets not bound to the variant filter."""
    data = _load_dashboard()
    textbox_text = "\n".join(
        "".join(item["widget"]["multilineTextboxSpec"]["lines"])
        for page in data["pages"]
        for item in page.get("layout", [])
        if "multilineTextboxSpec" in item.get("widget", {})
    )
    for ds_name in ("sessions", "session_outcomes", "component_use", "tool_signals"):
        assert ds_name in textbox_text, f"dashboard markdown note must mention unfiltered dataset {ds_name}"
    assert "not variant-filtered" in textbox_text.lower()


def test_filter_variant_widget_binds_all_target_datasets() -> None:
    data = _load_dashboard()
    target_datasets = [ds["name"] for ds in data["datasets"] if _is_target_dataset(ds)]

    filters_page = next((p for p in data["pages"] if p.get("pageType") == "PAGE_TYPE_GLOBAL_FILTERS"), None)
    assert filters_page is not None, "dashboard must have a global filters page"

    variant_widget = next(
        (item["widget"] for item in filters_page["layout"] if item["widget"]["name"] == "filter-variant"),
        None,
    )
    assert variant_widget is not None, "filters page must include filter-variant widget"

    spec = variant_widget["spec"]
    assert spec["version"] == 2
    assert spec["widgetType"] == "filter-multi-select"
    assert spec["frame"]["title"] == "Variant"

    queries = variant_widget["queries"]
    query_by_name = {q["name"]: q["query"] for q in queries}
    encoding_fields = spec["encodings"]["fields"]

    assert len(query_by_name) == len(target_datasets)
    assert len(encoding_fields) == len(target_datasets)

    bound_datasets = set()
    for field in encoding_fields:
        assert field["fieldName"] == "variant"
        qname = field["queryName"]
        assert qname in query_by_name, f"encoding references missing query {qname}"
        q = query_by_name[qname]
        bound_datasets.add(q["datasetName"])
        assert q["disaggregated"] is False
        assert q["fields"] == [{"name": "variant", "expression": "`variant`"}]

    assert bound_datasets == set(target_datasets)


def test_alerts_yml_baseline_matches_default_variant_semantics() -> None:
    alerts = yaml.safe_load(ALERTS_PATH.read_text(encoding="utf-8"))["resources"]["alerts"]
    for alert_name in ("eval_regression", "eval_canary_missing", "eval_infra_errors"):
        query_text = alerts[alert_name]["query_text"]
        assert "variant IS NULL" in query_text, f"{alert_name} must isolate as-shipped (variant IS NULL) baseline"


def test_fresh_install_empty_tables_and_null_variant_normalization() -> None:
    """Fresh install, no data: empty tables and NULL/empty-string variant normalize cleanly."""
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE harbor_gate_results (run_id TEXT, variant TEXT)")
    # Empty table returns 0 rows without error
    rows = conn.execute(
        "SELECT run_id, coalesce(nullif(variant, ''), '(default)') AS variant FROM harbor_gate_results"
    ).fetchall()
    assert rows == []

    # NULL, empty string, and explicit variant normalize as expected
    conn.executemany(
        "INSERT INTO harbor_gate_results (run_id, variant) VALUES (?, ?)",
        [("r1", None), ("r2", ""), ("r3", "exp-v2")],
    )
    normalized = conn.execute(
        "SELECT run_id, coalesce(nullif(variant, ''), '(default)') AS variant FROM harbor_gate_results ORDER BY run_id"
    ).fetchall()
    assert normalized == [
        ("r1", "(default)"),
        ("r2", "(default)"),
        ("r3", "exp-v2"),
    ]
