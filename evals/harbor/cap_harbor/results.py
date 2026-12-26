"""Rows for the eval results table, one per Harbor trial (cap_evals.harbor_trials, infra/terraform/workspace/eval_results.tf).

harbor_job.py records each run after copying it to the volume. Run as a script, this records runs that are already in the volume (the
backfill, or a run whose recording failed); trials already in the table are skipped. Runs recorded this way have no kit commit or policy
digest, and their suite comes from the Job run's parameters.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import datetime, timezone
from functools import lru_cache
from importlib.metadata import version
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, TypeVar
import unicodedata

if TYPE_CHECKING:
    from harbor.models.trial.result import TimingInfo

TRIAL_ATTRIBUTION_HEADER = "Databricks-Ai-Gateway-Request-Tags"
DEFAULT_CLAUDE_CUSTOM_HEADERS = "x-databricks-use-coding-agent-mode: true"

_Item = TypeVar("_Item")
_Row = TypeVar("_Row")


def read_trial_files(items: list[_Item], read: Callable[[_Item], _Row]) -> list[_Row]:
    """Overlap at most three independent trial reads. Keep path order and finish all reads before any append."""
    if len(items) < 2:
        return [read(item) for item in items]
    workers = 3
    by_index: dict[int, _Row] = {}
    with ThreadPoolExecutor(max_workers=workers) as pool:
        pending = {}
        for index, item in enumerate(items):
            pending[pool.submit(read, item)] = index
            if len(pending) == workers:
                done, _ = wait(pending, return_when=FIRST_COMPLETED)
                if any(future.exception() is not None for future in done):
                    break
                for future in done:
                    by_index[pending.pop(future)] = future.result()
        # Stop scheduling on failure. Propagate the first error in source order and
        # let the executor drain any siblings before the caller can append or retry.
        for future, index in pending.items():
            by_index[index] = future.result()
    return [by_index[i] for i in range(len(items))]


def _validate_tag_value(value: str, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{label} must be a non-empty string")
    cleaned = value.strip()
    for ch in cleaned:
        if ord(ch) < 0x20 or ord(ch) == 0x7F or unicodedata.category(ch) in ("Cf", "Cc", "Co"):
            raise ValueError(f"{label} contains forbidden control or format character")
    return cleaned


def build_trial_attribution_tags(trial_name: str, *, run_id: str, arm: str | None = None) -> dict[str, str]:
    """Unambiguous per-trial AI Gateway request_tags mapping (cap.run_id + cap.trial_id + optional cap.arm)."""
    tags = {
        "cap.run_id": _validate_tag_value(run_id, "run_id"),
        "cap.trial_id": _validate_tag_value(trial_name, "trial_name"),
    }
    if arm is not None and arm.strip():
        tags["cap.arm"] = _validate_tag_value(arm, "arm")
    return dict(sorted(tags.items()))


def build_trial_attribution_header(
    base_headers: str | None,
    *,
    trial_name: str,
    run_id: str,
    arm: str | None = None,
) -> str:
    """Preserve existing ANTHROPIC_CUSTOM_HEADERS lines and append Databricks-Ai-Gateway-Request-Tags."""
    tags = build_trial_attribution_tags(trial_name, run_id=run_id, arm=arm)
    tags_json = json.dumps(tags, separators=(",", ":"), sort_keys=True)
    kept: list[str] = []
    prefix = f"{TRIAL_ATTRIBUTION_HEADER.lower()}:"
    for raw_line in (base_headers or "").splitlines():
        line = raw_line.strip()
        if not line or line.lower().startswith(prefix):
            continue
        kept.append(line)
    if not kept:
        kept.append(DEFAULT_CLAUDE_CUSTOM_HEADERS)
    kept.append(f"{TRIAL_ATTRIBUTION_HEADER}: {tags_json}")
    return "\n".join(kept)


def join_gateway_usage_rows(
    trials: list[dict[str, Any]],
    gateway_rows: list[dict[str, Any]],
) -> dict[str, list[dict[str, Any]]]:
    """Match gateway usage rows to trials: unambiguous (cap.run_id, cap.trial_id) tag first, else client_session_id fallback.

    Mirrors infra/terraform/workspace/eval_results/harbor_trial_usage.sql.tftpl:
      - Tagged rows carrying both cap.run_id and cap.trial_id match ONLY the trial with that exact (run_id, trial_name)
        and NEVER fall back to client_session_id (preventing cross-run attribution on colliding trial_name or shared sessions).
      - Legacy untagged trials (zero tag-matched rows) fall back to client_session_id in trial['session_ids'].
    """
    matched: dict[str, list[dict[str, Any]]] = {str(t["trial_id"]): [] for t in trials}
    by_key: dict[tuple[str, str], str] = {}
    for t in trials:
        tid = str(t["trial_id"])
        rid = t.get("run_id")
        tname = t.get("trial_name")
        if isinstance(rid, str) and rid and isinstance(tname, str) and tname:
            by_key[(rid, tname)] = tid

    tagged_trial_ids: set[str] = set()
    untagged_rows: list[dict[str, Any]] = []
    for row in gateway_rows:
        tags = row.get("request_tags") if isinstance(row.get("request_tags"), dict) else {}
        cap_run = tags.get("cap.run_id")
        cap_trial = tags.get("cap.trial_id")
        if isinstance(cap_run, str) and cap_run and isinstance(cap_trial, str) and cap_trial:
            tid = by_key.get((cap_run, cap_trial))
            if tid is not None:
                matched[tid].append(row)
                tagged_trial_ids.add(tid)
            continue
        untagged_rows.append(row)

    by_session: dict[str, list[str]] = {}
    for t in trials:
        tid = str(t["trial_id"])
        if tid in tagged_trial_ids:
            continue
        for sid in t.get("session_ids") or []:
            if isinstance(sid, str) and sid:
                by_session.setdefault(sid, []).append(tid)

    for row in untagged_rows:
        csid = row.get("client_session_id")
        if isinstance(csid, str) and csid in by_session:
            for tid in by_session[csid]:
                matched[tid].append(row)
    return matched

# What each harness returns for a call to a tool it doesn't have: Claude Code 2.1.312 "<tool_use_error>Error: No such tool available: <name>"
# (its CLI bundle), Codex 0.166.0 "unsupported call: <name>" or "unsupported custom tool call: <name>" (openai/codex rust-v0.166.0, commit
# 6ff1e1c, codex-rs/core/src/tools/registry.rs:1098-1099).
UNKNOWN_TOOL = re.compile(r"\s*(?:<tool_use_error>\s*)?(?:Error: No such tool available:|unsupported (?:custom tool )?call:)")
# Codex's shell results start with a header ending in "Output:" (rust-v0.166.0, codex-rs/core/src/tools/context.rs:543-566).
CODEX_EXIT = re.compile(r"^Process exited with code (-?\d+)$", re.M)
CODEX_SESSION = re.compile(r"^Process running with session ID (\S+)$", re.M)
# A refusal by the harness's permission rules isn't the agent's command failing (the trace views' denied pattern, trace_views.tf).
DENIED = re.compile(r"(?is)permission to use .*? has been denied|haven.t granted it yet|doesn.t want to proceed")
# A test run that finds failures is a command that worked (Arena's bash reliability counts it the same way); installing a test runner isn't one.
TEST_RUN = re.compile(
    r"\b(?:pytest|py\.test|unittest|tox|nox|jest|vitest|mocha|rspec|phpunit|ctest|bats)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b"
    r"|\b(?:go|cargo|dotnet|mix|swift|deno)\s+test\b|\b(?:mvn|gradle|gradlew|make|bazel|sbt)\b[^\n;&|]*\btest\b|\btests?/\S*\.(?:sh|py)\b"
)
INSTALL = re.compile(r"\b(?:pip3?|uv|pipx|poetry|conda|npm|pnpm|yarn|apt-get|apt|brew)\b[^\n;&|]*\b(?:install|add)\b")
# A search that found nothing exits 1 (grep, rg, ag, ack, git grep), also as the last command of a pipeline; 2 and up are errors.
SEARCH = re.compile(r"(?:^|[|;&\n]\s*)(?:grep|egrep|fgrep|rg|ag|ack|git\s+grep)\b[^|;&\n]*$")


# Harbor's verifier errors, which it gives the same policy as a permanent provider error (graded, not valid, not retried), so only they
# need naming to tell the two apart (harbor/models/trial/error_policy.py at v0.26.0).
VERIFIER_ERRORS = frozenset({"VerifierTimeoutError", "RewardFileNotFoundError", "RewardFileEmptyError", "VerifierOutputParseError"})


def failure_category(exception_type: str, exception_message: str | None = None) -> str:
    """The kit's category for an exception (harbor_trials.failure_cause), from Harbor's default policy for its type: Harbor v0.26.0 dropped
    its own FailureCause. agent: graded as the agent's (a non-zero exit, a timeout, a budget, a refusal); infra: the sandbox, re-run and not
    graded; provider: a model provider's error; verifier: the verifier's; config: authentication, a missing model, Harbor's own setup;
    cassette_expired: MCP replay cassette missing or past 30-day retention (Incomplete, never a harness crash);
    cancelled; unclassified: a type Harbor doesn't list, which it grades as the agent's. Overrides in a suite don't change the category,
    only reward_valid and retryable."""
    if exception_type == "SandboxBuildFailedError" and "cassette_expired" in (exception_message or ""):
        return "cassette_expired"
    from harbor.models.trial.error_policy import ERROR_POLICIES

    policy = ERROR_POLICIES.get(exception_type)
    if policy is None:
        return "unclassified"
    if exception_type in VERIFIER_ERRORS:
        return "verifier"
    if exception_type == "CancelledError":
        return "cancelled"
    if policy.has_valid_reward:
        return "agent"
    if policy.should_retry:
        return "provider" if policy.should_grade else "infra"
    return "provider" if policy.should_grade else "config"


def harbor_build(run_dir: Path) -> dict[str, str]:
    """The Harbor version and commit that ran the run (its job lock.json), as labels."""
    for lock in sorted(run_dir.glob("*/lock.json")):
        harbor = json.loads(lock.read_text()).get("harbor") or {}
        return {k: v for k, v in (("harbor_version", harbor.get("version")), ("harbor_commit", harbor.get("git_commit_hash"))) if v}
    return {}


def digest(roots: list[Path]) -> str | None:
    """SHA-256 over the files under each root (a file or a directory), by path and content."""
    h = hashlib.sha256()
    found = False
    for root in roots:
        for f in sorted([root] if root.is_file() else (x for x in root.rglob("*") if x.is_file())):
            h.update(str(f.relative_to(root.parent)).encode() + b"\0" + f.read_bytes() + b"\0")
            found = True
    return h.hexdigest() if found else None


def _claude_subagent_jsonl_files(trial_dir: Path) -> list[Path]:
    """Return sorted Claude Code subagent transcript files (`agent/sessions/projects/**/subagents/*.jsonl`)."""
    projects_root = trial_dir / "agent" / "sessions" / "projects"
    if not projects_root.is_dir():
        return []
    return sorted(p for p in projects_root.rglob("subagents/*.jsonl") if p.is_file())


def claude_transcript_tokens(trial_dir: Path, *, subagents: list[Path] | None = None) -> dict[str, int] | None:
    """Sum token usage across Claude Code lead (`projects/*/*.jsonl`) and subagent (`subagents/*.jsonl`) transcripts.

    Deduplicates streaming assistant chunks by `(file, message.id or requestId)` taking the last event per unique
    message so neither lead nor subagent tokens are double-counted. Returns None when no assistant usage events exist.
    """
    lead_files = sorted(p for p in trial_dir.glob("agent/sessions/projects/*/*.jsonl") if p.is_file())
    sub_files = _claude_subagent_jsonl_files(trial_dir) if subagents is None else subagents
    all_files = lead_files + [p for p in sub_files if p not in lead_files]
    if not all_files:
        return None

    dedup: dict[tuple[str, str], tuple[int, int, int]] = {}
    for path in all_files:
        try:
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for idx, line in enumerate(lines):
            if not line.startswith("{"):
                continue
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if not isinstance(ev, dict):
                continue
            msg = ev.get("message")
            if not isinstance(msg, dict):
                continue
            usage = msg.get("usage")
            if not isinstance(usage, dict):
                continue
            uncached = usage.get("input_tokens")
            cache_read = usage.get("cache_read_input_tokens")
            cache_create = usage.get("cache_creation_input_tokens")
            out_tok = usage.get("output_tokens")
            if not any(isinstance(v, int) and not isinstance(v, bool) for v in (uncached, cache_read, cache_create, out_tok)):
                continue
            u_in = uncached if isinstance(uncached, int) and not isinstance(uncached, bool) else 0
            u_cr = cache_read if isinstance(cache_read, int) and not isinstance(cache_read, bool) else 0
            u_cw = cache_create if isinstance(cache_create, int) and not isinstance(cache_create, bool) else 0
            u_out = out_tok if isinstance(out_tok, int) and not isinstance(out_tok, bool) else 0
            msg_key = str(msg.get("id") or ev.get("requestId") or f"line-{idx}")
            dedup[(str(path), msg_key)] = (u_in + u_cr + u_cw, u_cr, u_out)

    if not dedup:
        return None
    return {
        "input_tokens": sum(v[0] for v in dedup.values()),
        "cache_tokens": sum(v[1] for v in dedup.values()),
        "output_tokens": sum(v[2] for v in dedup.values()),
    }


def _trajectory(path: Path) -> dict:
    return json.loads(path.read_text())


def session_ids(trial_dir: Path, *, subagents: list[Path] | None = None, read_trajectory=_trajectory) -> list[str]:
    # Claude Code keeps <session id>.jsonl per project plus optional subagents/*.jsonl transcripts;
    # Codex keeps rollout-<time>-<session id>.jsonl; all IDs are the usage rows' client_session_id.
    claude_set = {f.stem for f in trial_dir.glob("agent/sessions/projects/*/*.jsonl")}
    for sub in _claude_subagent_jsonl_files(trial_dir) if subagents is None else subagents:
        try:
            for line in sub.read_text(encoding="utf-8", errors="replace").splitlines():
                if not line.startswith("{") or "sessionId" not in line:
                    continue
                ev = json.loads(line)
                sid = ev.get("sessionId") if isinstance(ev, dict) else None
                if isinstance(sid, str) and sid.strip():
                    claude_set.add(sid.strip())
        except (OSError, ValueError):
            continue
    claude = sorted(claude_set)
    codex = [f.stem[-36:] for f in trial_dir.glob("agent/sessions/*/*/*/rollout-*.jsonl")]
    # terminus-2 and command (BYO) agents keep their session ID in trajectory.json and send it in the gateway header.
    trajectory_sessions = []
    if not claude and not codex and (path := trial_dir / "agent" / "trajectory.json").is_file():
        trajectory = read_trajectory(path)
        if (trajectory.get("agent") or {}).get("name") in ("terminus-2", "command") and trajectory.get("session_id"):
            trajectory_sessions = [trajectory["session_id"]]
    return sorted(set(claude + codex + trajectory_sessions))


def run_skills(run_dir: Path) -> list[str]:
    """<name>@<digest> of every skill Harbor installed in the run (its lock.json); the Job gives all trials of a run the same skills."""
    found = set()
    for lock in run_dir.glob("*/lock.json"):
        for trial in json.loads(lock.read_text()).get("trials") or []:
            found |= {f"{s['name']}@{s['digest']}" for s in trial.get("skills") or []}
    return sorted(found)


def mcp_servers(agent, environment=None) -> list[str]:
    """<name>=<url> of the MCP servers the Job gave the agent: Harbor's own list; the provider's mcp_servers kwarg, which Claude Code
    trials get as a managed MCP config (cap_harbor/databricks_sandbox.py); and for Codex the servers in its config kwarg (harbor_job.py
    puts them there, with an approval mode Harbor doesn't set)."""
    found = {f"{m.name}={m.url or m.command}" for m in agent.mcp_servers}
    for s in (getattr(environment, "kwargs", None) or {}).get("mcp_servers") or []:
        if isinstance(s, dict) and s.get("name"):
            found.add(f"{s['name']}={s.get('url')}")
    config = agent.kwargs.get("config")
    if isinstance(config, str):
        try:
            config = json.loads(config)
        except ValueError:
            config = None
    if isinstance(config, dict):
        found |= {f"{name}={entry.get('url') or entry.get('command')}" for name, entry in (config.get("mcp_servers") or {}).items()
                  if isinstance(entry, dict)}
    return sorted(found)


def _text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(p.get("text") or "" for p in content if isinstance(p, dict))
    return ""


# Bounded cap for harbor_trials.labels["tools_used"] (MAP column on an append-only Delta table).
TOOLS_USED_MAX_NAMES = 50
TOOLS_USED_MAX_BYTES = 2048


def format_tools_used(names, max_names: int = TOOLS_USED_MAX_NAMES, max_bytes: int = TOOLS_USED_MAX_BYTES) -> str | None:
    """Sorted distinct tool names, capped by max_names or max_bytes (UTF-8), whichever comes first, with a '+N more' marker."""
    if max_bytes <= 0:
        return None
    cleaned = sorted({
        s for n in (names or []) if isinstance(n, str)
        and (s := n.encode("utf-8", "replace").decode("utf-8").replace(",", "_").strip())
    })
    if not cleaned:
        return None
    total = len(cleaned)
    full = ",".join(cleaned)
    if total <= max_names and len(full.encode("utf-8")) <= max_bytes:
        return full
    for keep in range(min(total - 1, max_names), -1, -1):
        marker = f"+{total - keep} more"
        candidate = ",".join([*cleaned[:keep], marker]) if keep else marker
        if len(candidate.encode("utf-8")) <= max_bytes:
            return candidate
    return f"+{total} more".encode("utf-8")[:max_bytes].decode("utf-8", "ignore") or None


def trajectory_tools(trial_dir: Path, *, read_trajectory=_trajectory) -> list[str]:
    """Distinct tool function_name values called in the trial's ATIF trajectory, or [] when missing/unreadable."""
    path = trial_dir / "agent" / "trajectory.json"
    if not path.is_file():
        return []
    try:
        steps = read_trajectory(path).get("steps") or []
        if not isinstance(steps, list):
            return []
        return sorted({
            name for s in steps if isinstance(s, dict)
            for c in (s.get("tool_calls") or []) if isinstance(c, dict)
            if isinstance(c.get("function_name"), str) and (name := c["function_name"].strip())
        })
    except Exception:  # noqa: BLE001 - malformed trajectory must not stop recording
        return []


def trajectory_signals(trial_dir: Path, *, read_trajectory=_trajectory) -> dict:
    """What the agent did, from its ATIF trajectory (<trial>/agent/trajectory.json): the first request's context, steps, tool calls, unknown
    tools and failed shell commands. All None without a trajectory (oracle, nop) or if it can't be read: the trial is still recorded.

    Claude Code's ATIF counts prompt tokens as input + cache reads + cache writes, Codex's as input with cached ones; both equal the gateway
    row's input_tokens (checked on job-924534207185368 and job-530269143149289). Claude Code's sub-agent steps (extra.is_sidechain) count in
    steps and calls, not in the initial context; Harbor's Codex trajectory holds one rollout. Failed commands: Claude Code's error results
    (it doesn't flag a search that found nothing) and Codex's non-zero exits, without permission refusals, test runs, or a search's exit 1.
    """
    empty = dict.fromkeys(("initial_context_tokens", "agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures"))
    path = trial_dir / "agent" / "trajectory.json"
    if not path.is_file():
        return empty
    try:
        return _signals(read_trajectory(path).get("steps") or [])
    except Exception as e:  # noqa: BLE001 - a trajectory that doesn't parse as expected must not stop the run's trials being recorded
        print(trial_dir.name, f"trajectory not read ({type(e).__name__})")
        return empty


def _signals(steps: list[dict]) -> dict:
    calls = {c.get("tool_call_id"): c for s in steps for c in s.get("tool_calls") or []}
    initial = next((s["metrics"]["prompt_tokens"] for s in steps if s.get("source") == "agent" and not (s.get("extra") or {}).get("is_sidechain")
                    and (s.get("metrics") or {}).get("prompt_tokens") is not None), None)
    sessions, hallucinations, commands, failures = {}, 0, 0, 0
    for s in steps:
        for r in (s.get("observation") or {}).get("results") or []:
            call = calls.get(r.get("source_call_id")) or {}
            name, args, text = call.get("function_name"), call.get("arguments") or {}, _text(r.get("content"))
            if UNKNOWN_TOOL.match(text):
                hallucinations += 1
                continue
            if name == "Bash":
                command = str(args.get("command") or "")
                failed = (r.get("extra") or {}).get("tool_result_is_error") is True and not DENIED.search(text)
            elif name in ("exec_command", "write_stdin"):
                header = text.split("\nOutput:", 1)[0]
                command = str(args.get("cmd") or "") if name == "exec_command" else sessions.get(str(args.get("session_id")), "")
                if m := CODEX_SESSION.search(header):
                    sessions[m.group(1)] = command
                if not (m := CODEX_EXIT.search(header)):
                    continue
                code = int(m.group(1))
                failed = code != 0 and not (code == 1 and SEARCH.search(command))
            else:
                continue
            commands += 1
            # The exit code is the last command's: `pip install pytest && pytest` failing is a test run that found failures.
            last = next((s for s in reversed(re.split(r"&&|\|\||;|\n", command)) if s.strip()), "")
            failures += failed and not (TEST_RUN.search(last) and not INSTALL.search(last))
    return {
        "initial_context_tokens": initial,
        "agent_steps": sum(s.get("source") == "agent" for s in steps),
        "tool_calls": sum(len(s.get("tool_calls") or []) for s in steps),
        "tool_hallucinations": hallucinations,
        "command_calls": commands,
        "command_failures": failures,
    }


def _seconds(phase: TimingInfo | None) -> float | None:
    if not phase or not phase.started_at or not phase.finished_at:
        return None
    return (phase.finished_at - phase.started_at).total_seconds()


def codex_model(trial_dir: Path) -> str | None:
    """The model recorded in a Codex rollout's first turn_context event, or None if absent."""
    for rollout in sorted(trial_dir.glob("agent/sessions/*/*/*/rollout-*.jsonl")):
        if not rollout.is_file():
            continue
        for line in rollout.read_text(errors="replace").splitlines():
            if not line.startswith("{") or '"turn_context"' not in line:
                continue
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if ev.get("type") == "turn_context" and isinstance(payload := ev.get("payload"), dict):
                if model := payload.get("model"):
                    return str(model)
    return None


def init_model(trial_dir: Path) -> str | None:
    """The model in a Claude Code trial's stream-json init line (agent/claude-code.txt) or a Codex rollout's turn_context,
    None without one (another harness, or refused before its first turn). A guard, not proof (the gateway's rows by service are).
    """
    log = trial_dir / "agent" / "claude-code.txt"
    if log.is_file():
        for line in log.read_text(errors="replace").splitlines():
            if line.startswith("{") and '"subtype":"init"' in line.replace(" ", ""):
                try:
                    return json.loads(line).get("model")
                except ValueError:
                    return None
        return None
    return codex_model(trial_dir)


def model_mismatches(run_dir: Path) -> list[str]:
    """Trials whose Claude Code ran another model than the one their row would record (Harbor's model_info, the Job's model): since #148
    a managed setting had silently replaced it, which put two mislabeled rows into the append-only table. Each attempt counts apart."""
    from harbor.models.trial.result import TrialResult

    wrong = []
    for p in sorted(run_dir.glob("*/*/result.json")):
        r = TrialResult.model_validate_json(p.read_text())
        asked = r.agent_info.model_info.name if r.agent_info.model_info else None
        # Exact: a suffix such as [1m] marks Claude Code's own default (its fallback when a model isn't allowed), not the pin taking.
        if (ran := init_model(p.parent)) and asked and ran != asked:
            wrong.append(f"{p.parent.relative_to(run_dir)}: asked {asked}, ran {ran}")
    return wrong


ROUND_DIR_RE = re.compile(r"^(?:excluded-)?round-(\d+)$")


def round_id_from_dir(job_dir_name: str) -> int | None:
    """Parse 1-indexed interleaved round_id from `<run>/round-01/` or `<run>/excluded-round-01/`; None for legacy/single-arm dirs."""
    if not isinstance(job_dir_name, str):
        return None
    m = ROUND_DIR_RE.fullmatch(job_dir_name)
    if not m:
        return None
    val = int(m.group(1))
    return val if val >= 1 else None


VALID_METRIC_PROVENANCES: frozenset[str] = frozenset({"in-container", "parent-process", "oracle-recomputed"})


def metric_provenance(trial_dir: Path) -> dict[str, str] | None:
    """Per-metric provenance from <trial>/verifier/metric-provenance.json (run_metric_collectors.py / run_tests.py).
    Refuses symlinks and returns None (SQL NULL) when the file is missing, unreadable, malformed, or empty."""
    path = trial_dir / "verifier" / "metric-provenance.json"
    if path.is_symlink() or not path.is_file():
        return None
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(doc, dict):
        return None
    cleaned: dict[str, str] = {}
    for k, v in doc.items():
        if isinstance(k, str) and k.strip() and isinstance(v, str) and v.strip() in VALID_METRIC_PROVENANCES:
            cleaned[k.strip()] = v.strip()
    return cleaned or None


def check_outcomes(trial_dir: Path) -> dict[str, str] | None:
    """Per-check verifier outcomes from <trial>/verifier/test-results.json (run_tests.py:139-140).
    Returns None (SQL NULL, never 0) when the file is missing, unreadable, malformed, or has no outcomes."""
    path = trial_dir / "verifier" / "test-results.json"
    if not path.is_file():
        return None
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    raw = doc.get("outcomes") if isinstance(doc, dict) else None
    if not isinstance(raw, dict):
        return None
    cleaned = {k: v for k, v in raw.items() if isinstance(k, str) and isinstance(v, str)}
    return cleaned or None


def resolve_canaries(code_dir: str | Path | None, suite: str | None, task_names,
                     extra: set[str] | frozenset[str] | None = None) -> set[str]:
    """Resolve canary task names from `extra` plus the suite's `.profile.yaml` under `code_dir`.

    Shared by both writers (`harbor_job.py` and `results.py:main()` backfill) via `gate.suite_profile` so
    canary rotation or static profile canaries always produce the exact same `suite_digest`."""
    names = set(extra or ())
    if code_dir and suite:
        import sys
        code_str = str(code_dir)
        if code_str not in sys.path:
            sys.path.insert(0, code_str)
        from gate import canaries_of, suite_profile
        _, profile = suite_profile(code_str, suite)
        if profile:
            names |= canaries_of(profile, task_names)
    return names


def trial_rows(run_dir: Path, run_id: str, suite: str | None, kit_commit: str | None, policy_digest: str | None,
               variant: str | None = None, labels: dict[str, str] | None = None,
               canaries: set[str] | frozenset[str] | None = None,
               code_dir: str | Path | None = None) -> list[dict]:
    """One row per trial. labels go into the labels column beside Harbor's version and commit: an arm run's arm and comparison
    (cap_harbor/arms.py). Canary task checksums (when `canaries` or `code_dir`'s suite profile names them, and non-canary tasks exist)
    are excluded from `suite_digest` so per-run canary secret rotation never invalidates rolling or named baselines."""
    # Imported here, so append() works in environments without Harbor (the quality task).
    from harbor.models.trial.result import TrialResult
    from cap_harbor.benchmark_metrics import complete_studio_control, incomplete_required_grading

    # <run>/<job>/<trial>/result.json; harbor_job.py keeps trials that a resume replaced under <run>/excluded/<trial>/, which this glob also finds.
    # Harbor's own model, so a field that changes in a Harbor upgrade fails here instead of landing as NULL.
    def read_result(p: Path) -> tuple[Path, TrialResult]:
        return p.parent, TrialResult.model_validate_json(p.read_text())

    found = read_trial_files(sorted(run_dir.glob("*/*/result.json")), read_result)
    resolved_canaries = resolve_canaries(code_dir, suite, [r.task_name for _, r in found], extra=canaries)
    non_canary = [r.task_checksum for _, r in found if r.task_name not in resolved_canaries]
    checksums = sorted(set(non_canary if non_canary else [r.task_checksum for _, r in found]))
    # Equal digests mean the same non-canary tasks at the same content, whatever the suite file is called.
    suite_digest = hashlib.sha256("\n".join(checksums).encode()).hexdigest() if checksums else None
    recorded_at = datetime.now(timezone.utc)
    skills = run_skills(run_dir)
    from cap_harbor.fallback_guard import read_early_stop_marker

    early_stop = read_early_stop_marker(run_dir)
    early_stop_labels = (
        {
            "early_stop_reason": early_stop["reason"],
            **({"early_stop_message": str(early_stop["message"])} if early_stop.get("message") else {}),
        }
        if early_stop
        else {}
    )
    base_labels = {**harbor_build(run_dir), **early_stop_labels, **(labels or {})}
    def build_row(item: tuple[Path, TrialResult]) -> dict:
        trial_dir, r = item
        # All metadata for this row comes from the same saved trial. Release the parsed
        # trajectory with the row builder, never retain session data across trials.
        read_trajectory = lru_cache(maxsize=1)(_trajectory)
        subs = _claude_subagent_jsonl_files(trial_dir)
        usage = r.agent_result
        in_tok = usage.n_input_tokens if usage else None
        cache_tok = usage.n_cache_tokens if usage else None
        out_tok = usage.n_output_tokens if usage else None
        if subs or (in_tok is None and out_tok is None and cache_tok is None):
            if summed := claude_transcript_tokens(trial_dir, subagents=subs):
                in_tok = summed["input_tokens"] if in_tok is None else max(in_tok, summed["input_tokens"])
                cache_tok = summed["cache_tokens"] if cache_tok is None else max(cache_tok, summed["cache_tokens"])
                out_tok = summed["output_tokens"] if out_tok is None else max(out_tok, summed["output_tokens"])
        # The trial's exception, or a step's (Harbor's order); its policy is the one Harbor applied, a suite's override included.
        exc = next(iter(r.recorded_exceptions()), None)
        rewards = {k: float(v) for k, v in ((r.verifier_result.rewards if r.verifier_result else None) or {}).items()}
        # An incomplete verifier can leave diagnostic zeros. A missing
        # assertion count means required checks did not finish. Preserve
        # integrity failures and completed gates, including an actual
        # agent failure and a report-only measurement that could not run.
        required_error = incomplete_required_grading(rewards)
        # Controls must additionally demonstrate the declared evidence
        # before they can be used for installation or quarantine lifts.
        control_error = r.agent_info.name in ("oracle", "nop") and not complete_studio_control(
            rewards, reference=r.agent_info.name == "oracle",
        )
        tool_names = trajectory_tools(trial_dir, read_trajectory=read_trajectory)
        if base_labels.get("mcp_tools") and r.agent_info.name == "codex" and tool_names:
            # The ATIF conversion can omit the MCP namespace. Only restore it
            # when this trial's matching native record identifies the service.
            from cap_harbor.ontology_lookup import codex_call_names
            named = codex_call_names(trial_dir, read_trajectory(trial_dir / "agent" / "trajectory.json"))
            tool_names = [*tool_names, *named] if named is not None else []
        tools_used = format_tools_used(tool_names)
        trial_labels = {**base_labels, **({"tools_used": tools_used} if tools_used else {})} or None
        return {
            "run_id": run_id,
            "kit_commit": kit_commit,
            "suite": suite,
            "suite_digest": suite_digest,
            "harness": r.agent_info.name,
            "harness_version": r.agent_info.version,
            "model": r.agent_info.model_info.name if r.agent_info.model_info else None,
            "reasoning_effort": r.config.agent.kwargs.get("reasoning_effort"),
            "policy_digest": policy_digest,
            "trial_id": str(r.id),
            "trial_name": r.trial_name,
            "task_name": r.task_name,
            "task_checksum": r.task_checksum,
            "session_ids": session_ids(trial_dir, subagents=subs, read_trajectory=read_trajectory),
            "reward": rewards.get("reward"),
            "rewards": rewards,
            "exception_type": exc.exception_type if exc else None,
            "exception_message": exc.exception_message[:2000] if exc else None,
            "failure_cause": failure_category(exc.exception_type, exc.exception_message) if exc else (
                "verifier" if control_error or required_error else None
            ),
            "retryable": exc.policy.should_retry if exc else None,
            "reward_valid": r.reward_valid and not (control_error or required_error),
            "input_tokens": in_tok,
            "cache_tokens": cache_tok,
            "output_tokens": out_tok,
            "started_at": r.started_at,
            "finished_at": r.finished_at,
            "environment_setup_sec": _seconds(r.environment_setup),
            "agent_setup_sec": _seconds(r.agent_setup),
            "agent_sec": _seconds(r.agent_execution),
            "verifier_sec": _seconds(r.verifier),
            "recorded_at": recorded_at,
            "variant": variant,
            "skills": skills,
            "mcp_servers": mcp_servers(r.config.agent, r.config.environment),
            "labels": trial_labels,
            "check_outcomes": check_outcomes(trial_dir),
            "round_id": round_id_from_dir(trial_dir.parent.name),
            "metric_provenance": metric_provenance(trial_dir),
            **trajectory_signals(trial_dir, read_trajectory=read_trajectory),
        }

    return read_trial_files(found, build_row)


def append(spark, table: str, rows: list[dict], same: tuple[str, ...] = (), fresh: bool = False) -> int:
    """Append the rows whose trial isn't in the table yet (with the same values in the `same` columns, e.g. the integrity scan's
    rules_version, which every row shares); returns how many were written.

    fresh: the caller is the run's first and only writer (the harbor task), so a row already in the table for one of its runs came from
    somewhere else, such as a trial that could write the table. Skipping it would let that row stand for the trial; raise instead.
    The backfill (main) keeps skipping, because it re-records runs that are already in the table."""
    if not rows:
        return 0
    existing = set()
    match = "".join(f" AND {col} = :{col}" for col in same)
    for run_id in sorted({r["run_id"] for r in rows}):
        args = {"run": run_id, **{col: rows[0][col] for col in same}}
        existing |= {x.trial_id for x in spark.sql(f"SELECT trial_id FROM {table} WHERE run_id = :run{match}", args=args).collect()}
    if fresh and existing:
        raise RuntimeError(f"{table} already has {len(existing)} rows for this run before its first write; not appending, since rows"
                           " written by something other than this task would stand for its trials. If they are genuine (an earlier"
                           " attempt of this run wrote them), record the run with the cap-record-trials Job instead, which skips"
                           " recorded trials; otherwise find out what wrote them before trusting the run.")
    new = [r for r in rows if r["trial_id"] not in existing]
    if not new:
        return 0
    schema = spark.table(table).schema
    if missing := set(new[0]) - set(schema.fieldNames()):
        raise RuntimeError(f"{table} has no column for {sorted(missing)}; add it in infra/terraform/workspace/eval_results.tf first")
    spark.createDataFrame([tuple(r.get(name) for name in schema.fieldNames()) for r in new], schema).write.mode("append").saveAsTable(table)
    return len(new)


def arm_runs(volume: Path) -> dict[str, tuple[str, str]]:
    """The arms the volume's manifests list (cap_harbor/arms.py write_manifest, <volume>/job-<id>.arms.json): run id -> (comparison, arm).
    Read here, not through cap_harbor.arms: cap-record-trials runs this file as a script, without the package on its path."""
    found = {}
    for path in sorted(Path(volume).glob("*.arms.json")):
        body = json.loads(path.read_text())
        for arm in body.get("arms") or []:
            found[arm["run_id"]] = (body["comparison"], arm["name"])
    return found


_STUDY_BINDINGS = ("study_id", "study_revision", "study_run_kind", "study_lock_digest", "study_suite_digest", "value_card_digest")


def _ordinary_run_params(w, run_id: str) -> dict | None:
    """Only the original, complete Jobs record can establish a non-study run."""
    if not re.fullmatch(r"job-[1-9][0-9]{0,18}", run_id):
        return None
    try:
        run = w.jobs.get_run(int(run_id[4:]))
        entries = run.job_parameters or []
        params = {p.name: p.value if p.value is not None else p.default for p in entries}
        if (type(run.run_id) is not int or f"job-{run.run_id}" != run_id or run.has_more or run.next_page_token
                or len(params) != len(entries) or any(not isinstance(name, str) or not name for name in params)
                or any(params.get(key) != "" for key in _STUDY_BINDINGS)):
            return None
        return params
    except Exception:
        # A copied volume is not authority to reclassify an unavailable study as ordinary work.
        return None


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--run-ids", default="", help="Space-separated job-<id> run directories; empty records every run in the volume")
    p.add_argument("--volume", required=True)
    p.add_argument("--table", help="cap_evals.harbor_trials (required unless --print-only)")
    p.add_argument("--code-dir", default="",
                   help="Directory holding suite profiles (evals/harbor) so backfill excludes suite canaries from suite_digest")
    p.add_argument("--print-only", action="store_true",
                   help="Read trial rows from the volume and print their labels (including tools_used) without writing to any table")
    a = p.parse_args()
    if not a.print_only and not a.table:
        p.error("--table is required unless --print-only")

    w = None
    spark = None
    if not a.print_only:
        from databricks.sdk import WorkspaceClient
        from pyspark.sql import SparkSession
        w = WorkspaceClient()
        spark = SparkSession.builder.getOrCreate()
    run_ids = a.run_ids.split() or sorted(d.name for d in Path(a.volume).iterdir() if d.is_dir() and d.name.startswith("job-"))
    arms = arm_runs(Path(a.volume))
    for run_id in run_ids:
        comparison, arm = arms.get(run_id, (None, None))
        if comparison and run_id != comparison and not a.print_only:
            # Its variant and labels are in the manifest, not the Job run's parameters: recorded here it would join the as-shipped slot.
            print(run_id, f"skipped: candidate arm {arm} of {comparison}; only its harbor task records it")
            continue
        params = _ordinary_run_params(w, run_id) if w is not None else {}
        if params is None:
            print(run_id, "skipped: missing verified non-study Job parameters. Preserve the original run and its evidence.")
            continue
        # The rows come from the installed Harbor's models and error policy, so a run another Harbor version made would be graded by
        # rules it didn't run under (v0.26.0 grades a non-zero agent exit that the pin excluded).
        ran = harbor_build(Path(a.volume) / run_id).get("harbor_version")
        if ran != (installed := version("harbor")):
            print(run_id, f"skipped: recorded by Harbor {ran or 'unknown'}, this is {installed}")
            continue
        if wrong := model_mismatches(Path(a.volume) / run_id):
            # The harbor task refused to record it; don't record it here either, and go on with the other runs.
            print(run_id, f"skipped: model mismatch in {len(wrong)} trials")
            continue
        # A control run recorded as shipped would become a later product run's baseline.
        rows = trial_rows(Path(a.volume) / run_id, run_id, suite=params.get("suite"), kit_commit=None, policy_digest=None,
                          variant=params.get("variant") or None,
                          labels={"arm": arm, "comparison": comparison} if comparison else None,
                          code_dir=a.code_dir or None)
        if a.print_only:
            for r in rows:
                tools = (r.get("labels") or {}).get("tools_used")
                print(json.dumps({
                    "run_id": run_id, "trial_name": r["trial_name"], "harness": r["harness"],
                    "has_tools_used": "tools_used" in (r.get("labels") or {}), "tools_used": tools,
                }))
            print(run_id, f"print-only: {len(rows)} trials read; nothing written")
            continue
        print(run_id, f"recorded {append(spark, a.table, rows)} of {len(rows)} trials")


if __name__ == "__main__":
    main()
