"""Gate evaluation for offline MCP replay: divergence rule, live-escape detection, clean-task sensitivity,
and `card.mcp_replay` (key 43, design-E8 v3.9) formatting (Release Y Slice 4).

Explicit boolean divergence rule (owner 2026-12-06 09:49Z):
  divergent = (
      ((max(miss_trials) >= min_miss_trials or tasks_with_misses >= min_miss_tasks)
       and exact_p < 0.05 and abs(gap) > max_arm_gap)
      or (max(arm_miss_rates) > max_arm_unmatched)
  )

All four thresholds are frozen in `value_plan_record/2` and labelled with `rule=v1`.
Note on the 25% absolute cap (`max_arm_unmatched=0.25`): it applies unconditionally without the
`min_miss_trials=5` floor so small runs with high unmatched rates (e.g. 3 trials with 1 miss = 33%,
or 4 of 4 misses = 100%) intentionally read `divergent` (Incomplete) rather than passing as `ok`.
Status precedence: live_escape > cassette_expired > divergent > ok.
`live_escape`, `cassette_expired`, `divergent`, and `escape_unchecked` (when `gateway_requests`
has not yet caught up past the run window's end after the bounded wait) force the run to Incomplete
(never Better or Worse) and emit Approve-blocking `card.incomplete_kinds` entries
(`mcp_replay_divergent`, `mcp_live_escape`, `mcp_cassette_expired`, `mcp_escape_unchecked`).

`card.mcp_replay` wire contract (design-E8 v3.9 §1b + owner 10:37Z & 11:04Z pins):
- `gap` is the **absolute** difference between the two arms' unmatched rates, emitted as a non-negative
  FRACTION in `[0, 1]` (never negative, not percentage points): e.g. `gap=0.12` means an absolute
  12-percentage-point difference (matching `max_arm_gap=0.10` and `miss_rate`).
- `ok` and `divergent` carry all fields:
    `status=divergent;rule=v1;source=gateway_span;arms=current:0/50(0.000),skill_notes@v2:6/50(0.120);`
    `gap=0.12;p=0.0312;fail_with_miss=current:0/0,skill_notes@v2:5/6;fail_no_miss=current:10/50,skill_notes@v2:8/44;`
    `clean_tasks=4/10;clean_verdict=safe;escape_rows=0`
- `live_escape` emits the short form:
    `status=live_escape;rule=v1;source=gateway_span;escape_rows=2`
- `cassette_expired` emits the short form:
    `status=cassette_expired;rule=v1;source=gateway_span`
"""

from __future__ import annotations

import hashlib
import json
import math
import random
import re
import time
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from cap_harbor.mcp_replay import canonical_args_sha256, normalize_mcp_server_name, sanitize_value

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

MCP_REPLAY_RULE_VERSION = "v1"
DEFAULT_MCP_REPLAY_MIN_MISS_TRIALS = 5
DEFAULT_MCP_REPLAY_MIN_MISS_TASKS = 2
DEFAULT_MCP_REPLAY_MAX_ARM_GAP = 0.10
DEFAULT_MCP_REPLAY_MAX_ARM_UNMATCHED = 0.25

_ARM_CLEAN_RE = re.compile(r"[,:;|=\s]+")
_EXACT_SIGNFLIP_MAX_TASKS = 16
_MC_SIGNFLIP_DRAWS = 10_000


def default_mcp_replay_thresholds() -> dict[str, Any]:
    return {
        "rule_version": MCP_REPLAY_RULE_VERSION,
        "min_miss_trials": DEFAULT_MCP_REPLAY_MIN_MISS_TRIALS,
        "min_miss_tasks": DEFAULT_MCP_REPLAY_MIN_MISS_TASKS,
        "max_arm_gap": DEFAULT_MCP_REPLAY_MAX_ARM_GAP,
        "max_arm_unmatched": DEFAULT_MCP_REPLAY_MAX_ARM_UNMATCHED,
    }


def clean_arm_name(name: str) -> str:
    """Sanitize arm names for `card.mcp_replay` (4c 10:13Z rule #1): replace `,`, `:`, `;`, `|`, `=`, spaces with `_`."""
    cleaned = _ARM_CLEAN_RE.sub("_", (name or "arm").strip()).strip("_")
    return cleaned or "arm"


@dataclass(frozen=True)
class TrialReplayRecord:
    trial_id: str
    task_name: str
    arm: str
    passed: bool
    total_calls: int
    unmatched_calls: int
    expired_calls: int
    sources: frozenset[str]
    replay_active: bool = False
    expired_trial: bool = False
    integrity_mismatch: bool = False
    gateway_unchecked: bool = False
    replayed_servers: frozenset[str] = frozenset()

    @property
    def has_miss(self) -> bool:
        return self.unmatched_calls > 0

    @property
    def has_expired(self) -> bool:
        return self.expired_calls > 0 or self.expired_trial


def _fmt_fraction(val: float) -> str:
    """Format an absolute rate gap as a plain non-negative fraction in [0, 1] (e.g. 0.12 for 12pp, never negative or 12.0)."""
    v = abs(float(val))
    if v < 1e-12:
        return "0.00"
    text = f"{v:.4f}".rstrip("0")
    if text.endswith("."):
        text += "00"
    elif len(text.split(".")[1]) == 1:
        text += "0"
    return text


def parse_replay_log(log_path: Path) -> dict[str, Any]:
    """Summarize one trial's `verifier/mcp-replay.jsonl` file and its `(server, tool, args_sha)` multiset."""
    total = matched = repeated = unmatched = expired = malformed = 0
    sources: set[str] = set()
    call_multiset: Counter[tuple[str, str, str]] = Counter()
    if not log_path.is_file():
        return {
            "exists": False,
            "total_calls": 0,
            "matched_calls": 0,
            "repeated_calls": 0,
            "unmatched_calls": 0,
            "expired_calls": 0,
            "malformed_lines": 0,
            "sources": frozenset(),
            "call_multiset": call_multiset,
        }
    try:
        raw_lines = log_path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return {
            "exists": False,
            "total_calls": 0,
            "matched_calls": 0,
            "repeated_calls": 0,
            "unmatched_calls": 0,
            "expired_calls": 0,
            "malformed_lines": 1,
            "sources": frozenset(),
            "call_multiset": call_multiset,
        }
    for line in raw_lines:
        text = line.strip()
        if not text:
            continue
        try:
            entry = json.loads(text)
        except json.JSONDecodeError:
            malformed += 1
            continue
        if not isinstance(entry, dict):
            malformed += 1
            continue
        total += 1
        st = str(entry.get("status") or "")
        if st == "matched":
            matched += 1
        elif st == "repeated":
            repeated += 1
        elif st == "unmatched":
            unmatched += 1
        elif st == "cassette_expired":
            expired += 1
        srv = normalize_mcp_server_name(str(entry.get("server") or ""))
        tool = str(entry.get("tool") or "").strip()
        args_sha = str(entry.get("args_sha") or "").strip()
        if tool and _SHA256_RE.fullmatch(args_sha):
            call_multiset[(srv, tool, args_sha)] += 1
        elif tool:
            # Missing or malformed args_sha on a log line cannot match any real gateway/trajectory call.
            call_multiset[(srv, tool, args_sha or "<missing>")] += 1
        src = str(entry.get("response_source") or "")
        if src in ("gateway_span", "echo"):
            sources.add(src)
    return {
        "exists": True,
        "total_calls": total,
        "matched_calls": matched,
        "repeated_calls": repeated,
        "unmatched_calls": unmatched,
        "expired_calls": expired,
        "malformed_lines": malformed,
        "sources": frozenset(sources),
        "call_multiset": call_multiset,
    }


def _parse_args_for_hash(raw_args: Any) -> Any:
    if isinstance(raw_args, str):
        stripped = raw_args.strip()
        if not stripped:
            return {}
        try:
            return json.loads(stripped)
        except json.JSONDecodeError:
            return raw_args
    return raw_args if raw_args is not None else {}


def extract_transcript_call_multiset(
    trial_dir: Path,
    replay_servers: Sequence[str] = (),
) -> Counter[tuple[str, str, str]] | None:
    """Build exact `(server, tool, sanitized_args_sha)` multiset from Harbor's host-side `agent/trajectory.json`.

    Returns None if no trajectory file is present, or raises/returns a sentinel mismatch via None-check
    handling when unreadable.
    """
    traj_path = trial_dir / "agent" / "trajectory.json"
    if not traj_path.is_file():
        return None
    try:
        doc = json.loads(traj_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return Counter({("<corrupt>", "<trajectory>", "<corrupt>"): 1})
    if not isinstance(doc, dict):
        return Counter({("<corrupt>", "<trajectory>", "<corrupt>"): 1})
    server_slugs = {normalize_mcp_server_name(s) for s in replay_servers if s and s.strip()}
    calls: Counter[tuple[str, str, str]] = Counter()
    for step in doc.get("steps") or []:
        if not isinstance(step, dict):
            continue
        for tc in step.get("tool_calls") or []:
            if not isinstance(tc, dict):
                continue
            fname = str(tc.get("function_name") or tc.get("name") or "").strip()
            if not fname:
                continue
            srv: str | None = None
            tool: str | None = None
            if fname.startswith("mcp__"):
                parts = fname.split("__", 2)
                if len(parts) == 3:
                    cand_srv = normalize_mcp_server_name(parts[1])
                    if not server_slugs or cand_srv in server_slugs:
                        srv, tool = cand_srv, parts[2]
            elif server_slugs:
                for cand_srv in server_slugs:
                    if fname.startswith(f"{cand_srv}:"):
                        srv, tool = cand_srv, fname[len(cand_srv) + 1 :]
                        break
                    if fname.startswith(f"{cand_srv}/"):
                        srv, tool = cand_srv, fname[len(cand_srv) + 1 :]
                        break
            if srv is not None and tool:
                raw_args = tc.get("arguments")
                if raw_args is None:
                    raw_args = tc.get("input")
                args_sha = canonical_args_sha256(sanitize_value(_parse_args_for_hash(raw_args)))
                calls[(srv, tool, args_sha)] += 1
    return calls


def fetch_gateway_trial_call_multisets(
    spark,
    mcp_calls_table: str,
    rows: Sequence[Any],
    *,
    replay_servers_by_trial: Mapping[str, Sequence[str]] | None = None,
) -> dict[str, Counter[tuple[str, str, str]]]:
    """Query gateway-recorded MCP tool calls (`cap_traces.agent_mcp_calls`) per trial_id via `session_ids`.

    Builds the authoritative `(server_slug, tool, sanitized_args_sha)` multiset outside the Sandbox so
    an agent that truncates `/tmp/cap-mcp-replay.jsonl` and appends invented `"matched"` lines cannot
    evade integrity detection (4c note (b)).
    """
    if spark is None or not mcp_calls_table:
        return {}
    sid_to_trial: dict[str, str] = {}
    for r in rows:
        tid = str(getattr(r, "trial_id", "") or "")
        sids = getattr(r, "session_ids", None) or []
        if not tid or not sids:
            continue
        for sid in sids:
            if sid:
                sid_to_trial[str(sid)] = tid
    if not sid_to_trial:
        return {}

    from pyspark.sql import functions as F  # type: ignore[import-not-found]

    df = (
        spark.table(mcp_calls_table)
        .where(F.col("client_session_id").isin(sorted(sid_to_trial)))
        .select("client_session_id", "mcp_server", "mcp_tool", "tool_arguments")
    )
    out: dict[str, Counter[tuple[str, str, str]]] = {}
    for tid in set(sid_to_trial.values()):
        if replay_servers_by_trial is not None:
            allowed_for_tid = {normalize_mcp_server_name(s) for s in (replay_servers_by_trial.get(tid) or ()) if s and s.strip()}
            if not allowed_for_tid:
                # SF-2 edge: a trial with no known replayed servers is omitted so read_run_replay_records
                # marks it gateway_unchecked=True (never falling back to an unscoped view comparison).
                continue
        out[tid] = Counter()
    for row in df.collect():
        d = row.asDict(recursive=True) if hasattr(row, "asDict") else dict(row)
        tid = sid_to_trial.get(str(d.get("client_session_id") or ""))
        if not tid or tid not in out:
            continue
        srv = normalize_mcp_server_name(str(d.get("mcp_server") or ""))
        tool = str(d.get("mcp_tool") or "").strip()
        if not tool:
            continue
        if replay_servers_by_trial is not None:
            allowed = {normalize_mcp_server_name(s) for s in (replay_servers_by_trial.get(tid) or ()) if s and s.strip()}
            if srv not in allowed:
                continue
        args_sha = canonical_args_sha256(sanitize_value(_parse_args_for_hash(d.get("tool_arguments"))))
        out[tid][(srv, tool, args_sha)] += 1
    return out


def _read_replay_meta(trial_dir: Path) -> dict[str, Any] | None:
    meta_path = trial_dir / "verifier" / "mcp-replay-meta.json"
    if not meta_path.is_file():
        return None
    try:
        doc = json.loads(meta_path.read_text(encoding="utf-8"))
        return doc if isinstance(doc, dict) else {"replay_active": True, "log_present": False}
    except (OSError, json.JSONDecodeError):
        return {"replay_active": True, "log_present": False}


def _load_cassette_keys(cassettes_dir: Path, cassette_sha256: str) -> set[tuple[str, str, str]] | None:
    """Load and SHA-256 verify a cassette, returning the recorded `(server_slug, tool, args_sha)` key set.

    Returns None on invalid hash, missing file, tampering, or unreadable JSON (fail closed).
    """
    sha = (cassette_sha256 or "").strip()
    if not _SHA256_RE.fullmatch(sha):
        return None
    target = cassettes_dir / f"{sha}.json"
    if not target.is_file() or target.is_symlink():
        return None
    try:
        raw = target.read_bytes()
        if hashlib.sha256(raw).hexdigest() != sha:
            return None
        doc = json.loads(raw.decode("utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return None
    if not isinstance(doc, dict):
        return None
    keys: set[tuple[str, str, str]] = set()
    for rec in doc.get("recordings") or []:
        if not isinstance(rec, dict):
            continue
        srv = normalize_mcp_server_name(str(rec.get("server") or ""))
        tool = str(rec.get("tool") or "").strip()
        args_sha = str(rec.get("args_sha") or "").strip()
        if not args_sha:
            args_sha = canonical_args_sha256(sanitize_value(_parse_args_for_hash(rec.get("arguments"))))
        if tool and _SHA256_RE.fullmatch(args_sha):
            keys.add((srv, tool, args_sha))
    return keys


def read_run_replay_records(
    volume_root: Path | None,
    run_id: str,
    rows: Sequence[Any],
    *,
    arm_name: str,
    gateway_multisets: Mapping[str, Counter[tuple[str, str, str]]] | None = None,
    cassettes_dir: Path | None = None,
) -> list[TrialReplayRecord]:
    """Read `verifier/mcp-replay.jsonl`, `mcp-replay-meta.json`, and compute misses from trajectory + cassette.

    The gate computes misses directly by looking up each host-side trajectory `(server, tool, args_sha)`
    call in the content-addressed cassette (`cassettes_dir`), treating the agent-writable replay log as
    a cross-check only (any multiset OR unmatched-count disagreement -> `integrity_mismatch=True`).
    """
    run_dir = (volume_root / run_id) if volume_root is not None else None
    out: list[TrialReplayRecord] = []
    cassette_cache: dict[str, set[tuple[str, str, str]] | None] = {}
    for r in rows:
        trial_id = str(getattr(r, "trial_id", "") or "")
        trial_name = str(getattr(r, "trial_name", "") or "")
        task_name = str(getattr(r, "task_name", "") or "")
        reward = getattr(r, "reward", None)
        reward_valid = bool(getattr(r, "reward_valid", False))
        failure_cause = str(getattr(r, "failure_cause", "") or "")
        expired_trial = failure_cause == "cassette_expired"
        passed = reward_valid and reward is not None and float(reward) >= 1.0

        trial_dir = (run_dir / trial_name) if (run_dir is not None and trial_name) else None
        meta = _read_replay_meta(trial_dir) if trial_dir is not None else None
        replay_active = bool(meta.get("replay_active")) if meta else False
        meta_servers = (
            [normalize_mcp_server_name(str(s)) for s in (meta.get("servers") or []) if isinstance(s, str) and s.strip()]
            if meta
            else []
        )
        log_path = (trial_dir / "verifier" / "mcp-replay.jsonl") if trial_dir is not None else Path("/nonexistent")
        stats = parse_replay_log(log_path) if trial_dir is not None else {
            "exists": False,
            "total_calls": 0,
            "unmatched_calls": 0,
            "expired_calls": 0,
            "malformed_lines": 0,
            "sources": frozenset(),
            "call_multiset": Counter(),
        }
        sources = set(stats["sources"])
        if meta and not sources:
            msrc = str(meta.get("source") or "")
            if msrc in ("gateway_span", "echo"):
                sources.add(msrc)
            elif msrc == "mixed":
                sources.update({"gateway_span", "echo"})

        log_servers = {srv for srv, _, _ in stats["call_multiset"] if srv}
        replayed_servers = frozenset(s for s in (*meta_servers, *log_servers) if s)

        total_calls = stats["total_calls"]
        unmatched_calls = stats["unmatched_calls"]
        integrity_mismatch = False
        gateway_unchecked = False
        if replay_active and not expired_trial:
            if meta.get("log_present") is False or not stats["exists"] or stats["malformed_lines"] > 0:
                integrity_mismatch = True
            else:
                log_multiset: Counter[tuple[str, str, str]] = stats["call_multiset"]
                # SF-1 & SF-2 edge: One-directional gateway view comparison (span lag can only remove rows from
                # cap_traces.agent_mcp_calls):
                # - No known replayed servers for this trial (or absent from gateway_multisets / empty view) ->
                #   `gateway_unchecked=True` (`mcp_escape_unchecked`, never unscoped divergent and never clean).
                # - A call in the view that the log lacks -> real alarm (`integrity_mismatch=True` -> divergent).
                # - A call in the log that the view lacks -> `gateway_unchecked=True` (`mcp_escape_unchecked`).
                if gateway_multisets is not None:
                    if not replayed_servers or not gateway_multisets or trial_id not in gateway_multisets or not any(gateway_multisets.values()):
                        gateway_unchecked = True
                    else:
                        gw_ms = gateway_multisets[trial_id]
                        if gw_ms - log_multiset:
                            integrity_mismatch = True
                        elif log_multiset - gw_ms:
                            gateway_unchecked = True
                # Authoritative host-side Harbor trajectory multiset + cassette miss computation (4c M-B, S4-1, F-1):
                # when replay is active, absent trajectory, absent cassettes_dir, or missing cassette_sha256 all fail closed.
                if trial_dir is None or cassettes_dir is None:
                    integrity_mismatch = True
                else:
                    transcript_multiset = extract_transcript_call_multiset(trial_dir, meta_servers)
                    cassette_sha = str(meta.get("cassette_sha256") or "").strip() if meta else ""
                    if transcript_multiset is None or not cassette_sha:
                        integrity_mismatch = True
                    else:
                        if log_multiset != transcript_multiset:
                            integrity_mismatch = True
                        if cassette_sha not in cassette_cache:
                            cassette_cache[cassette_sha] = _load_cassette_keys(cassettes_dir, cassette_sha)
                        cassette_keys = cassette_cache[cassette_sha]
                        if cassette_keys is None:
                            integrity_mismatch = True
                        else:
                            computed_total = sum(transcript_multiset.values())
                            computed_unmatched = sum(
                                cnt for key, cnt in transcript_multiset.items() if key not in cassette_keys
                            )
                            total_calls = max(total_calls, computed_total)
                            unmatched_calls = max(unmatched_calls, computed_unmatched)
                            # Agent-writable log is a cross-check only: forging "matched" on an unrecorded call fails closed.
                            if stats["unmatched_calls"] != computed_unmatched:
                                integrity_mismatch = True

        out.append(
            TrialReplayRecord(
                trial_id=trial_id,
                task_name=task_name,
                arm=arm_name,
                passed=passed,
                total_calls=total_calls,
                unmatched_calls=unmatched_calls,
                expired_calls=stats["expired_calls"],
                sources=frozenset(sources),
                replay_active=replay_active,
                expired_trial=expired_trial,
                integrity_mismatch=integrity_mismatch,
                gateway_unchecked=gateway_unchecked,
                replayed_servers=replayed_servers,
            )
        )
    return out


def exact_paired_signflip_p(diffs: Sequence[float], *, seed: int = 0) -> float:
    """Two-sided exact paired sign-flip p-value over non-zero per-task differences.

    Uses exact enumeration for up to 16 non-zero tasks, deterministic Monte Carlo otherwise.
    """
    nz = [float(x) for x in diffs if abs(float(x)) > 1e-12]
    m = len(nz)
    if m == 0:
        return 1.0
    observed = abs(sum(nz))
    tol = 1e-12
    if m <= _EXACT_SIGNFLIP_MAX_TASKS:
        total = 1 << m
        extreme = 0
        for mask in range(total):
            s = 0.0
            for idx, val in enumerate(nz):
                s += val if (mask >> idx) & 1 else -val
            if abs(s) >= observed - tol:
                extreme += 1
        return extreme / total
    rng = random.Random(seed)
    extreme = 0
    for _ in range(_MC_SIGNFLIP_DRAWS):
        s = sum(val if rng.getrandbits(1) else -val for val in nz)
        if abs(s) >= observed - tol:
            extreme += 1
    return (extreme + 1) / (_MC_SIGNFLIP_DRAWS + 1)


def fisher_exact_two_sided(a: int, b: int, c: int, d: int) -> float:
    """Two-sided Fisher's exact test for a 2x2 table [[a, b], [c, d]] using stdlib math.comb only."""
    r1 = a + b
    r2 = c + d
    c1 = a + c
    n = r1 + r2
    if n == 0 or r1 == 0 or r2 == 0 or c1 == 0 or c1 == n:
        return 1.0
    denom = math.comb(n, c1)

    def prob(x: int) -> float:
        return (math.comb(r1, x) * math.comb(r2, c1 - x)) / denom

    p_obs = prob(a)
    lo = max(0, c1 - r2)
    hi = min(r1, c1)
    p = sum(prob(x) for x in range(lo, hi + 1) if prob(x) <= p_obs + 1e-12)
    return min(1.0, p)


def _source_label(records: Sequence[TrialReplayRecord]) -> str:
    sources: set[str] = set()
    for rec in records:
        sources |= set(rec.sources)
    if sources == {"gateway_span"}:
        return "gateway_span"
    if sources == {"echo"}:
        return "echo"
    if len(sources) > 1:
        return "mixed"
    return "gateway_span"


def _to_utc_datetime(val: Any) -> datetime | None:
    if val is None:
        return None
    if isinstance(val, datetime):
        return val.astimezone(timezone.utc) if val.tzinfo else val.replace(tzinfo=timezone.utc)
    if isinstance(val, str):
        text = val.strip()
        if not text:
            return None
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(text)
        except ValueError:
            return None
        return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    return None


def _max_gateway_event_time(spark, gateway_requests_table: str) -> datetime | None:
    rows = spark.sql(f"SELECT MAX(event_time) AS max_ts FROM {gateway_requests_table}").collect()
    if not rows:
        return None
    row = rows[0]
    raw = row[0] if isinstance(row, (tuple, list)) else getattr(row, "max_ts", None)
    return _to_utc_datetime(raw)


def check_live_mcp_escapes(
    spark,
    gateway_requests_table: str,
    trial_application_id: str,
    *,
    window_start: Any,
    window_end: Any,
    replayed_servers: Sequence[str] = (),
    trials_have_gateway_rows: bool = True,
    deadline: datetime | None = None,
    poll_seconds: float = 120.0,
    now_fn: Callable[[], datetime] | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> tuple[int | None, bool]:
    """Bounded-wait watermarked check for `cap-trial` `tools/call` escapes to replayed MCP servers.

    - Requires BOTH (a) `MAX(event_time) > window_end` in `gateway_requests_table` AND
      (b) `trials_have_gateway_rows=True` (every trial with `session_ids` has joined gateway usage rows
      in `harbor_trial_usage`, preventing other users' traffic from masking un-ingested `cap-trial` rows;
      S-J). Reuses the gate's bounded `deadline`.
    - Filters strictly to `mcp_method = 'tools/call'` (excluding MCP protocol handshakes such as
      `initialize`, `notifications/initialized`, `server/discover`, and `tools/list`) AND to the
      normalized slugs of `replayed_servers` (`replace(service_name, '.', '-')`).
    - Note: a concurrent eval run calling the same replayed server through the shared `cap-trial`
      identity within `[window_start, window_end]` would count as an escape (conservative: forces
      Incomplete rather than risking a missed escape).
    - Returns `(escape_count, True)` when checked, or `(None, False)` (`mcp_escape_unchecked`) when
      either condition is not met before `deadline` (including when no gateway rows exist).
    """
    end_dt = _to_utc_datetime(window_end)
    server_slugs = sorted({normalize_mcp_server_name(s) for s in replayed_servers if s and s.strip()})
    if (
        not trials_have_gateway_rows
        or not server_slugs
        or spark is None
        or not gateway_requests_table
        or not trial_application_id
        or window_start is None
        or end_dt is None
    ):
        return None, False

    clock = now_fn or (lambda: datetime.now(timezone.utc))
    while True:
        max_ts = _max_gateway_event_time(spark, gateway_requests_table)
        if max_ts is not None and max_ts > end_dt:
            break
        if deadline is None or clock() >= deadline:
            return None, False
        remaining = (deadline - clock()).total_seconds()
        if remaining <= 0:
            return None, False
        sleep_fn(min(poll_seconds, remaining))

    slug_placeholders = ", ".join(f":srv_{i}" for i in range(len(server_slugs)))
    sql_args: dict[str, Any] = {
        "trial_app_id": trial_application_id,
        "window_start": str(window_start),
        "window_end": str(window_end),
        **{f"srv_{i}": slug for i, slug in enumerate(server_slugs)},
    }
    rows = spark.sql(
        f"SELECT COUNT(*) AS n FROM {gateway_requests_table} "
        "WHERE service_type = 'MCP_SERVICE' "
        "AND mcp_method = 'tools/call' "
        "AND requester = :trial_app_id "
        f"AND replace(service_name, '.', '-') IN ({slug_placeholders}) "
        "AND event_time >= CAST(:window_start AS TIMESTAMP) "
        "AND event_time <= CAST(:window_end AS TIMESTAMP)",
        args=sql_args,
    ).collect()
    if not rows:
        return 0, True
    row = rows[0]
    val = row[0] if isinstance(row, (tuple, list)) else getattr(row, "n", 0)
    return int(val or 0), True


def _arm_stats(records: Sequence[TrialReplayRecord]) -> dict[str, Any]:
    n = len(records)
    miss_trials = sum(1 for r in records if r.has_miss)
    rate = (miss_trials / n) if n else 0.0
    with_miss = [r for r in records if r.has_miss]
    no_miss = [r for r in records if not r.has_miss]
    fail_with_miss = sum(1 for r in with_miss if not r.passed)
    fail_no_miss = sum(1 for r in no_miss if not r.passed)
    by_task: dict[str, list[TrialReplayRecord]] = defaultdict(list)
    for r in records:
        by_task[r.task_name].append(r)
    return {
        "n": n,
        "miss": miss_trials,
        "rate": rate,
        "fail_with_miss": (fail_with_miss, len(with_miss)),
        "fail_no_miss": (fail_no_miss, len(no_miss)),
        "by_task": dict(by_task),
    }


def evaluate_mcp_replay(
    cand_records: Sequence[TrialReplayRecord],
    base_records: Sequence[TrialReplayRecord] = (),
    *,
    cand_arm: str = "candidate",
    base_arm: str = "current",
    escape_rows: int | None = 0,
    escape_unchecked: bool = False,
    thresholds: Mapping[str, Any] | None = None,
    clean_verdict_fn: Callable[[set[str]], str | None] | None = None,
    seed: int = 0,
) -> dict[str, Any] | None:
    """Evaluate offline MCP replay health, divergence, live-escape, and clean-task sensitivity.

    Returns ``None`` on runs with zero replayed MCP calls, zero expired calls/trials, zero escape rows,
    and no active replay / unchecked escape flag (so `card.mcp_replay` is omitted on non-MCP runs).
    """
    all_records = list(base_records) + list(cand_records)
    total_calls = sum(r.total_calls for r in all_records)
    expired_calls = sum(r.expired_calls for r in all_records)
    expired_trials = sum(1 for r in all_records if r.expired_trial)
    integrity_mismatches = sum(1 for r in all_records if r.integrity_mismatch)
    any_replay_active = any(r.replay_active for r in all_records)
    escape_unchecked = bool(escape_unchecked) or any(r.gateway_unchecked for r in all_records)
    escape_n = 0 if escape_rows is None else max(0, int(escape_rows))
    if (
        total_calls == 0
        and expired_calls == 0
        and expired_trials == 0
        and escape_n == 0
        and not escape_unchecked
        and not any_replay_active
        and integrity_mismatches == 0
    ):
        return None

    t = {**default_mcp_replay_thresholds(), **dict(thresholds or {})}
    rule_version = str(t.get("rule_version") or MCP_REPLAY_RULE_VERSION)
    min_miss_trials = int(t["min_miss_trials"])
    min_miss_tasks = int(t["min_miss_tasks"])
    max_arm_gap = float(t["max_arm_gap"])
    max_arm_unmatched = float(t["max_arm_unmatched"])

    c_stats = _arm_stats(cand_records)
    has_base = len(base_records) > 0
    b_stats = _arm_stats(base_records) if has_base else None

    all_tasks = sorted(set(c_stats["by_task"]) | (set(b_stats["by_task"]) if b_stats else set()))
    shared_tasks = sorted(set(c_stats["by_task"]) & set(b_stats["by_task"])) if b_stats else []

    if b_stats is not None:
        gap = abs(c_stats["rate"] - b_stats["rate"])
        task_diffs: list[float] = []
        tasks_with_misses = 0
        clean_tasks: set[str] = set()
        for task in shared_tasks:
            c_list = c_stats["by_task"][task]
            b_list = b_stats["by_task"][task]
            c_miss = sum(1 for r in c_list if r.has_miss)
            b_miss = sum(1 for r in b_list if r.has_miss)
            c_rate = c_miss / len(c_list) if c_list else 0.0
            b_rate = b_miss / len(b_list) if b_list else 0.0
            task_diffs.append(c_rate - b_rate)
            if c_miss > 0 or b_miss > 0:
                tasks_with_misses += 1
            else:
                clean_tasks.add(task)
        if len(shared_tasks) >= 2:
            exact_p = exact_paired_signflip_p(task_diffs, seed=seed)
        else:
            exact_p = fisher_exact_two_sided(
                c_stats["miss"],
                c_stats["n"] - c_stats["miss"],
                b_stats["miss"],
                b_stats["n"] - b_stats["miss"],
            )
        volume_ok = (max(c_stats["miss"], b_stats["miss"]) >= min_miss_trials) or (tasks_with_misses >= min_miss_tasks)
        divergent = (
            (volume_ok and exact_p < 0.05 and abs(gap) > max_arm_gap)
            or (max(c_stats["rate"], b_stats["rate"]) > max_arm_unmatched)
        )
        total_task_count = len(shared_tasks)
    else:
        gap = None
        exact_p = None
        clean_tasks = {task for task, lst in c_stats["by_task"].items() if all(not r.has_miss for r in lst)}
        tasks_with_misses = len(all_tasks) - len(clean_tasks)
        divergent = c_stats["rate"] > max_arm_unmatched
        total_task_count = len(all_tasks)

    if escape_n > 0:
        status = "live_escape"
    elif expired_calls > 0 or expired_trials > 0:
        status = "cassette_expired"
    elif divergent or integrity_mismatches > 0:
        status = "divergent"
    else:
        status = "ok"

    clean_verdict = "na"
    if b_stats is not None and len(clean_tasks) >= 2 and clean_verdict_fn is not None:
        verdict_val = clean_verdict_fn(clean_tasks)
        if verdict_val:
            clean_verdict = str(verdict_val)

    source = _source_label(all_records)
    c_arm = clean_arm_name(cand_arm)
    b_arm = clean_arm_name(base_arm)

    if b_stats is not None:
        arms_str = (
            f"{b_arm}:{b_stats['miss']}/{b_stats['n']}({b_stats['rate']:.3f}),"
            f"{c_arm}:{c_stats['miss']}/{c_stats['n']}({c_stats['rate']:.3f})"
        )
        fail_miss_str = (
            f"{b_arm}:{b_stats['fail_with_miss'][0]}/{b_stats['fail_with_miss'][1]},"
            f"{c_arm}:{c_stats['fail_with_miss'][0]}/{c_stats['fail_with_miss'][1]}"
        )
        fail_no_miss_str = (
            f"{b_arm}:{b_stats['fail_no_miss'][0]}/{b_stats['fail_no_miss'][1]},"
            f"{c_arm}:{c_stats['fail_no_miss'][0]}/{c_stats['fail_no_miss'][1]}"
        )
        gap_str = _fmt_fraction(gap)
        p_str = f"{exact_p:.4f}"
    else:
        arms_str = f"{c_arm}:{c_stats['miss']}/{c_stats['n']}({c_stats['rate']:.3f})"
        fail_miss_str = f"{c_arm}:{c_stats['fail_with_miss'][0]}/{c_stats['fail_with_miss'][1]}"
        fail_no_miss_str = f"{c_arm}:{c_stats['fail_no_miss'][0]}/{c_stats['fail_no_miss'][1]}"
        gap_str = "na"
        p_str = "na"

    escape_label_val = "na" if escape_unchecked else str(escape_n)
    if status == "live_escape":
        label = f"status=live_escape;rule={rule_version};source={source};escape_rows={escape_n}"
    elif status == "cassette_expired":
        label = f"status=cassette_expired;rule={rule_version};source={source}"
    else:
        label = (
            f"status={status};rule={rule_version};source={source};arms={arms_str};"
            f"gap={gap_str};p={p_str};fail_with_miss={fail_miss_str};fail_no_miss={fail_no_miss_str};"
            f"clean_tasks={len(clean_tasks)}/{total_task_count};clean_verdict={clean_verdict};escape_rows={escape_label_val}"
        )

    return {
        "status": status,
        "rule_version": rule_version,
        "source": source,
        "gap": gap,
        "exact_p": exact_p,
        "divergent": divergent or integrity_mismatches > 0,
        "integrity_mismatches": integrity_mismatches,
        "escape_rows": None if escape_unchecked else escape_n,
        "escape_unchecked": bool(escape_unchecked),
        "expired_calls": expired_calls,
        "expired_trials": expired_trials,
        "clean_tasks": sorted(clean_tasks),
        "total_tasks": total_task_count,
        "clean_verdict": clean_verdict,
        "label": label,
    }
