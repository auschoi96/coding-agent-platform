"""Fit workspace-specific model token prices ($ per million tokens) from settled Databricks billing rows.

Read-only helper for populating evals/harbor/envs/<env>/prices.yaml (never ships or invents published vendor list prices).
Queries settled system.billing.usage (joined to system.billing.list_prices) alongside cap_obs.gateway_requests for active destination
models observed in cap_evals.harbor_trial_usage (or explicitly named via --model / --all-gateway-models), fits strictly positive
(input, cache_read, output) rates per destination model via column-scaled 3-variable least squares (pure standard library; no numpy/scipy),
and prints or safely merges YAML compatible with gate.load_prices().

Important: fitted figures are estimates at Databricks list DBU rates before any negotiated workspace discount.

Usage:
    python3 evals/harbor/fit_prices.py --catalog <catalog> --warehouse-id <id> --workspace-id <id> --profile <profile> \
      --out evals/harbor/envs/<env>/prices.yaml
    python3 evals/harbor/fit_prices.py --from-json settled_buckets.json
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
from collections import defaultdict
from pathlib import Path
from typing import Iterable

CATALOG_RE = re.compile(r"^[A-Za-z0-9_]+$")
WORKSPACE_ID_RE = re.compile(r"^[0-9]+$")
MODEL_RE = re.compile(r"^[A-Za-z0-9._:/-]+$")
YAML_RESERVED = frozenset({"true", "false", "yes", "no", "on", "off", "null", "~", ".nan", ".inf", "-.inf"})
NUMBER_RE = re.compile(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$")
MANUAL_SNIPPET = """\
# Example manual entry for evals/harbor/envs/<env>/prices.yaml (contracted workspace rates; $ per million tokens):
# <destination_model>:
#   input: <uncached_input_usd_per_1m>
#   cache_read: <cache_read_usd_per_1m>
#   output: <output_usd_per_1m>
#   kind: list
#   source: "contracted workspace rate (checked YYYY-MM-DD)"
"""


def build_query(
    catalog: str,
    *,
    days: int = 30,
    settle_hours: int = 24,
    workspace_id: str | None = None,
    models: Iterable[str] | None = None,
    all_gateway_models: bool = False,
) -> str:
    """Read-only SQL joining settled hourly system.billing.usage to cap_obs.gateway_requests."""
    if not CATALOG_RE.fullmatch(catalog):
        raise ValueError(f"invalid catalog identifier: {catalog!r}")
    if days < 1 or settle_hours < 0:
        raise ValueError("days must be >= 1 and settle_hours >= 0")
    ws_clause = ""
    if workspace_id is not None:
        if not WORKSPACE_ID_RE.fullmatch(str(workspace_id)):
            raise ValueError(f"invalid workspace_id: {workspace_id!r}")
        ws_clause = f"  AND u.workspace_id = '{workspace_id}'\n"

    model_list = sorted({m.strip() for m in (models or ()) if m and m.strip()})
    for m in model_list:
        if not MODEL_RE.fullmatch(m):
            raise ValueError(f"invalid destination_model filter: {m!r}")

    if model_list:
        quoted = ", ".join(f"'{m}'" for m in model_list)
        model_cte = ""
        model_join = ""
        model_where = f"    AND r.destination_model IN ({quoted})\n"
    elif all_gateway_models:
        model_cte = ""
        model_join = ""
        model_where = "    AND r.destination_model IS NOT NULL\n"
    else:
        model_cte = (
            "active_models AS (\n"
            "  SELECT DISTINCT destination_models[0] AS destination_model\n"
            f"  FROM {catalog}.cap_evals.harbor_trial_usage\n"
            f"  WHERE started_at >= current_timestamp() - INTERVAL {days} DAYS\n"
            "    AND size(destination_models) = 1\n"
            "    AND destination_models[0] IS NOT NULL\n"
            "),\n"
        )
        model_join = "  INNER JOIN active_models m ON m.destination_model = r.destination_model\n"
        model_where = ""

    return (
        f"WITH {model_cte}"
        "hourly_tokens AS (\n"
        "  SELECT\n"
        "    date_trunc('HOUR', r.event_time) AS hour_utc,\n"
        "    r.destination_model,\n"
        "    r.service_name,\n"
        "    r.requester,\n"
        "    sum(greatest(0, coalesce(r.input_tokens, 0) - coalesce(r.cache_read_input_tokens, 0))) / 1e6 AS uncached_input_m,\n"
        "    sum(coalesce(r.cache_read_input_tokens, 0)) / 1e6 AS cache_read_m,\n"
        "    sum(coalesce(r.output_tokens, 0)) / 1e6 AS output_m\n"
        f"  FROM {catalog}.cap_obs.gateway_requests r\n"
        f"{model_join}"
        "  WHERE r.service_type = 'MODEL_SERVICE'\n"
        f"{model_where}"
        f"    AND r.event_time >= date_trunc('HOUR', current_timestamp() - INTERVAL {days} DAYS)\n"
        f"    AND r.event_time < date_trunc('HOUR', current_timestamp() - INTERVAL {settle_hours} HOURS)\n"
        "  GROUP BY ALL\n"
        "),\n"
        "hourly_billing AS (\n"
        "  SELECT\n"
        "    date_trunc('HOUR', u.usage_start_time) AS hour_utc,\n"
        "    u.usage_metadata.ai_gateway.destination_model AS destination_model,\n"
        "    coalesce(u.usage_metadata.ai_gateway.endpoint_name, u.usage_metadata.endpoint_name) AS service_name,\n"
        "    u.identity_metadata.run_as AS requester,\n"
        "    sum(u.usage_quantity * p.pricing.effective_list.default) AS list_cost\n"
        "  FROM system.billing.usage u\n"
        "  INNER JOIN system.billing.list_prices p\n"
        "    ON p.sku_name = u.sku_name\n"
        "    AND p.cloud = u.cloud\n"
        "    AND p.usage_unit = u.usage_unit\n"
        "    AND u.usage_end_time > p.price_start_time\n"
        "    AND (p.price_end_time IS NULL OR u.usage_end_time <= p.price_end_time)\n"
        "  WHERE (u.billing_origin_product = 'AI_GATEWAY' OR u.usage_metadata.ai_gateway.endpoint_name IS NOT NULL)\n"
        f"{ws_clause}"
        f"    AND u.usage_start_time >= date_trunc('HOUR', current_timestamp() - INTERVAL {days} DAYS)\n"
        f"    AND u.usage_start_time < date_trunc('HOUR', current_timestamp() - INTERVAL {settle_hours} HOURS)\n"
        "  GROUP BY ALL\n"
        ")\n"
        "SELECT\n"
        "  t.destination_model,\n"
        "  CAST(t.hour_utc AS STRING) AS hour_utc,\n"
        "  t.uncached_input_m,\n"
        "  t.cache_read_m,\n"
        "  t.output_m,\n"
        "  b.list_cost\n"
        "FROM hourly_tokens t\n"
        "INNER JOIN hourly_billing b\n"
        "  ON b.hour_utc = t.hour_utc\n"
        "  AND b.destination_model = t.destination_model\n"
        "  AND b.service_name = t.service_name\n"
        "  AND b.requester = t.requester\n"
        "WHERE b.list_cost > 0\n"
        "  AND (t.uncached_input_m + t.cache_read_m + t.output_m) > 0\n"
        "ORDER BY t.destination_model, t.hour_utc"
    )


def _solve_linear(matrix: list[list[float]], rhs: list[float]) -> list[float] | None:
    """Solve an n x n linear system with partial pivoting; return None if singular."""
    n = len(rhs)
    aug = [row[:] + [rhs[i]] for i, row in enumerate(matrix)]
    for col in range(n):
        pivot = max(range(col, n), key=lambda r: abs(aug[r][col]))
        if abs(aug[pivot][col]) < 1e-10:
            return None
        aug[col], aug[pivot] = aug[pivot], aug[col]
        div = aug[col][col]
        for j in range(col, n + 1):
            aug[col][j] /= div
        for r in range(n):
            if r != col and aug[r][col] != 0.0:
                factor = aug[r][col]
                for j in range(col, n + 1):
                    aug[r][j] -= factor * aug[col][j]
    return [aug[i][n] for i in range(n)]


def _fit_positive_3(rows: list[tuple[float, float, float, float]]) -> tuple[tuple[float, float, float] | None, float, str | None]:
    """Column-scaled 3-variable least squares requiring strictly positive, finite rates for all 3 token types.

    Rejecting <= 0 boundary rates prevents noisy billing (e.g. Claude cache-write TTL variance) from silently collapsing cache_read
    to $0.0000 and underpricing $ per pass (unpriced models must read unknown, never $0).
    Returns ((input, cache_read, output), mean_abs_rel_err, failure_reason).
    """
    xs = [(r[0], r[1], r[2]) for r in rows]
    ys = [r[3] for r in rows]
    norms = [math.sqrt(sum(x[k] * x[k] for x in xs)) for k in range(3)]
    if any(norm <= 0.0 or not math.isfinite(norm) for norm in norms):
        return None, 0.0, "buckets lack non-zero signal on all three token types (input, cache_read, output)"

    scaled = [(x[0] / norms[0], x[1] / norms[1], x[2] / norms[2]) for x in xs]
    gram = [[sum(x[i] * x[j] for x in scaled) for j in range(3)] for i in range(3)]
    rhs = [sum(x[i] * y for x, y in zip(scaled, ys)) for i in range(3)]
    sol_scaled = _solve_linear(gram, rhs)
    if sol_scaled is None:
        return None, 0.0, "buckets are collinear across (input, cache_read, output) so all 3 rates cannot be identified"

    rates = tuple(sol_scaled[k] / norms[k] for k in range(3))
    if any(not math.isfinite(v) for v in rates):
        return None, 0.0, "fit produced non-finite rate"
    if any(v <= 0.0 for v in rates):
        zeroed = [name for name, val in zip(("input", "cache_read", "output"), rates) if val <= 0.0]
        return (
            None,
            0.0,
            f"billing/cache-write noise pushed {', '.join(zeroed)} <= $0; skipping rather than emitting a $0 rate",
        )

    total_cost = sum(ys)
    abs_err = sum(abs(rates[0] * x[0] + rates[1] * x[1] + rates[2] * x[2] - y) for x, y in zip(xs, ys))
    rel_err = abs_err / total_cost if total_cost > 0 else 0.0
    return (rates[0], rates[1], rates[2]), rel_err, None


def fit_models(
    buckets: Iterable[dict],
    *,
    min_buckets: int = 5,
    only_models: set[str] | None = None,
) -> tuple[dict[str, dict], list[str]]:
    """Fit prices.yaml entries from settled bucket dicts. Returns (entries_by_model, warnings)."""
    grouped: dict[str, list[dict]] = defaultdict(list)
    for b in buckets:
        model = str(b.get("destination_model") or "").strip()
        if not model or (only_models and model not in only_models):
            continue
        try:
            vals = (float(b["uncached_input_m"]), float(b["cache_read_m"]), float(b["output_m"]), float(b["list_cost"]))
        except (KeyError, TypeError, ValueError):
            continue
        if any(not math.isfinite(v) or v < 0 for v in vals) or vals[3] <= 0 or (vals[0] + vals[1] + vals[2]) <= 0:
            continue
        grouped[model].append({"vals": vals, "hour_utc": str(b.get("hour_utc") or "")})

    fitted: dict[str, dict] = {}
    warnings: list[str] = []
    if min_buckets <= 3:
        warnings.append(
            f"--min-buckets={min_buckets} leaves 0 degrees of freedom for a 3-rate fit (residuals are 0% by construction); "
            "prefer >= 5 settled hours"
        )
    if not grouped:
        warnings.append(
            "no settled billing buckets found (billing takes >24h to settle; run evals first, pass --model/--all-gateway-models, "
            "or add contracted workspace rates manually)"
        )
        return fitted, warnings

    for model in sorted(grouped):
        rows = grouped[model]
        if len(rows) < min_buckets:
            warnings.append(
                f"{model}: only {len(rows)} settled billing bucket(s) (need >= {min_buckets}); "
                "run more eval hours or enter your contracted workspace rates manually"
            )
            continue
        rates, rel_err, err_reason = _fit_positive_3([r["vals"] for r in rows])
        if rates is None:
            warnings.append(f"{model}: {err_reason} ({len(rows)} buckets); enter your contracted workspace rates manually")
            continue
        inp, cache_read, out = rates
        dates = sorted(r["hour_utc"][:10] for r in rows if r["hour_utc"])
        span = f"{dates[0]} to {dates[-1]}" if dates and dates[0] != dates[-1] else (dates[0] if dates else "unknown dates")
        if rel_err > 0.30:
            warnings.append(
                f"{model}: high fit residual ({rel_err:.1%} over {len(rows)} buckets); verify rates against your billing statement"
            )
        fitted[model] = {
            "input": round(inp, 4),
            "cache_read": round(cache_read, 4),
            "output": round(out, 4),
            "kind": "fitted",
            "source": (
                f"estimate at list DBU rates before negotiated discounts; fitted on {len(rows)} settled billing hours "
                f"({span}), mean abs residual {rel_err:.1%} (fit_prices.py)"
            ),
        }
    return fitted, warnings


def _yaml_key(name: str) -> str:
    if (
        not re.fullmatch(r"[A-Za-z0-9._-]+", name)
        or name.lower() in YAML_RESERVED
        or NUMBER_RE.fullmatch(name)
    ):
        return json.dumps(name)
    return name


def render_prices_yaml(entries: dict[str, dict]) -> str:
    """Render fitted/merged entries as clean YAML matching evals/harbor/prices.yaml (gate.load_prices-compatible)."""
    lines = [
        "# Workspace-specific model prices ($ per million tokens) for gate.py's comparison table ($ per pass).",
        "# Fitted entries are estimates at Databricks list DBU rates before any negotiated workspace discount",
        "# (generated by evals/harbor/fit_prices.py from settled billing rows — never published vendor list prices).",
        "# Place at evals/harbor/envs/<env>/prices.yaml. Cache writes are priced as uncached input to match harbor_trial_usage.",
        "# Any model omitted here shows as unknown in comparison tables, never $0.",
    ]
    if not entries:
        lines.append("{}")
        return "\n".join(lines) + "\n"
    for model in sorted(entries):
        spec = entries[model]
        lines.extend([
            f"{_yaml_key(model)}:",
            f"  input: {float(spec['input']):.4f}",
            f"  cache_read: {float(spec['cache_read']):.4f}",
            f"  output: {float(spec['output']):.4f}",
            f"  kind: {spec['kind']}",
            f"  source: {json.dumps(str(spec['source']))}",
        ])
    return "\n".join(lines) + "\n"


def _load_existing_prices(path: Path) -> dict[str, dict]:
    """Load an existing prices.yaml using PyYAML (if installed) or a minimal stdlib parser for flat 2-level YAML."""
    text = path.read_text()
    try:
        import yaml
    except ImportError:
        yaml = None
    if yaml is not None:
        try:
            parsed = yaml.safe_load(text)
        except yaml.YAMLError as e:
            raise ValueError(f"{path}: invalid YAML ({e})") from None
        if parsed is None:
            return {}
        if not isinstance(parsed, dict):
            raise ValueError(f"{path}: expected a YAML mapping")
        return {str(k): v for k, v in parsed.items()}

    # Minimal stdlib fallback for standard prices.yaml format.
    out: dict[str, dict] = {}
    current: str | None = None
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip() or line.strip() == "{}":
            continue
        if not raw.startswith(" ") and line.endswith(":"):
            key = line[:-1].strip()
            if (key.startswith('"') and key.endswith('"')) or (key.startswith("'") and key.endswith("'")):
                key = key[1:-1]
            current = key
            out[current] = {}
        elif raw.startswith("  ") and current is not None and ":" in line:
            k, _, v = line.strip().partition(":")
            val = v.strip()
            if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
                out[current][k.strip()] = val[1:-1]
            else:
                try:
                    out[current][k.strip()] = float(val)
                except ValueError:
                    out[current][k.strip()] = val
        else:
            raise ValueError(f"{path}: unsupported YAML line without PyYAML installed: {raw!r}")
    return out


def merge_and_write_prices(out_path: Path, fitted: dict[str, dict], *, force: bool = False) -> tuple[dict[str, dict], list[str]]:
    """Merge newly fitted entries into out_path atomically, preserving other models and manual `kind: list` rows unless force=True."""
    notes: list[str] = []
    existing = _load_existing_prices(out_path) if out_path.is_file() else {}
    merged = dict(existing)
    for model, spec in fitted.items():
        prev = existing.get(model)
        if isinstance(prev, dict) and prev.get("kind") == "list" and not force:
            notes.append(f"{model}: kept existing manual kind: list entry in {out_path} (pass --force to overwrite)")
            continue
        merged[model] = spec
    out_path.parent.mkdir(parents=True, exist_ok=True)
    rendered = render_prices_yaml(merged)
    fd, tmp_name = tempfile.mkstemp(prefix=".prices-", suffix=".tmp", dir=str(out_path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(rendered)
        os.replace(tmp_name, out_path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return merged, notes


def _cli_json(cmd: list[str]) -> dict:
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"databricks CLI failed: {(proc.stderr or proc.stdout).strip()}")
    try:
        return json.loads(proc.stdout)
    except ValueError as e:
        raise RuntimeError(f"databricks CLI returned non-JSON output ({e}): {proc.stdout[:200]!r}") from None


def fetch_buckets(
    catalog: str,
    warehouse_id: str,
    profile: str,
    *,
    days: int,
    settle_hours: int,
    workspace_id: str | None,
    models: Iterable[str] | None = None,
    all_gateway_models: bool = False,
    poll_seconds: int = 180,
) -> list[dict]:
    """Execute the read-only SQL query via the SQL Statements API, polling cold warehouses and fetching all chunks."""
    stmt = build_query(
        catalog,
        days=days,
        settle_hours=settle_hours,
        workspace_id=workspace_id,
        models=models,
        all_gateway_models=all_gateway_models,
    )
    payload = json.dumps({"warehouse_id": warehouse_id, "statement": stmt, "wait_timeout": "50s"})
    base_cmd = ["databricks", "api"]
    prof = ["--profile", profile] if profile else []
    resp = _cli_json([*base_cmd, "post", "/api/2.0/sql/statements", "--json", payload, *prof])
    stmt_id = resp.get("statement_id")
    deadline = time.monotonic() + max(0, poll_seconds)
    while (state := (resp.get("status") or {}).get("state")) in ("PENDING", "RUNNING") and stmt_id:
        if time.monotonic() >= deadline:
            raise RuntimeError(f"SQL statement {stmt_id} still {state} after {poll_seconds}s")
        time.sleep(5)
        resp = _cli_json([*base_cmd, "get", f"/api/2.0/sql/statements/{stmt_id}", *prof])

    state = (resp.get("status") or {}).get("state")
    if state != "SUCCEEDED":
        msg = ((resp.get("status") or {}).get("error") or {}).get("message") or state
        raise RuntimeError(f"SQL query did not succeed ({state}): {msg}")

    manifest = resp.get("manifest") or {}
    if manifest.get("truncated"):
        raise RuntimeError("SQL query results were truncated by the warehouse; narrow --days or pass --model")
    cols = [c["name"] for c in manifest.get("schema", {}).get("columns", [])]
    rows: list[list] = list((resp.get("result") or {}).get("data_array") or [])
    total_chunks = int(manifest.get("total_chunk_count") or 1)
    for chunk_idx in range(1, total_chunks):
        if not stmt_id:
            raise RuntimeError(f"SQL query returned {total_chunks} chunks without statement_id")
        chunk = _cli_json([*base_cmd, "get", f"/api/2.0/sql/statements/{stmt_id}/result/chunks/{chunk_idx}", *prof])
        rows.extend(chunk.get("data_array") or [])
    return [dict(zip(cols, row)) for row in rows]


def main() -> None:
    p = argparse.ArgumentParser(
        description="Fit workspace prices.yaml entries (list DBU rate estimates) from settled Databricks billing rows."
    )
    p.add_argument("--catalog", help="Kit Unity Catalog name (required unless --from-json)")
    p.add_argument("--warehouse-id", help="SQL warehouse ID for read-only billing query (required unless --from-json)")
    p.add_argument("--profile", default="", help="Databricks CLI profile name")
    p.add_argument("--workspace-id", help="Workspace ID filter on account-wide system.billing.usage (strongly recommended)")
    p.add_argument("--days", type=int, default=30, help="Lookback window in days (default: 30)")
    p.add_argument("--settle-hours", type=int, default=24, help="Exclude the newest N hours so billing has settled (default: 24)")
    p.add_argument("--min-buckets", type=int, default=5, help="Minimum settled hourly buckets required per model (default: 5)")
    p.add_argument("--model", action="append", default=[], help="Optional destination_model filter (repeatable; bypasses harbor_trial_usage filter)")
    p.add_argument("--all-gateway-models", action="store_true", help="Fit all destination models in cap_obs.gateway_requests, not only harbor_trial_usage")
    p.add_argument("--poll-seconds", type=int, default=180, help="Max seconds to poll a cold SQL warehouse (default: 180)")
    p.add_argument("--from-json", help="Read pre-queried bucket rows from a JSON file instead of calling Databricks")
    p.add_argument("--out", help="Safely merge fitted entries into this prices.yaml file (atomic write; preserves manual kind: list entries)")
    p.add_argument("--force", action="store_true", help="With --out: overwrite existing manual kind: list entries")
    p.add_argument("--print-sql", action="store_true", help="Print the read-only SQL query and exit without running it")
    args = p.parse_args()

    if args.print_sql:
        if not args.catalog:
            p.error("--catalog is required with --print-sql")
        print(
            build_query(
                args.catalog,
                days=args.days,
                settle_hours=args.settle_hours,
                workspace_id=args.workspace_id,
                models=args.model,
                all_gateway_models=args.all_gateway_models,
            )
        )
        return

    if args.from_json:
        buckets = json.loads(Path(args.from_json).read_text())
    else:
        if not args.catalog or not args.warehouse_id:
            p.error("--catalog and --warehouse-id are required unless --from-json is given")
        if not args.workspace_id:
            print(
                "fit_prices: warning: --workspace-id not set; system.billing.usage is account-wide and may sum billing across "
                'workspaces (pass --workspace-id "$KIT_WORKSPACE_ID")',
                file=sys.stderr,
            )
        buckets = fetch_buckets(
            args.catalog,
            args.warehouse_id,
            args.profile,
            days=args.days,
            settle_hours=args.settle_hours,
            workspace_id=args.workspace_id,
            models=args.model,
            all_gateway_models=args.all_gateway_models,
            poll_seconds=args.poll_seconds,
        )

    entries, warnings = fit_models(buckets, min_buckets=args.min_buckets, only_models=set(args.model) or None)
    for w in warnings:
        print(f"fit_prices: {w}", file=sys.stderr)

    if args.out:
        if not entries:
            print(f"fit_prices: no models fitted; {args.out} was left untouched.\n{MANUAL_SNIPPET}", file=sys.stderr)
            sys.exit(1)
        out_path = Path(args.out)
        merged, notes = merge_and_write_prices(out_path, entries, force=args.force)
        for note in notes:
            print(f"fit_prices: {note}", file=sys.stderr)
        print(f"fit_prices: wrote {len(merged)} model(s) to {out_path} ({len(entries)} newly fitted)", file=sys.stderr)
        return

    print(render_prices_yaml(entries), end="")
    if not entries:
        print(MANUAL_SNIPPET, file=sys.stderr)


if __name__ == "__main__":
    main()
