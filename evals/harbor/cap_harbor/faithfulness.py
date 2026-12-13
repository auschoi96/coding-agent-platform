"""WP2.1 faithfulness check: how often the grader disagrees with a person, per setup. Report only.

After a measurement (the current run and its arms, or one run alone), sample graded attempts in cells (each setup x grader pass or fail:
20 per cell, a deterministic seed). Each sampled attempt becomes a record of the MLflow evaluation dataset
<catalog>.cap_evals.faithfulness_review and an item in the eval experiment's review queue faithfulness-review, which asks one question:
does the change do what the task asked, to the company's standard? The record holds the task's instruction and the change, scrubbed of
run, trial, comparison, model and arm ids and of tokens. It holds no grader verdict and no setup. Its sample_key is a hash of the trial
id, so the analysis joins each answer back to harbor_trials, which gives the setup and the grader's verdict.

Per setup: the false-pass rate (grader pass, person no, over the grader-pass answers) and the false-fail rate (grader fail, person yes,
over the grader-fail answers), each with an exact Clopper-Pearson 95% interval. Only human answers count. Unsure, unanswered and
automated answers are counted apart and never enter a rate. gate.py (--faithfulness-dataset) puts the summary on the run's gate row as
card.faithfulness (label_of) and never changes a verdict or a rung. Live traces are never read (#147).

Run as a script (the cap_faithfulness_sample Job): --run-id names the measured run; --dry-run plans the sample and writes nothing.
"""

import argparse
import difflib
import hashlib
import hmac
import json
import math
import os
import random
import re
import sys
import tempfile
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

QUEUE = "faithfulness-review"
QUESTION = "faithfulness_verdict"
OPTIONS = ["yes", "no", "unsure"]
# Release Y 4-level acceptance scale (Austin 2026-12-05 "Labels yes", owner 08:26Z 4c spec values):
# raw level is stored; pre-registered yes_cutoff is applied only at analysis.
SCALE_4LEVEL = "accept_4level"
GRADES_4LEVEL = ("as_is", "small_fixes", "rework", "wrong")
OPTIONS_4LEVEL = (*GRADES_4LEVEL, "unsure")
ALL_VALID_VALUES = frozenset((*OPTIONS, *OPTIONS_4LEVEL))
YES_CUTOFFS: dict[str, frozenset[str]] = {
    "accept": frozenset({"as_is", "small_fixes"}),
    "strict": frozenset({"as_is"}),
}
DEFAULT_CUTOFF = "accept"
DEFAULT_REASON_TAGS = (
    "wrong_behavior",
    "incomplete",
    "broke_other",
    "ignores_standards",
    "security_data",
    "other",
)
REASON_TAGS_APPLY_TO = frozenset({"small_fixes", "rework", "wrong"})
DEFAULT_QUESTION_PROMPT = "Would you accept this change?"
INSTRUCTION = (
    "Does the change do what the task asked, to the company's standard? yes: it does what was asked and is good enough to merge. "
    "no: it doesn't do what was asked, or it is wrong or unsafe. unsure: you can't tell from the task and the change."
)
QUESTIONS = ((QUESTION, OPTIONS, INSTRUCTION),)
GRADERS = ("pass", "fail")
PER_CELL = 20
ALPHA = 0.05
MIN_TERM_CHARS = 4
MAX_INSTRUCTION_CHARS = 20_000
MAX_DIFF_CHARS = 60_000
DEFAULT_HMAC_SECRET = "cap_faithfulness_hmac"
HMAC_KEY_PREFIX = "h1_"
UNAVAILABLE_HMAC_LABEL = "faithfulness=unavailable:hmac_secret_missing"
# Exact column schema of `<catalog>.cap_evals.faithfulness_item_meta` (infra/terraform/workspace/eval_results.tf).
ITEM_META_COLUMNS = frozenset({"sample_key", "cell", "scrub_terms_json", "created_at"})
# S1-1 Option 2 sidecar volume layout (`/Volumes/<catalog>/cap_evals/faithfulness_meta/v1/items/<sample_key>.json`).
META_VOLUME_SUBDIR = "v1/items"
META_SIDECAR_SCHEMA_VERSION = 1
META_SIDECAR_KEYS = frozenset({"schema_version", "sample_key", "cell", "scrub_terms", "created_at"})
SAMPLE_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
MAX_META_SIDECAR_BYTES = 256 * 1024
# Bare arm/variant names that collide with ordinary code/prose (`current = items[0]`, `default`, etc.) and must never be scrubbed bare.
_COMMON_BARE_LABELS = frozenset({"current", "default", "baseline", "candidate", "control", "treatment", "test", "prod", "dev"})


def validate_cutoff(cutoff: str | None) -> str:
    """Validate pre-registered binary cutoff (`accept` or `strict`)."""
    norm = str(cutoff or DEFAULT_CUTOFF).strip().lower()
    if norm not in YES_CUTOFFS:
        raise ValueError(f"invalid yes_cutoff {cutoff!r}: expected one of {sorted(YES_CUTOFFS)}")
    return norm


def map_to_binary(value: str | None, *, cutoff: str = DEFAULT_CUTOFF) -> str | None:
    """Map a legacy binary (`yes`/`no`/`unsure`) or 4-level (`as_is`/`small_fixes`/`rework`/`wrong`/`unsure`) grade to canonical
    `yes`/`no`/`unsure`, or `"unmapped"` when a legacy `"yes"` is evaluated under `"strict"`.

    Legacy `"yes"` means "good enough to merge" (`as_is` or `small_fixes`), so it maps to `"yes"` under `"accept"`, and is
    `"unmapped"` (excluded from denominators, counted separately) under `"strict"`. Legacy `"no"` is `"no"` under both cutoffs.
    Returns None when unanswered or unrecognized.
    """
    if value is None:
        return None
    norm = str(value).strip().lower()
    c = validate_cutoff(cutoff)
    if norm == "unsure":
        return "unsure"
    if norm == "no":
        return "no"
    if norm == "yes":
        return "yes" if c == "accept" else "unmapped"
    if norm in GRADES_4LEVEL:
        return "yes" if norm in YES_CUTOFFS[c] else "no"
    return None


def default_answers_table(dataset: str | None) -> str | None:
    """Derive the companion `<catalog>.<schema>.faithfulness_answers` table when `dataset` ends with `.faithfulness_review`."""
    if not dataset:
        return None
    if dataset.endswith(".faithfulness_review"):
        return f"{dataset.rsplit('.', 1)[0]}.faithfulness_answers"
    return None


def default_meta_table(dataset: str | None) -> str | None:
    """Derive the companion `<catalog>.<schema>.faithfulness_item_meta` table when `dataset` ends with `.faithfulness_review`."""
    if not dataset:
        return None
    if dataset.endswith(".faithfulness_review"):
        return f"{dataset.rsplit('.', 1)[0]}.faithfulness_item_meta"
    return None


def default_meta_volume(volume: Path | str | None) -> Path | None:
    """Derive sibling `/Volumes/<catalog>/cap_evals/faithfulness_meta` when `volume` ends with `harbor_runs`."""
    if not volume:
        return None
    p = Path(volume)
    if p.name == "harbor_runs":
        return p.parent / "faithfulness_meta"
    return None


def read_hmac_secret(secret_name: str) -> bytes:
    """Read the per-environment HMAC secret (`<catalog>.cap_secrets.cap_faithfulness_hmac`) via UC Secrets as cap-eval.

    Never prints or logs the secret value. Fails closed if empty or unreadable."""
    from databricks.sdk import WorkspaceClient

    name = str(secret_name or "").strip()
    if not name:
        raise RuntimeError("refused: --hmac-secret is required so sample_key cannot be reversed from harbor_trials")
    raw = WorkspaceClient().secrets_uc.get_secret(name, include_value=True).effective_value
    if not raw or not str(raw).strip():
        raise RuntimeError(f"{name} returned no value: cap-eval needs READ_SECRET on it")
    return str(raw).strip().encode("utf-8")


def is_hmac_sample_key(key: str | None) -> bool:
    """True when `key` carries the Release Y HMAC key format (`h1_` + 29 lowercase hex chars)."""
    s = str(key or "").strip()
    return bool(re.fullmatch(r"h1_[0-9a-f]{29}", s))


def has_hmac_faithfulness_records(
    spark,
    F,
    dataset: str | None,
    *,
    answers_table: str | None = None,
) -> bool:
    """True when `dataset` (`faithfulness_review`) or `answers_table` (`faithfulness_answers`) holds at least one
    HMAC-keyed (`h1_...`) record that cannot be joined without `cap_faithfulness_hmac`. Pushes down
    `where(startswith(sample_key, 'h1_')).limit(1)` so Spark never collects the full table."""
    if dataset and spark.catalog.tableExists(dataset):
        rows = (
            spark.table(dataset)
            .select(F.get_json_object("inputs", "$.sample_key").alias("sample_key"))
            .where(F.col("sample_key").startswith(HMAC_KEY_PREFIX))
            .limit(1)
            .collect()
        )
        if any(is_hmac_sample_key(getattr(r, "sample_key", None)) for r in rows):
            return True
    resolved_answers = answers_table if answers_table is not None else default_answers_table(dataset)
    if resolved_answers and spark.catalog.tableExists(resolved_answers):
        rows = (
            spark.table(resolved_answers)
            .select(F.col("sample_key").alias("sample_key"))
            .where(F.col("sample_key").startswith(HMAC_KEY_PREFIX))
            .limit(1)
            .collect()
        )
        if any(is_hmac_sample_key(getattr(r, "sample_key", None)) for r in rows):
            return True
    return False


def sample_key(trial_id: str, *, hmac_key: bytes | str | None = None) -> str:
    """The record's blind key for an attempt (32-char lowercase string).

    Release Y MUST: when `hmac_key` is provided (from `<catalog>.cap_secrets.cap_faithfulness_hmac`), computes
    `"h1_" + HMAC-SHA256(hmac_key, "faithfulness:" + trial_id)[:29]` so no reviewer with SELECT on `harbor_trials`
    can reverse a key to its `trial_id`, and HMAC keys are strictly distinguishable by format from legacy unsalted
    32-char hex keys. Legacy unsalted SHA-256 is kept strictly for reading pre-Release-Y records when `hmac_key` is None."""
    msg = f"faithfulness:{trial_id}".encode("utf-8")
    if hmac_key is not None:
        key_bytes = hmac_key.encode("utf-8") if isinstance(hmac_key, str) else bytes(hmac_key)
        if not key_bytes:
            raise ValueError("hmac_key must be non-empty when provided")
        return f"{HMAC_KEY_PREFIX}{hmac.new(key_bytes, msg, hashlib.sha256).hexdigest()[:29]}"
    return hashlib.sha256(msg).hexdigest()[:32]


def grader_of(reward) -> str:
    return "pass" if reward is not None and reward >= 1 else "fail"


def setup_of(run_id: str, comparison_id: str | None, arm: str | None) -> str:
    """A run's setup: its arm label, else current for the comparison's own run (the same name gate.py gives card.arm)."""
    if arm:
        return str(arm)
    if comparison_id is None or run_id == comparison_id:
        return "current"
    return run_id.removeprefix(f"{comparison_id}-")


def _solve(f, target: float, *, increasing: bool) -> float:
    lo, hi = 0.0, 1.0
    for _ in range(200):
        mid = (lo + hi) / 2
        if (f(mid) < target) == increasing:
            lo = mid
        else:
            hi = mid
    return (lo + hi) / 2


def _pmf(k: int, n: int, p: float) -> float:
    return math.exp(math.lgamma(n + 1) - math.lgamma(k + 1) - math.lgamma(n - k + 1)
                    + k * math.log(p) + (n - k) * math.log1p(-p))


def clopper_pearson(x: int, n: int, alpha: float = ALPHA) -> tuple[float, float] | None:
    """The exact two-sided (1 - alpha) interval for x successes in n trials, by bisection on the binomial tails. Standard library only:
    the eval venv has no scipy. None when n is 0."""
    if n <= 0:
        return None
    if not 0 <= x <= n:
        raise ValueError(f"x={x} is outside 0..{n}")
    half = alpha / 2
    lo = 0.0 if x == 0 else _solve(lambda p: sum(_pmf(k, n, p) for k in range(x, n + 1)), half, increasing=True)
    hi = 1.0 if x == n else _solve(lambda p: sum(_pmf(k, n, p) for k in range(0, x + 1)), half, increasing=False)
    return lo, hi


def sample_cells(attempts: list[dict], setups, per_cell: int, seed: str) -> tuple[list[dict], dict[str, dict]]:
    """Draw up to per_cell attempts from each setup x grader cell, reproducibly: the same attempts and seed give the same sample. A short
    cell gives all it has, and its shortfall is recorded. `attempts` are the eligible ones (setup, grader, sample_key)."""
    if per_cell < 1:
        raise ValueError(f"per_cell must be >= 1, got {per_cell}")
    groups: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for a in attempts:
        groups[(a["setup"], a["grader"])].append(a)
    sampled, cells = [], {}
    for setup in sorted(setups):
        for grader in GRADERS:
            pool = sorted(groups.get((setup, grader), []), key=lambda a: a["sample_key"])
            k = min(per_cell, len(pool))
            sampled += random.Random(f"{seed}|{setup}|{grader}").sample(pool, k)
            cells[f"{setup}/{grader}"] = {"setup": setup, "grader": grader, "population": len(pool), "requested": per_cell,
                                          "sampled": k, "shortfall": per_cell - k}
    return sorted(sampled, key=lambda a: a["sample_key"]), cells


def scrub(text: str, terms) -> str:
    """Replace each identifying term (harness, run, trial, comparison, model, service, variant, or arm id), then secret tokens.

    Uses identifier boundaries (`(?<![A-Za-z0-9_])...(?![A-Za-z0-9_])`) rather than blocking hyphens/dots so hyphen-joined
    and dot-joined occurrences such as `sample_harness_x-repo` or `foo.coding_opus` are scrubbed instead of leaking."""
    from cap_harbor.integrity import redact

    for term in sorted({t for t in terms if isinstance(t, str) and len(t) >= MIN_TERM_CHARS}, key=len, reverse=True):
        text = re.sub(rf"(?<![A-Za-z0-9_]){re.escape(term)}(?![A-Za-z0-9_])", "<redacted>", text)
    return redact(text)


def change_of(export: Path) -> list[tuple[str, str, str]]:
    """The attempt's change, from the quality export the from-pr and from-session verifiers save (verifier/quality/): one
    (status, path, unified diff) per changed file. A file that is binary, not UTF-8 or over quality.MAX_FILE_BYTES gets a placeholder,
    and at most that many bytes of it are read."""
    from cap_harbor import quality

    changes = []
    for line in (export / "changed.txt").read_text(encoding="utf-8").splitlines():
        if " " not in line:
            continue
        status, path = line.split(" ", 1)
        if not quality.inside_export(path):
            changes.append((status, path, f"Path outside the trial, not shown: {path}\n"))
            continue
        old, new = quality._lines(export / "base" / path), quality._lines(export / "agent" / path)
        if old is None or new is None:
            diff = f"Not shown (binary, not UTF-8, or larger than {quality.MAX_FILE_BYTES} bytes): {path}\n"
        else:
            diff = "\n".join(difflib.unified_diff(old, new, fromfile=f"a/{path}", tofile=f"b/{path}", lineterm="", n=3)) + "\n"
        changes.append((status, path, diff))
    return changes


def instruction_of(task_dir: Path | None) -> str | None:
    path = task_dir / "instruction.md" if task_dir is not None else None
    return path.read_text(encoding="utf-8", errors="replace") if path is not None and path.is_file() else None


def blind_record(*, key: str, instruction: str, changes: list[tuple[str, str, str]], terms, queued_at: str | None = None) -> dict:
    """The record a reviewer sees: the instruction and the change. It names no run, trial, comparison, model or arm, and no grader verdict."""
    diff = scrub("".join(d for _, _, d in changes), terms)
    inputs = {
        "sample_key": key,
        "instruction": scrub(instruction, terms)[:MAX_INSTRUCTION_CHARS],
        "changed_files": [{"status": s, "path": scrub(p, terms)} for s, p, _ in changes],
        "diff": diff[:MAX_DIFF_CHARS],
        "truncated": len(diff) > MAX_DIFF_CHARS,
    }
    if queued_at is not None:
        inputs["queued_at"] = queued_at
    return {"inputs": inputs}


def trial_exports(run_dir: Path, code_dir: Path | None) -> dict[str, tuple[Path, Path | None]]:
    """trial_id -> (its quality export folder, its task folder) for each counted trial of a run. A first attempt that was re-run
    (<run>/excluded/<trial>/) is left out."""
    out = {}
    for result in sorted(run_dir.glob("*/*/result.json")):
        if result.parent.parent.name == "excluded":
            continue
        r = json.loads(result.read_text(encoding="utf-8"))
        task = ((r.get("config") or {}).get("task") or {}).get("path")
        task_dir = None
        if task and code_dir is not None:
            task_dir = Path(task) if Path(task).is_absolute() else code_dir / task
        out[str(r["id"])] = (result.parent / "verifier" / "quality", task_dir)
    return out


def _trial_rows(spark, F, trials_table: str, *, run_ids=None, comparison: str | None = None) -> list[dict]:
    where = (F.col("labels").getItem("comparison") == comparison) if comparison else F.col("run_id").isin(list(run_ids or []))
    df = spark.table(trials_table)
    schema_cols = set(df.schema.fieldNames()) if hasattr(df, "schema") else set()
    cols = ["run_id", "trial_id", "trial_name", "task_name", "reward", "reward_valid", "model", "variant", "suite_digest",
            F.col("labels").getItem("arm").alias("arm"), F.col("labels").getItem("comparison").alias("comparison")]
    if not schema_cols or "harness" in schema_cols:
        cols.append("harness")
    return [r.asDict() for r in df.where(where).select(*cols).collect()]


def comparison_of(rows: list[dict]) -> str | None:
    """The comparison the rows belong to (labels.comparison is the current run's ID), when they name exactly one."""
    comparisons = {r["comparison"] for r in rows if r.get("comparison")}
    return next(iter(comparisons)) if len(comparisons) == 1 else None


def attempts_of(rows: list[dict], comparison_id: str | None, *, hmac_key: bytes | str | None = None) -> list[dict]:
    """The graded attempts of rows: setup, grader and sample_key. Ungraded trials (no reward, or reward not valid) are left out."""
    return [
        {"run_id": r["run_id"], "trial_id": str(r["trial_id"]), "setup": setup_of(r["run_id"], comparison_id, r.get("arm")),
         "grader": grader_of(r["reward"]), "sample_key": sample_key(str(r["trial_id"]), hmac_key=hmac_key)}
        for r in rows if r.get("reward_valid") and r.get("reward") is not None
    ]


def _ts_key(value) -> str:
    """Normalize a timestamp (datetime or ISO string) to a lexicographically sortable UTC string.

    Note (T-5): string inputs are returned verbatim as text and could mis-order mixed formats
    (`Z` vs `+00:00`, with vs without fractional seconds, Spark space form); no live mixing path
    exists today (post-Y consolidation item with `gate.parse_utc_timestamp`).
    """
    if value is None:
        return ""
    if isinstance(value, datetime):
        dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat()
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        sec = float(value) / 1000.0 if abs(float(value)) >= 1e12 else float(value)
        return datetime.fromtimestamp(sec, tz=timezone.utc).isoformat()
    return str(value).strip()


def merge_answer_events(events: list[dict]) -> dict[str, dict]:
    """Merge answer events across BOTH stores (`cap_evals.faithfulness_review` and `cap_evals.faithfulness_answers`).

    Rules (Release Y dual-store contract):
    1. Per `(sample_key, reviewer)`: latest answer wins across BOTH stores (tie-break: `faithfulness_answers` over `faithfulness_review`).
    2. Across reviewers for one `sample_key`:
       - A person (`is_human_answered_by`) ALWAYS beats any judge/automated answer regardless of timestamp.
       - Among human reviewers, a decisive level (`as_is`/`small_fixes`/`rework`/`wrong`/`yes`/`no`) beats `"unsure"` (2nd-reviewer offer),
         then latest timestamp wins.
       - Among automated answers (used only when no human answered), latest timestamp wins.
    """
    from cap_harbor.review import is_human_answered_by

    by_reviewer: dict[tuple[str, str], tuple[tuple[str, int], dict]] = {}
    for ev in events:
        sk = ev.get("sample_key")
        val = str(ev.get("value") or "").strip().lower()
        ab = str(ev.get("answered_by") or "").strip()
        if not sk or val not in ALL_VALID_VALUES or not ab:
            continue
        source_prio = 1 if ev.get("source") == "answers" else 0
        rank = (_ts_key(ev.get("answered_at")), source_prio)
        pair = (sk, ab.lower())
        prev = by_reviewer.get(pair)
        if prev is None or rank >= prev[0]:
            by_reviewer[pair] = (rank, {
                "sample_key": sk,
                "value": val,
                "answered_by": ab,
                "answered_at": _ts_key(ev.get("answered_at")),
                "source": ev.get("source") or "dataset",
            })

    by_key: dict[str, list[tuple[tuple[str, int], dict]]] = defaultdict(list)
    for (sk, _rev), item in by_reviewer.items():
        by_key[sk].append(item)

    winners: dict[str, dict] = {}
    for sk, items in by_key.items():
        humans = [(rank, ev) for rank, ev in items if is_human_answered_by(ev["answered_by"])]
        if humans:
            best = max(humans, key=lambda pair: (pair[1]["value"] != "unsure", pair[0]))[1]
        else:
            best = max(items, key=lambda pair: pair[0])[1]
        winners[sk] = best
    return winners


def read_answers_table(spark, F, answers_table: str | None, keys) -> list[dict]:
    """Read human answer events from `<catalog>.cap_evals.faithfulness_answers`, ignoring `skip` rows."""
    if not answers_table or not spark.catalog.tableExists(answers_table):
        return []
    wanted = set(keys)
    if not wanted:
        return []
    df = spark.table(answers_table)
    cols = set(df.schema.fieldNames()) if hasattr(df, "schema") else set()
    select_cols = [
        F.col("sample_key").alias("sample_key"),
        F.col("event_kind").alias("event_kind"),
        F.col("level").alias("level"),
        F.col("answered_by").alias("answered_by"),
        F.col("answered_at").alias("answered_at"),
    ]
    if not cols or "value" in cols:
        select_cols.append(F.col("value").alias("value"))
    rows = df.where(F.col("sample_key").isin(sorted(wanted))).select(*select_cols).collect()
    events: list[dict] = []
    for r in rows:
        if r.sample_key not in wanted:
            continue
        kind = str(getattr(r, "event_kind", "") or "answer").strip().lower()
        if kind != "answer":
            continue
        raw_val = getattr(r, "level", None) or getattr(r, "value", None)
        events.append({
            "sample_key": r.sample_key,
            "value": raw_val,
            "answered_by": r.answered_by,
            "answered_at": _ts_key(getattr(r, "answered_at", None)),
            "source": "answers",
        })
    return events


def read_records(spark, F, dataset: str | None, keys, *, answers_table: str | None = None) -> dict[str, dict]:
    """sample_key -> the winning record across BOTH `dataset` (`cap_evals.faithfulness_review`) and `answers_table`
    (`cap_evals.faithfulness_answers`), preserving unanswered sampled records and `sample_cutoff`."""
    wanted = set(keys)
    if not wanted:
        return {}
    meta: dict[str, dict] = {}
    events: list[dict] = []
    if dataset and spark.catalog.tableExists(dataset):
        df = spark.table(dataset)
        cols = set(df.schema.fieldNames()) if hasattr(df, "schema") else set()
        select_cols = [
            F.get_json_object("inputs", "$.sample_key").alias("sample_key"),
            F.get_json_object("inputs", "$.queued_at").alias("queued_at"),
            F.get_json_object("inputs", "$.yes_cutoff").alias("sample_cutoff"),
            F.get_json_object("expectations", f"$.{QUESTION}.value").alias("value"),
            F.get_json_object("expectations", f"$.{QUESTION}.grade").alias("grade"),
            F.get_json_object("expectations", f"$.{QUESTION}.answered_by").alias("answered_by"),
            F.get_json_object("expectations", f"$.{QUESTION}.answered_at").alias("answered_at"),
        ]
        # MLflow UC eval dataset tables expose `last_update_time` (mlflow/mlflow@d0b397f85b602e8f146be0d0373b28bba2ca2b74,
        # tag v3.17.2, mlflow/entities/dataset_record.py:35).
        if not cols or "last_update_time" in cols:
            select_cols.append(F.col("last_update_time").alias("last_update_time"))
        rows = df.select(*select_cols).collect()
        for r in rows:
            if r.sample_key not in wanted:
                continue
            q_at = _ts_key(r.queued_at)
            sc = getattr(r, "sample_cutoff", None)
            prev_m = meta.get(r.sample_key)
            if prev_m is None or q_at >= (prev_m.get("queued_at") or ""):
                meta[r.sample_key] = {
                    "queued_at": r.queued_at,
                    "sample_cutoff": sc if sc is not None else (prev_m.get("sample_cutoff") if prev_m else None),
                }
            elif sc is not None and prev_m.get("sample_cutoff") is None:
                prev_m["sample_cutoff"] = sc
            raw_val = getattr(r, "grade", None) or r.value
            if raw_val is not None:
                ts = (
                    _ts_key(getattr(r, "answered_at", None))
                    or _ts_key(getattr(r, "last_update_time", None))
                    or q_at
                )
                events.append({
                    "sample_key": r.sample_key,
                    "value": raw_val,
                    "answered_by": r.answered_by,
                    "answered_at": ts,
                    "source": "dataset",
                })

    resolved_answers = answers_table if answers_table is not None else default_answers_table(dataset)
    if resolved_answers:
        events.extend(read_answers_table(spark, F, resolved_answers, wanted))

    winners = merge_answer_events(events)
    out: dict[str, dict] = {}
    for sk in set(meta) | set(winners):
        m = meta.get(sk, {})
        w = winners.get(sk)
        if w is not None:
            out[sk] = {
                "value": w["value"],
                "answered_by": w["answered_by"],
                "queued_at": m.get("queued_at") or w.get("answered_at"),
                "answered_at": w.get("answered_at"),
                "sample_cutoff": m.get("sample_cutoff"),
                "source": w.get("source"),
            }
        else:
            out[sk] = {
                "value": None,
                "answered_by": None,
                "queued_at": m.get("queued_at"),
                "answered_at": None,
                "sample_cutoff": m.get("sample_cutoff"),
                "source": "dataset",
            }
    return out


def _judge_version_from_answered_by(answered_by: str | None) -> str | None:
    """Extract `<version_hash>` from `judge:<name>@<version_hash>`, or None."""
    if not answered_by:
        return None
    s = str(answered_by).strip()
    if not s.lower().startswith("judge:"):
        return None
    body = s[len("judge:"):]
    if "@" in body:
        ver = body.rsplit("@", 1)[1].strip()
        return ver or None
    return body.strip() or None


def read_judge_records(
    spark,
    F,
    *,
    dataset: str | None,
    scores_table: str | None,
    keys,
) -> dict[str, dict]:
    """sample_key -> {value, answered_by, judge_version} from judge answers in `scores_table` (`cap_evals.judge_scores`)
    and any `judge:*` expectations in `dataset` (`cap_evals.faithfulness_review`). Never reads live traces."""
    from cap_harbor.judge import read_judge_scores_for_faithfulness

    wanted = set(keys)
    if not wanted:
        return {}
    out: dict[str, dict] = {}
    if dataset and spark.catalog.tableExists(dataset):
        rows = spark.table(dataset).select(
            F.get_json_object("inputs", "$.sample_key").alias("sample_key"),
            F.get_json_object("inputs", "$.queued_at").alias("queued_at"),
            F.get_json_object("expectations", f"$.{QUESTION}.value").alias("value"),
            F.get_json_object("expectations", f"$.{QUESTION}.answered_by").alias("answered_by"),
        ).collect()
        for r in rows:
            if r.sample_key not in wanted:
                continue
            ab = str(r.answered_by or "").strip()
            if not ab.lower().startswith("judge:"):
                continue
            out[r.sample_key] = {
                "judge_value": r.value,
                "judge_version": _judge_version_from_answered_by(ab),
                "scored_at": str(r.queued_at or ""),
            }
    if scores_table:
        scores = read_judge_scores_for_faithfulness(spark, F, scores_table, wanted, question=QUESTION)
        for key, rec in scores.items():
            out[key] = {
                "judge_value": rec["judge_value"],
                "judge_version": rec["judge_version_hash"],
                "judge_response_model": rec.get("response_model"),
                "scored_at": rec["scored_at"],
            }
    return out


def measurement_observations(
    spark,
    F,
    *,
    trials_table: str,
    dataset: str | None,
    run_id: str,
    answers_table: str | None = None,
    judge_scores_table: str | None = None,
    hmac_key: bytes | str | None = None,
) -> dict:
    """The answers on a measurement's sampled attempts. A measurement is the runs labelled with the run's comparison (the current run and
    its arms), or the run alone. Only sampled attempts (those with a record) are observations."""
    from cap_harbor.review import is_human_answered_by

    own = _trial_rows(spark, F, trials_table, run_ids=[run_id])
    comparison_id = comparison_of(own)
    rows = _trial_rows(spark, F, trials_table, comparison=comparison_id) if comparison_id else own
    # None when the runs disagree on the suite digest: the gate omits the label rather than stop (see label_for_measurement).
    digests = {r["suite_digest"] for r in rows}
    suite_digest = next(iter(digests)) if len(digests) == 1 else None
    attempts = attempts_of(rows, comparison_id, hmac_key=hmac_key)
    # When hmac_key is provided, prefer the HMAC sample_key and keep legacy unsalted key solely as a read fallback
    # for pre-Release-Y sampled measurements.
    keys = [a["sample_key"] for a in attempts]
    legacy_keys = {a["trial_id"]: sample_key(a["trial_id"]) for a in attempts} if hmac_key is not None else {}
    query_keys = list(dict.fromkeys([*keys, *legacy_keys.values()]))
    records = read_records(spark, F, dataset, query_keys, answers_table=answers_table)
    judge_records = read_judge_records(spark, F, dataset=dataset, scores_table=judge_scores_table, keys=query_keys)
    observations = []
    for a in attempts:
        sk = a["sample_key"]
        if sk not in records:
            leg = legacy_keys.get(a["trial_id"])
            if leg and leg in records:
                sk = leg
            else:
                continue
        obs = {
            "measurement": comparison_id or run_id,
            "suite_digest": suite_digest,
            "sample_key": sk,
            "setup": a["setup"],
            "grader": a["grader"],
            "value": records[sk]["value"],
            "human": is_human_answered_by(records[sk]["answered_by"]),
        }
        if records[sk].get("sample_cutoff"):
            obs["sample_cutoff"] = records[sk]["sample_cutoff"]
        if sk in judge_records:
            obs["judge_value"] = judge_records[sk]["judge_value"]
            obs["judge_version"] = judge_records[sk]["judge_version"]
            if judge_records[sk].get("judge_response_model"):
                obs["judge_response_model"] = judge_records[sk]["judge_response_model"]
        observations.append(obs)
    return {"measurement": comparison_id or run_id, "comparison_id": comparison_id, "suite_digest": suite_digest,
            "observations": observations}


def _outcome(o: dict, *, cutoff: str = DEFAULT_CUTOFF) -> str:
    mapped = map_to_binary(o.get("value"), cutoff=cutoff)
    if mapped is None:
        return "unanswered"
    if not o["human"]:
        return "automated"
    if mapped == "unmapped":
        return "unmapped"
    return mapped


def summarize(observations, *, yes_cutoff: str | None = None) -> dict[str, dict]:
    """Per setup: the false-pass and false-fail counts with their exact intervals, the human answers that count, and the answers counted
    apart (unsure, unanswered, automated, unmapped). A false pass is a grader pass the person marked no, over the grader passes answered; a false fail
    is a grader fail the person marked yes, over the grader fails answered.

    Release Y 4-level labels: grades (`as_is`, `small_fixes`, `rework`, `wrong`) map through the pre-registered
    `yes_cutoff` (`accept` or `strict`); legacy `yes`/`no`/`unsure` stay valid under `accept`, and legacy `yes` is counted as
    `unmapped` (excluded from denominators) under `strict`. Changing `yes_cutoff` after the sample was drawn (disagreeing
    with `obs['sample_cutoff']` or conflicting cutoffs within a setup) flags `cutoff_mismatch=True` (`cutoff=mismatch` on `card.faithfulness`).

    Design-E8 v3.8: when observations also carry judge answers (`judge_value`), judge rates (`judge_fp`, `judge_fn`), human-audit overlap
    (`judge_audited`, `judge_agreed`, `judge_status`), and `judge_version` are computed SEPARATELY and never mixed into human rates."""
    observations = list(observations)
    req_cutoff = validate_cutoff(yes_cutoff) if yes_cutoff is not None else None
    sampled = Counter(o["setup"] for o in observations)
    sample_cutoffs: dict[str, set[str]] = defaultdict(set)
    for o in observations:
        sc = o.get("sample_cutoff")
        if sc is not None and str(sc).strip():
            sample_cutoffs[o["setup"]].add(str(sc).strip().lower())

    setup_cutoff: dict[str, str] = {}
    setup_cutoff_mismatch: dict[str, bool] = {}
    for setup in sampled:
        recorded = sample_cutoffs.get(setup, set())
        if len(recorded) > 1:
            setup_cutoff[setup] = req_cutoff or DEFAULT_CUTOFF
            setup_cutoff_mismatch[setup] = True
        elif len(recorded) == 1:
            rec_c = next(iter(recorded))
            if rec_c not in YES_CUTOFFS or (req_cutoff is not None and rec_c != req_cutoff):
                setup_cutoff[setup] = req_cutoff or DEFAULT_CUTOFF
                setup_cutoff_mismatch[setup] = True
            else:
                setup_cutoff[setup] = rec_c
                setup_cutoff_mismatch[setup] = False
        else:
            setup_cutoff[setup] = req_cutoff or DEFAULT_CUTOFF
            setup_cutoff_mismatch[setup] = False

    counts = Counter((o["setup"], o["grader"], _outcome(o, cutoff=setup_cutoff[o["setup"]])) for o in observations)
    level_counts: Counter = Counter()
    has_4level: set[str] = set()
    judge_counts: Counter = Counter()
    judge_audited: Counter = Counter()
    judge_agreed: Counter = Counter()
    judge_versions: dict[str, set[str]] = defaultdict(set)
    judge_response_models: dict[str, set[str]] = defaultdict(set)
    for o in observations:
        setup = o["setup"]
        c_eff = setup_cutoff[setup]
        raw_v = str(o.get("value") or "").strip().lower()
        if raw_v in GRADES_4LEVEL:
            has_4level.add(setup)
            if o["human"]:
                level_counts[(setup, raw_v)] += 1
        jv_raw = o.get("judge_value")
        jv = map_to_binary(jv_raw, cutoff=c_eff)
        if jv in ("yes", "no"):
            judge_counts[(setup, o["grader"], jv)] += 1
            if ver := o.get("judge_version"):
                judge_versions[setup].add(str(ver))
            if rm := str(o.get("judge_response_model") or "").strip():
                judge_response_models[setup].add(rm)
            hv = map_to_binary(o.get("value"), cutoff=c_eff)
            if o["human"] and hv in ("yes", "no"):
                judge_audited[setup] += 1
                if hv == jv:
                    judge_agreed[setup] += 1
    out = {}
    for setup in sorted(sampled):
        def c(grader: str, outcome: str) -> int:
            return counts[(setup, grader, outcome)]
        fp, fp_n = c("pass", "no"), c("pass", "yes") + c("pass", "no")
        fn, fn_n = c("fail", "yes"), c("fail", "yes") + c("fail", "no")
        recorded_cutoffs = sample_cutoffs.get(setup, set())
        cutoff_mismatch = setup_cutoff_mismatch[setup]
        eff_setup_cutoff = "mismatch" if cutoff_mismatch else setup_cutoff[setup]
        entry = {
            "sampled": sampled[setup], "human": fp_n + fn_n,
            "unsure": c("pass", "unsure") + c("fail", "unsure"),
            "unanswered": c("pass", "unanswered") + c("fail", "unanswered"),
            "automated": c("pass", "automated") + c("fail", "automated"),
            "fp": fp, "fp_n": fp_n, "fp_ci": clopper_pearson(fp, fp_n),
            "fn": fn, "fn_n": fn_n, "fn_ci": clopper_pearson(fn, fn_n),
        }
        unmapped_n = c("pass", "unmapped") + c("fail", "unmapped")
        if unmapped_n > 0:
            entry["unmapped"] = unmapped_n
        if setup in has_4level or yes_cutoff is not None or recorded_cutoffs:
            entry["yes_cutoff"] = eff_setup_cutoff
            entry["cutoff_mismatch"] = cutoff_mismatch
            entry["levels"] = {g: level_counts[(setup, g)] for g in GRADES_4LEVEL}
            entry.setdefault("unmapped", unmapped_n)
        jfp = judge_counts[(setup, "pass", "no")]
        jfp_n = judge_counts[(setup, "pass", "yes")] + jfp
        jfn = judge_counts[(setup, "fail", "yes")]
        jfn_n = judge_counts[(setup, "fail", "no")] + jfn
        j_total = jfp_n + jfn_n
        if j_total > 0:
            vers = sorted(judge_versions[setup])
            resp_models = sorted(judge_response_models[setup])
            k_aud = judge_audited[setup]
            if len(resp_models) > 1:
                # Refuse to pool judge rows whose backing response_model changed within a measurement.
                entry.update({
                    "judge": j_total,
                    "judge_fp": 0,
                    "judge_fp_n": 0,
                    "judge_fp_ci": None,
                    "judge_fn": 0,
                    "judge_fn_n": 0,
                    "judge_fn_ci": None,
                    "judge_audited": 0,
                    "judge_agreed": 0,
                    "judge_status": "model_mismatch",
                    "judge_version": vers[0] if len(vers) == 1 else ("mixed" if len(vers) > 1 else "unknown"),
                    "judge_response_models": resp_models,
                })
            else:
                entry.update({
                    "judge": j_total,
                    "judge_fp": jfp,
                    "judge_fp_n": jfp_n,
                    "judge_fp_ci": clopper_pearson(jfp, jfp_n),
                    "judge_fn": jfn,
                    "judge_fn_n": jfn_n,
                    "judge_fn_ci": clopper_pearson(jfn, jfn_n),
                    "judge_audited": k_aud,
                    "judge_agreed": judge_agreed[setup],
                    "judge_status": "audited" if k_aud > 0 else "not_audited",
                    "judge_version": vers[0] if len(vers) == 1 else ("mixed" if len(vers) > 1 else "unknown"),
                    **({"judge_response_model": resp_models[0]} if resp_models else {}),
                })
        out[setup] = entry
    return out


def label_for_measurement(
    spark,
    F,
    *,
    dataset: str | None,
    trials_table: str,
    run_id: str,
    answers_table: str | None = None,
    judge_scores_table: str | None = None,
    yes_cutoff: str | None = None,
    hmac_key: bytes | str | None = None,
) -> str | None:
    """card.faithfulness for the measurement run_id belongs to (see label_of). None when nothing was sampled or the runs don't share one
    suite digest."""
    found = measurement_observations(
        spark,
        F,
        trials_table=trials_table,
        dataset=dataset,
        run_id=run_id,
        answers_table=answers_table,
        judge_scores_table=judge_scores_table,
        hmac_key=hmac_key,
    )
    if not found["observations"] or found["suite_digest"] is None:
        return None
    return label_of(summarize(found["observations"], yes_cutoff=yes_cutoff))


def pooled(observations) -> dict[str, dict]:
    """summarize over several measurements of one suite. Refused across suite digests or differing judge response models.
    Excludes legacy unsalted keys by key format whenever HMAC-keyed (`h1_...`) Release Y observations are present."""
    observations = list(observations)
    digests = {o["suite_digest"] for o in observations}
    if len(digests) > 1:
        raise ValueError(f"measurements of {len(digests)} suite digests can't be pooled; pool within one suite digest")
    judge_models = sorted({
        str(o.get("judge_response_model")).strip()
        for o in observations
        if str(o.get("judge_response_model") or "").strip()
    })
    if len(judge_models) > 1:
        raise ValueError(
            f"judge scores from {len(judge_models)} response models ({judge_models}) can't be pooled within a measurement"
        )
    if any(is_hmac_sample_key(o.get("sample_key")) for o in observations):
        observations = [o for o in observations if is_hmac_sample_key(o.get("sample_key"))]
    unique = {(o["measurement"], o["sample_key"]): o for o in observations}
    return summarize(unique.values())


def _ci(interval: tuple[float, float] | None) -> str:
    return "na" if interval is None else f"{interval[0]:.3f}-{interval[1]:.3f}"


def _clean(name: str) -> str:
    return re.sub(r"[;|=\s]", "_", name)


def label_of(summary: dict[str, dict]) -> str | None:
    """card.faithfulness: one group per setup, groups joined by " | ", keys joined by ";" in this order:
    setup, sampled (records), human (counted yes or no answers), unsure, unanswered, automated (non-human answers, never counted),
    fp=<false passes>/<grader-pass answers>, fp_ci=<lo>-<hi> (95% Clopper-Pearson, fractions; na when no answers),
    fn=<false fails>/<grader-fail answers>, fn_ci=<lo>-<hi>.
    Design-E8 v3.8: when judge answers exist for a setup, appends judge, judge_fp, judge_fp_ci, judge_fn, judge_fn_ci,
    judge_audited, judge_agreed, judge_status (not_audited|audited), judge_version. The 10 human keys remain byte-identical
    and never mix judge answers. None (the label is omitted) when no attempt of the measurement was sampled."""
    if not summary:
        return None
    groups = []
    for setup in sorted(summary):
        s = summary[setup]
        parts = [
            f"setup={_clean(setup)}", f"sampled={s['sampled']}", f"human={s['human']}", f"unsure={s['unsure']}",
            f"unanswered={s['unanswered']}", f"automated={s['automated']}", f"fp={s['fp']}/{s['fp_n']}", f"fp_ci={_ci(s['fp_ci'])}",
            f"fn={s['fn']}/{s['fn_n']}", f"fn_ci={_ci(s['fn_ci'])}",
        ]
        if "yes_cutoff" in s:
            lv = s.get("levels") or {}
            levels_str = "/".join(str(int(lv.get(g, 0))) for g in GRADES_4LEVEL)
            parts.extend([
                f"cutoff={_clean(str(s['yes_cutoff']))}",
                f"levels={levels_str}",
            ])
        if s.get("unmapped", 0) > 0:
            parts.append(f"unmapped={int(s['unmapped'])}")
        if s.get("judge", 0) > 0:
            parts.extend([
                f"judge={s['judge']}",
                f"judge_fp={s['judge_fp']}/{s['judge_fp_n']}",
                f"judge_fp_ci={_ci(s.get('judge_fp_ci'))}",
                f"judge_fn={s['judge_fn']}/{s['judge_fn_n']}",
                f"judge_fn_ci={_ci(s.get('judge_fn_ci'))}",
                f"judge_audited={s['judge_audited']}",
                f"judge_agreed={s['judge_agreed']}",
                f"judge_status={_clean(str(s.get('judge_status') or 'not_audited'))}",
                f"judge_version={_clean(str(s.get('judge_version') or 'unknown'))}",
            ])
        groups.append(";".join(parts))
    return " | ".join(groups)


def _is_distinctive_label(value: str) -> bool:
    """True when an arm or variant string is structurally distinctive (e.g. `skill:notes@v2`, `policy:strict`, `var_alpha`)
    rather than a bare common word/token (`current`, `v2`, `fast`, `default`)."""
    low = value.lower()
    if low in _COMMON_BARE_LABELS or len(value) < MIN_TERM_CHARS:
        return False
    return any(ch in value for ch in (":", "@", "/", "-", "_"))


def identifying_terms(rows: list[dict]) -> list[str]:
    """Collect ONLY distinctive run-specific identifying strings to scrub from blind review items:
    - Exact run, trial, comparison, and trial_name IDs.
    - Full model/service string (without bare provider prefixes like `anthropic`/`openai`), full UC service FQN,
      and service basename (e.g. `coding_default`, `coding_opus`).
    - Hyphenated harness IDs only (e.g. `claude-code`, `cursor-agent`, `gemini-cli`); bare harness aliases
      (`claude`, `cursor`, `gemini`, `copilot`, `genie`, `kilo`, `codex`) and provider prefixes are NOT emitted
      because they mangle ordinary code (`conn.cursor()`, `import anthropic`, `app/db/cursor.py`).
    - Arm names ONLY in kit-injected forms (`arm:<name>`, plus structured kit labels like `skill:notes@v2`),
      never bare `current` or bare short user arm names (`v2`). Variant strings likewise require structured form
      or `variant:<name>`."""
    terms: set[str] = set()
    for r in rows:
        for field in ("run_id", "trial_id", "trial_name", "comparison"):
            val = r.get(field)
            if isinstance(val, str) and len(val.strip()) >= MIN_TERM_CHARS:
                terms.add(val.strip())

        model_val = r.get("model")
        if isinstance(model_val, str) and model_val.strip():
            s = model_val.strip()
            terms.add(s)
            rest = s.split("/", 1)[1] if "/" in s else s
            if rest and len(rest) >= MIN_TERM_CHARS:
                terms.add(rest)
                if "." in rest:
                    base = rest.rsplit(".", 1)[-1]
                    if len(base) >= MIN_TERM_CHARS:
                        terms.add(base)

        harness_val = r.get("harness")
        if isinstance(harness_val, str):
            h = harness_val.strip()
            if "-" in h and len(h) >= MIN_TERM_CHARS:
                terms.add(h)

        arm_val = r.get("arm")
        if isinstance(arm_val, str) and arm_val.strip():
            a = arm_val.strip()
            if a.lower() != "current":
                terms.add(f"arm:{a}")
                if _is_distinctive_label(a):
                    terms.add(a)

        var_val = r.get("variant")
        if isinstance(var_val, str) and var_val.strip():
            v = var_val.strip()
            if v.lower() not in _COMMON_BARE_LABELS:
                terms.add(f"variant:{v}")
                if _is_distinctive_label(v):
                    terms.add(v)

    return sorted(t for t in terms if isinstance(t, str) and len(t) >= MIN_TERM_CHARS)


def validate_item_meta_row(row: dict) -> dict:
    """Validate one `<catalog>.cap_evals.faithfulness_item_meta` row; refuses unknown columns."""
    if not isinstance(row, dict):
        raise ValueError("faithfulness_item_meta row must be a dict")
    if unknown := sorted(set(row) - ITEM_META_COLUMNS):
        raise ValueError(f"faithfulness_item_meta row has unknown column(s): {unknown}; add to eval_results.tf first")
    for req in ("sample_key", "cell", "scrub_terms_json", "created_at"):
        if not row.get(req):
            raise ValueError(f"faithfulness_item_meta row missing required field {req!r}")
    return row


def build_item_meta_rows(sampled: list[dict], *, terms: list[str], created_at: datetime) -> list[dict]:
    """Build per-item server-only metadata rows written to `cap_evals.faithfulness_item_meta` at sampling time."""
    terms_json = json.dumps(sorted(set(terms)), ensure_ascii=False)
    return [
        validate_item_meta_row({
            "sample_key": att["sample_key"],
            "cell": f"{att['setup']}/{att['grader']}",
            "scrub_terms_json": terms_json,
            "created_at": created_at,
        })
        for att in sampled
    ]


def append_item_meta(spark, meta_table: str, rows: list[dict]) -> int:
    """Append validated rows to `<catalog>.cap_evals.faithfulness_item_meta`, refusing unknown columns."""
    if not rows:
        return 0
    validated = [validate_item_meta_row(r) for r in rows]
    schema = spark.table(meta_table).schema
    table_cols = set(schema.fieldNames())
    for r in validated:
        if extra := sorted(set(r) - table_cols):
            raise RuntimeError(f"{meta_table} has no column for {extra}; add it in infra/terraform/workspace/eval_results.tf first")
    spark.createDataFrame(
        [tuple(r.get(name) for name in schema.fieldNames()) for r in validated],
        schema,
    ).write.mode("append").saveAsTable(meta_table)
    return len(validated)


def validate_sample_key_filename(sample_key: str) -> str:
    """Validate `sample_key` is a safe flat filename token (zero path traversal)."""
    if not isinstance(sample_key, str) or not SAMPLE_KEY_RE.fullmatch(sample_key):
        raise ValueError(f"invalid sample_key for sidecar path: {sample_key!r}")
    return sample_key


def _created_at_iso(value: object) -> str:
    if isinstance(value, datetime):
        dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat()
    if isinstance(value, str) and value.strip():
        return value.strip()
    raise ValueError(f"invalid created_at value: {value!r}")


def serialize_meta_sidecar_bytes(doc: dict) -> bytes:
    """Serialize a sidecar JSON doc to compact UTF-8 bytes — single source of truth for size check and disk write."""
    return (json.dumps(doc, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")


def validate_meta_sidecar_doc(doc: dict) -> dict:
    """Validate one S1-1 Option 2 sidecar JSON object against the exact 5-key blind-safe schema."""
    if not isinstance(doc, dict):
        raise ValueError("meta sidecar must be a JSON object")
    if extra := sorted(set(doc) - META_SIDECAR_KEYS):
        raise ValueError(f"meta sidecar contains disallowed key(s): {extra}")
    if missing := sorted(META_SIDECAR_KEYS - set(doc)):
        raise ValueError(f"meta sidecar missing required key(s): {missing}")
    sv = doc["schema_version"]
    if isinstance(sv, bool) or sv != META_SIDECAR_SCHEMA_VERSION:
        raise ValueError(f"meta sidecar schema_version must be {META_SIDECAR_SCHEMA_VERSION}, got {sv!r}")
    validate_sample_key_filename(doc["sample_key"])
    if not isinstance(doc["cell"], str) or not doc["cell"].strip():
        raise ValueError("meta sidecar cell must be a non-empty string")
    terms = doc["scrub_terms"]
    if not isinstance(terms, list) or not all(isinstance(t, str) and t.strip() for t in terms):
        raise ValueError("meta sidecar scrub_terms must be a list of non-empty strings")
    if not isinstance(doc["created_at"], str) or not doc["created_at"].strip():
        raise ValueError("meta sidecar created_at must be a non-empty ISO-8601 string")
    encoded = serialize_meta_sidecar_bytes(doc)
    if len(encoded) > MAX_META_SIDECAR_BYTES:
        raise ValueError(f"meta sidecar exceeds max size ({len(encoded)} > {MAX_META_SIDECAR_BYTES} bytes)")
    return doc


def build_meta_sidecar_doc(row: dict) -> dict:
    """Convert a validated `faithfulness_item_meta` row into the exact S1-1 Option 2 sidecar JSON shape."""
    validated = validate_item_meta_row(row)
    raw_terms = validated["scrub_terms_json"]
    try:
        parsed_terms = json.loads(raw_terms) if isinstance(raw_terms, str) else raw_terms
    except ValueError as exc:
        raise ValueError(f"invalid scrub_terms_json for {validated['sample_key']!r}: {exc}") from exc
    if not isinstance(parsed_terms, list) or not all(isinstance(t, str) for t in parsed_terms):
        raise ValueError(f"scrub_terms_json must decode to a list of strings for {validated['sample_key']!r}")
    clean_terms = sorted({t.strip() for t in parsed_terms if t.strip()})
    return validate_meta_sidecar_doc({
        "schema_version": META_SIDECAR_SCHEMA_VERSION,
        "sample_key": validate_sample_key_filename(str(validated["sample_key"]).strip()),
        "cell": str(validated["cell"]).strip(),
        "scrub_terms": clean_terms,
        "created_at": _created_at_iso(validated["created_at"]),
    })


def meta_sidecar_path(meta_volume: Path, sample_key: str) -> Path:
    """Return `<meta_volume>/v1/items/<sample_key>.json` after validating `sample_key`."""
    safe_key = validate_sample_key_filename(sample_key)
    return Path(meta_volume) / META_VOLUME_SUBDIR / f"{safe_key}.json"


def write_item_meta_volume_files(meta_volume: Path, rows: list[dict], *, overwrite: bool = False) -> int:
    """Atomically write validated per-item blind-review sidecar JSON files into `meta_volume`."""
    if not rows:
        return 0
    items_dir = Path(meta_volume) / META_VOLUME_SUBDIR
    items_dir.mkdir(parents=True, exist_ok=True)
    written = 0
    for row in rows:
        doc = build_meta_sidecar_doc(row)
        dest = meta_sidecar_path(meta_volume, doc["sample_key"])
        if not overwrite and dest.exists():
            continue
        payload = serialize_meta_sidecar_bytes(doc)
        if len(payload) > MAX_META_SIDECAR_BYTES:
            raise ValueError(f"meta sidecar exceeds max size ({len(payload)} > {MAX_META_SIDECAR_BYTES} bytes)")
        fd, tmp_name = tempfile.mkstemp(prefix=f".{doc['sample_key']}.", suffix=".tmp", dir=str(items_dir))
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(payload)
            os.replace(tmp_name, dest)
        except Exception:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)
            raise
        written += 1
    return written


def backfill_item_meta_volume(spark, meta_table: str, meta_volume: Path) -> int:
    """Idempotently backfill missing `v1/items/<sample_key>.json` sidecars from `meta_table`."""
    tbl = spark.table(meta_table)
    if hasattr(tbl, "select"):
        tbl = tbl.select("sample_key", "cell", "scrub_terms_json", "created_at")
    raw_rows = tbl.collect()
    if not raw_rows:
        return 0
    converted: list[dict] = []
    for r in raw_rows:
        d = r.asDict() if hasattr(r, "asDict") else dict(r)
        converted.append({k: d.get(k) for k in ("sample_key", "cell", "scrub_terms_json", "created_at")})
    return write_item_meta_volume_files(meta_volume, converted, overwrite=False)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--run-id", default="", help="The measured run (job-<id>); required unless --backfill-meta-only=true")
    p.add_argument("--trials-table", required=True, help="cap_evals.harbor_trials")
    p.add_argument("--volume", required=True, help="/Volumes/<catalog>/cap_evals/harbor_runs")
    p.add_argument("--code-dir", required=True, help="evals/harbor, for the task folders and the cap_harbor package")
    p.add_argument("--dataset", required=True, help="<catalog>.cap_evals.faithfulness_review")
    p.add_argument("--answers-table", default="", help="Optional <catalog>.cap_evals.faithfulness_answers (default: sibling of --dataset)")
    p.add_argument("--meta-table", default="", help="Server-only <catalog>.cap_evals.faithfulness_item_meta (default: sibling of --dataset)")
    p.add_argument("--meta-volume", default="", help="Server-only sidecar volume /Volumes/<catalog>/cap_evals/faithfulness_meta (S1-1 Option 2)")
    p.add_argument("--hmac-secret", default="", help="Required UC secret (<catalog>.cap_secrets.cap_faithfulness_hmac) for HMAC sample_key")
    p.add_argument("--enqueue-managed-queue", choices=("true", "false"), default="true",
                   help="Also enqueue new records into the legacy MLflow managed Review Queue (set false once /review is active)")
    p.add_argument("--experiment", required=True)
    p.add_argument("--reviewers", default="", help="Comma-separated users assigned to the review queue")
    p.add_argument("--per-cell", type=int, default=PER_CELL, help="Attempts per setup x grader cell (default 20)")
    p.add_argument("--seed", default="", help="The sample's seed (empty: the run ID)")
    p.add_argument("--pool-run-ids", default="", help="Current runs of other measurements of the same suite, to pool the report with")
    p.add_argument("--dry-run", choices=("true", "false"), default="false", help="Plan the sample and print it; write nothing")
    p.add_argument("--backfill-meta-only", choices=("true", "false"), default="false",
                   help="Idempotently backfill existing faithfulness_item_meta rows into --meta-volume and exit without sampling")
    a = p.parse_args()
    backfill_only = a.backfill_meta_only == "true"
    if a.per_cell < 1:
        p.error("--per-cell must be >= 1")
    sys.path.insert(0, a.code_dir)

    from cap_harbor.review import bound_retries, dataset_for

    bound_retries()
    if not backfill_only and not a.run_id.strip():
        p.error("--run-id is required unless --backfill-meta-only=true")
    from pyspark.sql import SparkSession
    from pyspark.sql import functions as F

    from cap_harbor.session_review import enqueue_value_sample_batched

    spark = SparkSession.builder.getOrCreate()
    spark.conf.set("spark.sql.session.timeZone", "UTC")
    dry_run = a.dry_run == "true"
    meta_table = a.meta_table.strip() or default_meta_table(a.dataset)
    meta_volume = Path(a.meta_volume.strip()) if a.meta_volume.strip() else None

    if backfill_only:
        if meta_volume is None:
            raise RuntimeError("--meta-volume is required when --backfill-meta-only=true")
        if not meta_table:
            raise RuntimeError("--meta-table (or --dataset ending in .faithfulness_review) is required when --backfill-meta-only=true")
        if not spark.catalog.tableExists(meta_table):
            raise RuntimeError(f"{meta_table} does not exist: apply Terraform eval_results.tf first")
        backfilled = 0 if dry_run else backfill_item_meta_volume(spark, meta_table, meta_volume)
        print(json.dumps({
            "mode": "backfill_meta_only",
            "meta_table": meta_table,
            "meta_volume": str(meta_volume),
            "dry_run": dry_run,
            "meta_volume_backfilled": backfilled,
        }, indent=2, sort_keys=True))
        return

    # Release Y MUST: fail closed if --hmac-secret is missing or unreadable so sample_key cannot be reversed.
    hmac_key = read_hmac_secret(a.hmac_secret)

    volume, code_dir = Path(a.volume), Path(a.code_dir)

    own = _trial_rows(spark, F, a.trials_table, run_ids=[a.run_id])
    if not own:
        raise RuntimeError(f"{a.run_id} has no trials in {a.trials_table}")
    comparison_id = comparison_of(own)
    rows = _trial_rows(spark, F, a.trials_table, comparison=comparison_id) if comparison_id else own
    digests = {r["suite_digest"] for r in rows}
    if len(digests) != 1:
        raise RuntimeError(f"{comparison_id or a.run_id} spans {len(digests)} suite digests; a measurement has one")

    exports: dict[str, tuple[Path, Path | None]] = {}
    for run_id in sorted({r["run_id"] for r in rows}):
        exports.update(trial_exports(volume / run_id, code_dir))
    graded = attempts_of(rows, comparison_id, hmac_key=hmac_key)
    setups = {setup_of(r["run_id"], comparison_id, r.get("arm")) for r in rows}
    skipped: Counter = Counter()
    eligible = []
    for att in graded:
        export, task_dir = exports.get(att["trial_id"], (None, None))
        if export is None or not (export / "changed.txt").is_file():
            skipped["no_change_export"] += 1
        elif instruction_of(task_dir) is None:
            skipped["no_instruction"] += 1
        else:
            eligible.append({**att, "export": export, "task_dir": task_dir})
    seed = a.seed or a.run_id
    sampled, cells = sample_cells(eligible, setups, a.per_cell, seed)

    # A sampled attempt already in the dataset keeps its record and any answer: a re-run with the same seed queues only the new ones.
    answers_table = a.answers_table or None
    existing = read_records(spark, F, a.dataset, [att["sample_key"] for att in sampled], answers_table=answers_table)
    new = [att for att in sampled if att["sample_key"] not in existing]
    report = {
        "run_id": a.run_id, "comparison_id": comparison_id, "suite_digest": next(iter(digests)), "per_cell": a.per_cell, "seed": seed,
        "graded": len(graded), "eligible": len(eligible), "skipped": dict(skipped), "cells": cells,
        "sampled": len(sampled), "already_in_dataset": len(sampled) - len(new), "to_queue": len(new), "dry_run": dry_run,
    }
    reviewers = [u.strip() for u in a.reviewers.split(",") if u.strip()]
    if not dry_run:
        import mlflow

        terms = identifying_terms(rows)
        now_dt = datetime.now(timezone.utc)
        queued_at = now_dt.isoformat()
        records = [
            blind_record(key=att["sample_key"], instruction=instruction_of(att["task_dir"]) or "", changes=change_of(att["export"]),
                         terms=terms, queued_at=queued_at)
            for att in new
        ]
        mlflow.set_tracking_uri("databricks")
        experiment_id = mlflow.set_experiment(a.experiment).experiment_id
        # Owner 11:01Z should: when --enqueue-managed-queue=false (/review writes only to faithfulness_answers),
        # grant reviewers SELECT only on faithfulness_review (no MODIFY so reviewers cannot rewrite records/expectations).
        grant_modify = a.enqueue_managed_queue == "true"
        try:
            dataset = dataset_for(a.dataset, experiment_id, spark, reviewers, grant_modify=grant_modify)
        except TypeError:
            dataset = dataset_for(a.dataset, experiment_id, spark, reviewers)
        if not new:
            added, n, queues = 0, 0, []
            meta_written = 0
            meta_vol_written = 0
        else:
            if a.enqueue_managed_queue == "true":
                added, n, queues = enqueue_value_sample_batched(
                    dataset, records, [att["sample_key"] for att in new], experiment_id, reviewers,
                    base_queue_name=QUEUE, key="sample_key", questions=QUESTIONS,
                )
            else:
                dataset.merge_records(records)
                added, n, queues = 0, len(records), []
            meta_written = 0
            meta_vol_written = 0
            meta_rows = build_item_meta_rows(new, terms=terms, created_at=now_dt)
            if meta_table:
                if spark.catalog.tableExists(meta_table):
                    meta_written = append_item_meta(spark, meta_table, meta_rows)
                elif a.meta_table.strip():
                    raise RuntimeError(f"{meta_table} does not exist: apply Terraform eval_results.tf first")
            if meta_volume is not None:
                meta_vol_written = write_item_meta_volume_files(meta_volume, meta_rows, overwrite=False)
        meta_vol_backfilled = 0
        if meta_volume is not None and meta_table and spark.catalog.tableExists(meta_table):
            meta_vol_backfilled = backfill_item_meta_volume(spark, meta_table, meta_volume)
        report["queued"] = {
            "items": added, "records": n, "meta_written": meta_written,
            "meta_volume_written": meta_vol_written,
            "meta_volume_backfilled": meta_vol_backfilled,
            "queues": [{"name": q, "queue_id": qid, "items": c} for q, qid, c in queues],
        }
        manifest_dir = volume / a.run_id / "faithfulness"
        manifest_dir.mkdir(parents=True, exist_ok=True)
        (manifest_dir / "sample_manifest.json").write_text(json.dumps(report, indent=2, sort_keys=True, default=str) + "\n", encoding="utf-8")

    if a.pool_run_ids.split():
        observations = measurement_observations(
            spark, F, trials_table=a.trials_table, dataset=a.dataset, run_id=a.run_id,
            answers_table=answers_table, hmac_key=hmac_key,
        )["observations"]
        for other in a.pool_run_ids.split():
            observations += measurement_observations(
                spark, F, trials_table=a.trials_table, dataset=a.dataset, run_id=other,
                answers_table=answers_table, hmac_key=hmac_key,
            )["observations"]
        report["pooled"] = pooled(observations)
    print(json.dumps(report, indent=2, sort_keys=True, default=str))


if __name__ == "__main__":
    main()
