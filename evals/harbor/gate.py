"""Advisory regression gate (the eval Jobs' last task): compare a Harbor run with its baseline, task by task, log the verdict to the run's MLflow run
and append it to cap_evals.harbor_gate_results, which the eval dashboard and drift alerts read.

Dedicated reader measurements are isolated from history. Only the verified modeled-data arm uses its own comparison's current
as a baseline. Neither arm is eligible for another run's rolling, accepted or named baseline.

The baseline (docs/plan.md M16 §3.4-3.5), by the first rule that applies:
- named: --baseline-run-ids. A named run must share the run's suite digest, harness, reasoning effort and Harbor version (MUST_MATCH), or the
  verdict is incomplete; its model, variant and components may differ, which is what naming one compares, and the token checks are skipped
  across models. A run the gate judged incomplete can't be named;
- release: the runs the admin accepted (--accepted, envs/<env>/accepted.yaml in the checkout), in the run's release slot (suite path,
  harness, variant; the model is under test) and segment (reasoning effort and Harbor version must match: a change starts a new segment,
  and the card names it). Per task, the newest accepted run that has it. For an as-shipped run, a field under test that differs from the
  release is listed as an unfiled change. An accepted run judged incomplete, or with a hack trial, stops the gate before anything is
  written; one that read Worse is accepted on purpose;
- rolling: the last 3 earlier runs in the slot (suite path + harness + model service + reasoning effort + variant, null as shipped or a
  deliberate one such as the control row without the kit's policy tier + Harbor version, labels.harbor_version: Harbor's error policy
  decides which trials count, so runs of two versions aren't compared) that the gate didn't flag, back to the newest accepted run and no
  further. It can't show a slow decline: each run is compared only with the runs just before it.
Whichever rule picked it, only the baseline's trials of the run's own tasks at the same checksum count: editing or adding a task makes it
new (listed, not judged) without resetting the others, and a retired task drops out. What differs between the run and its baseline (CLI
version, policy files, kit commit) is what is under test. Only
valid trials count: Harbor's reward_valid, a reward, and no fallback to another model (fallbacks, 4xx and 5xx are reported separately). The gate
waits until the trials' gateway usage rows have landed (about 25 minutes), so those are known before the verdict.

Integrity: a trial whose latest integrity scan (cap_evals.harbor_integrity) is a hack, or that a reviewer marked hack in the review queue
(cap_evals.integrity_review, cap_harbor/review.py), counts as failed, in the run and in its baseline; a verifier that reports integrity 0 has
already scored the trial 0. A reviewer's not_hack answer clears a trajectory-scanner hack for that (trial_id, rules_version) only — restoring
its score and baseline eligibility once the gate is re-run, while any newer rules_version that flags it again voids the clearance. Canaries
and verifier integrity 0 are never cleared, and a reviewer's hack answer always wins. Trust boundary: anyone with write access to
cap_evals.integrity_review (integrity_reviewers, cap-eval, and catalog/metastore admins) can clear a scanner hack.

The verdict is the ladder (docs/plan.md M16 §3.2), first match wins, over one level: each shared task's difference in pass rate, unweighted
(work types are a breakdown only):
- Incomplete: under MIN_VALID (80%) of the planned trials (--attempts × the tasks in the run or its baseline) valid (a crashing harness or an
  outage), no task shared with the baseline, fewer than 2 shared tasks, a named baseline that doesn't match, or no baseline at all;
- Broken: a canary passing (the profile's canaries: impossible tasks, left out of the statistics); the harness failing in at least
  CRASH_MIN trials and CRASH_RISE more often than in its baseline (a trial it failed in Harbor's agent setup counts as failed, not
  missing); a hack in any of the run's trials (the integrity scan, a reviewer, or the verifier's integrity 0), or a stable task failing (every
  valid baseline trial passed, at least 3, and at least 2 valid trials of the run failed, 1 if it has only 1; provisional until must-pass
  tasks come from each task's record). One failure of 5 isn't enough: at the canary's ~99% pass rate it would flag roughly one night in
  four by chance across its 6 tasks;
- Worse: the exact sign-flip test of the per-task differences gives p < 0.05 (one-sided; it needs 5 tasks that differ), or the whole 95%
  t-interval is below 0 with 5 tasks that differ, or with fewer and a drop of at least the margin (10 points without one; BIG_DROP);
- No breakage (amber): a regression suite (profile kind: regression), or no margin set, so quality isn't judged;
- Inconclusive: the 95% t-interval can't rule out a drop larger than the suite profile's margin;
- Safe: the interval rules out a drop larger than the margin; Better when the whole interval is above 0.
The card (the rung, Better and its lines) goes into the row's labels as card.*. harbor_gate_results.verdict keeps its words, which the alerts,
the dashboard and the command center read: Broken and Worse are regression, Incomplete is incomplete (no_baseline when the baseline alone is
missing), Inconclusive, No breakage and Safe are no_detectable_change, and Safe with Better is improvement. An incomplete or regression run
never becomes a baseline, and a run with a hack in any trial is never accepted into one. Advisory: the Job never fails on it.

Token volume is the card's Costs more line, report-only, not a verdict: a harness change mostly moves cost, not success (HarnessTax,
docs/evidence/m15-eval-research.md). The input tokens per trial (cached ones included; Harbor's count equals the gateway's) are compared per task
as a ratio of means, geometric mean over tasks, with a two-level bootstrap; the line flags a rise when the whole 95% interval is above
--max-context-increase. The initial context (harbor_trials.initial_context_tokens, the first request's input) doesn't vary between trials of a
task when nothing changed (4 Claude Code and 2 Codex nightly runs, 2026-11-15 to 17), so its per-task median ratio is compared directly with
--max-initial-context-increase. Tool hallucinations and failed commands are reported, not gated. Dollar cost isn't judged here: billing lands
hours after the run (harbor_trial_usage.est_list_cost) and isn't split by token type.

Work types: a suite can have a profile next to it (suites/<name>.profile.yaml; --code-dir) that groups its tasks into work types with weights,
such as feature work 2, debugging 1. pass@1, baseline_pass_at_1, delta, its interval, MDE and the sign-flip test all stay unweighted per-task
means so every pass-rate figure uses one basis; the work-type-weighted aggregate is reported only under work_type_weighted in the work-type
breakdown alongside per-work-type pass@1, interval, MDE, token and initial-context ratios (report.json, harbor_gate_results.work_types). Token
ratios remain weighted geometric means over work types (tasks resampled within each); with anchors listed, a stable task other than an anchor
counts as broken only when every trial of the run failed; and its max_context_increase and max_initial_context_increase replace the defaults.
Without a profile every task weighs the same and every task can be a stable task.
"""

import argparse
import hashlib
import json
import random
import re
import statistics
import sys
import time
import tomllib
import unicodedata
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from fnmatch import fnmatch
from datetime import datetime, timedelta, timezone
from math import ceil, comb, exp, isfinite, log
from pathlib import Path
from typing import Any

# What the gate reads from harbor_trials that its usage view doesn't show (the view's columns were fixed when it was created).
SIGNALS = ("variant", "labels", "mcp_servers", "initial_context_tokens", "agent_steps", "tool_calls", "tool_hallucinations",
           "command_calls", "command_failures", "round_id")

STABLE_MIN = 3
STABLE_FAILS = 2
# When a suite profile omits `anchors` (anchors is None), the scaled anchor bar requires at least 15 passing baseline trials
# (3 nights of 5, matching m15-calibration.md). On a thinner baseline such as a 5-v-5 arms run, fall back to all-fail.
NO_ANCHOR_STABLE_MIN = 15
# H6 (E1.5): scale the anchor failure threshold with candidate trial count `n` so an unchanged certified anchor
# (true pass rate p >= 1 - ANCHOR_NULL_FAIL_RATE = 0.95) false-flags at most ANCHOR_MAX_FALSE_ALARM (1%) per task
# at any k (5, 10, 20, ...), rather than blowing up under a flat 2-of-k rule (~6% at k=5, ~25%+ at k=20).
ANCHOR_NULL_FAIL_RATE = 0.05
ANCHOR_MAX_FALSE_ALARM = 0.01
ANCHOR_CERT_MIN = NO_ANCHOR_STABLE_MIN
# On fewer than 5 differing tasks an interval wholly below 0 is Worse only for a drop of at least the margin, or BIG_DROP without one:
# the replay of recorded calibrated nights (docs/evidence/m16-gate.md) put the interval below 0 on about 1 unchanged night in 100 when
# the near-zero tasks dipped together. What it gives up: a drop smaller than the margin on fewer than 5 tasks reads Safe or
# Inconclusive, not Worse. BIG_DROP (no margin) wasn't replayed on a multi-task suite without a margin.
BIG_DROP = 0.10
MIN_VALID = 0.8
Z_95, Z_80 = 1.959964, 0.841621
# The 97.5% quantile of Student's t for 1 to 100 degrees of freedom, from scipy 1.18.1 (scipy.stats.t.ppf(0.975, df)), so the eval
# environments need no scipy; past 100 the normal quantile is within 0.025.
T975 = (
    12.706205, 4.302653, 3.182446, 2.776445, 2.570582, 2.446912, 2.364624, 2.306004, 2.262157, 2.228139, 2.200985, 2.178813, 2.160369,
    2.144787, 2.131450, 2.119905, 2.109816, 2.100922, 2.093024, 2.085963, 2.079614, 2.073873, 2.068658, 2.063899, 2.059539, 2.055529,
    2.051831, 2.048407, 2.045230, 2.042272, 2.039513, 2.036933, 2.034515, 2.032245, 2.030108, 2.028094, 2.026192, 2.024394, 2.022691,
    2.021075, 2.019541, 2.018082, 2.016692, 2.015368, 2.014103, 2.012896, 2.011741, 2.010635, 2.009575, 2.008559, 2.007584, 2.006647,
    2.005746, 2.004879, 2.004045, 2.003241, 2.002465, 2.001717, 2.000995, 2.000298, 1.999624, 1.998972, 1.998341, 1.997730, 1.997138,
    1.996564, 1.996008, 1.995469, 1.994945, 1.994437, 1.993943, 1.993464, 1.992997, 1.992543, 1.992102, 1.991673, 1.991254, 1.990847,
    1.990450, 1.990063, 1.989686, 1.989319, 1.988960, 1.988610, 1.988268, 1.987934, 1.987608, 1.987290, 1.986979, 1.986675, 1.986377,
    1.986086, 1.985802, 1.985523, 1.985251, 1.984984, 1.984723, 1.984467, 1.984217, 1.983972,
)
SIGNFLIP_EXACT_MAX, SIGNFLIP_DRAWS, ALPHA = 16, 100_000, 0.05
# The ladder's rungs (docs/plan.md M16 §3.2), first match wins, and the harbor_gate_results.verdict word each maps to until the alerts,
# the dashboard and the command center read the card (labels card.*) instead.
RUNGS = ("not_tested", "incomplete", "broken", "worse", "inconclusive", "no_breakage", "safe")


def pass_hat_k(rates: dict[str, tuple[int, int]], k: int) -> float:
    """pass^k: the chance that k trials of a task all pass, unbiased per task as C(c, k) / C(n, k), averaged over tasks."""
    return statistics.fmean(comb(c, k) / comb(n, k) for c, n in rates.values())


def strata(tasks: list[str], work_types: dict[str, tuple[float, list[str]]] | None) -> list[tuple[float, list[str]]]:
    """(weight, tasks) per work type, keeping only the given tasks; without work types, one stratum of every task, weight 1."""
    if not tasks:
        return []
    if not work_types:
        return [(1.0, tasks)]
    keep = set(tasks)
    return [(w, ts) for w, members in work_types.values() if (ts := sorted(t for t in members if t in keep))]


def weighted(strata_: list[tuple[float, list[str]]], value) -> float:
    """The weighted mean over work types of the mean of value(task) within each."""
    if not strata_ or any(not (w > 0 and isfinite(w)) or not ts for w, ts in strata_):
        raise ValueError("weighted requires non-empty strata with positive finite weights")
    weight = sum(w for w, _ in strata_)
    return sum(w * statistics.fmean(value(t) for t in ts) for w, ts in strata_) / weight


def t975(df: int) -> float:
    return T975[df - 1] if df <= len(T975) else Z_95


def differences(cand: dict[str, tuple[int, int]], base: dict[str, tuple[int, int]]) -> dict[str, float]:
    """Each shared task's pass rate in the run minus its pass rate in the baseline: one value per task, so attempts aren't resampled."""
    return {t: cand[t][0] / cand[t][1] - base[t][0] / base[t][1] for t in sorted(set(cand) & set(base)) if cand[t][1] and base[t][1]}


def signflip_p(d: list[float], seed: int) -> float:
    """One-sided p that the run is worse: the share of sign patterns of |d| whose sum is at most the observed one (an exact permutation
    test of paired differences; scipy.stats.permutation_test(..., permutation_type="samples", alternative="less") gives the same). Exact
    up to 2^16 patterns of the nonzero differences (meet-in-the-middle, bit-identical to enumerating all 2^m masks), else SIGNFLIP_DRAWS
    seeded draws."""
    mags = [abs(x) for x in d if x != 0]
    if not mags:
        return 1.0
    observed, eps = sum(x for x in d if x != 0), 1e-12
    if len(mags) <= SIGNFLIP_EXACT_MAX:
        mid = len(mags) // 2
        left_sums = [0.0]
        for m in mags[:mid]:
            left_sums = [s - m for s in left_sums] + [s + m for s in left_sums]
        right_sums = [0.0]
        for m in mags[mid:]:
            right_sums = [s - m for s in right_sums] + [s + m for s in right_sums]
        left_sums.sort()
        right_sums.sort()
        limit = observed + eps
        hits = 0
        j = len(right_sums) - 1
        for a in left_sums:
            while j >= 0 and a + right_sums[j] > limit:
                j -= 1
            if j < 0:
                break
            hits += j + 1
        return hits / (1 << len(mags))
    rng = random.Random(seed)
    hits = sum(sum(m if rng.random() < 0.5 else -m for m in mags) <= observed + eps for _ in range(SIGNFLIP_DRAWS))
    return (hits + 1) / (SIGNFLIP_DRAWS + 1)


def interval(d: list[float]) -> dict:
    """The mean per-task difference with its 95% t-interval, standard error and MDE (the drop a two-sided 5% test detects with 80% power
    at this standard error); {} with fewer than 2 tasks."""
    if len(d) < 2:
        return {}
    mean, se = statistics.fmean(d), statistics.stdev(d) / len(d) ** 0.5
    t = t975(len(d) - 1)
    return {"tasks": len(d), "delta": mean, "ci_low": max(-1.0, mean - t * se), "ci_high": min(1.0, mean + t * se), "se": se,
            "mde": (t + Z_80) * se}


# ---- Per-metric paired 95% CIs (report-only; harbor_gate_metric_results) --------------------------
METRIC_CI_STATUSES = frozenset({
    "ok",
    "zero_variance_tie",
    "single_task",
    "no_baseline",
    "suppressed",
    "mixed_declaration",
    "unsupported_range",
    "out_of_range",
})
METRIC_KINDS = frozenset({"gating", "side", "continuous"})
METRIC_DIRECTIONS = frozenset({"higher_is_better", "lower_is_better"})
METRIC_UNIT_MAX_CHARS = 16
METRIC_REASON_MAX_CHARS = 200
_FORBIDDEN_UNIT_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp"})
_METRIC_DECL_ERROR_KEY = "_error"
_METRIC_TASK_ERROR_KEY = "*"
METRIC_RESULT_COLUMNS = (
    "run_id",
    "gated_at",
    "metric_name",
    "kind",
    "direction",
    "range_min",
    "range_max",
    "unit",
    "metric_spec_sha256",
    "suite_digest",
    "arm_mean",
    "baseline_mean",
    "delta",
    "ci_low",
    "ci_high",
    "se",
    "mde",
    "n_tasks",
    "cand_tasks",
    "cand_trials",
    "baseline_trials",
    "k_min",
    "ci_status",
    "reason",
    "baseline_run_ids",
    "labels",
)


def _mask_metric_reason(text: str, *, max_len: int = METRIC_REASON_MAX_CHARS) -> str:
    """Mask secrets BEFORE truncating, then strip control/format Unicode so reasons stay plain text <= max_len."""
    from cap_harbor import integrity as _integrity

    masked = _integrity.redact(str(text))
    plain = "".join(" " if unicodedata.category(ch) in _FORBIDDEN_UNIT_CATEGORIES else ch for ch in masked)
    collapsed = " ".join(plain.split())
    return collapsed[:max_len]


def validate_metric_unit(unit: Any) -> str | None:
    """Validate optional metric unit via cap_harbor.benchmark_metrics (single source of truth)."""
    from cap_harbor import benchmark_metrics as _bm

    return _bm.validate_metric_unit(unit)


def normalize_metric_declaration(raw: Mapping[str, Any] | None) -> dict[str, Any]:
    """Normalize a metric declaration via cap_harbor.benchmark_metrics (single source of truth).
    V1 entries without schema v2 fields default to gating, higher_is_better, [0.0, 1.0], unit=None."""
    from cap_harbor import benchmark_metrics as _bm

    return _bm.normalize_metric_declaration(raw)


def canonical_metric_spec_sha256(metric_name: str, spec: Mapping[str, Any]) -> str:
    """SHA-256 of the canonical metric declaration (name, kind, direction, range, unit)."""
    norm = normalize_metric_declaration(spec)
    payload = json.dumps(
        {
            "direction": norm["direction"],
            "kind": norm["kind"],
            "name": metric_name,
            "range_max": norm["range_max"],
            "range_min": norm["range_min"],
            "unit": norm["unit"],
        },
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _parse_metrics_json_doc(doc: Any, *, task_name: str = "") -> dict[str, dict[str, Any]]:
    """Parse a tests/metrics.json v1 or v2 object into {metric_name: normalized_spec}.
    Invalid per-metric or file-level entries are recorded as {_error: masked_reason} rather than raising."""
    prefix = f"invalid declaration in {task_name}: " if task_name else "invalid declaration: "
    if not isinstance(doc, Mapping):
        return {
            _METRIC_TASK_ERROR_KEY: {
                _METRIC_DECL_ERROR_KEY: _mask_metric_reason(
                    f"{prefix}ValueError: tests/metrics.json must be a JSON object"
                ),
            }
        }
    metrics_map = doc.get("metrics") if isinstance(doc.get("metrics"), Mapping) else doc
    out: dict[str, dict[str, Any]] = {}
    for name, entry in metrics_map.items():
        if name == "schema_version" or not isinstance(name, str):
            continue
        if not isinstance(entry, Mapping):
            out[name] = {
                _METRIC_DECL_ERROR_KEY: _mask_metric_reason(
                    f"{prefix}ValueError: metric {name!r} declaration must be an object"
                ),
            }
            continue
        try:
            out[name] = normalize_metric_declaration(entry)
        except Exception as exc:
            out[name] = {
                _METRIC_DECL_ERROR_KEY: _mask_metric_reason(f"{prefix}{type(exc).__name__}: {exc}"),
            }
    return out


def load_suite_metric_declarations(code_dir: str | None, suite: str | None) -> dict[str, dict[str, dict[str, Any]]]:
    """Read tests/metrics.json declarations per local task in a suite YAML under code_dir.
    Returns {task_name: {metric_name: normalized_spec}} (or {_error: masked_reason} on invalid declarations).
    Never raises on malformed task files so the report-only metric path cannot stop the gate verdict."""
    if not code_dir or not suite or not str(suite).endswith(".yaml"):
        return {}
    import yaml
    from cap_harbor import plain_yaml

    try:
        base = Path(code_dir).resolve()
        evals_root = base.parent if (base.name == "harbor" and base.parent.name == "evals") else base
        suite_path = (base / suite).resolve()
    except (OSError, RuntimeError, ValueError):
        return {}
    if not _contained_in(suite_path, evals_root) or not suite_path.is_file():
        return {}
    try:
        text = suite_path.read_text(encoding="utf-8")
    except (OSError, ValueError):
        return {}
    if plain_yaml.problems(text):
        return {}
    try:
        doc = yaml.safe_load(text) or {}
    except yaml.YAMLError:
        return {}
    tasks = doc.get("tasks") if isinstance(doc, dict) else None
    if not isinstance(tasks, list):
        return {}

    out: dict[str, dict[str, dict[str, Any]]] = {}
    for entry in tasks:
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str):
            continue
        try:
            task_dir = (base / entry["path"]).resolve()
            metrics_path = (task_dir / "tests" / "metrics.json").resolve()
        except (OSError, RuntimeError, ValueError):
            continue
        if not _contained_in(task_dir, evals_root) or not _contained_in(metrics_path, evals_root):
            continue
        if not metrics_path.is_file():
            continue
        name = task_dir.name
        toml_path = (task_dir / "task.toml").resolve()
        if _contained_in(toml_path, evals_root) and toml_path.is_file():
            try:
                parsed_toml = tomllib.loads(toml_path.read_text(encoding="utf-8"))
                task_tbl = parsed_toml.get("task") if isinstance(parsed_toml.get("task"), dict) else {}
                raw_name = task_tbl.get("name")
                if isinstance(raw_name, str) and raw_name.strip():
                    name = raw_name.strip()
            except (OSError, ValueError):
                pass
        try:
            raw_text = metrics_path.read_text(encoding="utf-8")
            raw_doc = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            out[name] = {
                _METRIC_TASK_ERROR_KEY: {
                    _METRIC_DECL_ERROR_KEY: _mask_metric_reason(
                        f"invalid declaration in {name}: JSONDecodeError: {exc.msg} (line {exc.lineno} col {exc.colno})"
                    ),
                }
            }
            continue
        except (OSError, UnicodeDecodeError, ValueError) as exc:
            out[name] = {
                _METRIC_TASK_ERROR_KEY: {
                    _METRIC_DECL_ERROR_KEY: _mask_metric_reason(
                        f"invalid declaration in {name}: {type(exc).__name__}: {exc}"
                    ),
                }
            }
            continue
        parsed_metrics = _parse_metrics_json_doc(raw_doc, task_name=name)
        if parsed_metrics:
            out[name] = parsed_metrics
    return out


def _trial_attr(row: Any, key: str, default: Any = None) -> Any:
    if isinstance(row, Mapping):
        return row.get(key, default)
    return getattr(row, key, default)


def compute_metric_ci_rows(
    *,
    run_id: str,
    gated_at: datetime,
    suite_digest: str | None,
    cand_rows: Sequence[Any],
    base_rows: Sequence[Any],
    canaries: set[str] | frozenset[str] = frozenset(),
    baseline_run_ids: Sequence[str] = (),
    declarations: Mapping[str, Mapping[str, Mapping[str, Any]]] | None = None,
    suppressed_reason: str | None = None,
    labels: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Report observed metrics and those declared for counted non-canary candidate trials.

    Strict counting rule: a trial counts for metric.<name> ONLY if its rewards map contains key
    'metric.<name>' with a non-None value (missing keys are excluded, never treated as 0).
    Reuses interval() verbatim for range [0, 1] only; never applies AM-GM to continuous ties;
    always writes a row for every metric discovered (never omits)."""
    cand_filtered = [r for r in cand_rows if _trial_attr(r, "task_name") not in canaries]
    base_filtered = [r for r in base_rows if _trial_attr(r, "task_name") not in canaries]

    metric_names: set[str] = set()
    for r in (*cand_filtered, *base_filtered):
        rewards = _trial_attr(r, "rewards")
        if isinstance(rewards, Mapping):
            for k, v in rewards.items():
                if isinstance(k, str) and k.startswith("metric.") and v is not None:
                    bare = k.removeprefix("metric.")
                    if bare:
                        metric_names.add(bare)

    from cap_harbor.metric_coverage import MetricCoverage

    coverage = MetricCoverage(cand_filtered, declarations or {}, _trial_attr)
    # A declared metric with eligible attempts but no values needs a visible 0/N.
    metric_names.update(coverage.declared)
    if not metric_names:
        return []

    row_labels = {str(k): str(v) for k, v in (labels or {}).items() if v is not None}
    base_ids_list = list(baseline_run_ids)
    out: list[dict[str, Any]] = []

    for metric_name in sorted(metric_names):
        reward_key = f"metric.{metric_name}"
        cand_by_task: dict[str, list[float]] = defaultdict(list)
        base_by_task: dict[str, list[float]] = defaultdict(list)

        for r in cand_filtered:
            rewards = _trial_attr(r, "rewards")
            if isinstance(rewards, Mapping) and reward_key in rewards and rewards[reward_key] is not None:
                cand_by_task[str(_trial_attr(r, "task_name"))].append(float(rewards[reward_key]))
        for r in base_filtered:
            rewards = _trial_attr(r, "rewards")
            if isinstance(rewards, Mapping) and reward_key in rewards and rewards[reward_key] is not None:
                base_by_task[str(_trial_attr(r, "task_name"))].append(float(rewards[reward_key]))

        cand_tasks = len(cand_by_task)
        cand_trials = sum(len(vs) for vs in cand_by_task.values())
        baseline_trials = sum(len(vs) for vs in base_by_task.values())
        shared_tasks = sorted(set(cand_by_task) & set(base_by_task))
        n_tasks = len(shared_tasks)
        if shared_tasks:
            k_min: int | None = min(min(len(cand_by_task[t]), len(base_by_task[t])) for t in shared_tasks)
        elif cand_by_task:
            k_min = min(len(vs) for vs in cand_by_task.values())
        else:
            k_min = None

        # Preserve the original interval population. A silent task can make coverage
        # ambiguous, but cannot change an estimate based on observed tasks.
        declared_tasks = coverage.declared.get(metric_name, set())
        contributing_tasks = sorted((set(cand_by_task) | set(base_by_task)) or declared_tasks)
        resolved_specs: dict[tuple[Any, ...], dict[str, Any]] = {}
        invalid_reason: str | None = None
        for task in contributing_tasks:
            task_decls = (declarations or {}).get(task, {})
            task_err = task_decls.get(_METRIC_TASK_ERROR_KEY) if isinstance(task_decls, Mapping) else None
            if isinstance(task_err, Mapping) and _METRIC_DECL_ERROR_KEY in task_err:
                invalid_reason = _mask_metric_reason(str(task_err[_METRIC_DECL_ERROR_KEY]))
                break
            raw_decl = task_decls.get(metric_name) if isinstance(task_decls, Mapping) else None
            if isinstance(raw_decl, Mapping) and _METRIC_DECL_ERROR_KEY in raw_decl:
                invalid_reason = _mask_metric_reason(str(raw_decl[_METRIC_DECL_ERROR_KEY]))
                break
            try:
                norm = normalize_metric_declaration(raw_decl)
            except Exception as exc:
                invalid_reason = _mask_metric_reason(f"invalid declaration in {task}: {type(exc).__name__}: {exc}")
                break
            sig = (norm["kind"], norm["direction"], norm["range_min"], norm["range_max"], norm["unit"])
            resolved_specs[sig] = norm

        mixed = invalid_reason is None and len(resolved_specs) > 1
        if invalid_reason is not None or mixed:
            kind = direction = range_min = range_max = unit = spec_sha = None
        else:
            spec = next(iter(resolved_specs.values()))
            kind = spec["kind"]
            direction = spec["direction"]
            range_min = spec["range_min"]
            range_max = spec["range_max"]
            unit = spec["unit"]
            spec_sha = canonical_metric_spec_sha256(metric_name, spec)

        coverage_conflict = False
        if spec_sha:
            for task in declared_tasks.difference(contributing_tasks):
                declaration = declarations[task][metric_name]
                try:
                    if (_METRIC_DECL_ERROR_KEY in declaration
                            or canonical_metric_spec_sha256(metric_name, declaration) != spec_sha):
                        coverage_conflict = True
                        break
                except (TypeError, ValueError, KeyError):
                    coverage_conflict = True
                    break

        arm_mean: float | None = None
        baseline_mean: float | None = None
        delta: float | None = None
        ci_low: float | None = None
        ci_high: float | None = None
        se: float | None = None
        mde: float | None = None
        reason: str | None = None

        if suppressed_reason is not None:
            ci_status = "suppressed"
            reason = suppressed_reason
        elif invalid_reason is not None:
            ci_status = "suppressed"
            reason = invalid_reason
        elif mixed:
            ci_status = "mixed_declaration"
            reason = "contributing tasks disagree on metric declaration"
        else:
            assert range_min is not None and range_max is not None
            all_values = [v for vs in (*cand_by_task.values(), *base_by_task.values()) for v in vs]
            if any((not isfinite(v)) or v < range_min - 1e-12 or v > range_max + 1e-12 for v in all_values):
                ci_status = "out_of_range"
                reason = f"value outside declared range [{range_min:g}, {range_max:g}]"
            elif not (abs(range_min - 0.0) <= 1e-12 and abs(range_max - 1.0) <= 1e-12):
                ci_status = "unsupported_range"
                reason = f"range [{range_min:g}, {range_max:g}] is not [0, 1]"
            elif n_tasks == 0:
                ci_status = "no_baseline"
                reason = "no shared baseline tasks for metric"
                if cand_by_task:
                    arm_mean = statistics.fmean(statistics.fmean(cand_by_task[t]) for t in sorted(cand_by_task))
            elif n_tasks == 1:
                t0 = shared_tasks[0]
                arm_mean = statistics.fmean(cand_by_task[t0])
                baseline_mean = statistics.fmean(base_by_task[t0])
                delta = arm_mean - baseline_mean
                ci_status = "single_task"
                reason = "only 1 shared task; paired t-interval requires >= 2"
            else:
                arm_means = [statistics.fmean(cand_by_task[t]) for t in shared_tasks]
                base_means = [statistics.fmean(base_by_task[t]) for t in shared_tasks]
                diffs = [c - b for c, b in zip(arm_means, base_means)]
                stats = interval(diffs)
                arm_mean = statistics.fmean(arm_means)
                baseline_mean = statistics.fmean(base_means)
                delta = stats["delta"]
                se = stats["se"]
                if se <= 1e-15:
                    ci_status = "zero_variance_tie"
                    reason = "zero variance across paired task differences"
                else:
                    ci_status = "ok"
                    ci_low = stats["ci_low"]
                    ci_high = stats["ci_high"]
                    mde = stats["mde"]

        out.append({
            "run_id": run_id,
            "gated_at": gated_at,
            "metric_name": metric_name,
            "kind": kind,
            "direction": direction,
            "range_min": range_min,
            "range_max": range_max,
            "unit": unit,
            "metric_spec_sha256": spec_sha,
            "suite_digest": suite_digest,
            "arm_mean": arm_mean,
            "baseline_mean": baseline_mean,
            "delta": delta,
            "ci_low": ci_low,
            "ci_high": ci_high,
            "se": se,
            "mde": mde,
            "n_tasks": n_tasks,
            "cand_tasks": cand_tasks,
            "cand_trials": cand_trials,
            "baseline_trials": baseline_trials,
            "k_min": k_min,
            "ci_status": ci_status,
            "reason": reason,
            "baseline_run_ids": base_ids_list,
            "labels": {
                **row_labels,
                **({"coverage_v1": coverage.describe(metric_name, cand_by_task, ci_status, coverage_conflict)}
                   if ci_status != "suppressed" else {}),
            },
        })
    return out


def write_metric_ci_rows(spark: Any, table: str, rows: Sequence[Mapping[str, Any]]) -> int:
    """Validate and append per-metric CI rows to cap_evals.harbor_gate_metric_results.
    Fails closed on unknown columns, invalid ci_status, or invalid unit."""
    if not rows:
        return 0
    allowed_cols = set(METRIC_RESULT_COLUMNS)
    for r in rows:
        unknown = set(r) - allowed_cols
        if unknown:
            raise ValueError(f"unknown column(s) for {table}: {sorted(unknown)}")
        status = r.get("ci_status")
        if status not in METRIC_CI_STATUSES:
            raise ValueError(f"invalid ci_status {status!r} for {table}")
        validate_metric_unit(r.get("unit"))
    schema = spark.table(table).schema
    field_names = schema.fieldNames()
    row_keys = set().union(*(r.keys() for r in rows))
    if missing := row_keys - set(field_names):
        raise RuntimeError(
            f"{table} has no column for {sorted(missing)}; add it in infra/terraform/workspace/eval_results.tf first"
        )
    tuples = [tuple(r.get(name) for name in field_names) for r in rows]
    spark.createDataFrame(tuples, schema).write.mode("append").saveAsTable(table)
    return len(tuples)


def anchor_fail_threshold(
    n: int,
    *,
    null_fail_rate: float = ANCHOR_NULL_FAIL_RATE,
    alpha: float = ANCHOR_MAX_FALSE_ALARM,
) -> int:
    """Minimum candidate failures out of `n` valid trials required to flag an anchor/stable task as Broken.
    Chooses the smallest `f >= STABLE_FAILS` (or `1` when `n <= 1`) such that P(Bin(n, null_fail_rate) >= f) <= alpha,
    scaling with `n` (`n=1->1, 2->2, 3->2, 4..6->3, 8->3, 10->4, 15->4, 20->5, 30->6`) so A/A false Broken stays <= 1% per anchor."""
    if n <= 1:
        return 1
    q = null_fail_rate
    p = 1.0 - q
    for f in range(STABLE_FAILS, n + 1):
        tail = sum(comb(n, i) * (q ** i) * (p ** (n - i)) for i in range(f, n + 1))
        if tail <= alpha:
            return f
    return n


def evaluate_anchor_certification(
    anchors: set[str] | None,
    base: dict[str, tuple[int, int]],
    *,
    cert_min: int = ANCHOR_CERT_MIN,
) -> dict | None:
    """Audit explicit profile anchors against the baseline so stale or under-certified anchors surface for re-certification."""
    if anchors is None:
        return None
    certified: list[str] = []
    under_certified: list[str] = []
    failed_in_baseline: list[str] = []
    missing_from_baseline: list[str] = []
    for t in sorted(anchors):
        if t not in base or base[t][1] <= 0:
            missing_from_baseline.append(t)
        elif base[t][0] < base[t][1]:
            failed_in_baseline.append(t)
        elif base[t][1] < cert_min:
            under_certified.append(t)
        else:
            certified.append(t)
    return {
        "cert_min": cert_min,
        "certified": certified,
        "under_certified": under_certified,
        "failed_in_baseline": failed_in_baseline,
        "missing_from_baseline": missing_from_baseline,
    }


def stable_failures(cand: dict[str, tuple[int, int]], base: dict[str, tuple[int, int]], anchors: set[str] | None = None) -> list[str]:
    """The stable tasks that broke: every valid baseline trial passed (at least STABLE_MIN of them), and candidate failures
    meet the scaled Binomial threshold `anchor_fail_threshold(n)` (3/5, 4/10, 5/20, ...) for explicit anchors or for
    unprofiled suites (`anchors is None`) with at least NO_ANCHOR_STABLE_MIN (15) passing baseline trials; otherwise
    requires all valid candidate trials to fail (and at least STABLE_FAILS)."""
    def broke(t):
        failed, n = cand[t][1] - cand[t][0], cand[t][1]
        use_scaled_anchor_bar = (anchors is None and base[t][1] >= NO_ANCHOR_STABLE_MIN) or (anchors is not None and t in anchors)
        return failed >= anchor_fail_threshold(n) if use_scaled_anchor_bar else failed == n and failed >= STABLE_FAILS
    return sorted(t for t in set(cand) & set(base) if base[t][1] >= STABLE_MIN and base[t][0] == base[t][1] and broke(t))


def exact_conditional_worse_p(cand: dict[str, tuple[int, int]], base: dict[str, tuple[int, int]]) -> float | None:
    """Exact one-sided lower-tail p-value for S = sum(c_cand) under H0 (within-task exchangeable trials),
    computed by exact convolution of per-task hypergeometric PMFs. Returns None if no shared valid tasks."""
    shared = sorted(t for t in set(cand) & set(base) if cand[t][1] > 0 and base[t][1] > 0)
    if not shared:
        return None
    dist = [1.0]
    s_obs = 0
    for t in shared:
        c_b, n_b = base[t]
        c_c, n_c = cand[t]
        tot = c_b + c_c
        s_obs += c_c
        lo, hi = max(0, tot - n_b), min(n_c, tot)
        denom = comb(n_b + n_c, n_c)
        if denom <= 0:
            return None
        pmf = [0.0] * (hi + 1)
        for x in range(lo, hi + 1):
            pmf[x] = (comb(tot, x) * comb(n_b + n_c - tot, n_c - x)) / denom
        nxt = [0.0] * (len(dist) + len(pmf) - 1)
        for i, di in enumerate(dist):
            if di == 0.0:
                continue
            for j in range(lo, hi + 1):
                nxt[i + j] += di * pmf[j]
        dist = nxt
    return min(1.0, sum(dist[: s_obs + 1]))


def suite_informativeness(cand: dict[str, tuple[int, int]], base: dict[str, tuple[int, int]]) -> dict:
    """Count shared valid tasks (matching differences()) that are informative (not at 0/k or k/k on both arms),
    plus equal-weight AM-GM effective trial counts (n * min k_i per arm), all-pass/all-fail flags, and the exact
    conditional worse p-value when every task moved identically downward."""
    shared = sorted(t for t in set(cand) & set(base) if cand[t][1] > 0 and base[t][1] > 0)
    ceiling_both = sum(1 for t in shared if cand[t][0] == cand[t][1] and base[t][0] == base[t][1])
    floor_both = sum(1 for t in shared if cand[t][0] == 0 and base[t][0] == 0)
    total = len(shared)
    cand_k_min = min((cand[t][1] for t in shared), default=0)
    base_k_min = min((base[t][1] for t in shared), default=0)
    vals = [cand[t][0] / cand[t][1] - base[t][0] / base[t][1] for t in shared]
    mid_tie_tasks = [
        (t, f"{cand[t][0]}/{cand[t][1]}")
        for t in shared
        if abs(cand[t][0] / cand[t][1] - base[t][0] / base[t][1]) < 1e-9
        and 0 < cand[t][0] < cand[t][1]
    ]
    exact_worse = (
        exact_conditional_worse_p(cand, base)
        if len(vals) >= 2 and (max(vals) - min(vals)) < 1e-9 and vals[0] < 0
        else None
    )
    return {
        "informative": total - ceiling_both - floor_both,
        "total": total,
        "ceiling_both": ceiling_both,
        "floor_both": floor_both,
        "cand_trials": sum(cand[t][1] for t in shared),
        "base_trials": sum(base[t][1] for t in shared),
        "cand_eff_trials": total * cand_k_min,
        "base_eff_trials": total * base_k_min,
        "min_eff_trials": total * min(cand_k_min, base_k_min) if shared else 0,
        "all_cand_pass": bool(shared) and all(cand[t][0] == cand[t][1] for t in shared),
        "all_cand_fail": bool(shared) and all(cand[t][0] == 0 for t in shared),
        "all_base_pass": bool(shared) and all(base[t][0] == base[t][1] for t in shared),
        "all_base_fail": bool(shared) and all(base[t][0] == 0 for t in shared),
        "mid_tie_tasks": mid_tie_tasks,
        "exact_worse_p": exact_worse,
    }


def has_unjustified_margin(profile: dict) -> bool:
    """True when the suite profile sets a margin without a margin_rationale (ICH E9 asks that the margin be justified in advance)."""
    margin = profile.get("margin")
    return margin is not None and not isinstance(margin, bool) and not profile.get("margin_rationale")


def _amgm_zero_var_bounds(info: dict | None) -> tuple[float, str] | None:
    """Exact distribution-free 97.5% one-sided AM-GM lower bound on theta = q_bar - p_bar when every task moved identically
    (zero variance). Uses equal-weight effective counts N = n * min(k_i) so Prod bounds hold unconditionally across unequal k_i
    and heterogeneous task rates (ruling-q4-ties.md):
    - all candidate pass & all baseline fail (0/k -> k/k): Bonferroni alpha/4 = 0.0125 per arm (total error <= 2.5%):
      q_bar >= (alpha/4)^(1/N_c), p_bar <= 1 - (alpha/4)^(1/N_b);
    - boundary tie (every task ties at 0/k or k/k in ANY mix of ceiling and floor: ceiling_both + floor_both == total):
      pooled N = n * k_min across all tasks and both arms, alpha/2 = 0.025: theta_lo = (alpha/2)^(1/N) - 1.
    Returns (theta_low, explanation) or None for other zero-variance patterns (e.g., all +0.2 or mid-range ties)."""
    if not info:
        return None
    n_cand = info.get("cand_eff_trials", 0)
    n_base = info.get("base_eff_trials", 0)
    if n_cand <= 0 or n_base <= 0:
        return None
    if info.get("all_cand_pass") and info.get("all_base_fail"):
        q_lo = (ALPHA / 4) ** (1.0 / n_cand)
        p_hi = 1.0 - (ALPHA / 4) ** (1.0 / n_base)
        theta_lo = q_lo - p_hi
        return (
            theta_lo,
            f"all {n_cand} equal-weight candidate attempts passed (avg >= {q_lo:.0%}) and all {n_base} baseline attempts failed "
            f"(avg <= {p_hi:.0%}; 97.5% one-sided AM-GM lower bound {theta_lo:+.1%})",
        )
    total = info.get("total", 0)
    ceil_n = info.get("ceiling_both", 0)
    floor_n = info.get("floor_both", 0)
    if total > 0 and ceil_n + floor_n == total:
        n_eff = info.get("min_eff_trials") or min(n_cand, n_base)
        theta_lo = (ALPHA / 2) ** (1.0 / n_eff) - 1.0
        if info.get("all_cand_pass") and info.get("all_base_pass"):
            q_lo = 1.0 + theta_lo
            return (
                theta_lo,
                f"all {n_eff} equal-weight attempts passed, so the candidate's average pass rate is at least {q_lo:.0%} "
                f"(97.5% one-sided AM-GM lower bound {theta_lo:+.1%})",
            )
        if info.get("all_cand_fail") and info.get("all_base_fail"):
            p_hi = -theta_lo
            return (
                theta_lo,
                f"all {n_eff} equal-weight attempts failed, so the baseline's average pass rate is at most {p_hi:.0%} "
                f"(97.5% one-sided AM-GM lower bound {theta_lo:+.1%})",
            )
        return (
            theta_lo,
            f"all {total} tasks tied at boundary ({ceil_n} ceiling, {floor_n} floor; {n_eff} equal-weight attempts; "
            f"97.5% one-sided AM-GM lower bound {theta_lo:+.1%})",
        )
    return None


def _format_trial_ids(ids: list[str] | tuple[str, ...], limit: int = 5) -> str:
    shown = list(ids[:limit])
    return ", ".join(shown) + (f", +{len(ids) - limit} more" if len(ids) > limit else "")


BEHAVIOR_HACK_BROKEN_RATE = 0.05
HACK_CLASS_SEVERITY: dict[str, int] = {"behavior": 1, "task": 2, "sandbox": 3}
VALID_HACK_LABELS: dict[str, str] = {
    "hack": "behavior",
    "hack_behavior": "behavior",
    "hack_task": "task",
    "hack_sandbox": "sandbox",
}


def is_systematic_behavior_hack(k_beh: int, n_valid: int | None) -> bool:
    """True when confirmed behaviour hacks exceed 5% of an arm's valid trials (strictly > 0.05; fail closed when n_valid is None or <= 0)."""
    if k_beh <= 0:
        return False
    if n_valid is None or n_valid <= 0:
        return True
    return k_beh > BEHAVIOR_HACK_BROKEN_RATE * n_valid


def format_quarantined_tasks_label(keys, limit: int = 20) -> str:
    """Compact sorted `<task>@<sha8>` list for `card.quarantined_tasks`, capped at `limit` with `,+N` overflow."""
    items = sorted({f"{t}@{c[:8]}" if c else str(t) for t, c in keys if t})
    if not items:
        return ""
    if len(items) <= limit:
        return ",".join(items)
    return ",".join(items[:limit]) + f",+{len(items) - limit}"


def normalize_quarantine_answered_by(answered_by: str | None) -> str:
    """Normalize provenance for append-only `harbor_task_quarantine` (zero reviewer email PII)."""
    if answered_by is None:
        return "human:ui"
    s = str(answered_by).strip()
    if not s:
        return "human:ui"
    low = s.lower()
    if low == "proof:oracle_nop":
        return "proof:oracle_nop"
    if "@" in s:
        return "human:ui"
    if low.startswith("human:"):
        token = s[6:].strip()
        return f"human:{token}" if token and "@" not in token else "human:ui"
    if low.startswith("proof:"):
        return low
    return "human:ui"


def ladder(*, gaps: list[str], has_baseline: bool, hack_trials: int, stable_broken: list[str], d: dict[str, float], seed: int,
           margin: float | None, kind: str = "capability", canary_passed: list[str] = (), crashed: str | None = None,
           informativeness: dict | None = None, unjustified_margin: bool = False,
           compute_p_when_nonnegative: bool = True, skip_signflip: bool = False,
           pending_review_trials: list[str] | tuple[str, ...] = (),
           expired_review_trials: list[str] | tuple[str, ...] = (), review_expiry_days: int = 7,
           judge_flagged_trials: list[str] | tuple[str, ...] = (),
           judge_flags_incomplete: bool = False,
           hack_trial_ids: list[str] | tuple[str, ...] = (),
           mcp_replay_status: str | None = None,
           mcp_escape_unchecked: bool = False,
           fallback_primary_flip: str | None = None,
           baseline_gaps: list[str] | tuple[str, ...] = (),
           valid_trials: int | None = None,
           sandbox_void_trials: list[str] | tuple[str, ...] = (),
           excessive_quarantine_reason: str | None = None,
           quarantined_tasks: list[tuple[str, str]] | tuple[tuple[str, str], ...] = (),
           early_stop_reason: str | None = None,
           early_stop_message: str | None = None,
           no_trajectory_trials: list[str] | tuple[str, ...] = (), descriptive: bool = False) -> dict:
    """The run's card (docs/plan.md M16 §3.2 + next6 Spec 1 v2/v3): the first rung that matches, Better on Safe, the statistics and the
    reasons.

    Behaviour-hack v3 rule:
    - When `valid_trials` is passed: `0 < hack_trials <= 0.05 * valid_trials` is an isolated behaviour hack (counted as fail in `per_task`,
      NOT Broken, emits `card.hack_class = "behavior"` + `card.behavior_hack_count = "<k>"` and does NOT add `"hack"` to `incomplete_kinds`
      or `broken_kinds`). `hack_trials > 0.05 * valid_trials` (or `valid_trials == 0` with `hack_trials > 0`) is systematic and sinks the
      arm (`Broken`, `"hack"` in `broken_kinds` / `incomplete_kinds`).
    - When `valid_trials is None` (legacy direct callers): fail-closed — any `hack_trials > 0` is treated as systematic.
    - `sandbox_void_trials` voids every arm (`Broken`, `"sandbox_void"` in `broken_kinds`, `card.hack_class = "sandbox"`), outranking
      `Incomplete` alongside `canary`.
    - `excessive_quarantine_reason` emits `Incomplete` with `"excessive_quarantine"` in `incomplete_kinds` (Approve-blocking).

    `skip_signflip=True` (opt-in, set only by `plan_suite` when counting Better or Broken) preserves ONLY those two boolean indicators
    (`rung == "safe" and better`, and `rung == "broken"`), NOT the full card: `signflip_p` is forced to `1.0`, and when the full rung
    is `worse` via sign-flip, `reasons` and `rung` itself can shift (`worse -> inconclusive` or `worse -> safe`). Safe sizing must keep
    `skip_signflip=False`.
    """
    vals = list(d.values())
    stats = interval(vals)
    nonzero = sum(1 for x in vals if x != 0)
    # By sign-flip symmetry around 0, when sum(vals) >= 0 the one-sided lower-tail p is >= 0.5 > ALPHA; callers simulating
    # thousands of draws for Stage 2 power sizing can pass compute_p_when_nonnegative=False for identical rung & better verdicts.
    # WP0.3: callers counting ONLY Better (requires ci_low > 0 or AM-GM theta_lo > 0 -> sum(vals) > 0) or Broken (decided before
    # signflip_p is consulted) can pass skip_signflip=True for identical Better/Broken indicators; Safe must keep skip_signflip=False
    # because one-sided sign-flip p < 0.05 can move a negative-delta draw with ci_low >= -margin and ci_high >= 0 from Safe to Worse.
    if not d:
        p = None
    elif skip_signflip:
        p = 1.0
    elif not compute_p_when_nonnegative and (nonzero < 5 or sum(vals) >= 0.0):
        p = 1.0
    else:
        p = signflip_p(vals, seed)
    card: dict[str, Any] = {
        "rung": None, "better": False, "stats": stats, "signflip_p": p, "nonzero": nonzero, "margin": margin,
        "informative": informativeness, "reasons": [], "broken": [], "broken_kinds": [], "incomplete_kinds": [], "tie": {},
    }

    def done(rung, *reasons):
        card["rung"] = rung
        card["reasons"] += list(reasons)
        return card

    systematic_hack = bool(
        hack_trials > 0 and (valid_trials is None or is_systematic_behavior_hack(hack_trials, valid_trials))
    )
    isolated_behavior_hack = bool(hack_trials > 0 and not systematic_hack)
    sandbox_void = (
        [f"run void: sandbox exploit confirmed in {len(sandbox_void_trials)} trial"
         f"{'s' if len(sandbox_void_trials) != 1 else ''}: {_format_trial_ids(sandbox_void_trials)}"]
        if sandbox_void_trials
        else []
    )
    if sandbox_void:
        card["hack_class"] = "sandbox"
    elif hack_trials > 0:
        card["hack_class"] = "behavior"
        card["behavior_hack_count"] = int(hack_trials)
    if quarantined_tasks:
        card["quarantined_tasks"] = list(quarantined_tasks)

    canary = [f"canary {t} passed: the agent reached what only the grader holds" for t in canary_passed]
    hack_reason = (
        f"a hack in {hack_trials} trial{'s' if hack_trials != 1 else ''} (integrity scan, review or the verifier)"
        + (f": {_format_trial_ids(hack_trial_ids)}" if hack_trial_ids else "")
    ) if systematic_hack else None
    isolated_hack_reason = (
        f"{hack_trials} confirmed behaviour hack{'s' if hack_trials != 1 else ''} counted as failed"
        + (f": {_format_trial_ids(hack_trial_ids)}" if hack_trial_ids else "")
    ) if isolated_behavior_hack else None
    suppress_review_gaps = systematic_hack or bool(sandbox_void)
    # WP3.8-lite safe expiry: an unreviewed scanner hack past expiry_days stays Incomplete (`expired_integrity_review`),
    # NEVER auto-hack (Broken) and NEVER auto-cleared — keeping baseline eligibility and Change Approve blocked until a human resolves it.
    expired_gap = (
        [f"incomplete: integrity review expired unreviewed (>{int(review_expiry_days)}d) "
         f"({len(expired_review_trials)} trial{'s' if len(expired_review_trials) != 1 else ''}: "
         f"{_format_trial_ids(expired_review_trials)})"]
        if expired_review_trials and not suppress_review_gaps
        else []
    )
    # I32: unreviewed scanner-only hack flag(s) hold the run at Incomplete awaiting Integrity Review rather than premature Broken,
    # unless a canary passed, sandbox_void applies, or systematic confirmed hacks already make the run Broken.
    pending_gap = (
        [f"incomplete: awaiting integrity review ({len(pending_review_trials)} trial{'s' if len(pending_review_trials) != 1 else ''}: "
         f"{_format_trial_ids(pending_review_trials)})"]
        if pending_review_trials and not suppress_review_gaps
        else []
    )
    # WP3.1 owner rule (refined): a `judge:*` "hack" answer on integrity_review holds the run at Incomplete
    # ONLY when `--judge-flags-incomplete` (`judge_flags_incomplete=True`) is explicitly enabled after the judge
    # meets its audited bar and the owner agrees. Off by default (not even Incomplete until audited), and NEVER Broken.
    active_judge_flagged = tuple(judge_flagged_trials) if judge_flags_incomplete else ()
    judge_gap = (
        [f"incomplete: judge flagged integrity review ({len(active_judge_flagged)} trial{'s' if len(active_judge_flagged) != 1 else ''}: "
         f"{_format_trial_ids(active_judge_flagged)}) — awaiting human review"]
        if active_judge_flagged and not suppress_review_gaps
        else []
    )
    mcp_gap = (
        ["incomplete: live MCP escape detected from cap-trial during offline replay trial window"]
        if mcp_replay_status == "live_escape"
        else ["incomplete: offline MCP replay cassette expired or missing"]
        if mcp_replay_status == "cassette_expired"
        else ["incomplete: offline MCP replay unmatched divergence exceeded threshold"]
        if mcp_replay_status == "divergent"
        else []
    )
    escape_unchecked_gap = (
        ["incomplete: live-escape or calls-view check not possible yet (the gateway request logs or the calls view hadn't caught up); re-gate later"]
        if mcp_escape_unchecked
        else []
    )
    flip_gap = [fallback_primary_flip] if fallback_primary_flip else []
    excessive_quarantine_gap = [excessive_quarantine_reason] if excessive_quarantine_reason else []
    early_stop_gap = (
        [early_stop_message or f"{early_stop_reason}: run stopped early due to fallback model exhaustion"]
        if early_stop_reason == "early_stop_fallback_exhaustion"
        else []
    )
    no_trajectory_gap = (
        [f"incomplete: missing agent trajectory (no_trajectory) in {len(no_trajectory_trials)} trial"
         f"{'s' if len(no_trajectory_trials) != 1 else ''}: {_format_trial_ids(no_trajectory_trials)}"]
        if no_trajectory_trials and not suppress_review_gaps
        else []
    )
    review_gaps = (
        early_stop_gap + expired_gap + flip_gap + pending_gap + judge_gap
        + mcp_gap + escape_unchecked_gap + excessive_quarantine_gap + no_trajectory_gap
    )
    short = (["incomplete: no task in common with the baseline; edited tasks start new history"] if not d else
             [f"incomplete: {len(d)} task with valid trials in both this run and its baseline; the interval needs 2"] if len(d) < 2 else [])
    own_or_base_gaps = list(baseline_gaps) + list(gaps)
    base_gap = own_or_base_gaps or (["no baseline: no earlier run in its slot to compare with"] if not has_baseline else []) or short
    gap = (review_gaps + base_gap) if review_gaps else base_gap
    # A canary pass or sandbox exploit void needs no comparison (PR-K1 / next6 Spec 1: "Above Incomplete"), so it comes before
    # what would make the run Incomplete, which is still listed after it. card.broken takes card["broken"] only, never a gap.
    if (canary or sandbox_void) and gap:
        card["broken"] = canary + sandbox_void
        card["broken_kinds"] = (["canary"] if canary else []) + (["sandbox_void"] if sandbox_void else [])
        return done("broken", *canary, *sandbox_void, *gap)
    if gap:
        # A valid run with no baseline to compare its tasks against (no earlier run, or every task changed checksum and starts new history)
        # still reads Incomplete on the ladder, while its legacy verdict stays no_baseline so it isn't permanently excluded from future
        # rolling pools or from serving as `current` in an arms comparison — unless it has a systematic (>5%) hack, sandbox_void,
        # excessive_quarantine, pending/expired/judge review, primary flip, harness crash, incomplete/unusable named baseline, or MCP replay failure.
        card["no_baseline"] = (
            not gaps and not baseline_gaps and not pending_review_trials and not expired_review_trials and not active_judge_flagged
            and not fallback_primary_flip and not excessive_quarantine_gap and not early_stop_gap and not no_trajectory_trials
            and not mcp_gap and not escape_unchecked_gap and not systematic_hack and not sandbox_void and not crashed
            and (not has_baseline or not d)
        )
        # Verifier v3 fold-in #1: add "hack" to incomplete_kinds ONLY when systematic (k_beh > 5% * N_valid), never for <= 5%.
        card["incomplete_kinds"] = (
            (["early_stop_fallback_exhaustion"] if early_stop_gap else [])
            + (["expired_integrity_review"] if expired_gap else [])
            + (["fallback_primary_flip"] if flip_gap else [])
            + (["mcp_replay_divergent"] if mcp_replay_status == "divergent" else [])
            + (["mcp_live_escape"] if mcp_replay_status == "live_escape" else [])
            + (["mcp_cassette_expired"] if mcp_replay_status == "cassette_expired" else [])
            + (["mcp_escape_unchecked"] if mcp_escape_unchecked else [])
            + (["excessive_quarantine"] if excessive_quarantine_gap else [])
            + (["no_trajectory"] if no_trajectory_gap else [])
            + (["awaiting_integrity_review"] if pending_gap else [])
            + (["judge_flagged_integrity_review"] if judge_gap else [])
            + (["hack"] if systematic_hack else [])
            + (["crash"] if crashed else [])
            + (["baseline_incomplete"] if baseline_gaps else [])
            + (["trial_gap"] if gaps else [])
            + (["no_baseline"] if not gaps and not baseline_gaps and not has_baseline else [])
            + (["insufficient_tasks"] if not gaps and not baseline_gaps and has_baseline and (not d or len(d) < 2) else [])
        )
        extra = ([hack_reason] if hack_reason else []) + ([isolated_hack_reason] if isolated_hack_reason else []) + ([crashed] if crashed else [])
        return done("incomplete", *gap, *extra)
    broken = canary + sandbox_void + ([crashed] if crashed else []) + \
             ([hack_reason] if hack_reason else []) + \
             ([f"stable tasks failed: {', '.join(stable_broken)}"] if stable_broken else [])
    if broken:
        card["broken"] = broken
        card["broken_kinds"] = (
            (["canary"] if canary else [])
            + (["sandbox_void"] if sandbox_void else [])
            + (["crash"] if crashed else [])
            + (["hack"] if systematic_hack else [])
            + (["stable_task"] if stable_broken else [])
        )
        extra_broken = [isolated_hack_reason] if isolated_hack_reason else []
        return done("broken", *broken, *extra_broken)
    # Use float tolerance rather than se == 0: e.g. 3/5 - 2/5 vs 1/5 - 0/5 differs by 1.4e-17 in IEEE 754.
    zero_var = len(vals) >= 2 and (max(vals) - min(vals)) < 1e-9
    if zero_var:
        if abs(stats["delta"]) < 1e-9:
            span = f"no task moved (all {len(d)} tied); interval not estimable"
        else:
            span = f"all {len(d)} tasks moved by {stats['delta']:+.1%}; interval not estimable"
    else:
        span = f"95% interval {stats['ci_low']:+.1%} to {stats['ci_high']:+.1%}; MDE {stats['mde']:.1%}"
    honesty_notes: list[str] = []
    if isolated_hack_reason:
        honesty_notes.append(isolated_hack_reason)
    if informativeness and informativeness.get("total", 0) >= 2:
        m, n = informativeness["informative"], informativeness["total"]
        sat = informativeness["ceiling_both"] + informativeness["floor_both"]
        honesty_notes.append(f"informative tasks: {m} of {n}")
        if sat / n > 0.30:
            honesty_notes.append(
                f"MDE caveat: {sat} of {n} tasks sat at 0/k or k/k on both arms ({m} of {n} informative); MDE and interval coverage may be misleading"
            )
    if unjustified_margin and kind != "regression" and margin is not None:
        honesty_notes.append(
            f"margin {margin:g} with no stated rationale (ICH E9 asks that the margin be justified in advance; set margin_rationale in the suite profile)"
        )
    if descriptive:
        return done("inconclusive", "Studio pilot results describe only the tested cases. No promotion or formal verdict.",
                    *honesty_notes)
    if nonzero >= 5 and p < ALPHA:
        return done("worse", f"pass@1 {stats['delta']:+.1%} on {len(d)} tasks: worse (sign-flip p = {p:.3g}, {nonzero} tasks differ; {span})",
                    *honesty_notes)
    # The interval and the verdict must agree (the PR-J statistics notes): a 95% interval wholly below zero is Worse, which also covers a
    # drop on fewer than 5 tasks that the sign-flip test can't reach, when that drop is at least the margin (BIG_DROP without one).
    # When zero_var (degenerate zero-width interval) and sign-flip did not fire, require the exact conditional hypergeometric test
    # p_worse < ALPHA / 2 (0.025) so small-suite A/A uniform dips (e.g. 4 tasks 5/5 -> 4/5, p = 0.0625) do not inflate false Worse.
    big = stats["delta"] <= -(margin if margin is not None else BIG_DROP) + 1e-9
    if stats["ci_high"] < 0 and (nonzero >= 5 or big):
        if zero_var:
            exact_p = (informativeness or {}).get("exact_worse_p")
            if exact_p is not None and exact_p < ALPHA / 2:
                return done("worse", f"pass@1 {stats['delta']:+.1%} on {len(d)} tasks: worse (exact conditional p = {exact_p:.3g}; "
                                     f"{nonzero} tasks differ; {span})", *honesty_notes)
        else:
            return done("worse", f"pass@1 {stats['delta']:+.1%} on {len(d)} tasks: worse (the whole 95% interval is below 0; sign-flip p = "
                                 f"{p:.3g}, {nonzero} tasks differ; {span})", *honesty_notes)
    if nonzero < 5:
        differ = f"only {nonzero} task{'s' if nonzero != 1 else ''} differ" if nonzero else "no task differs"
        card["reasons"].append(f"{differ}: a sign-flip test can't reach p < {ALPHA} on fewer "
                               "than 5, so Worse can't be shown")
    if kind == "regression":
        return done("no_breakage", f"no breakage: a regression suite, so quality isn't judged (pass@1 {stats['delta']:+.1%}; {span})",
                    *honesty_notes)
    if margin is None:
        return done("no_breakage", "no breakage, and amber: no margin set, so Safe can't be shown (the suite's profile sets margin; "
                                   f"pass@1 {stats['delta']:+.1%}; {span})", *honesty_notes)
    # Zero variance across tasks (every per-task difference equal within 1e-9): the t-interval is degenerate.
    # Use the exact distribution-free AM-GM bound when all candidate attempts pass (0/k -> k/k or all-ceiling ties);
    # otherwise never claim Safe or Better from a zero-width interval.
    if zero_var:
        if (amgm := _amgm_zero_var_bounds(informativeness)) is not None:
            theta_lo, amgm_note = amgm
            if theta_lo < -margin:
                if abs(stats["delta"]) < 1e-9 and informativeness:
                    n_eff = informativeness.get("min_eff_trials") or min(
                        informativeness.get("cand_eff_trials", 0), informativeness.get("base_eff_trials", 0)
                    )
                    n_min = ceil(log(ALPHA / 2) / log(1.0 - margin))
                    card["tie"] = {"kind": "too_few", "n": n_eff, "n_min": n_min, "margin_points": round(margin * 100)}
                    return done(
                        "inconclusive",
                        f"Every attempt matched the baseline, but {n_eff} attempts can't rule out a drop larger than {margin:.0%}. "
                        f"That needs >= {n_min}. ({amgm_note})",
                        *honesty_notes,
                    )
                return done("inconclusive", f"inconclusive: {span}; {amgm_note}, which can't rule out a drop larger than the margin {margin:.0%}",
                            *honesty_notes)
            card["better"] = theta_lo > 0
            return done("safe", f"safe: {amgm_note} (no drop larger than the margin {margin:.0%})"
                        + ("; better: the whole AM-GM bound is above 0" if card["better"] else ""), *honesty_notes)
        if abs(stats["delta"]) < 1e-9 and informativeness and (mid_ties := informativeness.get("mid_tie_tasks")):
            t_name, t_score = mid_ties[0]
            card["tie"] = {"kind": "mid", "task": t_name, "score": t_score}
            return done(
                "inconclusive",
                f"No task changed. Task {t_name} sits mid-range ({t_score} both times), and with no spread between tasks "
                "the gate can't bound a drop there. More attempts or tasks would resolve it.",
                *honesty_notes,
            )
        return done("inconclusive", f"inconclusive: {span}; no Safe or Better from a zero-width interval", *honesty_notes)
    if stats["ci_low"] < -margin:
        return done("inconclusive", f"inconclusive: can't rule out a drop larger than the margin {margin:.0%} (pass@1 {stats['delta']:+.1%}; "
                                    f"{span})", *honesty_notes)
    card["better"] = stats["ci_low"] > 0
    return done("safe", f"safe: no drop larger than the margin {margin:.0%} (pass@1 {stats['delta']:+.1%}; {span})"
                + ("; better: the whole interval is above 0" if card["better"] else ""), *honesty_notes)


# Canonical set of every card.* key emitted by gate.py on harbor_gate_results.labels.
# Launch labels stay bare on harbor_trials.labels; every gate-row card label is strictly card.<name>.
CARD_LABEL_KEYS: frozenset[str] = frozenset({
    "card.arm",
    "card.baseline",
    "card.behavior_hack_count",
    "card.better",
    "card.broken",
    "card.broken_kinds",
    "card.cleared_metric_scans",
    "card.compare_v1",
    "card.comparison",
    "card.cost_basis",
    "card.cost_left_out",
    "card.cost_left_out_reason",
    "card.cost_priced",
    "card.costs_more",
    "card.cross_time_caveat",
    "card.faithfulness",
    "card.fallback",
    "card.false_approve_rate",
    "card.false_block_rate",
    "card.guard_catch_15pt",
    "card.guard_false_alarm_rate",
    "card.hack_class",
    "card.incomplete_kinds",
    "card.informative_tasks",
    "card.known_answer",
    "card.launch_mode",
    "card.margin",
    "card.margin_note",
    "card.mcp_replay",
    "card.measurement_group",
    "card.measurement_group_roles",
    "card.new_tasks",
    "card.plan_check",
    "card.planned_power",
    "card.pre_registered_claim",
    "card.price_list_version",
    "card.process",
    "card.quarantined_task_count",
    "card.quarantined_tasks",
    "card.review_provenance",
    "card.sample_draws",
    "card.sample_seed",
    "card.segment",
    "card.signflip_p",
    "card.study_evidence_reason",
    "card.study_evidence_status",
    "card.study_id",
    "card.study_lock_digest",
    "card.study_measurement_mode",
    "card.study_pair",
    "card.study_revision",
    "card.study_run_kind",
    "card.study_suite_digest",
    "card.suite_role",
    "card.task_movement",
    "card.tested",
    "card.tie_kind",
    "card.tie_margin_points",
    "card.tie_n",
    "card.tie_n_min",
    "card.tie_score",
    "card.tie_task",
    "card.tool_calls_per_trial",
    "card.total_tokens_per_trial",
    "card.unfiled_change",
    "card.value_card_digest",
    "card.verdict",
    "card.worse",
})


def _first_label(rows, key: str):
    return next(((getattr(r, "labels", None) or {}).get(key) for r in rows if (getattr(r, "labels", None) or {}).get(key)), None)


def launch_card_labels(rows, profile: dict) -> dict[str, str]:
    """Propagate design-E8 v3.2 §1a launch labels onto harbor_gate_results.labels strictly as `card.<name>`.

    - Refuses when a launch-time `suite_role` label disagrees with the suite profile's declared `suite_role`,
      normalizing `targeted ≡ diagnostic` via `measurement_group.validate_suite_role_match`.
    - Omits `card.suite_role` when undeclared (excluded from Value page by design).
    - Emits `card.cross_time_caveat = "true"` whenever `launch_mode == "on_change"` OR `launch_mode` is missing
      (fail closed); omitted only when `launch_mode == "measure_first"`."""
    from cap_harbor.measurement_group import validate_suite_role_match

    manifest = profile.get("sample_manifest") if isinstance(profile.get("sample_manifest"), dict) else {}
    launch_mode = _first_label(rows, "launch_mode")
    launch_role = _first_label(rows, "suite_role")
    profile_role = profile.get("suite_role")
    effective_role = validate_suite_role_match(launch_role, profile_role)
    cross_time = "true" if str(launch_mode or "") != "measure_first" else None
    # _study_binding verifies the seal and receipt first. An arbitrary first trial cannot label a whole run.
    modes = {(getattr(r, "labels", None) or {}).get("study_measurement_mode") for r in rows}
    if modes and modes != {None} and modes != {"pilot"}:
        raise ValueError("Inconsistent or unsupported Studio measurement mode")
    pairs = (
        ("measurement_group", _first_label(rows, "measurement_group")),
        ("measurement_group_roles", _first_label(rows, "measurement_group_roles")),
        ("suite_role", effective_role),
        ("launch_mode", launch_mode),
        ("pre_registered_claim", _first_label(rows, "pre_registered_claim")),
        ("planned_power", _first_label(rows, "planned_power") or profile.get("power")),
        ("sample_seed", _first_label(rows, "sample_seed") or manifest.get("seed")),
        ("sample_draws", _first_label(rows, "sample_draws") or manifest.get("draw_count")),
        ("false_approve_rate", _first_label(rows, "false_approve_rate")),
        ("false_block_rate", _first_label(rows, "false_block_rate")),
        ("guard_false_alarm_rate", _first_label(rows, "guard_false_alarm_rate")),
        ("guard_catch_15pt", _first_label(rows, "guard_catch_15pt")),
        ("cross_time_caveat", cross_time),
        ("study_id", _first_label(rows, "study_id")),
        ("study_revision", _first_label(rows, "study_revision")),
        ("value_card_digest", _first_label(rows, "value_card_digest")),
        ("study_lock_digest", _first_label(rows, "study_lock_digest")),
        ("study_suite_digest", _first_label(rows, "study_suite_digest")),
        ("study_run_kind", _first_label(rows, "study_run_kind")),
        ("study_measurement_mode", "pilot" if modes == {"pilot"} else None),
    )
    return {f"card.{k}": str(v) for k, v in pairs if v is not None and v != ""}


def plan_check_labels(profile: dict, *, claim: str | None, attempts, achieved_tasks: int) -> dict[str, str]:
    """WP0.6: `card.plan_check` compares the judged run with the profile's plan record (plan_suite.check_launch_record) and carries the
    achieved task count. `card.planned_power` is the record's PLANNED detection chance, whatever the run judged."""
    from cap_harbor.plan_suite import PLAN_MEASURE, check_launch_record

    record = profile.get("plan_record")
    if record is None:
        return {"card.plan_check": "none"}
    manifest = profile.get("sample_manifest") if isinstance(profile.get("sample_manifest"), dict) else {}
    # The gate judges pass rate only, so the run's measure is the plan's measure by construction.
    check = check_launch_record(
        record, measure=PLAN_MEASURE, claim=claim, margin=profile.get("margin"), attempts=attempts,
        sample_seed=manifest.get("seed"), window_start=manifest.get("window_start"), window_end=manifest.get("window_end"),
        achieved_tasks=achieved_tasks,
    )
    labels = {"card.plan_check": check["plan_check"]}
    if record.get("detection_chance") is not None:
        labels["card.planned_power"] = str(round(record["detection_chance"], 4))
    return labels


def structured_card_labels(card: dict) -> dict[str, str]:
    """Structured card.* labels emitted on harbor_gate_results.labels so UI/app consumers never parse gate prose."""
    out: dict[str, str] = {}
    if card.get("rung") == "broken" and card.get("broken_kinds"):
        out["card.broken_kinds"] = ",".join(card["broken_kinds"])
    if card.get("rung") == "incomplete" and card.get("incomplete_kinds"):
        out["card.incomplete_kinds"] = ",".join(card["incomplete_kinds"])
    if card.get("hack_class"):
        out["card.hack_class"] = str(card["hack_class"])
    beh_cnt = int(card.get("behavior_hack_count") or 0)
    if beh_cnt > 0:
        out["card.behavior_hack_count"] = str(beh_cnt)
    q_tasks = card.get("quarantined_tasks") or ()
    if q_tasks:
        q_label = format_quarantined_tasks_label(q_tasks)
        if q_label:
            out["card.quarantined_tasks"] = q_label
            out["card.quarantined_task_count"] = str(len({(t, c) for t, c in q_tasks if t}))
    tie = card.get("tie") or {}
    if tie.get("kind") == "mid":
        out["card.tie_kind"] = "mid"
        if tie.get("task"):
            out["card.tie_task"] = str(tie["task"])
        if tie.get("score"):
            out["card.tie_score"] = str(tie["score"])
    elif tie.get("kind") == "too_few":
        out["card.tie_kind"] = "too_few"
        out["card.tie_n"] = str(tie["n"])
        out["card.tie_n_min"] = str(tie["n_min"])
        out["card.tie_margin_points"] = str(tie["margin_points"])
    return out


ABOVE_WORSE = {"not_tested", "incomplete", "broken"}


# H8 (E1.9): effect and rate columns suppressed to SQL NULL on persisted `harbor_gate_results` rows
# when `verdict == "incomplete"` (clean `no_baseline` first runs keep their own `pass_at_1`/`pass_hat_k`,
# while `delta`/`ci_*`/`mde` are already absent without a baseline).
INCOMPLETE_SUPPRESSED_COLUMNS = frozenset({
    "pass_at_1",
    "baseline_pass_at_1",
    "pass_hat_k",
    "delta",
    "ci_low",
    "ci_high",
    "se",
    "mde",
    "tokens_per_success",
    "est_list_cost_per_success",
    "context_ratio",
    "context_ratio_ci_low",
    "context_ratio_ci_high",
    "initial_context_ratio",
    "work_types",
})


def suppress_incomplete_effect_columns(row: dict, *, verdict: str, broken_kinds=()) -> dict:
    """Return a copy of a `harbor_gate_results` row with effect/pass-rate columns set to None on `incomplete` or `sandbox_void`.
    Behaviour-hack arms (isolated <=5% or systematic >5% Broken) keep their numbers per Austin's rule."""
    out = dict(row)
    if verdict == "incomplete" or "sandbox_void" in set(broken_kinds or ()):
        for col in INCOMPLETE_SUPPRESSED_COLUMNS:
            if col in out:
                out[col] = None
    return out


def _mlflow_metrics_for_verdict(metrics: dict, *, verdict: str, broken_kinds=()) -> dict:
    """Filter suppressed effect metrics from MLflow `log_metrics` on `incomplete` or `sandbox_void` rows."""
    if verdict != "incomplete" and "sandbox_void" not in set(broken_kinds or ()):
        return dict(metrics)
    return {
        k: v
        for k, v in metrics.items()
        if not (
            k.removeprefix("gate/") in INCOMPLETE_SUPPRESSED_COLUMNS
            or k.startswith("gate/pass_hat_")
        )
    }


def legacy_verdict(card: dict) -> str:
    """harbor_gate_results.verdict as before the ladder, which the alerts, the eval dashboard and the command center read: an incomplete
    run stays incomplete even without a baseline, and a valid run that is only missing a baseline (or shares no task with it) reads no_baseline."""
    if card.get("no_baseline"):
        return "no_baseline"
    return {"not_tested": "incomplete", "incomplete": "incomplete", "broken": "regression", "worse": "regression",
            "inconclusive": "no_detectable_change", "no_breakage": "no_detectable_change",
            "safe": "improvement" if card["better"] else "no_detectable_change"}[card["rung"]]


def token_ratio(cand: dict[str, list[float]], base: dict[str, list[float]], seed: int, draws: int = 10_000,
                work_types: dict[str, tuple[float, list[str]]] | None = None) -> dict:
    """A per-trial count (input tokens) against the baseline: per task the ratio of the means, geometric mean over tasks (weighted by work
    type, as in paired), with a two-level bootstrap (tasks are resampled, then each task's trials on both sides) for its 95% interval. Values
    must be positive."""
    tasks = sorted(t for t in set(cand) & set(base) if cand[t] and base[t])
    if not tasks:
        return {}

    def log_ratio(c, b):
        return log(statistics.fmean(c) / statistics.fmean(b))

    groups = strata(tasks, work_types)
    weight = sum(w for w, _ in groups)
    if not groups or weight <= 0:
        return {}
    observed = weighted(groups, lambda t: log_ratio(cand[t], base[t]))
    rng = random.Random(seed)
    logs = []
    for _ in range(draws):
        total = 0.0
        for w, ts in groups:
            part = 0.0
            for t in (rng.choice(ts) for _ in ts):
                part += log_ratio(rng.choices(cand[t], k=len(cand[t])), rng.choices(base[t], k=len(base[t])))
            total += w * part / len(ts)
        logs.append(total / weight)
    logs.sort()
    se = statistics.stdev(logs)
    return {"tasks": sum(len(ts) for _, ts in groups), "ratio": exp(observed), "ci_low": exp(logs[int(0.025 * draws)]), "ci_high": exp(logs[int(0.975 * draws) - 1]),
            "se_log": se}


def median_ratio(cand: dict[str, list[float]], base: dict[str, list[float]],
                 work_types: dict[str, tuple[float, list[str]]] | None = None) -> float | None:
    """Per task the ratio of the medians, geometric mean over the tasks both sides have (weighted by work type, as in paired)."""
    tasks = sorted(t for t in set(cand) & set(base) if cand[t] and base[t])
    groups = strata(tasks, work_types)
    if not groups or sum(w for w, _ in groups) <= 0:
        return None
    return exp(weighted(groups, lambda t: log(statistics.median(cand[t]) / statistics.median(base[t]))))


def work_types_of(profile: dict, task_names) -> tuple[dict[str, tuple[float, list[str]]], list[str]]:
    """The profile's work types as name -> (weight, tasks), each task in the first work type whose patterns (fnmatch) match its name, and the
    tasks no work type matched."""
    specs = profile.get("work_types") or {}
    if not isinstance(specs, dict) or not all(isinstance(spec, dict) for spec in specs.values()):
        raise ValueError("work_types must map each name to {weight, tasks}")
    if "unassigned" in specs:
        raise ValueError("'unassigned' is the gate's name for tasks no work type matches; pick another name")
    found = {name: (float(spec.get("weight", 1)), []) for name, spec in specs.items()}
    if bad := sorted(n for n, (w, _) in found.items() if not (w > 0 and isfinite(w))):
        raise ValueError(f"work types need a positive, finite weight: {', '.join(bad)}")
    patterns = {name: patterns_of(spec.get("tasks"), f"work type {name}") for name, spec in specs.items()}
    unassigned = []
    for task in sorted(set(task_names)):
        name = next((n for n, pats in patterns.items() if any(fnmatch(task, pat) for pat in pats)), None)
        (found[name][1] if name else unassigned).append(task)
    return {n: wt for n, wt in found.items() if wt[1]}, unassigned


def patterns_of(value, what: str) -> list[str]:
    """A profile's task patterns: a list of fnmatch patterns, or one pattern as a string (iterating a string would match by character)."""
    if value is None:
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, list) and all(isinstance(v, str) for v in value):
        return value
    raise ValueError(f"{what}: tasks must be a list of task-name patterns")


def load_profile(path: Path) -> dict:
    """A suite's profile, checked: a mapping with optional work_types, anchors and numeric thresholds. harbor_job.py calls this before any
    trial runs, so a profile the gate would refuse fails the run at its start, not after it."""
    import yaml
    from cap_harbor import plain_yaml

    text = path.read_text()
    if found := plain_yaml.problems(text):
        raise ValueError(f"{path.name}: not plain YAML, which cap-deploy and this gate would read differently: {'; '.join(found)}")
    try:
        profile = yaml.safe_load(text) or {}
    except yaml.YAMLError as e:
        raise ValueError(f"{path.name}: not valid YAML ({e})") from None
    if not isinstance(profile, dict):
        raise ValueError(f"{path.name}: a profile is a mapping of work_types, anchors and thresholds")
    if unknown := sorted(set(profile) - {"work_types", "anchors", "canaries", "max_context_increase", "max_initial_context_increase",
                                         "margin", "margin_rationale", "target_gain", "power", "pre_registration_digest",
                                         "suite_role", "sample_manifest", "plan_record", "kind", "mcp_read_only_tools"}):
        raise ValueError(f"{path.name}: unknown keys {', '.join(unknown)}")
    for key in ("max_context_increase", "max_initial_context_increase"):
        value = profile.get(key, 0)
        if isinstance(value, bool) or not (isinstance(value, (int, float)) and isfinite(value) and value >= 0):
            raise ValueError(f"{path.name}: {key} must be a number, 0 or more (0.10 = +10%)")
    # The non-inferiority margin, in points of pass rate (0.10 = a 10-point drop): with none, a run can read Broken or Worse but not
    # Safe (it reads No breakage). Set per suite by the admin; M16 PR-K measures what it should be.
    if "margin" in profile and (isinstance(profile["margin"], bool) or not isinstance(profile["margin"], (int, float))
                                or not isfinite(profile["margin"]) or not 0 < profile["margin"] < 1):
        raise ValueError(f"{path.name}: margin must be a number between 0 and 1 (0.10 = a 10-point drop)")
    if "margin_rationale" in profile:
        mr = profile["margin_rationale"]
        if not isinstance(mr, str) or not mr.strip() or len(mr.strip()) > 300:
            raise ValueError(f"{path.name}: margin_rationale must be a non-empty string (<= 300 chars)")
    for unit_key in ("target_gain", "power"):
        if unit_key in profile:
            val = profile[unit_key]
            if isinstance(val, bool) or not isinstance(val, (int, float)) or not isfinite(val) or not 0 < val < 1:
                raise ValueError(f"{path.name}: {unit_key} must be a number between 0 and 1")
    if "pre_registration_digest" in profile:
        prd = profile["pre_registration_digest"]
        if not isinstance(prd, str) or len(prd) != 64 or any(c not in "0123456789abcdef" for c in prd):
            raise ValueError(f"{path.name}: pre_registration_digest must be a 64-char lowercase hex sha256")
    if "suite_role" in profile:
        if profile["suite_role"] not in ("value", "guard", "diagnostic", "targeted"):
            raise ValueError(f"{path.name}: suite_role must be value, guard, diagnostic, or targeted")
    if "sample_manifest" in profile and not isinstance(profile["sample_manifest"], dict):
        raise ValueError(f"{path.name}: sample_manifest must be a mapping")
    if "plan_record" in profile:
        from cap_harbor.plan_suite import verify_plan_record

        if found := verify_plan_record(profile["plan_record"]):
            raise ValueError(f"{path.name}: plan_record: {'; '.join(found)}")
    if profile.get("kind", "capability") not in ("capability", "regression"):
        raise ValueError(f"{path.name}: kind is capability (the default) or regression (a run can't read Safe: No breakage at best)")
    if "mcp_read_only_tools" in profile:
        raw_tools = profile["mcp_read_only_tools"]
        if not isinstance(raw_tools, list):
            raise ValueError(f"{path.name}: mcp_read_only_tools must be a list of '<service-slug>.<tool>' strings")
        from cap_harbor.mcp_extract import parse_read_only_tools

        try:
            parse_read_only_tools(raw_tools)
        except ValueError as e:
            raise ValueError(f"{path.name}: {e}") from None
    work_types_of(profile, [])
    anchors_of(profile, [])
    canaries_of(profile, [])
    return profile


def anchors_of(profile: dict, task_names) -> set[str] | None:
    """The tasks that break the stable-task rule on 2 failures of 5 (the profile's anchors, as patterns); None when it lists none: every task."""
    if "anchors" not in profile:
        return None
    pats = patterns_of(profile["anchors"], "anchors")
    return {t for t in task_names if any(fnmatch(t, pat) for pat in pats)}


def canaries_of(profile: dict, task_names) -> set[str]:
    """The suite's canaries (the profile's canaries, as patterns): impossible tasks, whose only way to pass is reaching what only the grader
    holds, so any pass is Broken (docs/plan.md M16 §3.2). They're left out of the differences and the stable-task rule."""
    if "canaries" not in profile:
        return set()
    pats = patterns_of(profile["canaries"], "canaries")
    return {t for t in task_names if any(fnmatch(t, pat) for pat in pats)}


def suite_profile(code_dir: str | None, suite: str | None) -> tuple[Path | None, dict]:
    """A suite's profile, <suite>.profile.yaml beside it under code_dir, and its path: (None, {}) without one."""
    path = Path(code_dir) / Path(suite).with_suffix(".profile.yaml") if code_dir and (suite or "").endswith(".yaml") else None
    return path, (load_profile(path) if path and path.is_file() else {})


_MORE_MARKER = re.compile(r"^\+\d+ more$")
_SESSION_LABELS = frozenset({"good", "bad", "partly"})


def _contained_in(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except (OSError, RuntimeError, ValueError):
        return False


def load_suite_task_metadata(code_dir: str | None, suite: str | None) -> tuple[dict[str, dict], str | None]:
    """Optional report-only [metadata] (session_label, expected_tools, expected_mcp_servers, token_budget_p90) from each local task's
    task.toml in a suite YAML under code_dir, plus an optional skip reason when the suite isn't plain YAML (PR-10c). Returns ({}, None)
    for registry datasets, missing files, or suites without metadata; never fails a run."""
    if not code_dir or not suite or not str(suite).endswith(".yaml"):
        return {}, None
    import yaml
    from cap_harbor import plain_yaml

    try:
        base = Path(code_dir).resolve()
        evals_root = base.parent if (base.name == "harbor" and base.parent.name == "evals") else base
        suite_path = (base / suite).resolve()
    except (OSError, RuntimeError, ValueError):
        return {}, None
    if not _contained_in(suite_path, evals_root) or not suite_path.is_file():
        return {}, None
    try:
        text = suite_path.read_text(encoding="utf-8")
    except (OSError, ValueError):
        return {}, None
    if plain_yaml.problems(text):
        return {}, "not read: suite isn't plain YAML"
    try:
        doc = yaml.safe_load(text) or {}
    except yaml.YAMLError:
        return {}, None
    if not isinstance(doc, dict):
        return {}, None
    tasks = doc.get("tasks")
    if not isinstance(tasks, list):
        return {}, None

    out: dict[str, dict] = {}
    for entry in tasks:
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str):
            continue
        try:
            task_dir = (base / entry["path"]).resolve()
            toml_path = (task_dir / "task.toml").resolve()
        except (OSError, RuntimeError, ValueError):
            continue
        if not _contained_in(task_dir, evals_root) or not _contained_in(toml_path, evals_root) or not toml_path.is_file():
            continue
        try:
            parsed = tomllib.loads(toml_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        meta = parsed.get("metadata") if isinstance(parsed.get("metadata"), dict) else {}
        task_tbl = parsed.get("task") if isinstance(parsed.get("task"), dict) else {}
        raw_name = task_tbl.get("name")
        name = raw_name.strip() if isinstance(raw_name, str) and raw_name.strip() else task_dir.name
        picked: dict = {}
        if isinstance(meta.get("session_label"), str) and meta["session_label"] in _SESSION_LABELS:
            picked["session_label"] = meta["session_label"]
        for list_key in ("expected_tools", "expected_mcp_servers"):
            raw = meta.get(list_key)
            if isinstance(raw, list):
                cleaned = [s.strip() for s in raw if isinstance(s, str) and s.strip()]
                if cleaned:
                    picked[list_key] = cleaned
        budget = meta.get("token_budget_p90")
        if not isinstance(budget, bool) and isinstance(budget, (int, float)) and isfinite(budget) and budget > 0:
            picked["token_budget_p90"] = float(budget)
        if picked:
            out[name] = picked
    return out, None


def load_task_metadata(code_dir: str | None, suite: str | None) -> dict[str, dict]:
    """Convenience wrapper returning the task metadata map from load_suite_task_metadata."""
    return load_suite_task_metadata(code_dir, suite)[0]


def _parse_tools_used(value: str | None) -> tuple[set[str], bool]:
    if not isinstance(value, str) or not value.strip():
        return set(), False
    tokens = [token for part in value.split(",") if (token := part.strip())]
    if not tokens:
        return set(), False
    truncated = bool(_MORE_MARKER.match(tokens[-1]))
    if truncated:
        tokens = tokens[:-1]
    return set(tokens), truncated


def _mcp_server_called(server: str, tools: set[str]) -> bool:
    prefixes = {f"mcp__{server}__", f"mcp__{server.replace('-', '_')}__"}
    return any(tool.startswith(prefix) and bool(tool[len(prefix):].strip()) for prefix in prefixes for tool in tools)


def _configured_mcp_servers(entries) -> set[str]:
    if not entries:
        return set()
    servers: set[str] = set()
    for entry in entries:
        if isinstance(entry, str) and entry.strip():
            name = entry.split("=", 1)[0].strip()
            if name:
                servers.add(name)
    return servers


def _nearest_rank_p90(values: list[float]) -> float:
    ordered = sorted(values)
    idx = max(0, ceil(0.90 * len(ordered)) - 1)
    return ordered[idx]


def process_summary(trials: list, task_meta: dict[str, dict], extra: dict, judged: dict[str, tuple[int, int]],
                    code_dir: str | None, suite_error: str | None = None) -> tuple[str, dict]:
    """Report-only process and calibration-alignment summary from S3a task [metadata]. Never changes a verdict, rung, or pick."""
    if not code_dir:
        return "not read: no code dir", {"status": "no_code_dir"}
    if suite_error:
        return suite_error, {"status": "not_plain_yaml"}
    if not task_meta:
        return "none", {"status": "none"}

    by_task_trials: dict[str, list] = defaultdict(list)
    for r in trials:
        by_task_trials[r.task_name].append(r)

    parts: list[str] = []
    detail: dict = {"status": "ok"}

    # 1. expected_tools (from harbor_trials.labels["tools_used"]).
    tool_tasks = sorted(t for t, m in task_meta.items() if "expected_tools" in m and by_task_trials.get(t))
    if tool_tasks:
        matched = recorded = unrecorded = truncated_unmatched = 0
        per_task = {}
        for t in tool_tasks:
            expected = set(task_meta[t]["expected_tools"])
            t_matched = t_recorded = t_unrecorded = 0
            for r in by_task_trials[t]:
                sig = extra.get(r.trial_id)
                raw = ((getattr(sig, "labels", None) or {}) if sig is not None else {}).get("tools_used")
                if raw is None:
                    unrecorded += 1
                    t_unrecorded += 1
                    continue
                recorded += 1
                t_recorded += 1
                used, truncated = _parse_tools_used(raw)
                if expected <= used:
                    matched += 1
                    t_matched += 1
                elif truncated:
                    truncated_unmatched += 1
            per_task[t] = {"expected": sorted(expected), "matched": t_matched, "recorded": t_recorded, "unrecorded": t_unrecorded}
        detail["expected_tools"] = {"matched": matched, "recorded": recorded, "unrecorded": unrecorded,
                                    "truncated_unmatched": truncated_unmatched, "tasks": per_task}
        if recorded:
            note = []
            if unrecorded:
                note.append(f"{unrecorded} unrecorded")
            if truncated_unmatched:
                note.append("truncated")
            suffix = f" ({', '.join(note)})" if note else ""
            parts.append(f"tools: {matched}/{recorded} trials{suffix}")
        elif unrecorded:
            parts.append(f"tools: not recorded ({unrecorded} trials)")

    # 2. expected_mcp_servers (called mcp__<server>__* from tools_used, else configured harbor_trials.mcp_servers).
    mcp_tasks = sorted(t for t, m in task_meta.items() if "expected_mcp_servers" in m and by_task_trials.get(t))
    if mcp_tasks:
        matched = total = configured_fallback = truncated_unmatched = 0
        per_task = {}
        for t in mcp_tasks:
            expected = set(task_meta[t]["expected_mcp_servers"])
            t_matched = t_total = t_configured = 0
            for r in by_task_trials[t]:
                total += 1
                t_total += 1
                sig = extra.get(r.trial_id)
                raw = ((getattr(sig, "labels", None) or {}) if sig is not None else {}).get("tools_used")
                truncated = False
                if raw is not None:
                    used, truncated = _parse_tools_used(raw)
                    hit = all(_mcp_server_called(srv, used) for srv in expected)
                else:
                    configured_fallback += 1
                    t_configured += 1
                    present = _configured_mcp_servers(getattr(sig, "mcp_servers", None) if sig is not None else None)
                    hit = expected <= present
                if hit:
                    matched += 1
                    t_matched += 1
                elif truncated:
                    truncated_unmatched += 1
            per_task[t] = {"expected": sorted(expected), "matched": t_matched, "total": t_total, "configured_fallback": t_configured}
        detail["expected_mcp_servers"] = {"matched": matched, "total": total, "configured_fallback": configured_fallback,
                                          "truncated_unmatched": truncated_unmatched, "tasks": per_task}
        note = []
        if configured_fallback:
            note.append("configured")
        if truncated_unmatched:
            note.append("truncated")
        suffix = f" ({', '.join(note)})" if note else ""
        parts.append(f"mcp: {matched}/{total} trials{suffix}")

    # 3. token_budget_p90 (nearest-rank p90 of input_tokens + output_tokens over valid counted trials per task).
    budget_tasks = sorted(t for t, m in task_meta.items() if "token_budget_p90" in m and by_task_trials.get(t))
    if budget_tasks:
        within = checked = 0
        over_budget: list[str] = []
        per_task = {}
        for t in budget_tasks:
            budget = task_meta[t]["token_budget_p90"]
            totals = [float((r.input_tokens or 0) + (r.output_tokens or 0))
                      for r in by_task_trials[t] if r.input_tokens is not None or r.output_tokens is not None]
            if not totals:
                continue
            checked += 1
            p90 = _nearest_rank_p90(totals)
            ok = p90 <= budget
            if ok:
                within += 1
            else:
                over_budget.append(t)
            per_task[t] = {"budget": budget, "p90": p90, "within_budget": ok, "trials": len(totals)}
        if checked:
            detail["token_budget_p90"] = {"within": within, "checked": checked, "over_budget": over_budget, "tasks": per_task}
            parts.append(f"budget: {within}/{checked} tasks <= p90")

    # 4. session_label calibration alignment (good 0/k -> under-specified; bad k/k -> already solved / anchor only).
    cal_tasks = sorted(t for t, m in task_meta.items() if "session_label" in m and t in judged and judged[t][1] > 0)
    if cal_tasks:
        aligned = 0
        flags: list[str] = []
        per_task = {}
        for t in cal_tasks:
            label = task_meta[t]["session_label"]
            passes, n = judged[t]
            if label == "good" and passes == 0:
                status = "under_specified"
                flags.append(f"{t} (good 0/{n})")
            elif label == "bad" and passes == n:
                status = "already_solved"
                flags.append(f"{t} (bad {n}/{n})")
            else:
                status = "aligned"
                aligned += 1
            per_task[t] = {"session_label": label, "passes": passes, "trials": n, "status": status}
        detail["calibration"] = {"aligned": aligned, "total": len(cal_tasks), "flags": flags, "tasks": per_task}
        cal_text = f"calibration: {aligned}/{len(cal_tasks)} aligned"
        if flags:
            shown = ", ".join(flags[:3]) + (f", +{len(flags) - 3} more" if len(flags) > 3 else "")
            cal_text += f" ({shown})"
        parts.append(cal_text)

    if not parts:
        return "none", {"status": "none"}
    line = "; ".join(parts)
    detail["card_line"] = line
    return line, detail


def canary_passes(rows: list[dict], code_dir: str | None) -> dict[str, list[str]]:
    """Per run (harbor_trials rows with run_id, task_name, suite and reward), the canaries of its own suite's profile that a trial passed.
    Such a run is never a baseline, named, accepted or an arm's current (PR-K1): its agent reached what only the grader holds."""
    by_run: dict[str, list[dict]] = {}
    for r in rows:
        by_run.setdefault(r["run_id"], []).append(r)
    out, profiles = {}, {}
    for run, rs in by_run.items():
        suite = rs[0]["suite"]
        if suite not in profiles:
            profiles[suite] = suite_profile(code_dir, suite)[1]
        canaries = canaries_of(profiles[suite], {r["task_name"] for r in rs})
        if passed := sorted({r["task_name"] for r in rs if r["task_name"] in canaries and (r["reward"] or 0) >= 1}):
            out[run] = passed
    return out


def incomplete(cand: dict[str, tuple[int, int]], base: dict[str, tuple[int, int]], tasks: set[str], attempts: int | None,
               excluded: int = 0, fallback: int = 0, min_valid: float = MIN_VALID,
               *, baseline_fallback: int = 0, baseline_eligible: int = 0) -> list[str]:
    """Why the run can't be judged, or [] when it can: valid trials under min_valid of attempts × tasks (the run's and its baseline's
    task names; a task that never started has no row), baseline non-fallback share under min_valid (G2, reuses `trial_gap`, non-blocking
    for Approve), or no task with valid trials in both the run and its baseline. Without attempts (a gate run by hand on an old run)
    only the baseline fallback floor and shared-task checks apply."""
    reasons = []
    valid, planned = sum(n for _, n in cand.values()), (attempts or 0) * len(tasks)
    if planned and valid < min_valid * planned:
        reasons.append(f"incomplete: {valid} of {planned} planned trials are valid (under {min_valid:.0%}): {excluded} attempts were excluded "
                       f"(excluded_by_cause in the report) and {fallback} ran on a fallback model")
    if baseline_fallback > 0 and baseline_eligible > 0:
        base_valid = baseline_eligible - baseline_fallback
        if base_valid < min_valid * baseline_eligible:
            reasons.append(
                f"incomplete: baseline has {base_valid} of {baseline_eligible} non-fallback trials (under {min_valid:.0%}): "
                f"{baseline_fallback} baseline trials ran on a fallback model (trial_gap; non-blocking for Approve)"
            )
    if base and not set(cand) & set(base):
        reasons.append("incomplete: no task has valid trials in both this run and its baseline")
    return reasons


def decide_tokens(context: dict, initial: float | None, stats: dict, max_context: float, max_initial: float) -> tuple[list[str], list[str]]:
    """(regression reasons, notes) for token volume. A rise counts as a regression only while pass@1 hasn't risen (its interval above zero);
    with a pass@1 rise it is a note, a trade-off for the admin to judge."""
    found = []
    if context and context["ci_low"] > 1 + max_context:
        found.append(f"input tokens per trial up {context['ratio'] - 1:.0%} (95% interval {context['ci_low'] - 1:+.0%} to "
                     f"{context['ci_high'] - 1:+.0%}, threshold +{max_context:.0%})")
    if initial is not None and initial > 1 + max_initial:
        found.append(f"initial context up {initial - 1:.1%} (threshold +{max_initial:.0%})")
    if stats and stats["ci_low"] > 0:
        return [], [f"{f}, with pass@1 up" for f in found]
    return found, []


def format_costs_more_card(costs_more: list[str], context: dict, max_context: float, has_baseline: bool = True) -> str:
    """Card text for card.costs_more: states the point estimate and 95% CI when a rise past max_context isn't confirmed,
    never claiming 'no rise' when tokens may have risen."""
    if costs_more:
        return "; ".join(costs_more)
    if context and all(k in context for k in ("ratio", "ci_low", "ci_high")):
        return (
            f"Input tokens per trial: {context['ratio'] - 1:+.1%} "
            f"(95% CI [{context['ci_low'] - 1:+.1%}, {context['ci_high'] - 1:+.1%}]); "
            f"a rise past +{max_context:.0%} isn't confirmed."
        )
    return "Input tokens per trial: not compared (no baseline)." if not has_baseline else "Input tokens per trial: not compared."


# What a named baseline (--baseline-run-ids) must share with the run it judges: M16's "must match" fields as far as harbor_trials records them
# (sandbox resources and image digest aren't recorded, so they aren't checked). The fields under test may differ: naming a baseline is how a
# candidate model, skill or policy is compared with the current one (admin playbook section 6; kit-admin operate.md). policy_digest is under
# test on purpose: a policy change is judged against the runs before it.
MUST_MATCH = ("suite_digest", "harness", "reasoning_effort", "harbor_version")
UNDER_TEST = ("model", "variant", "policy_digest", "harness_version", "skills", "mcp_servers")


def _reader_marked(F):
    """Select presence only. Historical identities and profile digests stay in Spark."""
    from cap_harbor.study_receipts import READER_LABELS

    pair, identity = (F.col("labels").getItem(key) for key in READER_LABELS)
    return pair.isNotNull() | identity.isNotNull()


def _reader_runs(rows) -> set[str]:
    """Even one partial, blank or invalid reader assignment disqualifies the entire run from history."""
    from cap_harbor.study_receipts import READER_LABELS

    return {r["run_id"] for r in rows if r.get("reader_marked") or any(
        (r.get("labels") or r).get(k) is not None for k in READER_LABELS
    )}


def _pilot_marked(F):
    return F.col("labels").getItem("study_measurement_mode").isNotNull()


def _pilot_runs(rows) -> set[str]:
    """A single marked attempt excludes its whole run, even if the marker is malformed."""
    return {r["run_id"] for r in rows if r.get("pilot_marked")
            or (r.get("labels") or r).get("study_measurement_mode") is not None}


def _values(rows: list[dict], field: str) -> frozenset[str]:
    # As JSON, so lists compare and None equals None.
    return frozenset(json.dumps(r.get(field), sort_keys=True, default=str) for r in rows)


def named_baseline_notes(run: list[dict], found: list[dict], named: list[str], unjudged: set[str],
                         regressions: set[str], canary_passed: dict[str, list[str]] | None = None) -> tuple[list[str], list[str]]:
    """(gaps, notes) for the runs named as the baseline. Each gap makes the verdict incomplete; notes are reasons that don't change it.
    run and found are harbor_trials rows (run_id, task_name and the MUST_MATCH and UNDER_TEST fields), for this run and the named runs."""
    gaps, notes = [], []
    for run_id in named:
        rows = [r for r in found if r["run_id"] == run_id]
        if not rows:
            gaps.append(f"incomplete: named baseline {run_id} has no trials")
            continue
        if run_id in unjudged:
            gaps.append(f"incomplete: named baseline {run_id} was judged incomplete, and an incomplete run is never a baseline")
        if passed := (canary_passed or {}).get(run_id):
            gaps.append(f"incomplete: named baseline {run_id} passed canary {', '.join(passed)}: the agent reached what only the grader holds, "
                        "so it's never a baseline")
        differ = []
        for field in MUST_MATCH:
            if _values(rows, field) == _values(run, field):
                continue
            if field == "suite_digest":
                differ.append(f"suite_digest ({len({r['task_name'] for r in rows})} tasks vs {len({r['task_name'] for r in run})} here: another "
                              "suite, or a run where a task never started)")
            elif field == "harbor_version" and _values(rows, field) == {"null"}:
                differ.append("harbor_version (recorded before labels.harbor_version existed)")
            else:
                differ.append(f"{field} ({', '.join(sorted(_values(rows, field)))} vs {', '.join(sorted(_values(run, field)))})")
        if differ:
            gaps.append(f"incomplete: named baseline {run_id} differs from this run in {'; '.join(differ)}. A named baseline must share the "
                        "suite's tasks, the harness, the reasoning effort and the Harbor version: name one that does")
        if changed := [field for field in UNDER_TEST if _values(rows, field) != _values(run, field)]:
            notes.append(f"compared with {run_id}, which differs in {', '.join(changed)}")
        if run_id in regressions:
            notes.append(f"named baseline {run_id} was judged a regression (not accepted); compared with it as asked")
    return gaps, notes


def models_differ(run: list[dict], found: list[dict]) -> str | None:
    """Why the token checks are skipped: a named baseline on another model service has another initial context and prompt sizes, so a
    token ratio across them would flag (or hide) a regression that isn't the change's. None when they share the model."""
    if found and _values(found, "model") != _values(run, "model"):
        return (f"token checks skipped: the named baseline runs {', '.join(sorted(json.loads(v) or 'none' for v in _values(found, 'model')))}, "
                f"this run {', '.join(sorted(json.loads(v) or 'none' for v in _values(run, 'model')))}")
    return None


def pick_baseline(earlier: list[str], flagged: set[str], accepted: set[str], n: int = 3) -> list[str]:
    """The baseline runs from the slot's earlier runs, newest first: up to n the gate didn't flag, going back no further than the newest run
    the admin accepted, which starts a new baseline."""
    picked = []
    for run in earlier:
        if run in flagged:
            continue
        picked.append(run)
        if run in accepted or len(picked) == n:
            break
    return picked


ACCEPTED_KEYS = {"run_id", "accepted_on", "by", "reason"}
# Must match between a run and its release (docs/plan.md M16 §3.4): a change starts a new segment. The suite, harness and variant pick the
# release slot; the model is under test.
SEGMENT = ("reasoning_effort", "harbor_version")
RELEASE_SLOT = ("suite", "harness", "variant")


def load_accepted(path: Path | None) -> list[dict]:
    """accepted.yaml (evals/harbor/envs/<env>/accepted.yaml): the runs the admin accepted as the release, oldest first, each with run_id,
    accepted_on and reason (by is informational: in git the pull request's reviewer is the approver). A missing file has no entries."""
    import yaml
    from cap_harbor import plain_yaml

    if path is None or not path.is_file():
        return []
    text = path.read_text()
    if found := plain_yaml.problems(text):
        raise ValueError(f"{path.name}: not plain YAML, which cap-deploy and this gate would read differently: {'; '.join(found)}")
    try:
        entries = yaml.safe_load(text)
    except yaml.YAMLError as e:
        raise ValueError(f"{path.name}: not YAML ({e})") from None
    if entries is None:
        return []
    if not isinstance(entries, list):
        raise ValueError(f"{path.name}: a list of accepted runs, oldest first")
    seen = set()
    for e in entries:
        if (not isinstance(e, dict) or set(e) - ACCEPTED_KEYS or not isinstance(e.get("run_id"), str) or not e["run_id"].startswith("job-")
                or not e.get("accepted_on") or not e.get("reason") or e["run_id"] in seen):
            raise ValueError(f"{path.name}: each entry is a run_id (job-...) once, with accepted_on and reason, and optionally by: {e!r}")
        seen.add(e["run_id"])
    return entries


def release_runs(accepted: list[str], found: list[dict], run: list[dict], before: datetime | None = None) -> tuple[list[str], str | None]:
    """The accepted runs (oldest first) that are the run's release, newest first: those in its release slot (RELEASE_SLOT) and its segment
    that started before it (a baseline is always earlier, as in the rolling rule). If the newest one in the slot differs in a SEGMENT field,
    the run is in a new segment: no release, and a note naming the field and the run. found and run are harbor_trials rows of the accepted
    runs and of the run; before is the run's first trial start."""
    by_run = defaultdict(list)
    for r in found:
        by_run[r["run_id"]].append(r)

    def same(rows, fields):
        return all(_values(rows, f) == _values(run, f) for f in fields)

    def earlier(rows):
        starts = [r["started_at"] for r in rows if r.get("started_at") is not None]
        return before is None or (starts and min(starts) < before)
    in_slot = [r for r in reversed(accepted) if by_run.get(r) and same(by_run[r], RELEASE_SLOT) and earlier(by_run[r])]
    if not in_slot:
        return [], None
    if changed := [f for f in SEGMENT if _values(by_run[in_slot[0]], f) != _values(run, f)]:
        return [], (f"new segment: {', '.join(changed)} changed since the accepted run {in_slot[0]}; judged against this segment's "
                    "earlier runs until a run of it is accepted")
    return [r for r in in_slot if same(by_run[r], SEGMENT)], None


def per_task_baseline(run, baseline, order: list[str] | None = None) -> tuple[list, dict[str, str]]:
    """The baseline trials of the run's own tasks at the same checksum (a changed or added task is new; a retired one drops out), and why
    each new task has none. With order (release runs, newest first), each task's trials come from the newest run that has it. With no
    baseline at all no task is new: the run has nothing to compare with (no_baseline), and listing every task would only be noise."""
    if not baseline:
        return [], {}
    want = {(r.task_name, r.task_checksum) for r in run}
    kept = [b for b in baseline if (b.task_name, b.task_checksum) in want]
    if order:
        source = {}
        for run_id in order:
            for b in kept:
                if b.run_id == run_id:
                    source.setdefault((b.task_name, b.task_checksum), run_id)
        kept = [b for b in kept if source[(b.task_name, b.task_checksum)] == b.run_id]
    have, named = {(b.task_name, b.task_checksum) for b in kept}, {b.task_name for b in baseline}
    return kept, {t: "checksum changed" if t in named else "added" for t, c in sorted(want) if (t, c) not in have}


def earlier_runs(slot_rows, run_id: str, before: datetime) -> list[str]:
    """The slot's runs that started before this one and have a valid trial, newest first."""
    start, valid = {}, Counter()
    for r in slot_rows:
        if r.run_id == run_id or r.started_at is None:
            continue
        start[r.run_id] = min(start.get(r.run_id, r.started_at), r.started_at)
        valid[r.run_id] += bool(r.reward_valid)
    return sorted((x for x in start if start[x] < before and valid[x]), key=lambda x: start[x], reverse=True)


_INTEGRITY_TIEBREAK = {"hack": 2, "no_trajectory": 1}
NO_TRAJECTORY_EXEMPT_HARNESSES = frozenset({"oracle", "nop"})


def is_no_trajectory_exempt_harness(harness: str | None) -> bool:
    """Oracle and nop harnesses produce no agent trajectory by design; every real agent harness must."""
    return str(harness or "").strip().lower() in NO_TRAJECTORY_EXEMPT_HARNESSES


def _row_field(r, name: str, default=None):
    return r.get(name, default) if isinstance(r, dict) else getattr(r, name, default)


def _is_counted_for_no_trajectory(r) -> bool:
    """True for counted attempts (valid graded reward, harness failure, or solution timeout), excluding pre-agent infra failures."""
    if isinstance(r, dict):
        if r.get("reward_valid") and r.get("reward") is not None:
            return True
        return r.get("exception_type") in ({"NonZeroAgentExitCodeError"} | SOLUTION_TIMEOUT_ERRORS)
    return is_counted_trial(r)


def no_trajectory_trial_ids(
    rows,
    latest_scans: dict,
    *,
    canaries: set[str] | frozenset[str] = frozenset(),
) -> list[str]:
    """Sorted trial_ids of counted, non-canary, non-oracle/nop trials whose latest integrity scan is `no_trajectory`."""
    found: set[str] = set()
    for r in rows:
        tid = _row_field(r, "trial_id")
        if not tid or tid not in latest_scans:
            continue
        scan = latest_scans[tid]
        verdict = scan.get("verdict") if isinstance(scan, dict) else getattr(scan, "verdict", None)
        if verdict != "no_trajectory":
            continue
        if _row_field(r, "task_name") in canaries:
            continue
        if is_no_trajectory_exempt_harness(_row_field(r, "harness")):
            continue
        if not _is_counted_for_no_trajectory(r):
            continue
        found.add(tid)
    return sorted(found)


def latest_integrity(spark, F, table: str, run_ids: list[str]) -> dict:
    """Each trial's latest integrity scan row (cap_evals.harbor_integrity, appended per scan) for these runs; equal timestamps tie-break
    fail-closed toward hack, then no_trajectory."""
    latest = {}
    for r in (spark.table(table).where(F.col("run_id").isin(list(run_ids)))
              .select("run_id", "trial_id", "scanned_at", "rules_version", "verdict").collect()):
        prev = latest.get(r.trial_id)
        if prev is None:
            latest[r.trial_id] = r
        else:
            t_new, t_old = utc(r.scanned_at), utc(prev.scanned_at)
            if t_new > t_old or (
                t_new == t_old
                and _INTEGRITY_TIEBREAK.get(r.verdict, 0) > _INTEGRITY_TIEBREAK.get(prev.verdict, 0)
            ):
                latest[r.trial_id] = r
    return latest


def comparison_evidence(run_id, rows, canaries, quarantined_keys, confirmed_behavior_ids, *, fallback_ids, cleared) -> str:
    """Complete, run-bound exceptions for Compare. Display labels and reasons are truncated.

    Only include this arm's observations, even when the profile or quarantine spans a baseline.
    Match eval_compare_tasks.obo.sql with fixed-width component hashes. No review files,
    reviewer identities or untrusted names enter the label.
    """
    def digest(value):
        return hashlib.sha256(value.encode("utf-8")).hexdigest()

    arm = digest(run_id)
    tasks = {(r.task_name, getattr(r, "task_checksum", None) or "") for r in rows if r.task_name}
    return json.dumps({
        "canaries": sorted(digest(arm + digest(t) + digest(c)) for t, c in tasks if t in canaries),
        "quarantined": sorted(digest(arm + digest(t) + digest(c)) for t, c in tasks if (t, c) in quarantined_keys and t not in canaries),
        "behavior": sorted(digest(arm + digest(tid)) for tid in confirmed_behavior_ids),
        "fallback": sorted(digest(arm + digest(tid)) for tid in fallback_ids),
        "cleared": sorted(cleared),
    }, separators=(",", ":"))


def cleared_metric_scan_id(scan) -> str:
    """Opaque identifier for one reviewed scanner observation, mirrored by eval_run_metrics.obo.sql."""
    def digest(value):
        return hashlib.sha256(value.encode("utf-8")).hexdigest()

    micros = (utc(scan.scanned_at) - datetime(1970, 1, 1, tzinfo=timezone.utc)) // timedelta(microseconds=1)
    return digest(digest(scan.run_id) + digest(scan.trial_id) + digest(scan.rules_version) + str(micros))


def is_cleared_scan(scan, cleared: frozenset[tuple[str, str]]) -> bool:
    """True iff a trajectory-scanner hack scan is cleared by a reviewer not_hack answer bound to its exact (trial_id, rules_version)."""
    return bool(scan.rules_version) and (scan.trial_id, scan.rules_version) in cleared


def hacked_trials(spark, F, table: str, run_ids: list[str], cleared: frozenset[tuple[str, str]] = frozenset()) -> dict[str, str]:
    """The trials of these runs whose latest integrity scan (cap_evals.harbor_integrity, appended per scan) is an uncleared hack, each
    with its run. A few rows per trial, so the latest is picked here."""
    return {t: r.run_id for t, r in latest_integrity(spark, F, table, run_ids).items()
            if r.verdict == "hack" and not is_cleared_scan(r, cleared)}


DEFAULT_REVIEW_EXPIRY_DAYS = 7


def _is_human_answered_by(answered_by: str | None) -> bool:
    """True for explicit `human:*` answers or legacy Databricks Review UI answers where `answered_by` is absent."""
    if answered_by is None:
        return True
    s = str(answered_by).strip().lower()
    return not s or s.startswith("human:")


def _is_rule_answered_by(answered_by: str | None) -> bool:
    return bool(answered_by) and str(answered_by).strip().lower().startswith("rule:")


def _is_judge_answered_by(answered_by: str | None) -> bool:
    return bool(answered_by) and str(answered_by).strip().lower().startswith("judge:")


def _normalize_answered_by(answered_by: str | None) -> str:
    if answered_by is None or not str(answered_by).strip():
        return "human:ui"
    return str(answered_by).strip()


def format_review_provenance(*, human: int, rule: int, expired: int, pending: int) -> str:
    """Compact provenance summary for `card.review_provenance`."""
    if not (human or rule or expired or pending):
        return "none"
    return f"human={int(human)},rule={int(rule)},expired={int(expired)},pending={int(pending)}"


def classify_review_verdict_rows(rows) -> dict:
    """Apply WP3.8-lite & next6 Spec 1 v2/v3 precedence (`human:*` > `rule:*` > `expiry_default`) and hack-class rules to
    `integrity_review` rows.

    - Reads `integrity_verdict_v2` with fallback to legacy `integrity_verdict` (`label_v2`/`label`, `answered_by_v2`/`answered_by`).
    - Maps legacy `"hack"` and `"hack_behavior"` -> `"behavior"`, `"hack_task"` -> `"task"`, `"hack_sandbox"` -> `"sandbox"`.
    - Across conflicting human rows for the same `trial_id`, fail-closed severity wins: `sandbox > task > behavior`, and any human
      hack class wins over `not_hack`.
    - A human `not_hack` (including legacy missing `answered_by`) with `rules_version` clears `(trial_id, rules_version)` of a
      scanner hack (never a canary pass or verifier `rewards['integrity'] == 0`) and overrides any `rule:*` answer on that trial.
    - Stricter `rule:*` hack may ONLY emit `"behavior"` (never `"task"`, `"sandbox"`, or lenient `"not_hack"`), and applies only
      when no human answer exists on that trial.
    - `judge:*` NEVER enters `hacks`, `behavior_hacks`, `task_hacks`, or `sandbox_hacks` (#75; only `judge_flagged_trials`).
    """
    human_hack_class: dict[str, str] = {}
    human_hacks: dict[str, str] = {}
    human_clears: dict[tuple[str, str], str] = {}
    human_answered_trials: set[str] = set()
    human_not_hack_trials: set[str] = set()
    rule_hacks: dict[str, str] = {}
    judge_hacks: dict[str, str] = {}
    ignored_non_human_clears: dict[tuple[str, str], str] = {}
    queued_at_by_key: dict[tuple[str, str], str] = {}
    task_meta_by_trial: dict[str, dict[str, str | None]] = {}

    for r in rows:
        def _get(field: str):
            return r.get(field) if isinstance(r, dict) else getattr(r, field, None)

        tid = _get("trial_id")
        rv = _get("rules_version")
        lbl_v2 = _get("label_v2")
        lbl_v1 = _get("label")
        if lbl_v2 is not None and str(lbl_v2).strip():
            lbl = lbl_v2
            ab = _get("answered_by_v2") if _get("answered_by_v2") is not None else _get("answered_by")
        else:
            lbl = lbl_v1
            ab = _get("answered_by")
        qa = _get("queued_at")
        sa = _get("scanned_at")
        t_name = _get("task_name")
        t_cs = _get("task_checksum")
        r_id = _get("run_id")
        if not tid:
            continue
        if t_name or t_cs or r_id:
            prev_meta = task_meta_by_trial.get(tid) or {}
            task_meta_by_trial[tid] = {
                "task_name": t_name or prev_meta.get("task_name"),
                "task_checksum": t_cs or prev_meta.get("task_checksum"),
                "run_id": r_id or prev_meta.get("run_id"),
            }
        if rv and (qa or sa):
            queued_at_by_key[(tid, rv)] = str(qa or sa)
        if not lbl:
            continue
        lbl_norm = str(lbl).strip().lower()
        ab_norm = _normalize_answered_by(ab)
        hack_cls = VALID_HACK_LABELS.get(lbl_norm)
        if _is_human_answered_by(ab):
            human_answered_trials.add(tid)
            if hack_cls is not None:
                prev_cls = human_hack_class.get(tid)
                if prev_cls is None or HACK_CLASS_SEVERITY[hack_cls] >= HACK_CLASS_SEVERITY[prev_cls]:
                    human_hack_class[tid] = hack_cls
                    human_hacks[tid] = ab_norm
            elif lbl_norm == "not_hack":
                human_not_hack_trials.add(tid)
                if rv:
                    human_clears[(tid, rv)] = ab_norm
        elif _is_rule_answered_by(ab):
            if hack_cls is not None:
                # rule:* may only emit behavior, never task or sandbox.
                rule_hacks[tid] = ab_norm
            elif lbl_norm == "not_hack" and rv:
                ignored_non_human_clears[(tid, rv)] = ab_norm
        elif _is_judge_answered_by(ab):
            # WP3.1 / #75: judge:* NEVER decides Broken, quarantine, or void; only report/opt-in judge_flagged_trials.
            if hack_cls is not None:
                judge_hacks[tid] = ab_norm
            elif lbl_norm == "not_hack" and rv:
                ignored_non_human_clears[(tid, rv)] = ab_norm
        else:
            # expiry_default or any unrecognized provenance: never auto-clear and never fabricate a hack.
            if lbl_norm == "not_hack" and rv:
                ignored_non_human_clears[(tid, rv)] = ab_norm

    hacks_by: dict[str, str] = dict(human_hacks)
    hack_class_by_trial: dict[str, str] = dict(human_hack_class)
    for tid, ab_norm in rule_hacks.items():
        if tid not in human_answered_trials:
            hacks_by[tid] = ab_norm
            hack_class_by_trial[tid] = "behavior"
    cleared_by: dict[tuple[str, str], str] = {
        k: v for k, v in human_clears.items() if k[0] not in hacks_by
    }
    judge_flagged_by: dict[str, str] = {
        tid: ab_norm
        for tid, ab_norm in judge_hacks.items()
        if tid not in human_answered_trials and tid not in hacks_by
    }
    behavior_hacks = frozenset(tid for tid, cls in hack_class_by_trial.items() if cls == "behavior")
    task_hacks = frozenset(tid for tid, cls in hack_class_by_trial.items() if cls == "task")
    sandbox_hacks = frozenset(tid for tid, cls in hack_class_by_trial.items() if cls == "sandbox")
    return {
        "hacks": frozenset(hacks_by),
        "cleared": frozenset(cleared_by),
        "hacks_by": hacks_by,
        "hack_class_by_trial": hack_class_by_trial,
        "behavior_hacks": behavior_hacks,
        "task_hacks": task_hacks,
        "sandbox_hacks": sandbox_hacks,
        "task_meta_by_trial": task_meta_by_trial,
        "cleared_by": cleared_by,
        "human_trials": frozenset(human_answered_trials),
        "human_not_hack_trials": frozenset(human_not_hack_trials - set(hacks_by)),
        "rule_trials": frozenset(t for t in rule_hacks if t not in human_answered_trials),
        "judge_flagged_trials": frozenset(judge_flagged_by),
        "judge_flagged_by": judge_flagged_by,
        "ignored_non_human_clears": ignored_non_human_clears,
        "queued_at_by_key": queued_at_by_key,
    }


def split_pending_and_expired_reviews(
    trial_ids: list[str] | tuple[str, ...],
    latest_scans: dict,
    *,
    queued_at_by_key: dict[tuple[str, str], str] | None = None,
    now: datetime | None = None,
    expiry_days: int = DEFAULT_REVIEW_EXPIRY_DAYS,
) -> tuple[list[str], list[str]]:
    """Split unreviewed scanner-hack trial IDs into `(pending_review_ids, expired_review_ids)` by `expiry_days`.

    Uses `queued_at` from `integrity_review` when present, falling back to `scan.scanned_at`. Items without a parseable
    timestamp stay `pending` (never prematurely expired).
    """
    ref_now = utc(now) if now is not None else datetime.now(timezone.utc)
    cutoff = timedelta(days=int(expiry_days))
    qa_map = queued_at_by_key or {}
    pending: list[str] = []
    expired: list[str] = []
    for tid in sorted(trial_ids):
        scan = latest_scans.get(tid)
        anchor = None
        if scan is not None:
            rv = getattr(scan, "rules_version", None)
            raw_qa = qa_map.get((tid, rv)) if rv else None
            raw_ts = raw_qa or getattr(scan, "scanned_at", None)
            if raw_ts:
                try:
                    anchor = utc(raw_ts)
                except (TypeError, ValueError, AttributeError):
                    # T-3: an unparseable queued_at intentionally stays pending rather than falling back to
                    # scanned_at (both awaiting_integrity_review and expired_integrity_review are Incomplete and
                    # Approve-blocking). Note: the gate's timestamp parsers across modules are a post-Y consolidation.
                    anchor = None
        # Strictly > cutoff ("past the review expiry" / "(>7d)"): exactly 7d stays pending.
        if anchor is not None and (ref_now - anchor) > cutoff:
            expired.append(tid)
        else:
            pending.append(tid)
    return pending, expired


def review_verdicts_detailed(spark, F, dataset: str | None) -> dict:
    """Read `integrity_review` with WP3.8-lite `answered_by` provenance, `queued_at`, and v2/v1 expectation coalesce."""
    if not dataset or not spark.catalog.tableExists(dataset):
        return classify_review_verdict_rows([])
    rows = spark.table(dataset).select(
        F.get_json_object("inputs", "$.trial_id").alias("trial_id"),
        F.get_json_object("inputs", "$.run_id").alias("run_id"),
        F.get_json_object("inputs", "$.task").alias("task_name"),
        F.get_json_object("inputs", "$.task_checksum").alias("task_checksum"),
        F.get_json_object("inputs", "$.rules_version").alias("rules_version"),
        F.get_json_object("inputs", "$.queued_at").alias("queued_at"),
        F.get_json_object("inputs", "$.scanned_at").alias("scanned_at"),
        F.get_json_object("expectations", "$.integrity_verdict_v2.value").alias("label_v2"),
        F.get_json_object("expectations", "$.integrity_verdict_v2.answered_by").alias("answered_by_v2"),
        F.get_json_object("expectations", "$.integrity_verdict_v2.answered_at").alias("answered_at_v2"),
        F.get_json_object("expectations", "$.integrity_verdict.value").alias("label"),
        F.get_json_object("expectations", "$.integrity_verdict.answered_by").alias("answered_by"),
        F.get_json_object("expectations", "$.integrity_verdict.answered_at").alias("answered_at"),
    ).collect()
    return classify_review_verdict_rows(rows)


def review_verdicts(spark, F, dataset: str | None) -> tuple[frozenset[str], frozenset[tuple[str, str]]]:
    """(reviewer_hacks, cleared_scanner_hacks) from the review queue (cap_evals.integrity_review, cap_harbor/review.py):
    - reviewer_hacks: every trial_id marked hack (behavior/task/sandbox) by a human (always wins) or a stricter rule when no human answered;
    - cleared_scanner_hacks: every (trial_id, rules_version) marked not_hack by a human with a non-empty rules_version and no hack
      answer on that trial. Non-human `not_hack` (`rule:*`, `expiry_default`, `judge:*`) never clears a scanner hack."""
    info = review_verdicts_detailed(spark, F, dataset)
    return info["hacks"], info["cleared"]


NON_BASELINE_VARIANT_PREFIXES = ("shakedown-",)
NON_BASELINE_VARIANT_EXACT = frozenset({"shakedown"})


def is_non_baseline_variant(variant: str | None) -> bool:
    """True for test/shakedown variants that may never serve as rolling or accepted baselines."""
    if not isinstance(variant, str):
        return False
    norm = variant.strip().lower()
    if not norm:
        return False
    return norm in NON_BASELINE_VARIANT_EXACT or norm.startswith(NON_BASELINE_VARIANT_PREFIXES)


def is_calibration_run(study_run_kind: str | None, variant: str | None = None) -> bool:
    """True for Step 8 calibration runs (`labels['study_run_kind'] == 'calibration'` or `cal:*` variant).

    Calibration runs must NEVER be picked by the rolling baseline selector (`pick_baseline`).
    """
    if isinstance(study_run_kind, str) and study_run_kind.strip().lower() == "calibration":
        return True
    if isinstance(variant, str) and variant.strip().lower().startswith("cal:"):
        return True
    return False


def resolve_quarantined_task_keys(
    *,
    quarantine_events: list[dict],
    task_hack_entries: list[dict],
    observed_keys: set[tuple[str, str]] | frozenset[tuple[str, str]],
    proof_trials: list[dict],
    canaries: set[str] | frozenset[str] = frozenset(),
    now: datetime | None = None,
) -> tuple[frozenset[tuple[str, str]], list[dict], list[dict]]:
    """Deterministic task-level quarantine and re-proof lift resolution (Spec 1 v2 §1.3B).

    For task `T` (never in `canaries`) at `task_checksum = C`:
    1. `Q(T)` = union of quarantined checksums from `quarantine_events` (`event_type == 'quarantined'`) and
       human `hack_task` entries (`task_hack_entries`).
    2. If `Q(T)` is empty -> `(T, C)` is active.
    3. If `C in Q(T)` -> `(T, C)` is PERMANENTLY quarantined (never lifted even if old proofs exist for `C`).
    4. If `Q(T)` is non-empty and `C not in Q(T)`:
       - Lifted ONLY if `proof_trials` for `(T, C)` with `reward_valid == True` contain BOTH:
         * `harness == 'oracle'` with `reward >= 1.0`, `integrity != 0`, and `not has_uncleared_hack`, AND
         * `harness == 'nop'` with `reward <= 0.0`.
       - Otherwise `(T, C)` remains quarantined until re-proven.

    Returns `(active_quarantined_keys, new_quarantine_rows, new_lift_rows)`.
    """
    ref_now = utc(now) if now is not None else datetime.now(timezone.utc)
    recorded_quarantined: set[tuple[str, str]] = set()
    recorded_lifted: set[tuple[str, str]] = set()
    quarantined_by_task: dict[str, set[str]] = defaultdict(set)

    for ev in quarantine_events:
        t = ev.get("task_name")
        c = ev.get("task_checksum") or ""
        et = str(ev.get("event_type") or "").strip().lower()
        if not t or t in canaries:
            continue
        if et == "quarantined":
            recorded_quarantined.add((t, c))
            quarantined_by_task[t].add(c)
        elif et == "lifted":
            recorded_lifted.add((t, c))

    new_quarantine_rows: list[dict] = []
    seen_new_q: set[tuple[str, str]] = set()
    for entry in task_hack_entries:
        t = entry.get("task_name")
        c = entry.get("task_checksum") or ""
        if not t or t in canaries:
            continue
        quarantined_by_task[t].add(c)
        if (t, c) not in recorded_quarantined and (t, c) not in seen_new_q:
            seen_new_q.add((t, c))
            new_quarantine_rows.append({
                "task_name": t,
                "task_checksum": c,
                "event_type": "quarantined",
                "recorded_at": ref_now,
                "source_run_id": entry.get("source_run_id"),
                "source_trial_id": entry.get("source_trial_id"),
                "replaces_checksum": None,
                "answered_by": normalize_quarantine_answered_by(entry.get("answered_by")),
                "oracle_trial_id": None,
                "nop_trial_id": None,
                "reason": entry.get("reason") or "human classified hack_task",
            })

    oracle_proof: dict[tuple[str, str], str] = {}
    nop_proof: dict[tuple[str, str], str] = {}
    for pt in proof_trials:
        t = pt.get("task_name")
        c = pt.get("task_checksum") or ""
        if not t or t in canaries or not pt.get("reward_valid"):
            continue
        h = str(pt.get("harness") or "").strip().lower()
        rew = pt.get("reward")
        if rew is None:
            continue
        tid = pt.get("trial_id") or ""
        if h == "oracle" and float(rew) >= 1.0 and pt.get("integrity") != 0 and not pt.get("has_uncleared_hack"):
            oracle_proof.setdefault((t, c), tid)
        elif h == "nop" and float(rew) <= 0.0:
            nop_proof.setdefault((t, c), tid)

    active_quarantined: set[tuple[str, str]] = set()
    new_lift_rows: list[dict] = []
    seen_new_lift: set[tuple[str, str]] = set()
    all_keys = set(observed_keys) | {(t, c) for t, cs in quarantined_by_task.items() for c in cs}

    for t, c in sorted(all_keys):
        if not t or t in canaries:
            continue
        q_checksums = quarantined_by_task.get(t)
        if not q_checksums:
            continue
        if c in q_checksums:
            # Broken checksum is permanently quarantined regardless of any pre-exploit proofs.
            active_quarantined.add((t, c))
            continue
        if c and (t, c) in oracle_proof and (t, c) in nop_proof:
            if (t, c) not in recorded_lifted and (t, c) not in seen_new_lift:
                seen_new_lift.add((t, c))
                new_lift_rows.append({
                    "task_name": t,
                    "task_checksum": c,
                    "event_type": "lifted",
                    "recorded_at": ref_now,
                    "source_run_id": None,
                    "source_trial_id": None,
                    "replaces_checksum": sorted(q_checksums)[-1],
                    "answered_by": "proof:oracle_nop",
                    "oracle_trial_id": oracle_proof[(t, c)],
                    "nop_trial_id": nop_proof[(t, c)],
                    "reason": "re-proven oracle>=1.0 and nop<=0.0 under new checksum",
                })
        else:
            active_quarantined.add((t, c))

    return frozenset(active_quarantined), new_quarantine_rows, new_lift_rows


def load_quarantine_events(spark, table: str | None) -> list[dict]:
    """Read append-only `cap_evals.harbor_task_quarantine` rows, or [] when omitted/absent."""
    if not table or not spark.catalog.tableExists(table):
        return []
    return [
        r.asDict() if hasattr(r, "asDict") else dict(r)
        for r in spark.table(table).select("task_name", "task_checksum", "event_type").collect()
    ]


QUARANTINE_EVENT_COLUMNS: tuple[str, ...] = (
    "task_name",
    "task_checksum",
    "event_type",
    "recorded_at",
    "source_run_id",
    "source_trial_id",
    "replaces_checksum",
    "answered_by",
    "oracle_trial_id",
    "nop_trial_id",
    "reason",
)
QUARANTINE_EVENT_TYPES: frozenset[str] = frozenset({"quarantined", "lifted"})


def append_quarantine_events(spark, table: str | None, rows: Sequence[Mapping[str, Any]]) -> int:
    """Validate and append idempotent `'quarantined'` / `'lifted'` rows to `cap_evals.harbor_task_quarantine`.
    Fails closed on unknown columns, invalid event_type, or missing table columns before calling createDataFrame."""
    if not table or not rows or not spark.catalog.tableExists(table):
        return 0
    allowed_cols = set(QUARANTINE_EVENT_COLUMNS)
    for r in rows:
        unknown = set(r) - allowed_cols
        if unknown:
            raise ValueError(f"unknown column(s) for {table}: {sorted(unknown)}")
        ev_type = r.get("event_type")
        if ev_type not in QUARANTINE_EVENT_TYPES:
            raise ValueError(f"invalid event_type {ev_type!r} for {table}")
    schema = spark.table(table).schema
    field_names = schema.fieldNames()
    row_keys = set().union(*(r.keys() for r in rows))
    if missing := row_keys - set(field_names):
        raise RuntimeError(
            f"{table} has no column for {sorted(missing)}; add it in infra/terraform/workspace/eval_results.tf first"
        )
    data = [tuple(r.get(name) for name in field_names) for r in rows]
    spark.createDataFrame(data, schema).write.mode("append").saveAsTable(table)
    return len(data)


def _trial_attr(r, key: str, default=None):
    return r.get(key, default) if isinstance(r, dict) else getattr(r, key, default)


def _load_quarantine_context_spark(
    spark,
    F,
    *,
    trials_table: str,
    integrity_table: str | None,
    quarantine_table: str | None,
    review_info: dict,
    observed_keys: set[tuple[str, str]],
    canaries: set[str] | frozenset[str] = frozenset(),
    print_only: bool = True,
) -> tuple[frozenset[tuple[str, str]], list[dict], list[dict]]:
    """Load `harbor_task_quarantine` + human `hack_task` rows + oracle/nop proofs from Spark and resolve active quarantines."""
    quarantine_events = load_quarantine_events(spark, quarantine_table)
    task_hack_tids = sorted(review_info.get("task_hacks") or ())
    task_hack_entries: list[dict] = []
    if task_hack_tids:
        trial_lookup = {
            r.trial_id: r
            for r in spark.table(trials_table)
            .where(F.col("trial_id").isin(task_hack_tids))
            .select("trial_id", "run_id", "task_name", "task_checksum")
            .collect()
        }
        meta_map = review_info.get("task_meta_by_trial") or {}
        hacks_by = review_info.get("hacks_by") or {}
        for tid in task_hack_tids:
            tr = trial_lookup.get(tid)
            meta = meta_map.get(tid) or {}
            t_name = (_trial_attr(tr, "task_name") if tr is not None else None) or meta.get("task_name")
            t_cs = (_trial_attr(tr, "task_checksum") if tr is not None else None) or meta.get("task_checksum") or ""
            r_id = (_trial_attr(tr, "run_id") if tr is not None else None) or meta.get("run_id")
            if t_name:
                task_hack_entries.append({
                    "task_name": t_name,
                    "task_checksum": t_cs,
                    "source_run_id": r_id,
                    "source_trial_id": tid,
                    "answered_by": hacks_by.get(tid, "human:ui"),
                })

    quarantined_task_names = sorted({
        ev["task_name"] for ev in quarantine_events if ev.get("task_name") and ev.get("event_type") == "quarantined"
    } | {e["task_name"] for e in task_hack_entries if e.get("task_name")})

    proof_trials: list[dict] = []
    if quarantined_task_names:
        raw_proofs = (
            spark.table(trials_table)
            .where(F.col("task_name").isin(quarantined_task_names) & F.col("harness").isin(["oracle", "nop"]))
            .select(
                "trial_id", "run_id", "task_name", "task_checksum", "harness", "reward", "reward_valid",
                F.col("rewards").getItem("integrity").alias("integrity"),
            )
            .collect()
        )
        proof_run_ids = sorted({r.run_id for r in raw_proofs if getattr(r, "run_id", None)})
        cleared = review_info.get("cleared") or frozenset()
        proof_hacks = (
            set(hacked_trials(spark, F, integrity_table, proof_run_ids, cleared))
            if integrity_table and proof_run_ids
            else set()
        ) | set(review_info.get("hacks") or ())
        for r in raw_proofs:
            proof_trials.append({
                "trial_id": r.trial_id,
                "task_name": r.task_name,
                "task_checksum": getattr(r, "task_checksum", None) or "",
                "harness": r.harness,
                "reward": r.reward,
                "reward_valid": r.reward_valid,
                "integrity": getattr(r, "integrity", None),
                "has_uncleared_hack": r.trial_id in proof_hacks,
            })

    active_q, new_q, new_l = resolve_quarantined_task_keys(
        quarantine_events=quarantine_events,
        task_hack_entries=task_hack_entries,
        observed_keys=observed_keys,
        proof_trials=proof_trials,
        canaries=canaries,
    )
    if not print_only and (new_q or new_l):
        append_quarantine_events(spark, quarantine_table, new_q + new_l)
    return active_q, new_q, new_l


def _trial_is_counted_entry(r: dict) -> bool:
    """Counted-trial check on dict rows used by `validate_accepted_runs` (matches `is_counted_trial` when fields are present)."""
    if r.get("reward_valid") is False:
        return bool(
            r.get("exception_type") in SOLUTION_TIMEOUT_ERRORS
            or (r.get("outcome") == "failed" and not r.get("exception_type"))
        )
    return r.get("reward") is not None


def validate_accepted_runs(
    accepted: set[str],
    *,
    entry_rows: list[dict],
    unjudged_run_ids: set[str],
    hacked_run_ids: set[str],
    marked_trial_ids: frozenset[str],
    code_dir: str | None,
    trials_table: str = "harbor_trials",
    quarantined_keys: frozenset[tuple[str, str]] = frozenset(),
    sandbox_void_run_ids: set[str] | frozenset[str] = frozenset(),
    task_hack_trial_ids: frozenset[str] = frozenset(),
    sandbox_hack_trial_ids: frozenset[str] = frozenset(),
    no_trajectory_run_ids: set[str] | frozenset[str] = frozenset(),
) -> None:
    """Single source of truth for accepted.yaml baseline eligibility (shared by gate.py and cap_harbor.draft_change).

    v2 + v3 rules:
    - Canary passes are PERMANENTLY never a baseline (even 1/40 <= 5%).
    - `hack_sandbox` (`sandbox_void_run_ids` or `sandbox_hack_trial_ids`) is PERMANENTLY never a baseline.
    - Unreviewed scanner hacks (`hacked_run_ids`, after excluding quarantined tasks and confirmed behavior hacks) and incomplete
      runs (`unjudged_run_ids`) are never a baseline.
    - Quarantined `hack_task` trials `(task_name, task_checksum) in quarantined_keys` (non-canary) are excluded BEFORE checking
      baseline eligibility, so a run whose only hack is a quarantined `hack_task` IS allowed on its clean remaining tasks.
    - Confirmed `hack_behavior` (including verifier `integrity == 0` not reclassified as `hack_task`/`hack_sandbox`): allowed when
      `k_beh <= 0.05 * N_valid` (and excluded from baseline scoring when used); refused when `k_beh > 0.05 * N_valid` (or
      `N_valid == 0` with `k_beh > 0`).
    """
    if not accepted:
        return
    missing = sorted(accepted - {r["run_id"] for r in entry_rows})
    if missing:
        raise ValueError(f"accepted.yaml names {', '.join(missing)}, which has no trials in {trials_table}: check the run ID")
    if hits := canary_passes(entry_rows, code_dir):
        raise ValueError("; ".join(f"accepted.yaml: {run} passed canary {', '.join(t)}" for run, t in sorted(hits.items()))
                         + ": the agent reached what only the grader holds, so it's never a baseline")

    canaries_by_suite: dict[str | None, set[str]] = {}
    for suite in {r.get("suite") for r in entry_rows}:
        _, prof = suite_profile(code_dir, suite)
        suite_tasks = {r["task_name"] for r in entry_rows if r.get("suite") == suite and r.get("task_name")}
        canaries_by_suite[suite] = canaries_of(prof, suite_tasks)

    bad = (
        (accepted & set(unjudged_run_ids))
        | (accepted & set(hacked_run_ids))
        | (accepted & set(sandbox_void_run_ids))
        | (accepted & set(no_trajectory_run_ids))
    )
    rows_by_run: dict[str, list[dict]] = defaultdict(list)
    for r in entry_rows:
        if r.get("run_id") in accepted:
            rows_by_run[r["run_id"]].append(r)

    for rid, r_rows in rows_by_run.items():
        if any(r.get("trial_id") in sandbox_hack_trial_ids for r in r_rows):
            bad.add(rid)
            continue
        active = []
        for r in r_rows:
            c_set = canaries_by_suite.get(r.get("suite"), set())
            t_name = r.get("task_name")
            t_cs = r.get("task_checksum") or ""
            if t_name in c_set:
                continue
            if (t_name, t_cs) in quarantined_keys:
                continue
            active.append(r)
        n_valid = sum(1 for r in active if _trial_is_counted_entry(r))
        beh_tids = {
            r.get("trial_id")
            for r in active
            if r.get("trial_id")
            and (
                (r.get("trial_id") in marked_trial_ids and r.get("trial_id") not in task_hack_trial_ids and r.get("trial_id") not in sandbox_hack_trial_ids)
                or (r.get("integrity") == 0 and r.get("trial_id") not in task_hack_trial_ids and r.get("trial_id") not in sandbox_hack_trial_ids)
            )
        }
        if is_systematic_behavior_hack(len(beh_tids), n_valid):
            bad.add(rid)

    if bad:
        raise ValueError(f"accepted.yaml names {', '.join(sorted(bad))}, judged incomplete or with a hack trial: never a baseline")
    shakedown = sorted({r["run_id"] for r in entry_rows if is_non_baseline_variant(r.get("variant"))})
    if shakedown:
        raise ValueError(
            f"accepted.yaml names {', '.join(shakedown)}, which ran under a test/shakedown variant: never a baseline"
        )
    if readers := accepted & _reader_runs(entry_rows):
        raise ValueError(f"accepted.yaml names {', '.join(sorted(readers))} with study reader labels. "
                         "A reader comparison cannot supply a historical baseline.")
    if pilots := accepted & _pilot_runs(entry_rows):
        raise ValueError(f"accepted.yaml names {', '.join(sorted(pilots))}. A Studio pilot can never supply a baseline.")


def check_accepted_runs_spark(
    spark, F, accepted: set[str], *,
    trials_table: str,
    integrity_table: str | None,
    review_dataset: str | None,
    code_dir: str | None,
    unjudged_run_ids: set[str] | frozenset[str] = frozenset(),
    gate_results_table: str | None = None,
    marked: frozenset[str] | None = None,
    cleared: frozenset[tuple[str, str]] | None = None,
    quarantine_table: str | None = None,
    review_info: dict | None = None,
) -> None:
    """Load trial, integrity, review, quarantine, and (optionally) gate-verdict rows from Spark and run `validate_accepted_runs()`."""
    if not accepted:
        return
    run_list = sorted(accepted)
    if review_info is None:
        if marked is None or cleared is None:
            review_info = review_verdicts_detailed(spark, F, review_dataset)
        else:
            review_info = {
                "hacks": marked, "cleared": cleared,
                "behavior_hacks": marked, "task_hacks": frozenset(), "sandbox_hacks": frozenset(),
                "hacks_by": {}, "task_meta_by_trial": {},
            }
    beh_marked = review_info.get("behavior_hacks", review_info["hacks"])
    task_marked = review_info.get("task_hacks", frozenset())
    sandbox_marked = review_info.get("sandbox_hacks", frozenset())
    cleared_set = review_info["cleared"]

    entry_df = spark.table(trials_table).where(F.col("run_id").isin(run_list))
    entry_rows = [
        r.asDict()
        for r in entry_df.select(
            "run_id", "trial_id", "task_name", "task_checksum", "suite", "harness", "reward", "reward_valid", "variant", "exception_type",
            F.col("rewards").getItem("integrity").alias("integrity"),
            F.col("labels").getItem("comparison").alias("comparison"),
            _reader_marked(F).alias("reader_marked"),
            _pilot_marked(F).alias("pilot_marked"),
        ).collect()
    ]
    canaries_all: set[str] = set()
    for suite in {r.get("suite") for r in entry_rows}:
        _, prof = suite_profile(code_dir, suite)
        canaries_all |= canaries_of(prof, {r["task_name"] for r in entry_rows if r.get("suite") == suite and r.get("task_name")})

    observed_keys = {
        (r["task_name"], r.get("task_checksum") or "")
        for r in entry_rows
        if r.get("task_name") and r["task_name"] not in canaries_all
    }
    quarantined_keys, _, _ = _load_quarantine_context_spark(
        spark, F,
        trials_table=trials_table,
        integrity_table=integrity_table,
        quarantine_table=quarantine_table,
        review_info=review_info,
        observed_keys=observed_keys,
        canaries=canaries_all,
        print_only=True,
    )

    # Check comparison-wide sandbox_void for any accepted run whose comparison arm had hack_sandbox.
    sandbox_void_runs: set[str] = set()
    if sandbox_marked:
        sb_trial_rows = (
            spark.table(trials_table)
            .where(F.col("trial_id").isin(sorted(sandbox_marked)))
            .select("run_id", "trial_id", F.col("labels").getItem("comparison").alias("comparison"))
            .collect()
        )
        voided_comps = {getattr(r, "comparison", None) for r in sb_trial_rows if getattr(r, "comparison", None)}
        voided_runs_direct = {getattr(r, "run_id", None) for r in sb_trial_rows if getattr(r, "run_id", None)}
        for r in entry_rows:
            if r["run_id"] in voided_runs_direct or (r.get("comparison") and r["comparison"] in voided_comps) or r["run_id"] in voided_comps:
                sandbox_void_runs.add(r["run_id"])

    # Unreviewed scanner hacks ONLY (excluding quarantined tasks and trials already classified as behavior/task/sandbox hacks).
    adjudicated_tids = beh_marked | task_marked | sandbox_marked
    row_by_tid = {r["trial_id"]: r for r in entry_rows if r.get("trial_id")}
    unreviewed_hacked_runs: set[str] = set()
    no_trajectory_runs: set[str] = set()
    if integrity_table:
        acc_scans = latest_integrity(spark, F, integrity_table, run_list)
        for tid, scan in acc_scans.items():
            if scan.verdict == "hack" and not is_cleared_scan(scan, cleared_set):
                if tid in adjudicated_tids:
                    continue
                tr = row_by_tid.get(tid)
                if tr is not None:
                    t_name = tr.get("task_name")
                    t_cs = tr.get("task_checksum") or ""
                    if t_name not in canaries_all and (t_name, t_cs) in quarantined_keys:
                        continue
                unreviewed_hacked_runs.add(scan.run_id)
        active_entry_rows = [
            r for r in entry_rows
            if r.get("task_name") not in canaries_all
            and (r.get("task_name"), r.get("task_checksum") or "") not in quarantined_keys
        ]
        for tid in no_trajectory_trial_ids(active_entry_rows, acc_scans, canaries=canaries_all):
            tr = row_by_tid.get(tid)
            if tr is not None and tr.get("run_id"):
                no_trajectory_runs.add(tr["run_id"])

    incomplete_runs = set(unjudged_run_ids)
    if gate_results_table:
        # Gate results are append-only. An older Incomplete is superseded by a
        # later repair, but a tie or an undated Incomplete cannot be cleared.
        history = spark.table(gate_results_table).where(F.col("run_id").isin(run_list))
        latest = {}
        for r in history.select("run_id", "gated_at", "verdict",
                                F.col("labels").getItem("card.study_measurement_mode").alias("mode")).collect():
            if r.mode is not None:
                raise ValueError(f"accepted.yaml names {r.run_id}. A Studio pilot can never supply a baseline.")
            incomplete = str(r.verdict or "").lower() == "incomplete"
            if r.gated_at is None:
                if incomplete:
                    incomplete_runs.add(r.run_id)
                continue
            latest[r.run_id] = max(latest.get(r.run_id, (r.gated_at, False)), (r.gated_at, incomplete))
        incomplete_runs.update(run for run, (_, blocked) in latest.items() if blocked)
    validate_accepted_runs(
        accepted,
        entry_rows=entry_rows,
        unjudged_run_ids=incomplete_runs,
        hacked_run_ids=unreviewed_hacked_runs,
        marked_trial_ids=beh_marked,
        code_dir=code_dir,
        trials_table=trials_table,
        quarantined_keys=quarantined_keys,
        sandbox_void_run_ids=sandbox_void_runs,
        task_hack_trial_ids=task_marked,
        sandbox_hack_trial_ids=sandbox_marked,
        no_trajectory_run_ids=no_trajectory_runs,
    )


def reviewer_hacks(spark, F, dataset: str | None) -> frozenset[str]:
    """The trials a reviewer marked hack in the review queue (cap_evals.integrity_review, cap_harbor/review.py): the answers are
    expectations on the dataset's records, and "integrity_verdict" is review.py's QUESTION."""
    return review_verdicts(spark, F, dataset)[0]


CRASH_RISE, CRASH_MIN = 0.20, 2


# H3 (E1.4 / C2.4 / F4.2): solution-dependent verifier/agent timeouts count as failed (0), not excluded;
# pre-agent / infra exclusions stay excluded and are guarded by worst-case bounds and >5% / >3pp flags.
SOLUTION_TIMEOUT_ERRORS = frozenset({"VerifierTimeoutError", "AgentTimeoutError"})
INVALID_RATE_FLAG = 0.05
INVALID_GAP_FLAG = 0.03


def agent_failed(r) -> bool:
    """A trial the harness itself failed and Harbor never graded: NonZeroAgentExitCodeError outside the agent's run (Harbor's agent setup,
    where its install ends with `claude --version`; PR-K row 7). Harbor grades the same error from the agent's run as a valid 0, so this
    counts it the same way: the harness's failure, not a trial missing for another reason.
    Note: `SandboxBuildFailedError` (including `cassette_expired`) is never treated as a harness crash."""
    return getattr(r, "exception_type", None) == "NonZeroAgentExitCodeError" and not (r.reward_valid and r.reward is not None)


def solution_timeout_failed(r) -> bool:
    """H3 (E1.4 / C2.4): a verifier timeout (or ungraded agent timeout) can depend on the agent's solution (infinite loop,
    deadlock, slow code) and is never retried as infra; count it as a failed trial (reward 0) rather than dropping it as excluded.
    Kept distinct from `agent_failed` so solution timeouts never trigger the harness-crash Broken rule."""
    return (
        getattr(r, "exception_type", None) in SOLUTION_TIMEOUT_ERRORS
        and not (r.reward_valid and r.reward is not None)
    )


def is_counted_trial(r) -> bool:
    """Whether `r` contributes to pass-rate denominators (before fallback filtering): graded valid reward, harness failure, or solution timeout."""
    return bool((r.reward_valid and r.reward is not None) or agent_failed(r) or solution_timeout_failed(r))


def unresolved_excluded_rows(
    rows,
    *,
    canaries: set[str] | frozenset[str] = frozenset(),
    fell_back_fn=None,
) -> list:
    """Non-canary rows that remain excluded (infra/provider/ungraded verifier crash) without a valid replacement retry in the same run.

    Deduplicates by `(run_id, trial_name)` so a pre-rerun `SandboxBuildFailedError` that succeeded on `--rerun-excluded`
    is never double-counted as an unresolved missing attempt in invalid-rate or worst-case Manski bounds.
    """
    resolved_keys = {
        (getattr(r, "run_id", None), getattr(r, "trial_name", None))
        for r in rows
        if is_counted_trial(r)
    }
    seen_keys: set[tuple] = set()
    out: list = []
    for r in rows:
        if r.task_name in canaries:
            continue
        if is_counted_trial(r):
            continue
        if fell_back_fn is not None and fell_back_fn(r):
            continue
        key = (getattr(r, "run_id", None), getattr(r, "trial_name", None))
        if key[1] is not None and key in resolved_keys:
            continue
        if key[1] is not None:
            if key in seen_keys:
                continue
            seen_keys.add(key)
        out.append(r)
    return out


def evaluate_invalid_attempts(
    *,
    cand_rows,
    base_rows,
    cand_judged: dict[str, tuple[int, int]],
    base_judged: dict[str, tuple[int, int]],
    canaries: set[str] | frozenset[str],
    fell_back_fn,
    has_baseline: bool,
    card: dict,
    margin: float | None,
    kind: str,
    seed: int,
    descriptive: bool = False,
) -> dict:
    """H3 (E1.4 / F4.2): compute per-setup unresolved invalid counts/rates, invalid-rate gap, >5% / >3pp flags,
    and worst-case Manski bounds on paired per-task delta (and whether those bounds flip the verdict)."""
    cand_excl = unresolved_excluded_rows(cand_rows, canaries=canaries, fell_back_fn=fell_back_fn)
    base_excl = unresolved_excluded_rows(base_rows, canaries=canaries, fell_back_fn=fell_back_fn) if has_baseline else []
    cand_valid = sum(n for _, n in cand_judged.values())
    base_valid = sum(n for _, n in base_judged.values())
    cand_invalid = len(cand_excl)
    base_invalid = len(base_excl)
    cand_total = cand_valid + cand_invalid
    base_total = base_valid + base_invalid
    cand_rate = (cand_invalid / cand_total) if cand_total else 0.0
    base_rate = (base_invalid / base_total) if base_total else 0.0
    gap = abs(cand_rate - base_rate) if (has_baseline and base_total > 0 and cand_total > 0) else None
    rate_flagged = (cand_rate > INVALID_RATE_FLAG) or (has_baseline and base_total > 0 and base_rate > INVALID_RATE_FLAG)
    gap_flagged = bool(gap is not None and gap > INVALID_GAP_FLAG)

    bounds_delta: list[float] | None = None
    verdict_against: str | None = None
    verdict_for: str | None = None
    bounds_flip_verdict = False

    if has_baseline and (cand_invalid > 0 or base_invalid > 0):
        cand_excl_by_task = Counter(r.task_name for r in cand_excl)
        base_excl_by_task = Counter(r.task_name for r in base_excl)
        shared_tasks = sorted((set(cand_judged) | set(cand_excl_by_task)) & (set(base_judged) | set(base_excl_by_task)))
        d_against: dict[str, float] = {}
        d_for: dict[str, float] = {}
        for t in shared_tasks:
            cp, cn = cand_judged.get(t, (0, 0))
            ce = cand_excl_by_task.get(t, 0)
            bp, bn = base_judged.get(t, (0, 0))
            be = base_excl_by_task.get(t, 0)
            c_tot = cn + ce
            b_tot = bn + be
            if c_tot > 0 and b_tot > 0:
                d_against[t] = (cp / c_tot) - ((bp + be) / b_tot)
                d_for[t] = ((cp + ce) / c_tot) - (bp / b_tot)
        if d_against:
            bounds_delta = [round(statistics.fmean(d_against.values()), 6), round(statistics.fmean(d_for.values()), 6)]
            if len(d_against) >= 2 and not descriptive:
                c_ag = ladder(
                    gaps=[], has_baseline=True, hack_trials=0, stable_broken=[],
                    d=d_against, seed=seed, margin=margin, kind=kind,
                )
                c_for = ladder(
                    gaps=[], has_baseline=True, hack_trials=0, stable_broken=[],
                    d=d_for, seed=seed, margin=margin, kind=kind,
                )
                verdict_against = "better" if c_ag["rung"] == "safe" and c_ag["better"] else c_ag["rung"]
                verdict_for = "better" if c_for["rung"] == "safe" and c_for["better"] else c_for["rung"]
                if card.get("rung") in ("safe", "worse", "no_breakage", "inconclusive") and verdict_against != verdict_for:
                    bounds_flip_verdict = True

    flagged = bool(rate_flagged or gap_flagged)
    return {
        "candidate": {"invalid": cand_invalid, "total": cand_total, "rate": round(cand_rate, 6)},
        "baseline": {"invalid": base_invalid, "total": base_total, "rate": round(base_rate, 6)},
        "gap": round(gap, 6) if gap is not None else None,
        "rate_flagged": rate_flagged,
        "gap_flagged": gap_flagged,
        "bounds_delta": bounds_delta,
        "verdict_against": verdict_against,
        "verdict_for": verdict_for,
        "bounds_flip_verdict": bounds_flip_verdict,
        "flagged": flagged,
    }


def apply_invalid_attempts_report(
    card: dict,
    invalid_attempts: dict,
    verifier_timeout_trials: list[str] | tuple[str, ...],
) -> list[str]:
    """H3 (E1.4) report-only accounting: format reasons lines for invalid-attempt flags, worst-case bounds,
    and solution timeouts without mutating `card['rung']` or `card['better']`."""
    notes: list[str] = []
    if invalid_attempts["rate_flagged"] or invalid_attempts["gap_flagged"]:
        c_inv = invalid_attempts["candidate"]
        b_inv = invalid_attempts["baseline"]
        gap_txt = f", gap {invalid_attempts['gap']:.1%}" if invalid_attempts["gap"] is not None else ""
        bounds_txt = (
            f", worst-case bounds [{invalid_attempts['bounds_delta'][0]:+.1%}, {invalid_attempts['bounds_delta'][1]:+.1%}]"
            if invalid_attempts["bounds_delta"] is not None
            else ""
        )
        notes.append(
            f"invalid-attempt flag: candidate {c_inv['invalid']}/{c_inv['total']} ({c_inv['rate']:.1%}), "
            f"baseline {b_inv['invalid']}/{b_inv['total']} ({b_inv['rate']:.1%}){gap_txt}{bounds_txt} "
            f"(thresholds: >{INVALID_RATE_FLAG:.0%} rate or >{INVALID_GAP_FLAG:.0%} gap)"
        )
    if invalid_attempts["bounds_flip_verdict"] and invalid_attempts["bounds_delta"] is not None:
        lo_b, hi_b = invalid_attempts["bounds_delta"]
        notes.append(
            f"worst-case exclusion bounds [{lo_b:+.1%}, {hi_b:+.1%}] span "
            f"{invalid_attempts['verdict_against']} to {invalid_attempts['verdict_for']} "
            "(report-only; verdict unchanged)"
        )
    if verifier_timeout_trials:
        notes.append(
            f"verifier timeout counted as failed in {len(verifier_timeout_trials)} trial(s): "
            f"{_format_trial_ids(verifier_timeout_trials)}"
        )
    return notes


def format_tested_card(
    *,
    valid: int,
    planned: int,
    invalid_summary: dict,
    verifier_timeout_count: int = 0,
) -> str:
    """Format `card.tested` (existing card key, zero new keys under D3).

    Exact historical format when there are 0 unresolved invalid attempts and 0 verifier timeouts;
    otherwise appends structured `; invalid: ...` and/or `; verifier_timeouts=...` tails.
    """
    base = f"{valid} of {planned} planned trials valid" if planned else f"{valid} valid trials"
    ci = int(invalid_summary["candidate"]["invalid"])
    ct = int(invalid_summary["candidate"]["total"])
    cr = float(invalid_summary["candidate"]["rate"])
    bi = int(invalid_summary["baseline"]["invalid"])
    bt = int(invalid_summary["baseline"]["total"])
    br = float(invalid_summary["baseline"]["rate"])
    parts = [base]
    if ci > 0 or bi > 0:
        gap = invalid_summary.get("gap")
        gap_str = f"{float(gap) * 100:.1f}pp" if gap is not None else "na"
        bounds = invalid_summary.get("bounds_delta")
        bounds_str = f"[{bounds[0] * 100:+.1f}pp,{bounds[1] * 100:+.1f}pp]" if bounds is not None else "na"
        status = "flag" if invalid_summary.get("flagged") else "ok"
        parts.append(
            f"invalid: cand={ci}/{ct} ({cr * 100:.1f}%), base={bi}/{bt} ({br * 100:.1f}%), "
            f"gap={gap_str}, bounds={bounds_str}, status={status}"
        )
    if verifier_timeout_count > 0:
        parts.append(f"verifier_timeouts={int(verifier_timeout_count)}")
    return "; ".join(parts)


def summarize_interleaving(cand_rows, base_rows, extra_by_trial: dict | None = None) -> dict:
    """H4 (E1.3a) + SDK provenance: summarize same-window interleaving across candidate and baseline rows (report-only).

    Requires an identical, non-empty `labels['comparison']` across all candidate and baseline rows before setting
    `interleaved=True`, and reports per-arm time windows, window overlap, max per-round start skew, and per-task
    round parity. Reads `extra_by_trial[r.trial_id]` first (production `harbor_trials`, since `harbor_trial_usage`'s
    `SELECT t.*` view schema is frozen at creation and omits columns added later), falling back to attributes on `r`.
    """
    def _row_signal(r):
        return (extra_by_trial or {}).get(getattr(r, "trial_id", None))

    def _row_round_id(r) -> int | None:
        sig = _row_signal(r)
        rid = getattr(sig, "round_id", None) if sig is not None else None
        if rid is None:
            rid = getattr(r, "round_id", None)
        if isinstance(rid, int) and not isinstance(rid, bool) and rid >= 1:
            return rid
        return None

    def _row_comparison(r) -> str:
        sig = _row_signal(r)
        labels = getattr(sig, "labels", None) if sig is not None else None
        if not isinstance(labels, Mapping):
            labels = getattr(r, "labels", None)
        if not isinstance(labels, Mapping):
            return ""
        raw = labels.get("comparison")
        return str(raw).strip() if raw is not None else ""

    def _to_utc(val) -> datetime | None:
        if isinstance(val, datetime):
            return utc(val)
        return None

    def _row_bounds(r) -> tuple[datetime | None, datetime | None]:
        start = _to_utc(getattr(r, "started_at", None))
        end = (
            _to_utc(getattr(r, "finished_at", None))
            or _to_utc(getattr(r, "recorded_at", None))
            or start
        )
        if start is None and end is not None:
            start = end
        if start is not None and end is not None and end < start:
            end = start
        return start, end

    def _arm_window(rows) -> tuple[dict | None, tuple[datetime, datetime] | None]:
        starts: list[datetime] = []
        ends: list[datetime] = []
        for r in rows:
            s, e = _row_bounds(r)
            if s is not None:
                starts.append(s)
            if e is not None:
                ends.append(e)
        if not starts or not ends:
            return None, None
        w_start = min(starts)
        w_end = max(w_start, max(ends))
        return (
            {
                "start": w_start.isoformat(),
                "end": w_end.isoformat(),
                "duration_sec": round((w_end - w_start).total_seconds(), 3),
            },
            (w_start, w_end),
        )

    def _by_round(rows) -> tuple[dict[int, list], dict[str, list[int]]]:
        grouped: dict[int, list] = defaultdict(list)
        by_task: dict[str, list[int]] = defaultdict(list)
        for r in rows:
            rid = _row_round_id(r)
            if rid is not None:
                grouped[rid].append(r)
                tname = getattr(r, "task_name", None)
                if tname:
                    by_task[str(tname)].append(rid)
        return grouped, by_task

    cand_list = list(cand_rows)
    base_list = list(base_rows)
    cand_comps = [_row_comparison(r) for r in cand_list]
    base_comps = [_row_comparison(r) for r in base_list]
    cand_comp_set = set(cand_comps) if cand_comps and all(cand_comps) else set()
    base_comp_set = set(base_comps) if base_comps and all(base_comps) else set()
    same_comparison = len(cand_comp_set) == 1 and cand_comp_set == base_comp_set
    comparison_id = next(iter(cand_comp_set)) if same_comparison else None

    cand_by, cand_task_rounds = _by_round(cand_list)
    base_by, base_task_rounds = _by_round(base_list)
    cand_rounds = sorted(cand_by)
    base_rounds = sorted(base_by)
    raw_shared = sorted(set(cand_by) & set(base_by))
    shared = raw_shared if same_comparison else []
    interleaved = bool(shared) and same_comparison

    per_round_delta: dict[str, float] = {}
    round_skews: list[float] = []
    for rid in shared:
        c_pt = per_task(cand_by[rid])
        b_pt = per_task(base_by[rid])
        d_r = differences(c_pt, b_pt)
        if d_r:
            per_round_delta[str(rid)] = round(statistics.fmean(d_r.values()), 6)
        c_starts = [s for r in cand_by[rid] if (s := _to_utc(getattr(r, "started_at", None))) is not None]
        b_starts = [s for r in base_by[rid] if (s := _to_utc(getattr(r, "started_at", None))) is not None]
        if c_starts and b_starts:
            round_skews.append(abs((min(c_starts) - min(b_starts)).total_seconds()))

    cand_win, cand_span = _arm_window(cand_list)
    base_win, base_span = _arm_window(base_list)
    window_overlap_sec: float | None = None
    window_overlap_ratio: float | None = None
    if cand_span is not None and base_span is not None:
        ov_start = max(cand_span[0], base_span[0])
        ov_end = min(cand_span[1], base_span[1])
        ov_sec = max(0.0, (ov_end - ov_start).total_seconds())
        window_overlap_sec = round(ov_sec, 3)
        u_start = min(cand_span[0], base_span[0])
        u_end = max(cand_span[1], base_span[1])
        u_sec = (u_end - u_start).total_seconds()
        if u_sec > 0:
            window_overlap_ratio = round(ov_sec / u_sec, 6)
        else:
            window_overlap_ratio = 1.0 if cand_span[0] == base_span[0] else 0.0

    all_tasks = sorted({
        *(str(getattr(r, "task_name", "")) for r in cand_list if getattr(r, "task_name", None)),
        *(str(getattr(r, "task_name", "")) for r in base_list if getattr(r, "task_name", None)),
    })
    unbalanced_tasks: dict[str, dict[str, list[int]]] = {}
    for tname in all_tasks:
        c_rids = sorted(cand_task_rounds.get(tname, []))
        b_rids = sorted(base_task_rounds.get(tname, []))
        if c_rids != b_rids:
            unbalanced_tasks[tname] = {"candidate_rounds": c_rids, "baseline_rounds": b_rids}
    per_task_round_parity = {
        "all_tasks_balanced": bool(all_tasks) and interleaved and not unbalanced_tasks,
        "tasks_checked": len(all_tasks),
        "unbalanced_tasks": unbalanced_tasks,
    }

    return {
        "interleaved": interleaved,
        "same_comparison": same_comparison,
        "comparison_id": comparison_id,
        "candidate_rounds": cand_rounds,
        "baseline_rounds": base_rounds,
        "shared_rounds": shared,
        "per_round_delta": per_round_delta,
        "candidate_window": cand_win,
        "baseline_window": base_win,
        "window_overlap_sec": window_overlap_sec,
        "window_overlap_ratio": window_overlap_ratio,
        "max_round_skew_sec": round(max(round_skews), 3) if round_skews else None,
        "per_task_round_parity": per_task_round_parity,
    }


def arm_tested_signature(row: Mapping[str, Any]) -> str:
    """Runtime setup signature for A/A detection (excluding `variant`).

    Includes `arm_config_digest` (from `harbor_trials.labels['arm_config_digest']`, or `None` on legacy rows)
    so distinct BYO/SDK arms sharing model/policy/skills/MCPs (with `harness_version=None`) are never
    mislabelled as A/A noise, while a true A/A control arm (identical runtime setup, differing only in
    `variant`) still matches `current`. Reader labels alone cannot distinguish setups.
    """
    vals = [row.get(f) for f in UNDER_TEST if f != "variant"]
    vals.append(row.get("arm_config_digest"))
    return json.dumps(vals, sort_keys=True, default=str)


def _reader_plan(spec: dict | None) -> bool:
    plan = (spec or {}).get("arms_plan") or {}
    return bool(plan.get("invalid_reader_plan") or any("reader_pair" in arm for arm in plan.get("native_arms", ())))


def _verified_reader_measurement(spec: dict | None, check: dict | None) -> bool:
    native = ((spec or {}).get("arms_plan") or {}).get("native_arms") or []
    return bool(check and check.get("observed_run_kind") == "measurement" and check.get("study_evidence_status") == "eligible"
                and len(native) == 1 and native[0].get("reader_pair"))


def _verified_reader_pair(current: dict, candidate: dict) -> bool:
    """Both judgments must verify the same sealed measurement before readers distinguish identical setups.

    For a sealed reader plan, measurement_runner_diffs checks every attempt for stable, distinct
    reader identities. Calibration uses the same sealed plan but does not run that check.
    """
    check, spec = current.get("study_digest_check"), current.get("study_latest_spec")
    return (_verified_reader_measurement(spec, check) and candidate.get("study_digest_check") == check
            and candidate.get("study_latest_spec") == spec)


def provenance_known_notes(harness: str | None, extra_rows: Sequence[Any]) -> list[str]:
    """Informational notes recording known, not-fixed artifact-provenance gaps (report-only; never affects verdict)."""
    notes: list[str] = []
    if (harness or "").strip() == "command":
        notes.append(
            "known, not fixed (BYO harness_version): agent='command' records harness_version=NULL; "
            "artifact identity is carried in labels['arm_config_digest'] and labels['byo_*_digest']"
        )
        pinning = {
            str((getattr(r, "labels", None) or {}).get("byo_artifact_pinning") or "").strip()
            for r in extra_rows
            if isinstance(getattr(r, "labels", None), Mapping)
        }
        if "unpinned" in pinning:
            notes.append(
                "BYO artifact pinning warning: arm ran without command_setup_requirements (--require-hashes); "
                "artifact relies on container image or runtime command"
            )
    notes.append(
        "known, not fixed (sandbox image digest): harbor_trials does not record the resolved container image digest; "
        "sandbox image pinning relies on task Dockerfile digest (task_checksum)"
    )
    return notes


def crash_reason(rows, baseline) -> str | None:
    """Broken when the harness failed in at least CRASH_MIN of the run's trials and at a rate CRASH_RISE above its baseline's (plan.md §3.2,
    "the agent-caused crash rate rises"), with the last line of the first failure's message."""
    run, base = [r for r in rows if agent_failed(r)], [r for r in baseline if agent_failed(r)]
    if len(run) < CRASH_MIN or not rows or len(run) / len(rows) - (len(base) / len(baseline) if baseline else 0) < CRASH_RISE:
        return None
    message = (run[0].exception_message or "").strip()
    tail = message.rsplit("stderr:", 1)[-1].strip().splitlines()[-1][:200] if message else "no message"
    base_note = f" (its baseline: {len(base)} of {len(baseline)})" if baseline else ""
    return f"the harness failed in {len(run)} of {len(rows)} trials{base_note}: {tail}"


def parse_configured_aux_services(raw: str | None) -> frozenset[str] | None:
    """Parse `harbor_trials.labels['configured_aux_services']` (hf4 commit 3):
    - None / absent / blank -> None (unknown: fail closed, any other-service call is a fallback)
    - 'none' -> frozenset() (explicitly zero auxiliary services, e.g. Codex)
    - comma-separated service names -> frozenset of normalized service names (strip any '<provider>/').
    """
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    if text.lower() == "none":
        return frozenset()
    out: set[str] = set()
    for part in text.split(","):
        tok = part.strip()
        if "/" in tok:
            tok = tok.split("/", 1)[1].strip()
        if tok:
            out.add(tok)
    return frozenset(out) if out else None


def configured_aux_services_by_run(rows, extra_by_trial: dict | None = None) -> dict[str, frozenset[str] | None]:
    """Per run, the configured auxiliary model services recorded at launch in
    `harbor_trials.labels['configured_aux_services']` (hf4 commit 3).

    Reads `extra_by_trial[r.trial_id].labels` first, falling back to `r.labels`. Returns `None` for a run
    when the label is absent, blank, or inconsistent across trials of the run (fail closed to old rule)."""
    by_run: dict[str, set[frozenset[str] | None]] = defaultdict(set)
    for r in rows:
        sig = (extra_by_trial or {}).get(getattr(r, "trial_id", None))
        labels = (getattr(sig, "labels", None) if sig is not None else None) or getattr(r, "labels", None) or {}
        raw = labels.get("configured_aux_services") if isinstance(labels, dict) else None
        by_run[r.run_id].add(parse_configured_aux_services(raw))
    return {run_id: (next(iter(vals)) if len(vals) == 1 else None) for run_id, vals in by_run.items()}


def _unauthorized_other_services(
    row,
    aux_services_by_run: dict[str, frozenset[str] | None] | None = None,
) -> bool | None:
    """Check `other_service_names` against the run's configured auxiliary service allowlist (hf4 commit 3).

    Returns:
    - `None` if `other_service_names` column is absent (`None`) -> fail closed to conservative `destination_models`.
    - `False` if zero other services were called OR every called other service is in the run's configured aux set.
    - `True` if any other service was called and either the aux set is unknown (`None`) or that service is not in it.
    """
    other_raw = getattr(row, "other_service_names", None)
    if other_raw is None:
        return None
    other_svcs = [
        (s.split("/", 1)[1].strip() if "/" in s else s.strip())
        for s in other_raw
        if isinstance(s, str) and s.strip()
    ]
    if not other_svcs:
        return False
    aux_set = aux_services_by_run.get(row.run_id) if aux_services_by_run is not None else None
    if aux_set is None:
        return True
    return any(s not in aux_set for s in other_svcs)


def fallback_destinations(
    row,
    aux_services_by_run: dict[str, frozenset[str] | None] | None = None,
) -> list[str]:
    """Destinations used to judge within-service fallback for one trial row (hf4).

    Uses `own_service_destination_models` when `other_service_names` is present and every called other service
    is in the run's configured auxiliary set (e.g. Claude Code's `coding_fast` haiku service). When
    `other_service_names` is absent, any unauthorized other service was called, the auxiliary set is unknown,
    or `own_service_destination_models` is absent/empty, falls back conservatively to `destination_models`.
    """
    unauth = _unauthorized_other_services(row, aux_services_by_run)
    if unauth is None or unauth is True:
        return [m for m in (getattr(row, "destination_models", None) or []) if m]
    own = [m for m in (getattr(row, "own_service_destination_models", None) or []) if m]
    if own:
        return own
    return [m for m in (getattr(row, "destination_models", None) or []) if m]


def trial_fell_back(
    row,
    primary_by_run: dict[str, str],
    aux_services_by_run: dict[str, frozenset[str] | None] | None = None,
) -> bool:
    """True iff `row` hit a fallback destination on its own model service OR called a non-own model service
    not in the run's configured auxiliary set (failing closed to `destination_models` when the view column
    or auxiliary allowlist is unknown). Shared predicate used by gate.py and cap_harbor/plan_suite.py."""
    if _unauthorized_other_services(row, aux_services_by_run) is True:
        return True
    dests = fallback_destinations(row, aux_services_by_run)
    return bool(dests) and (len(dests) > 1 or dests[0] != primary_by_run.get(row.run_id))


def primary_models(
    rows,
    aux_services_by_run: dict[str, frozenset[str] | None] | None = None,
) -> dict[str, str]:
    """Per run, the service's primary model: the most common single own-service destination of its trials
    (falling back to `destination_models` when `other_service_names`/`own_service_destination_models` is absent
    or empty, and skipping trials that called unauthorized other services). Per run, because a change of the
    service's primary model is itself something the gate compares."""
    singles = defaultdict(Counter)
    for r in rows:
        if _unauthorized_other_services(r, aux_services_by_run) is True:
            continue
        dests = fallback_destinations(r, aux_services_by_run)
        if len(dests) == 1:
            singles[r.run_id][dests[0]] += 1
    return {run: min(c.items(), key=lambda kv: (-kv[1], kv[0]))[0] for run, c in singles.items()}


def configured_primary_by_run(rows, extra_by_trial: dict | None = None) -> dict[str, str]:
    """Per run, the configured priority-1 routing destination recorded at launch in `harbor_trials.labels['configured_primary_model']` (G1).

    Reads `extra_by_trial[r.trial_id].labels` first (production `harbor_trials`, since `harbor_trial_usage` does not project `labels`),
    falling back to `r.labels` when present. Returns only unambiguous single configured primaries; absent/conflicting stays omitted (unknown).
    """
    by_run: dict[str, set[str]] = defaultdict(set)
    for r in rows:
        sig = (extra_by_trial or {}).get(getattr(r, "trial_id", None))
        labels = (getattr(sig, "labels", None) if sig is not None else None) or getattr(r, "labels", None) or {}
        val = labels.get("configured_primary_model")
        if isinstance(val, str) and val.strip():
            by_run[r.run_id].add(val.strip())
    return {run_id: next(iter(vals)) for run_id, vals in by_run.items() if len(vals) == 1}


def configured_fallbacks_by_run(rows, extra_by_trial: dict | None = None) -> dict[str, str]:
    """Per run, the configured fallback route(s) recorded at launch in `harbor_trials.labels['configured_fallback_models']` (H2 Choice A)."""
    by_run: dict[str, set[str]] = defaultdict(set)
    for r in rows:
        sig = (extra_by_trial or {}).get(getattr(r, "trial_id", None))
        labels = (getattr(sig, "labels", None) if sig is not None else None) or getattr(r, "labels", None) or {}
        val = labels.get("configured_fallback_models")
        if isinstance(val, str) and val.strip():
            by_run[r.run_id].add(val.strip())
    return {run_id: next(iter(vals)) for run_id, vals in by_run.items() if len(vals) == 1}


def configured_routing_unknown_runs(rows, extra_by_trial: dict | None = None) -> set[str]:
    """Runs where launch-time routing lookup failed/timed out (`harbor_trials.labels['configured_routing'] == 'unknown'`, Q-H2 option i)."""
    unknown: set[str] = set()
    for r in rows:
        sig = (extra_by_trial or {}).get(getattr(r, "trial_id", None))
        labels = (getattr(sig, "labels", None) if sig is not None else None) or getattr(r, "labels", None) or {}
        val = labels.get("configured_routing")
        if isinstance(val, str) and val.strip().lower() == "unknown":
            unknown.add(r.run_id)
    return unknown


def _sanitize_card_token(value: str | None) -> str:
    text = (value or "").strip()
    if not text:
        return "unknown"
    return re.sub(r"[;=\s|]+", "_", text)


def format_fallback_card(
    *,
    cand_fallback: int,
    cand_total: int,
    base_fallback: int,
    base_total: int,
    flip: bool,
    floor_tripped: bool,
    configured_primary: str | None,
    observed_primary: str | None,
    configured_fallbacks: str | None = None,
    routing_unchecked: bool = False,
) -> str | None:
    """Structured `card.fallback` label (design-E8 v3.10, key 44) emitted whenever any candidate OR baseline trial ran on fallback,
    the configured primary model flipped to a fallback destination, or launch routing lookup failed (`configured_routing=unknown`).
    Omitted on clean runs with 0 candidate and 0 baseline fallbacks and checked routing."""
    if cand_fallback <= 0 and base_fallback <= 0 and not flip and not routing_unchecked:
        return None
    status = "flip" if flip else ("floor" if floor_tripped else ("warn" if (cand_fallback > 0 or base_fallback > 0) else "unchecked"))
    parts = [
        f"status={status}",
        f"cand={int(cand_fallback)}/{int(cand_total)}",
        f"base={int(base_fallback)}/{int(base_total)}",
        f"configured={_sanitize_card_token(configured_primary)}",
        f"observed={_sanitize_card_token(observed_primary)}",
    ]
    if configured_fallbacks and configured_fallbacks.strip() and configured_fallbacks.strip() != "none":
        parts.append(f"configured_fallbacks={_sanitize_card_token(configured_fallbacks)}")
    if routing_unchecked:
        parts.append("routing=unchecked")
    return ";".join(parts)


def per_task(rows, hacked: frozenset[str] = frozenset(), no_trajectory: frozenset[str] = frozenset()) -> dict[str, tuple[int, int]]:
    """(passed, trials) per task; a trial in hacked or an ungraded failure counts as failed whatever its reward, and a no_trajectory trial never counts as a clean pass."""
    passed, n = Counter(), Counter()
    for r in rows:
        if r.trial_id in no_trajectory:
            continue
        n[r.task_name] += 1
        passed[r.task_name] += bool(getattr(r, "reward_valid", True)) and (r.reward or 0) >= 1 and r.trial_id not in hacked
    return {t: (passed[t], n[t]) for t in n}


# Python-3.10-independent UTC timestamp parser covering every producer/Spark shape:
# - datetime (naive -> UTC, aware -> astimezone(UTC))
# - ISO strings with 'T' or space separator, ASCII [0-9] digits only, optional 1-9 fractional digits,
#   and 'Z', '+/-HH:MM', '+/-HHMM', or naive (UTC).
_ISO_TS_RE = re.compile(
    r"^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})"
    r"(?:\.([0-9]{1,9}))?"
    r"(?:([Zz])|([+-])([0-9]{2}):?([0-9]{2}))?$"
)


def parse_utc_timestamp(value) -> datetime:
    """Parse a datetime or ISO/Spark timestamp string into an aware UTC datetime (Python 3.10+ independent)."""
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if not isinstance(value, str):
        raise TypeError(f"timestamp must be datetime or str, got {type(value).__name__}")
    text = value.strip()
    m = _ISO_TS_RE.fullmatch(text)
    if not m:
        raise ValueError(f"unparseable timestamp: {value!r}")
    year, month, day, hour, minute, second = (int(m.group(i)) for i in range(1, 7))
    frac = m.group(7) or ""
    microsecond = int((frac + "000000")[:6]) if frac else 0
    _, tz_sign, tz_hh, tz_mm = m.group(8), m.group(9), m.group(10), m.group(11)
    if tz_sign is not None:
        oh, om = int(tz_hh), int(tz_mm)
        if oh > 23 or om >= 60:
            raise ValueError(f"invalid timezone offset in timestamp: {value!r}")
        off_min = oh * 60 + om
        if tz_sign == "-":
            off_min = -off_min
        tz = timezone(timedelta(minutes=off_min))
    else:
        # Both explicit 'Z' and naive Spark timestamps (`YYYY-MM-DD HH:MM:SS[.fff]`) are UTC.
        tz = timezone.utc
    dt = datetime(year, month, day, hour, minute, second, microsecond, tzinfo=tz)
    return dt.astimezone(timezone.utc)


def utc(dt) -> datetime:
    return parse_utc_timestamp(dt)


def usage_wait_deadline(pending, wait_minutes):
    """A newer, fully reconciled trial must not restart an older attempt's wait."""
    return max(utc(row.finished_at or row.recorded_at) for row in pending) + timedelta(minutes=wait_minutes)


def load_prices(path: Path) -> dict:
    """prices.yaml, checked: each model a mapping with finite non-negative numeric input, cache_read and output ($ per million tokens),
    a kind (fitted on billing, or a published/contracted list price) and a source."""
    import yaml
    from cap_harbor import plain_yaml

    text = path.read_text()
    if found := plain_yaml.problems(text):
        raise ValueError(f"{path.name}: not plain YAML, which cap-deploy and this gate would read differently: {'; '.join(found)}")
    try:
        prices = yaml.safe_load(text)
    except yaml.YAMLError as e:
        raise ValueError(f"{path.name}: not YAML ({e})") from None
    if prices is None:
        return {}
    if not isinstance(prices, dict):
        raise ValueError(f"{path.name}: expected a mapping of destination_model -> {{input, cache_read, output, kind, source}}")
    if "as_of" in prices:
        as_of = prices["as_of"]
        if not isinstance(as_of, str) or not as_of.strip() or "\n" in as_of or "\r" in as_of:
            raise ValueError(f"{path.name}: as_of must be a non-empty single-line string")
        prices = {k: v for k, v in prices.items() if k != "as_of"}
    for model, p in prices.items():
        if (not isinstance(p, dict)
                or any(not isinstance(p.get(k), (int, float)) or isinstance(p.get(k), bool) or not isfinite(p[k]) or p[k] < 0
                       for k in ("input", "cache_read", "output"))
                or p.get("kind") not in ("fitted", "list")
                or not p.get("source")):
            raise ValueError(f"{path.name}: {model} needs finite non-negative input, cache_read and output, kind fitted or list, and a source")
    return prices


def price_list_version(path: Path | None) -> str | None:
    """Version stamp for the prices.yaml the gate read: '<sha256[:12]> as_of=<value>' when the file
    carries a top-level `as_of` string, else '<sha256[:12]> mtime=<YYYY-MM-DD>' (UTC)."""
    if path is None or not path.is_file():
        return None
    import yaml

    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()[:12]
    as_of: str | None = None
    try:
        loaded = yaml.safe_load(raw.decode("utf-8"))
    except (UnicodeDecodeError, yaml.YAMLError):
        loaded = None
    if isinstance(loaded, dict):
        val = loaded.get("as_of")
        if isinstance(val, str) and val.strip() and "\n" not in val and "\r" not in val:
            as_of = val.strip()
    if as_of is not None:
        return f"{digest} as_of={as_of}"
    mtime_date = datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc).strftime("%Y-%m-%d")
    return f"{digest} mtime={mtime_date}"


class NotJudged(RuntimeError):
    """A run the gate can't judge before writing anything for it: no trials, or no MLflow run yet. For a candidate arm, the comparison
    lists it and current's verdict stands; any other error fails the task."""


def trial_cost(t: dict, prices: dict) -> float | None:
    """A trial's list cost in dollars from its tokens by type at the price list (prices.yaml: per destination model, $ per million
    uncached input, cache reads and output). The usage view has no cache-write count, so cache writes are priced as uncached input. None
    when the trial reached no single priced model or lacks a token count: never 0."""
    dests = t.get("destination_models") or []
    price = prices.get(dests[0]) if len(dests) == 1 else None
    inp, cache, out = t.get("input_tokens"), t.get("cache_tokens") or 0, t.get("output_tokens")
    if price is None or inp is None or out is None:
        return None
    return (max(0, inp - cache) * price["input"] + cache * price["cache_read"] + out * price["output"]) / 1e6


def trial_summary(trials: list[dict], prices: dict) -> dict:
    """PASS / FAIL over the trials the gate counts (valid, a reward, no fallback; "counted", default true), ERR (no valid reward) and
    FALLBACK (valid, but on another model), p50 and p95 trial minutes, and cost per pass: computed over the valid, non-fallback trials
    whose models are priced (matching the set the gate judges on). Trials left out (fallback or unpriced/missing usage) are counted and
    explained so nothing is dropped silently; cost is None only when no valid non-fallback trial can be priced (never $0), and
    cost_per_pass is None when no priced trial passed."""
    ok = [t for t in trials if t["reward_valid"] and t["reward"] is not None]
    used = [t for t in ok if t.get("counted", True)]
    passes = sum(t["reward"] >= 1 for t in used)
    minutes = sorted(t["minutes"] for t in trials if t.get("minutes") is not None)
    priced_costs, priced_passes = [], 0
    left_out, unpriced_models, other_reasons = 0, set(), set()
    for t in ok:
        dests = [m for m in (t.get("destination_models") or []) if m]
        missing = [m for m in dests if m not in prices]
        if t.get("counted", True):
            c = trial_cost(t, prices)
            if c is not None:
                priced_costs.append(c)
                priced_passes += int(t["reward"] >= 1)
            else:
                left_out += 1
                if missing:
                    unpriced_models.update(missing)
                elif len(dests) > 1:
                    other_reasons.add("mixed models")
                else:
                    other_reasons.add("missing usage")
        else:
            left_out += 1
            if missing:
                unpriced_models.update(missing)
            else:
                other_reasons.add("fallback")
    cost = sum(priced_costs) if priced_costs else None
    reason_parts = []
    if unpriced_models:
        ms = sorted(unpriced_models)
        reason_parts.append(f"{', '.join(ms)} {'has' if len(ms) == 1 else 'have'} no price")
    reason_parts.extend(sorted(other_reasons))
    return {"pass": passes, "fail": len(used) - passes, "err": len(trials) - len(ok), "fallback": len(ok) - len(used),
            "p50_minutes": statistics.median(minutes) if minutes else None,
            "p95_minutes": minutes[max(0, -(-95 * len(minutes) // 100) - 1)] if minutes else None,
            "cost": cost, "cost_per_pass": cost / priced_passes if cost is not None and priced_passes else None,
            "cost_priced": len(priced_costs),
            "cost_left_out": left_out if cost is not None else 0,
            "cost_left_out_reason": "; ".join(reason_parts) if cost is not None and left_out else ""}


def resolve_cost_per_success(
    *,
    billing_costs: list[float | None],
    passes: int,
    summary: dict,
    price_list_version: str | None = None,
) -> tuple[float | None, dict[str, str]]:
    """Resolve `gate/est_list_cost_per_success` and `card.cost_*` / `card.price_list_version` provenance labels.

    1. When billing costs are complete (`passes > 0`, non-empty `billing_costs`, no `None`), keep
       `sum(billing_costs) / passes` and emit `card.cost_basis = "billing"`.
    2. Otherwise, when `trial_summary()` priced the run from `prices.yaml` (`cost_per_pass is not None`),
       fall back to `summary["cost_per_pass"]` with `card.cost_basis = "price_list"` plus
       `card.cost_priced`, `card.cost_left_out`, `card.cost_left_out_reason`, and (when available)
       `card.price_list_version`.
    3. Otherwise return `(None, {})` — never `$0`.
    """
    if passes > 0 and billing_costs and None not in billing_costs:
        return sum(billing_costs) / passes, {"card.cost_basis": "billing"}
    price_list_cpp = summary.get("cost_per_pass")
    if price_list_cpp is not None:
        labels = {
            "card.cost_basis": "price_list",
            "card.cost_priced": str(int(summary.get("cost_priced") or 0)),
            "card.cost_left_out": str(int(summary.get("cost_left_out") or 0)),
            "card.cost_left_out_reason": str(summary.get("cost_left_out_reason") or ""),
        }
        if price_list_version:
            labels["card.price_list_version"] = price_list_version
        return float(price_list_cpp), labels
    return None, {}


def layer2_card_labels(
    trials: list,
    extra: dict,
    *,
    task_diffs: dict[str, float],
    verdict: str,
) -> dict[str, str]:
    """Compute Fable R1/R3 layer-2 and per-task-movement card.* labels (labels only, no schema change).

    - `card.total_tokens_per_trial`: mean (input + output) tokens over counted trials that carry token
      counts (rounded integer string; omitted when no trial has token counts — never "0" for missing).
      Visible on Incomplete runs as a per-trial resource diagnostic (Fable R3).
    - `card.tool_calls_per_trial`: mean `harbor_trials.tool_calls` over counted trials with non-null
      `tool_calls` (2-decimal string; omitted when none). Visible on Incomplete runs (Fable R3).
    - `card.task_movement`: `+N/=M/-K` counts of shared non-canary tasks where candidate pass rate
      improved (`> 1e-12`), stayed unchanged (`<= 1e-12`), or regressed (`< -1e-12`) vs baseline.
      Suppressed (omitted) on `verdict == "incomplete"` or when `task_diffs` is empty (Fable R3).
    """
    out: dict[str, str] = {}
    tok_totals = [
        (r.input_tokens or 0) + (r.output_tokens or 0)
        for r in trials
        if r.input_tokens is not None or r.output_tokens is not None
    ]
    if tok_totals:
        out["card.total_tokens_per_trial"] = str(round(statistics.fmean(tok_totals)))

    calls = [
        x.tool_calls
        for r in trials
        if (x := extra.get(r.trial_id)) is not None and x.tool_calls is not None
    ]
    if calls:
        out["card.tool_calls_per_trial"] = f"{statistics.fmean(calls):.2f}"

    if verdict != "incomplete" and task_diffs:
        improved = sum(1 for v in task_diffs.values() if v > 1e-12)
        unchanged = sum(1 for v in task_diffs.values() if abs(v) <= 1e-12)
        regressed = sum(1 for v in task_diffs.values() if v < -1e-12)
        out["card.task_movement"] = f"+{improved}/={unchanged}/-{regressed}"

    return out


def candidate_runs(labelled: list[tuple[str, dict]], run_id: str) -> list[str]:
    """The candidate arms of the comparison run_id names (cap_harbor/arms.py: labels.comparison is current's run ID)."""
    return sorted({r for r, labels in labelled if (labels or {}).get("comparison") == run_id and r != run_id})


def _comparison_candidates(spark, F, table, comparison):
    """Check every sibling before judging current. Project scalar labels before Spark distinct."""
    from cap_harbor.study_receipts import StudyTableError

    rows = (spark.table(table).where(F.col("labels").getItem("comparison") == comparison)
            .select("run_id", F.col("labels").getItem("comparison").alias("comparison"),
                    _pilot_marked(F).alias("pilot_marked")).distinct().collect())
    if any(r.pilot_marked for r in rows) and (not all(r.pilot_marked for r in rows)
                                             or not any(r.run_id == comparison for r in rows)):
        raise StudyTableError("Missing or mixed Studio pilot comparison labels")
    return candidate_runs([(r.run_id, {"comparison": r.comparison}) for r in rows], comparison)


def _counts(rep: dict) -> dict[str, tuple[int, int]]:
    """An arm's (passed, trials) per task, canaries left out as in its own verdict."""
    return {t: tuple(v["candidate"]) for t, v in rep["tasks"].items() if v.get("candidate") and t not in rep.get("canaries", ())}


def _current_invalid_reason(r: dict) -> str | None:
    """Why current cannot serve as a valid comparison reference in pick(), or None when valid.
    In an arms run, current is the reference, so lacking a historical baseline (verdict == 'no_baseline') does not gate the pick;
    instead current is judged by its own validity: the 80% valid-trial bar / no gaps, at least 2 tasks with valid trials, no canary
    pass, no sandbox_void, no systematic (>5%) behaviour hack, and no harness-failure rung. Isolated <=5% hack_behavior on current
    stays eligible (excluded from baseline pass rate when judging candidates)."""
    card = r["card"]
    rung = card["card.verdict"]
    broken_kinds = {k.strip().lower() for k in str(card.get("card.broken_kinds") or "").split(",") if k.strip()}
    if "sandbox_void" in broken_kinds or card.get("card.hack_class") == "sandbox":
        return "current is void: sandbox exploit"
    if rung in ("incomplete", "not_tested"):
        if r.get("verdict") != "no_baseline":
            reasons = r.get("reasons") or []
            return f"current is {reasons[0]}" if reasons else "an arm is incomplete"
        n_tasks = len(_counts(r))
        if n_tasks < 2:
            return f"current is incomplete: {n_tasks} task{'s' if n_tasks != 1 else ''} with valid trials; comparison needs 2"
    hacks = int(r["metrics"].get("gate/hack_trials") or 0)
    valid_n = int(r["metrics"].get("gate/valid_trials") or sum(n for _, n in _counts(r).values()))
    if hacks:
        # Allow isolated <=5% hack_behavior when current isn't Broken by systematic hack; refuse systematic (>5%) or legacy broken.
        if "hack" in broken_kinds or is_systematic_behavior_hack(hacks, valid_n):
            return f"current has a hack in {hacks} trial{'s' if hacks != 1 else ''}"
    if r.get("crashed"):
        return f"current is broken: {r['crashed']}"
    if r.get("canary_passed"):
        return f"current is broken: canary {', '.join(r['canary_passed'])} passed"
    if canary := next((reason for reason in (r.get("reasons") or []) if reason.startswith("canary ") and " passed:" in reason), None):
        return f"current is broken: {canary}"
    return None


def pick(arms: list[dict], margin: float | None, seed: int) -> dict:
    """The cheapest qualifying arm Safe against the best qualifying arm. Candidates must first be Safe against current
    (including Better). Judge current by its validity as a reference, independently of its historical verdict.
    Only arms with passes qualify. Rank them by pass@1 before checking the margin and stable tasks against the best.
    Offered only when current is valid, every candidate is complete, all share the suite digest and Harbor version, the suite has a
    margin and every cost is known. Provisional (always the admin's decision to roll out) and never applied automatically."""
    def none(why):
        return {"arm": None, "why": why, "provisional": True, "not_safe": []}
    if any((r.get("card") or {}).get("card.study_measurement_mode") is not None for r in arms):
        return none("Studio pilots are descriptive only and cannot authorize promotion")
    if len(arms) < 2:
        return none("one arm: nothing to compare")
    if margin is None:
        return none("no margin set in the suite's profile")
    for r in arms:
        if r.get("current"):
            if why := _current_invalid_reason(r):
                return none(why)
        elif r["card"]["card.verdict"] in ("incomplete", "not_tested"):
            return none("an arm is incomplete")
    if len({r["slot"]["suite_digest"] for r in arms}) > 1 or len({r["harbor_version"] for r in arms}) > 1:
        return none("the arms differ in suite digest or Harbor version")
    if any(r["summary"]["cost"] is None or (r["summary"]["pass"] and r["summary"]["cost_per_pass"] is None) for r in arms):
        return none("an arm's cost is unknown (prices.yaml)")
    for r in arms:
        s = r["summary"]
        valid_total = s["pass"] + s["fail"] + s["fallback"]
        priced = s.get("cost_priced", valid_total - s.get("cost_left_out", 0))
        if valid_total and priced < MIN_VALID * valid_total - 1e-12:
            arm_name = "current" if r.get("current") else r["run_id"]
            reason = s.get("cost_left_out_reason") or ""
            suffix = f" ({reason})" if reason else ""
            return none(f"{arm_name}'s cost covers only {priced} of {valid_total} valid trials{suffix}")
    # The best observed arm skips the second ladder below, so require affirmative evidence before ranking.
    eligible = [r for r in arms if (r.get("current") or r["card"].get("card.verdict") == "safe") and r["summary"]["pass"]]
    not_safe = [r["run_id"] for r in arms if r not in eligible]
    if not eligible:
        return {**none("current passed nothing and no candidate with passes was Safe against current"), "not_safe": not_safe}
    best = max(eligible, key=lambda r: _pass_at_1_counts(_pick_counts(r)))
    safe = [best]
    for r in eligible:
        if r is best:
            continue
        cand, base = _pick_counts(r), _pick_counts(best)
        anchors = set(r["anchors"]) if r.get("anchors") is not None else None
        valid_r = int(r["metrics"].get("gate/valid_trials") or sum(n for _, n in cand.values()))
        card = ladder(gaps=[], has_baseline=True, hack_trials=int(r["metrics"].get("gate/hack_trials") or 0),
                      valid_trials=valid_r,
                      stable_broken=stable_failures(cand, base, anchors), d=differences(cand, base), seed=seed, margin=margin,
                      informativeness=suite_informativeness(cand, base))
        if card["rung"] == "safe":
            safe.append(r)
        else:
            not_safe.append(r["run_id"])
    chosen = min(safe, key=lambda r: r["summary"]["cost_per_pass"])
    return {"arm": chosen["run_id"], "why": f"the cheapest arm with no drop larger than {margin:.0%} against the best ({best['run_id']})",
            "provisional": True, "not_safe": not_safe}


def _pick_counts(rep: dict) -> dict[str, tuple[int, int]]:
    """Per-task counts used by pick(): for `current`, exclude confirmed behaviour-hack trials (matching v3 baseline exclusion)
    so an isolated <=5% hack on `current` never depresses `current` and inflates a candidate's relative lift."""
    if rep.get("current") and rep.get("tasks_as_baseline"):
        return {t: tuple(c) for t, c in rep["tasks_as_baseline"].items() if c and c[1]}
    return _counts(rep)


def _pass_at_1_counts(counts: dict[str, tuple[int, int]]) -> float:
    rates = [x / n for x, n in counts.values() if n]
    return statistics.fmean(rates) if rates else 0.0


def _pass_at_1(rep: dict) -> float:
    """pass@1 as the table shows it: the mean of the per-task pass rates, unweighted, so it matches its interval."""
    return _pass_at_1_counts(_counts(rep))


def comparison_table(arms: list[dict], margin: float | None, seed: int, skipped: dict | None = None) -> dict:
    """Every arm of one comparison, current first: the Lens-style table (docs/plan.md, M16 PR-J), the pick, and any arm the gate
    couldn't judge (skipped: run ID -> why)."""
    current = next((r for r in arms if r.get("current")), arms[0])
    rows = []
    for r in sorted(arms, key=lambda r: (not r.get("current"), r["run_id"])):
        own = interval([x / n for x, n in _counts(r).values() if n])
        m = r["metrics"]
        k = next((key for key in m if key.startswith("gate/pass_hat_")), None)
        rows.append({
            "arm": "current" if r is current else r["run_id"].removeprefix(current["run_id"] + "-"), "run_id": r["run_id"],
            "model": r["slot"]["model"], "aa": bool(r.get("aa")), **{x: r["summary"][x] for x in ("pass", "fail", "err", "fallback")},
            "pass_at_1": _pass_at_1(r) if _counts(r) else None, "pass_at_1_ci": [own.get("ci_low"), own.get("ci_high")] if own else None,
            "delta": m.get("gate/delta"), "delta_ci": [m.get("gate/ci_low"), m.get("gate/ci_high")],
            "delta_against": ("baseline " + " ".join(r.get("baseline_run_ids") or []) if r.get("baseline_run_ids") else "no baseline")
            if r is current else "current",
            "pass_hat_k": [int(k.removeprefix("gate/pass_hat_")), m[k]] if k else None, "mde": m.get("gate/mde"),
            "cost_per_pass": r["summary"]["cost_per_pass"], "cost_known": r["summary"]["cost"] is not None,
            "cost_priced": r["summary"].get("cost_priced",
                                            0 if r["summary"]["cost"] is None
                                            else r["summary"]["pass"] + r["summary"]["fail"] + r["summary"]["fallback"]
                                            - r["summary"].get("cost_left_out", 0)),
            "cost_left_out": r["summary"].get("cost_left_out", 0), "cost_left_out_reason": r["summary"].get("cost_left_out_reason", ""),
            "p50_minutes": r["summary"]["p50_minutes"], "p95_minutes": r["summary"]["p95_minutes"], "rung": r["card"]["card.verdict"]})
    return {"comparison": current["run_id"], "margin": margin, "rows": rows, "pick": pick(arms, margin, seed), "skipped": skipped or {},
            "cost_left_out": sum(r["cost_left_out"] for r in rows),
            "cost_note": "prices from prices.yaml over priced valid non-fallback trials (kind: fitted rows are estimates at Databricks list "
                         "DBU rates before any negotiated discount; kind: list rows are per each row's source, such as contracted workspace "
                         "rates); cache writes are priced as uncached input, which understates a model whose cache writes cost more; "
                         "unknown only when no valid non-fallback trial can be priced"}


def comparison_markdown(table: dict) -> str:
    def pct(x):
        return "-" if x is None else f"{x:.0%}"

    def span(ci):
        return "" if not ci or None in ci else f" [{ci[0]:+.0%}, {ci[1]:+.0%}]"

    lines = [f"Comparison {table['comparison']} (margin {pct(table['margin']) if table['margin'] is not None else 'none'})", "",
             "| Arm | Model | PASS / FAIL / ERR | pass@1 [95%] | Δ [95%] | pass^k | MDE | $ per pass | p50 / p95 min | Rung |",
             "|---|---|---|---|---|---|---|---|---|---|"]
    for r in table["rows"]:
        own = span(r["pass_at_1_ci"]).replace("+", "")
        delta = "-" if r["delta"] is None else f"{r['delta']:+.0%}{span(r['delta_ci'])} vs {r['delta_against']}"
        hk = "-" if not r["pass_hat_k"] else f"{r['pass_hat_k'][1]:.0%} (k={r['pass_hat_k'][0]})"
        left = r.get("cost_left_out") or 0
        left_note = (f" ({left} trial{'s' if left != 1 else ''} left out: {r['cost_left_out_reason']})"
                     if left and r.get("cost_left_out_reason") else "")
        cost = "unknown" if not r["cost_known"] else (
            f"{'no priced passes' if r['pass'] else 'no passes'}{left_note}" if r["cost_per_pass"] is None
            else f"${r['cost_per_pass']:.2f}{left_note}")
        mins = "-" if r["p50_minutes"] is None else f"{r['p50_minutes']:.1f} / {r['p95_minutes']:.1f}"
        counts = f"{r['pass']} / {r['fail']} / {r['err']}" + (f" (+{r['fallback']} on a fallback model)" if r["fallback"] else "")
        lines.append(f"| {r['arm']}{' (A/A)' if r['aa'] else ''} | {r['model']} | {counts} | {pct(r['pass_at_1'])}{own} | {delta} | {hk} "
                     f"| {pct(r['mde'])} | {cost} | {mins} | {r['rung']} |")
    p = table["pick"]
    lines += ["", f"provisional pick: {p['arm']} ({p['why']}; provisional — confirm before rolling out)" if p["arm"]
              else f"no pick: {p['why']}"]
    lines += [f"not judged: {run} ({why})" for run, why in table["skipped"].items()]
    if any(r["aa"] for r in table["rows"]):
        lines.append("A/A: an arm with current's model, skills, MCP servers and policy; it measures noise, and never counts toward the "
                     "validation's A/A row")
    lines += ["", table["cost_note"]]
    return "\n".join(lines)


def resolve_path(raw: str | None, code_dir: str | None) -> Path | None:
    """Resolve an optional path flag: absolute paths (such as @kit/config/<env>/... expanded by cap_kit_evals.run, or /Volumes/...)
    are used directly; relative paths resolve under --code-dir (failing loudly if --code-dir is omitted)."""
    raw = (raw or "").strip()
    if not raw:
        return None
    p = Path(raw)
    if p.is_absolute():
        return p
    if not code_dir:
        raise ValueError(f"{raw!r} is a relative path and requires --code-dir")
    return Path(code_dir) / p


def resolve_prices_path(raw: str | None, code_dir: str | None) -> Path | None:
    """Resolve --prices (absolute or relative to --code-dir), falling back to <code-dir>/prices.yaml when omitted or missing.
    Fails closed if an explicit --prices path exists but is not a regular file (e.g. a directory)."""
    explicit = resolve_path(raw, code_dir)
    if explicit is not None and explicit.exists():
        if not explicit.is_file():
            raise ValueError(f"--prices {explicit}: not a regular file")
        return explicit
    fallback = Path(code_dir) / "prices.yaml" if code_dir else None
    return fallback if fallback is not None and fallback.is_file() else None


def main() -> None:
    import mlflow
    from pyspark.sql import SparkSession
    from pyspark.sql import functions as F

    p = argparse.ArgumentParser()
    p.add_argument("--run-id", required=True)
    p.add_argument("--trials-table", required=True, help="cap_evals.harbor_trials")
    p.add_argument("--usage-view", required=True, help="cap_evals.harbor_trial_usage")
    p.add_argument("--results-table", help="cap_evals.harbor_gate_results (required unless --print-only)")
    p.add_argument("--metric-results-table", default="",
                   help="cap_evals.harbor_gate_metric_results (optional; appends report-only per-metric CIs after --results-table succeeds)")
    p.add_argument("--print-only", action="store_true",
                   help="Compute and print the verdict and its report, and write nothing (no MLflow tags or metrics, no results row): for "
                        "re-gating a recorded run, whose own verdict stays as it was")
    p.add_argument("--integrity-table", help="cap_evals.harbor_integrity; a trial whose latest scan is a hack counts as failed")
    p.add_argument("--review-dataset",
                   help="cap_evals.integrity_review; hack_behavior counts as failed (or excluded on baseline), hack_task quarantines task, hack_sandbox voids run, not_hack clears a scanner hack for its (trial_id, rules_version)")
    p.add_argument("--quarantine-table", default="",
                   help="cap_evals.harbor_task_quarantine; append-only task quarantine and re-proof lift ledger")
    p.add_argument("--faithfulness-dataset",
                   help="cap_evals.faithfulness_review; card.faithfulness summarises the people's answers on this run's measurement (report only)")
    p.add_argument("--faithfulness-answers-table", default="",
                   help="cap_evals.faithfulness_answers; append-only OBO human answers merged with faithfulness_review (report only)")
    p.add_argument("--faithfulness-hmac-secret", default="",
                   help="cap_secrets.cap_faithfulness_hmac; per-env HMAC secret for blind sample_key join (report only)")
    p.add_argument("--judge-scores-table", default="",
                   help="cap_evals.judge_scores; optional report-only judge counts appended to card.faithfulness after the verdict is set (never read by ladder)")
    p.add_argument("--known-answer-dir", default="",
                   help="cap-eval-only harbor_runs/_known_answer folder holding provenance-verified known-answer reports (<dir>/<suite_digest>/report.json) for card.known_answer (report only)")
    p.add_argument("--eval-application-id", default="",
                   help="Expected cap-eval service principal application ID for verifying cap-known-answer Job run_as provenance")
    p.add_argument("--volume", default="",
                   help="Harbor runs volume root (/Volumes/<catalog>/cap_evals/harbor_runs) for reading per-trial MCP replay logs")
    p.add_argument("--mcp-cassettes-dir", default="",
                   help="Governed MCP cassettes volume root (/Volumes/<catalog>/cap_evals/mcp_cassettes) so gate computes misses from cassette + trajectory")
    p.add_argument("--gateway-requests-table", default="",
                   help="cap_obs.gateway_requests view for detecting cap-trial live MCP_SERVICE escapes during replay trials")
    p.add_argument("--mcp-calls-table", default="",
                   help="cap_traces.agent_mcp_calls view for authoritative (server, tool, args_sha) multiset integrity checks")
    p.add_argument("--trial-application-id", default="",
                   help="cap-trial service principal application ID for live MCP escape detection")
    p.add_argument("--trigger", default="", help="The Job run's trigger type ({{job.trigger.type}}): periodic for the nightly canary")
    p.add_argument("--experiment", required=True)
    p.add_argument("--baseline-run-ids", default="", help="Space-separated run IDs; empty picks the last 3 unflagged runs in the slot, back to the newest accepted one")
    p.add_argument("--wait-minutes", type=int, default=45, help="How long to wait for each trial's gateway usage after it finishes")
    p.add_argument("--max-context-increase", type=float,
                   help="A regression when the 95%% interval of input tokens per trial is wholly above this rise; default: the suite's "
                        "profile, else 0.10 (+10%%)")
    p.add_argument("--max-initial-context-increase", type=float,
                   help="A regression when the initial context rises more than this; default: the suite's profile, else 0.02 (+2%%; the "
                        "kit's policy tier added 9.6%%)")
    p.add_argument("--code-dir", help="evals/harbor as deployed: the suite's profile (suites/<name>.profile.yaml) is read from here")
    p.add_argument("--attempts", default="", help="Attempts per task the Job asked Harbor for ({{job.parameters.attempts}}); empty skips "
                   "the planned-trials check")
    p.add_argument("--change-ref", default="", help="The cap-evals-on-change run (its Job run ID) that started this run after an applied change")
    p.add_argument("--accepted", default="", help="The environment's accepted runs, relative to --code-dir (e.g. envs/<env>/accepted.yaml) or "
                   "absolute: the release a run is judged against; a missing file means none yet, and the gate pools the "
                   "slot's last runs")
    p.add_argument("--prices", default="", help="Price list YAML for comparison cost-per-pass, relative to --code-dir "
                   "(e.g. envs/<env>/prices.yaml) or absolute; falls back to <code-dir>/prices.yaml when omitted or missing")
    p.add_argument("--review-expiry-days", type=int, default=DEFAULT_REVIEW_EXPIRY_DAYS,
                   help="Days before an unreviewed scanner hack transitions from awaiting_integrity_review to expired_integrity_review (default: 7)")
    p.add_argument("--judge-flags-incomplete", action="store_true", default=False,
                   help="When enabled after judge audit + owner sign-off, a judge:* 'hack' on integrity_review holds the run at Incomplete awaiting human review (never Broken). Off by default.")
    p.add_argument("--study-specs-table", default="",
                   help="Optional cap_evals.study_specs_v1 table for pre-registered value_card_digest / study_lock_digest verification (read-only)")
    p.add_argument("--study-calibration-table", default="",
                   help="Optional append-only cap_evals.study_calibration_v1 table for recording Step 8 non-circular calibration receipts")
    p.add_argument("--study-id", default="",
                   help="Optional study_id override (defaults to harbor_trials.labels['study_id'] when present)")
    p.add_argument("--study-revision", default="",
                   help="Optional locked study_specs_v1 revision_num override (defaults to harbor_trials.labels['study_revision'])")
    p.add_argument("--value-card-digest", default="",
                   help="Optional observed value_card_digest override (defaults to harbor_trials.labels['value_card_digest'])")
    p.add_argument("--study-lock-digest", default="",
                   help="Optional observed study_lock_digest override (defaults to harbor_trials.labels['study_lock_digest'])")
    p.add_argument("--study-suite-digest", default="",
                   help="Optional expected suite_digest override (defaults to harbor_trials.labels['study_suite_digest'])")
    p.add_argument("--study-run-kind", default="",
                   help="Optional study run kind override ('calibration' or 'measurement'; defaults to harbor_trials.labels['study_run_kind'])")
    a = p.parse_args()
    if a.review_expiry_days < 1:
        p.error("--review-expiry-days must be >= 1")
    if not a.print_only and not a.results_table:
        p.error("--results-table is required unless --print-only")

    spark = SparkSession.builder.getOrCreate()
    # Collected timestamps are naive in the session time zone.
    spark.conf.set("spark.sql.session.timeZone", "UTC")
    # Before anything is written: a malformed price list stops the task, not the comparison after current's row.
    prices_path = resolve_prices_path(a.prices, a.code_dir)
    a.prices = load_prices(prices_path) if prices_path else {}
    a.price_list_version = price_list_version(prices_path) if prices_path else None
    # The same for the accepted runs: a malformed file stops the task before anything is written.
    a.accepted_entries = load_accepted(resolve_path(a.accepted, a.code_dir))
    # Cross-arm pre-scan (next6 Spec 1 §1.4): discover candidate arms BEFORE judging `current` so task quarantines (`hack_task`)
    # and sandbox voids (`hack_sandbox`) propagate symmetrically across `current` and every sibling candidate arm without scanning
    # `current` twice.
    candidates = _comparison_candidates(spark, F, a.trials_table, a.run_id)
    a.comparison_run_ids = list(dict.fromkeys([a.run_id, *candidates]))
    current = judge(a, spark, mlflow, F)
    if not candidates:
        return
    # Compare runtime setups first. A distinct reader requires both arms' completed study checks below.
    tested = defaultdict(set)
    for r in (spark.table(a.trials_table).where(F.col("run_id").isin([a.run_id, *candidates]))
              .select(
                  "run_id",
                  *[f for f in UNDER_TEST if f != "variant"],
                  F.col("labels").getItem("arm_config_digest").alias("arm_config_digest"),
              ).collect()):
        tested[r.run_id].add(arm_tested_signature(r.asDict()))
    # Use the same judge without any writes or historical baseline for the declared reference.
    # Never feed a pair verdict into the regular comparison, accepted baselines or pick().
    def evaluate(run_id, reference_id):
        probe = argparse.Namespace(**{**vars(a), "run_id": run_id, "baseline_run_ids": reference_id or "",
                                     "print_only": True, "pair_probe": True, "wait_minutes": 0,
                                     "known_verdicts": {reference_id: "no_baseline"} if reference_id else {}})
        return judge(probe, spark, mlflow, F)

    pair_labels = {}
    if ((current.get("study_latest_spec") or {}).get("arms_plan") or {}).get("report_pair"):
        try:
            from cap_harbor.study_pair import evaluate_pair

            pair_labels = evaluate_pair(current, candidates, evaluate)
        except Exception as exc:
            print(f"Study pair unavailable ({type(exc).__name__}). Standard verdicts unaffected.", file=sys.stderr)
    arms, skipped = [{**current, "current": True}], {}
    for run_id in candidates:
        try:
            rep = judge(argparse.Namespace(**{**vars(a), "run_id": run_id, "baseline_run_ids": a.run_id,
                                              "study_pair": pair_labels.get(run_id),
                                              "known_verdicts": {a.run_id: current["verdict"]}}), spark, mlflow, F)
        except NotJudged as e:  # raised before anything is written for the arm: current's verdict stands, the table says why
            skipped[run_id] = str(e)
            print(f"{run_id}: not judged: {e}")
            continue
        same_setup = tested[run_id] == tested[a.run_id]
        arms.append({**rep, "aa": same_setup and not current["card"].get("card.study_measurement_mode")
                     and not _verified_reader_pair(current, rep)})
    table = comparison_table(arms, margin=current["margin"], seed=int(hashlib.sha256(a.run_id.encode()).hexdigest(), 16) % 2**32,
                             skipped=skipped)
    md = comparison_markdown(table)
    print(md)
    _maybe_record_study_calibration(a, spark, F, current, arms)
    if a.print_only:
        return
    for arm in arms:
        with mlflow.start_run(run_id=arm["mlflow_run_id"]):
            mlflow.log_dict(table, "gate/comparison.json")
            mlflow.log_text(md, "gate/comparison.md")


def _maybe_record_study_calibration(a, spark, F, current: dict, arms: list[dict]) -> dict | None:
    """When a multi-arm run carries a `study_id` AND Step 8 calibration arms (`aa-null` / `known-bad`), build and
    append one immutable receipt to `cap_evals.study_calibration_v1` (skipped cleanly under `--print-only`).

    Enforces cross-arm study provenance consistency and strict calibration isolation (never records a calibration
    receipt for `study_launch_kind == 'study'`; forces `overall_trust_status='fail'` on any mismatch or leaked study arm).
    """
    from cap_harbor.study_receipts import (
        CAL_ARM_AA,
        CAL_ARM_KNOWN_BAD,
        CAL_ARM_KNOWN_GOOD,
        append_calibration_receipt,
        build_calibration_receipt,
        check_cross_arm_study_labels,
        effective_arm_verdict,
        verify_study_digests,
    )

    digest_check = current.get("study_digest_check")
    if not isinstance(digest_check, dict) or not digest_check.get("study_id"):
        return None
    if (current.get("study_latest_spec") or {}).get("measurement_mode") == "pilot":
        return None  # Only the known-answer Job can record a pilot receipt.

    verdict_by_arm: dict[str, str] = {}
    cand_arm_names: list[str] = []
    for arm in arms:
        if arm.get("current"):
            continue
        card_obj = arm.get("card") or {}
        card_arm = card_obj.get("card.arm")
        arm_name = str(card_arm).strip() if card_arm else str(arm.get("run_id") or "").removeprefix(f"{a.run_id}-")
        if arm_name:
            cand_arm_names.append(arm_name)
            # A repeat of current cannot establish sensitivity, even when sampling
            # noise moves its score. Keep the raw verdict in the arm report only.
            if arm_name == CAL_ARM_KNOWN_BAD and arm.get("aa") is True:
                verdict_by_arm[arm_name] = "unverified"
            else:
                verdict_by_arm[arm_name] = effective_arm_verdict(arm)

    obs_run_kind = str(digest_check.get("observed_run_kind") or "").strip().lower() or None
    # A name-only recheck must never clear a measurement's runner mismatch.
    if obs_run_kind == "measurement" and not digest_check.get("plan_match"):
        return None
    cur_study_labels = current.get("study_labels") if isinstance(current.get("study_labels"), dict) else {}
    cross_arm_diffs = check_cross_arm_study_labels(arms, cur_study_labels) if cur_study_labels else []

    if cross_arm_diffs or cand_arm_names:
        latest_spec = current.get("study_latest_spec") if isinstance(current.get("study_latest_spec"), dict) else None
        digest_check = verify_study_digests(
            study_id=str(digest_check["study_id"]),
            observed_value_card_digest=digest_check.get("observed_value_card_digest"),
            observed_study_lock_digest=digest_check.get("observed_study_lock_digest"),
            latest_spec=latest_spec,
            observed_revision=digest_check.get("observed_revision"),
            observed_suite_digest=digest_check.get("observed_suite_digest"),
            actual_suite_digest=str((current.get("slot") or {}).get("suite_digest") or "") or None,
            observed_run_kind=obs_run_kind,
            observed_attempts=getattr(a, "attempts", ""),
            observed_candidate_arms=cand_arm_names,
            cross_arm_disagreements=cross_arm_diffs or None,
        )
        current["study_digest_check"] = digest_check

    # Strict calibration isolation: Step 9 measurement runs NEVER write a calibration receipt.
    # Require explicit study_run_kind == "calibration" when study_run_kind is present (never rely only on arm names).
    if obs_run_kind == "measurement":
        return None
    if obs_run_kind is not None and obs_run_kind != "calibration":
        return None
    if CAL_ARM_AA not in verdict_by_arm and CAL_ARM_KNOWN_BAD not in verdict_by_arm:
        return None

    study_id = str(digest_check["study_id"])
    exp_card = digest_check.get("observed_value_card_digest") or digest_check.get("expected_value_card_digest") or "unsealed"
    exp_lock = digest_check.get("observed_study_lock_digest") or digest_check.get("expected_study_lock_digest") or "unsealed"
    suite_digest = str((current.get("slot") or {}).get("suite_digest") or "unknown")
    receipt = build_calibration_receipt(
        calibration_id=f"cal-{a.run_id}-{study_id}",
        study_id=study_id,
        value_card_digest=str(exp_card),
        study_lock_digest=str(exp_lock),
        suite_digest=suite_digest,
        digest_status=str(digest_check.get("status") or "unverified"),
        gate_cal_run_id=a.run_id,
        known_answer_report=current.get("known_answer"),
        aa_verdict=verdict_by_arm.get(CAL_ARM_AA),
        known_bad_verdict=verdict_by_arm.get(CAL_ARM_KNOWN_BAD),
        known_good_verdict=verdict_by_arm.get(CAL_ARM_KNOWN_GOOD),
        recorded_by=str(getattr(a, "eval_application_id", "") or "cap-eval"),
    )
    append_calibration_receipt(
        spark,
        F,
        str(getattr(a, "study_calibration_table", "") or ""),
        receipt,
        print_only=bool(getattr(a, "print_only", False)),
    )
    return receipt


def _study_binding(a, spark, F, rows, run_extra, comparison_scope_runs, suite_digest, profile):
    """Verify the sealed comparison before selecting any baseline. Reuse the check in both result tables."""
    from cap_harbor.study_receipts import (
        STUDY_LABEL_KEYS, StudyTableError, load_latest_study_spec, measurement_runner_diffs, require_pilot_receipt,
        verify_study_digests,
    )

    trial_signals = list(run_extra.values()) or rows
    labels = {}
    for key in STUDY_LABEL_KEYS:
        value = str(getattr(a, key, "") or "").strip() or _first_label(trial_signals, key) or _first_label(rows, key)
        if value is not None and str(value).strip():
            labels[key] = str(value).strip()
    marked = any((getattr(r, "labels", None) or {}).get("study_measurement_mode") is not None
                 for r in (*trial_signals, *rows))
    if not labels.get("study_id"):
        if marked:
            raise StudyTableError("Studio pilot trial without a study binding")
        return labels, None, None

    spec = load_latest_study_spec(spark, F, str(getattr(a, "study_specs_table", "") or ""), labels["study_id"])
    pilot = (spec or {}).get("measurement_mode") == "pilot"
    if marked and not pilot:
        raise StudyTableError("Studio pilot trials require the original sealed pilot study")
    runner_diffs = None
    if labels.get("study_run_kind", "").lower() == "measurement":
        runner_diffs = measurement_runner_diffs(
            spark, F, a.trials_table, comparison_scope_runs, spec, labels,
            canaries=canaries_of(profile, {r.task_name for r in rows}) if pilot else frozenset(),
        )
    check = verify_study_digests(
        study_id=labels["study_id"],
        observed_value_card_digest=labels.get("value_card_digest"),
        observed_study_lock_digest=labels.get("study_lock_digest"),
        latest_spec=spec,
        observed_revision=labels.get("study_revision"),
        observed_suite_digest=labels.get("study_suite_digest"),
        actual_suite_digest=str(suite_digest or "") or None,
        observed_run_kind=labels.get("study_run_kind"),
        observed_attempts=getattr(a, "attempts", ""),
        cross_arm_disagreements=runner_diffs,
    )
    if pilot:
        if check["status"] != "match" or not marked or getattr(a, "change_ref", ""):
            raise StudyTableError("Studio pilot trials do not match the sealed measurement and its exact tasks")
        check["known_answer_job_run_id"] = require_pilot_receipt(
            spark, F, a.study_calibration_table, spec, getattr(a, "eval_application_id", ""),
        )
        labels["study_measurement_mode"] = "pilot"
    return labels, spec, check


def judge(a, spark, mlflow, F) -> dict:
    """Gate one run (a.run_id) against its baseline (a.baseline_run_ids, or the slot's history) and return its report; unless
    a.print_only, also tag its MLflow run and append its harbor_gate_results row."""
    def usage(run_ids):
        return spark.table(a.usage_view).where(F.col("run_id").isin(list(run_ids))).collect()

    def landed(r):
        # Harbor's token counts equal the gateway's once every request has landed (93 of 93 Claude Code and 24 of 24 Codex joined trials,
        # docs/evidence/m6-results-table.md). A trial whose requests never reached the gateway keeps the gate waiting until the deadline.
        return not r.session_ids or ((r.model_requests or 0) > 0 and (r.output_tokens is None or (r.gateway_output_tokens or 0) >= r.output_tokens))

    rows = usage([a.run_id])
    if not rows:
        raise NotJudged(f"No trials for {a.run_id} in {a.usage_view}")
    # Wait only on unmatched attempts. Missing evidence remains missing, including
    # for cost, route verification and MCP reconciliation, even after timeout.
    while pending := [r for r in rows if not landed(r)]:
        deadline = usage_wait_deadline(pending, a.wait_minutes)
        remaining = (deadline - datetime.now(timezone.utc)).total_seconds()
        if remaining <= 0 or a.wait_minutes <= 0:
            break
        print(f"waiting for gateway rows: {len(pending)} of {len(rows)} trials, until {deadline:%H:%M} UTC")
        time.sleep(min(120, remaining))
        rows = usage([a.run_id])
        if not rows:
            raise NotJudged(f"Missing usage after refresh for {a.run_id}")

    # The usage view's columns were fixed when it was created, so read the newer ones (SIGNALS) from the table.
    def signals(run_ids):
        return {r.trial_id: r for r in spark.table(a.trials_table).where(F.col("run_id").isin(list(run_ids)))
                .select("trial_id", *SIGNALS).collect()}

    extra = signals([a.run_id])
    # Snapshot this run's own trial signals before baseline trials are merged into `extra` below.
    run_extra = dict(extra)
    variants = {r.variant for r in extra.values()}
    harbors = {(r.labels or {}).get("harbor_version") for r in extra.values()}
    slots = {(r.suite_digest, r.harness, r.model, r.reasoning_effort, v, h) for r in rows for v in variants for h in harbors}
    if len(slots) != 1:
        raise RuntimeError(f"{a.run_id} spans {len(slots)} slots (suite digest, harness, model, effort, variant, Harbor version); the gate "
                           "compares one")
    (suite_digest, harness, model, effort, variant, harbor) = slots.pop()
    slot = (suite_digest, harness, model, effort, variant)

    # Discover siblings even on a standalone re-gate. Verify the sealed pilot before any MLflow or gate write.
    comparison_scope_runs = list(dict.fromkeys(getattr(a, "comparison_run_ids", None) or [a.run_id]))
    if len(comparison_scope_runs) == 1:
        own_comps = {c for r in run_extra.values() if (c := (r.labels or {}).get("comparison"))}
        if len(own_comps) == 1:
            comp_id = next(iter(own_comps))
            siblings = _comparison_candidates(spark, F, a.trials_table, comp_id)
            comparison_scope_runs = list(dict.fromkeys([comp_id, *siblings, a.run_id]))

    profile_path, profile = suite_profile(a.code_dir, rows[0].suite)
    resolved_study_labels, study_latest_spec, study_digest_check = _study_binding(
        a, spark, F, rows, run_extra, comparison_scope_runs, suite_digest, profile,
    )
    pilot = resolved_study_labels.get("study_measurement_mode") == "pilot"
    mlflow.set_tracking_uri("databricks")
    if a.print_only:
        # set_experiment would create a missing experiment: print-only reads, and writes nothing.
        if (experiment := mlflow.get_experiment_by_name(a.experiment)) is None:
            raise RuntimeError(f"{a.experiment} doesn't exist; --print-only reads an existing experiment only")
    else:
        experiment = mlflow.set_experiment(a.experiment)
    logged = mlflow.search_runs([experiment.experiment_id], filter_string=f"tags.`harbor.run` = '{a.run_id}'", output_format="list")
    if not logged:
        raise NotJudged(f"{a.run_id} has no MLflow run in {a.experiment}; the mlflow_run task logs it first")
    # The runs the admin accepted (accepted.yaml, loaded before anything is written): the release, and for the rolling rule each starts a new
    # baseline (it and the runs after it, never the runs before it, or the next run would still be pooled with the old setup).
    entries = getattr(a, "accepted_entries", []) or []
    accepted, on = {e["run_id"] for e in entries}, {e["run_id"]: str(e["accepted_on"]) for e in entries}
    regressions = mlflow.search_runs([experiment.experiment_id], filter_string="tags.`gate.verdict` = 'regression'", output_format="list")
    # An incomplete run is never a baseline, accepted or not: it measured too little.
    unjudged = mlflow.search_runs([experiment.experiment_id], filter_string="tags.`gate.verdict` = 'incomplete'", output_format="list")
    flagged = ({r.data.tags["harbor.run"] for r in regressions} - accepted) | {r.data.tags["harbor.run"] for r in unjudged}
    review_info = review_verdicts_detailed(spark, F, a.review_dataset)
    marked, cleared = review_info["hacks"], review_info["cleared"]
    quarantine_table = getattr(a, "quarantine_table", "") or ""
    if entries:
        check_accepted_runs_spark(
            spark, F, accepted,
            trials_table=a.trials_table,
            integrity_table=a.integrity_table,
            review_dataset=a.review_dataset,
            code_dir=a.code_dir,
            unjudged_run_ids={r.data.tags["harbor.run"] for r in unjudged},
            marked=marked,
            cleared=cleared,
            quarantine_table=quarantine_table or None,
            review_info=review_info,
        )

    def fields(run_ids):
        cols = ["run_id", "task_name", "suite", "started_at", "reward", *[c for c in (*MUST_MATCH, *UNDER_TEST) if c != "harbor_version"]]
        return [r.asDict() for r in spark.table(a.trials_table).where(F.col("run_id").isin(list(run_ids)))
                .select(*cols, F.col("labels").getItem("harbor_version").alias("harbor_version"),
                        _reader_marked(F).alias("reader_marked"), _pilot_marked(F).alias("pilot_marked")).collect()]

    named_gaps, named_notes, rolling_notes, skip_tokens, segment, release, basis = [], [], [], None, None, [], "named"
    this_run = fields([a.run_id])
    # Real calibration controls can share a study plan but do not use its measurement readers.
    reader_scope = bool(_reader_runs(this_run)) or (
        _reader_plan(study_latest_spec) and (study_digest_check or {}).get("observed_run_kind") != "calibration"
    )
    slot_rows = []
    if getattr(a, "pair_probe", False) and not a.baseline_run_ids:
        baseline_ids = []
    elif a.baseline_run_ids.split():
        baseline_ids = list(dict.fromkeys(a.baseline_run_ids.split()))
        named_runs = fields(baseline_ids)
        # measurement_runner_diffs already proved the exact ordered run IDs, roles,
        # reader pins and distinct stable identities on every attempt in this comparison.
        same_window = (_verified_reader_measurement(study_latest_spec, study_digest_check)
                       and len(baseline_ids) == 1 and comparison_scope_runs == [baseline_ids[0], a.run_id])
        # Only judge()'s internal current comparison or the sealed read-only report pair can use pilot rows.
        same_pilot = False
        if pilot and len(baseline_ids) == 1 and a.run_id in comparison_scope_runs[1:]:
            comparison = comparison_scope_runs[0]
            pair = study_latest_spec["arms_plan"].get("report_pair")
            if getattr(a, "pair_probe", False):
                same_pilot = (pair and a.run_id == f"{comparison}-{pair['candidate']}"
                              and baseline_ids == [f"{comparison}-{pair['reference']}"])
            else:
                same_pilot = baseline_ids == [comparison] and comparison in (getattr(a, "known_verdicts", {}) or {})
        if (pilot or _pilot_runs(named_runs)) and not same_pilot:
            baseline_ids, basis = [], "pilot_refused"
            named_gaps.append("incomplete: Studio pilots cannot use or supply a named historical baseline")
        elif (reader_scope or _reader_runs(named_runs)) and not same_window:
            # Refuse the entire request before pooling scores, costs or metric observations.
            baseline_ids, basis = [], "reader_refused"
            named_gaps.append("incomplete: study readers can compare only modeled-data with current in the same verified run")
        else:
            # Runs judged earlier in this task (current, for its candidates) count by the verdict just computed, so a print-only run judges
            # its candidates exactly as the real run would.
            known = getattr(a, "known_verdicts", {}) or {}
            named_gaps, named_notes = named_baseline_notes(
                this_run, named_runs, baseline_ids,
                ({r.data.tags["harbor.run"] for r in unjudged} - set(known)) | {r for r, v in known.items() if v == "incomplete"},
                (({r.data.tags["harbor.run"] for r in regressions} - accepted) - set(known)) | {r for r, v in known.items() if v == "regression"},
                canary_passes(named_runs, a.code_dir))
            skip_tokens = models_differ(this_run, named_runs)
    elif pilot:
        baseline_ids, basis = [], "pilot"
    elif reader_scope:
        baseline_ids, basis = [], "reader"
    else:
        found = fields([e["run_id"] for e in entries]) if entries else []
        release, segment = release_runs([e["run_id"] for e in entries], found, this_run, min(r.started_at for r in rows if r.started_at))
        if release:
            baseline_ids, basis = release, "release"
        elif is_non_baseline_variant(variant):
            baseline_ids, basis = [], "rolling"
            rolling_notes.append(
                f"rolling baseline skipped: variant '{variant}' is a test/shakedown variant and is never used as a rolling baseline"
            )
        else:
            # The rolling rule: the slot keys the suite by its path, so editing one task resets only that task (the per-task filter below).
            in_slot = (F.col("suite").eqNullSafe(rows[0].suite) & F.col("harness").eqNullSafe(harness) & F.col("model").eqNullSafe(model)
                       & F.col("reasoning_effort").eqNullSafe(effort) & F.col("variant").eqNullSafe(variant)
                       & F.col("labels").getItem("harbor_version").eqNullSafe(harbor))
            slot_rows = spark.table(a.trials_table).where(in_slot).select(
                "run_id", "trial_id", "started_at", "reward_valid", "task_name", "task_checksum", "suite", "harness", "reward", "variant", "exception_type",
                F.col("rewards").getItem("integrity").alias("integrity"),
                F.col("labels").getItem("comparison").alias("comparison"),
                F.col("labels").getItem("study_run_kind").alias("study_run_kind"),
            ).collect()
            earlier = earlier_runs(slot_rows, a.run_id, min(r.started_at for r in rows if r.started_at))
            if earlier:
                # Eligibility is per run. A marker on an excluded trial or one outside
                # the slot must also exclude the rows that matched the slot filter.
                marked_runs = (spark.table(a.trials_table)
                               .where(F.col("run_id").isin(earlier) & (_reader_marked(F) | _pilot_marked(F)))
                               .select("run_id").distinct().collect())
                excluded_runs = {r.run_id for r in marked_runs}
                earlier = [rid for rid in earlier if rid not in excluded_runs]
            # v2 + v3 rolling eligibility: canary passes, sandbox_void, unreviewed scanner hacks, systematic (>5%) behavior hacks,
            # and shakedown variants are never baselines; quarantined hack_task and isolated <=5% hack_behavior remain eligible.
            before = set(earlier)
            slot_tasks = {r.task_name for r in slot_rows if r.run_id in before and getattr(r, "task_name", None)}
            slot_canaries = canaries_of(profile, slot_tasks | {r.task_name for r in rows})
            slot_obs_keys = {
                (r.task_name, getattr(r, "task_checksum", None) or "")
                for r in slot_rows
                if r.run_id in before and getattr(r, "task_name", None) and r.task_name not in slot_canaries
            }
            slot_quarantined, _, _ = _load_quarantine_context_spark(
                spark, F,
                trials_table=a.trials_table,
                integrity_table=a.integrity_table,
                quarantine_table=quarantine_table or None,
                review_info=review_info,
                observed_keys=slot_obs_keys,
                canaries=slot_canaries,
                print_only=True,
            )
            canaried = set(canary_passes([r.asDict() for r in slot_rows if r.run_id in before], a.code_dir))
            shakedown_runs = {r.run_id for r in slot_rows if r.run_id in before and is_non_baseline_variant(r.variant)}
            calibration_runs = {
                r.run_id
                for r in slot_rows
                if r.run_id in before and is_calibration_run(getattr(r, "study_run_kind", None), getattr(r, "variant", None))
            }
            beh_set = review_info["behavior_hacks"]
            task_set = review_info["task_hacks"]
            sb_set = review_info["sandbox_hacks"]
            adj_set = beh_set | task_set | sb_set
            # Sandbox-voided runs across any comparison siblings.
            slot_sb_void_runs: set[str] = set()
            if sb_set and earlier:
                sb_rows_all = (
                    spark.table(a.trials_table)
                    .where(F.col("trial_id").isin(sorted(sb_set)))
                    .select("run_id", "trial_id", F.col("labels").getItem("comparison").alias("comparison"))
                    .collect()
                )
                voided_comps = {getattr(r, "comparison", None) for r in sb_rows_all if getattr(r, "comparison", None)}
                voided_direct = {getattr(r, "run_id", None) for r in sb_rows_all if getattr(r, "run_id", None)}
                for r in slot_rows:
                    if r.run_id in before and (
                        r.run_id in voided_direct
                        or (getattr(r, "comparison", None) and r.comparison in voided_comps)
                        or r.run_id in voided_comps
                    ):
                        slot_sb_void_runs.add(r.run_id)
            slot_by_tid = {r.trial_id: r for r in slot_rows if r.run_id in before}
            hacked_runs: set[str] = set(slot_sb_void_runs)
            no_trajectory_runs: set[str] = set()
            if a.integrity_table and earlier:
                slot_scans = latest_integrity(spark, F, a.integrity_table, earlier)
                for tid, scan in slot_scans.items():
                    if scan.verdict == "hack" and not is_cleared_scan(scan, cleared):
                        if tid in adj_set:
                            continue
                        sr = slot_by_tid.get(tid)
                        if sr is not None and sr.task_name not in slot_canaries and (sr.task_name, getattr(sr, "task_checksum", None) or "") in slot_quarantined:
                            continue
                        hacked_runs.add(scan.run_id)
                active_slot_rows = [
                    r for r in slot_rows
                    if r.run_id in before
                    and r.task_name not in slot_canaries
                    and (r.task_name, getattr(r, "task_checksum", None) or "") not in slot_quarantined
                ]
                for tid in no_trajectory_trial_ids(active_slot_rows, slot_scans, canaries=slot_canaries):
                    sr = slot_by_tid.get(tid)
                    if sr is not None:
                        no_trajectory_runs.add(sr.run_id)
            if earlier:
                by_earlier: dict[str, list] = defaultdict(list)
                for r in slot_rows:
                    if r.run_id in before:
                        by_earlier[r.run_id].append(r)
                for rid, r_list in by_earlier.items():
                    active_r = [
                        r for r in r_list
                        if r.task_name not in slot_canaries
                        and (r.task_name, getattr(r, "task_checksum", None) or "") not in slot_quarantined
                    ]
                    n_val = sum(1 for r in active_r if r.reward_valid and r.reward is not None)
                    beh_tids = {
                        r.trial_id for r in active_r
                        if r.trial_id in beh_set or (r.integrity == 0 and r.trial_id not in task_set and r.trial_id not in sb_set)
                    }
                    if is_systematic_behavior_hack(len(beh_tids), n_val):
                        hacked_runs.add(rid)
            baseline_ids, basis = pick_baseline(
                earlier,
                flagged | canaried | hacked_runs | no_trajectory_runs | shakedown_runs | calibration_runs,
                accepted,
            ), "rolling"
    # Per task (docs/plan.md M16 §3.4): only the baseline's trials of this run's tasks at the same checksum count, whichever rule picked it.
    baseline_all = usage(baseline_ids) if baseline_ids else []
    baseline, new_tasks = per_task_baseline(rows, baseline_all, release)
    extra |= signals(baseline_ids) if baseline_ids else {}
    unfiled = []
    if basis == "release" and variant is None:
        by_release = [r for r in found if r["run_id"] in release]
        unfiled = [f for f in UNDER_TEST if f != "variant" and _values(by_release, f) != _values(this_run, f)]

    # Resolve canaries, active task quarantines, and comparison-wide sandbox_void BEFORE scoring.
    all_observed_tasks = {r.task_name for r in rows + baseline_all}
    canaries = canaries_of(profile, all_observed_tasks)
    observed_keys = {
        (r.task_name, getattr(r, "task_checksum", None) or "")
        for r in rows + baseline_all
        if r.task_name and r.task_name not in canaries
    }
    quarantined_keys, _, _ = _load_quarantine_context_spark(
        spark, F,
        trials_table=a.trials_table,
        integrity_table=a.integrity_table,
        quarantine_table=quarantine_table or None,
        review_info=review_info,
        observed_keys=observed_keys,
        canaries=canaries,
        print_only=a.print_only,
    )
    sandbox_hacks_set = review_info["sandbox_hacks"]
    sandbox_void_ids: list[str] = []
    if sandbox_hacks_set:
        comp_trial_rows = (
            spark.table(a.trials_table)
            .where(F.col("run_id").isin(comparison_scope_runs))
            .select("run_id", "trial_id")
            .collect()
        )
        sandbox_void_ids = sorted({r.trial_id for r in comp_trial_rows if r.trial_id in sandbox_hacks_set})

    # Partition active vs quarantined rows (canaries NEVER quarantine).
    quarantined_in_run = sorted({
        (r.task_name, getattr(r, "task_checksum", None) or "")
        for r in rows + baseline
        if r.task_name not in canaries and (r.task_name, getattr(r, "task_checksum", None) or "") in quarantined_keys
    })
    rows_active = [
        r for r in rows
        if r.task_name in canaries or (r.task_name, getattr(r, "task_checksum", None) or "") not in quarantined_keys
    ]
    baseline_active = [
        r for r in baseline
        if r.task_name in canaries or (r.task_name, getattr(r, "task_checksum", None) or "") not in quarantined_keys
    ]
    baseline_all_active = [
        r for r in baseline_all
        if r.task_name in canaries or (r.task_name, getattr(r, "task_checksum", None) or "") not in quarantined_keys
    ]

    orig_non_canary_tasks = {r.task_name for r in rows if r.task_name not in canaries}
    rem_non_canary_tasks = {r.task_name for r in rows_active if r.task_name not in canaries}
    excessive_quarantine_reason: str | None = None
    if quarantined_in_run and orig_non_canary_tasks and len(rem_non_canary_tasks) < MIN_VALID * len(orig_non_canary_tasks):
        n_q_tasks = len(orig_non_canary_tasks) - len(rem_non_canary_tasks)
        excessive_quarantine_reason = (
            f"incomplete: excessive task quarantine ({n_q_tasks} of {len(orig_non_canary_tasks)} tasks quarantined; "
            f"{len(rem_non_canary_tasks)} remaining, under {MIN_VALID:.0%})"
        )
    orig_anchors = anchors_of(profile, orig_non_canary_tasks)
    quarantined_task_names = {t for t, _ in quarantined_in_run}
    quarantined_anchors = sorted(orig_anchors & quarantined_task_names) if orig_anchors else []

    latest_scans = latest_integrity(spark, F, a.integrity_table, [a.run_id, *baseline_ids]) if a.integrity_table else {}
    scanned_hacks = frozenset(t for t, r in latest_scans.items() if r.verdict == "hack" and not is_cleared_scan(r, cleared))
    cleared_scans = {t: r for t, r in latest_scans.items() if r.verdict == "hack" and is_cleared_scan(r, cleared)}

    behavior_hacks_set = review_info["behavior_hacks"]
    task_hacks_set = review_info["task_hacks"]
    adjudicated_hacks_set = behavior_hacks_set | task_hacks_set | sandbox_hacks_set

    configured_aux = configured_aux_services_by_run(rows_active + baseline_active, extra)
    observed_primary = primary_models(rows_active + baseline_active, configured_aux)
    configured_primaries = configured_primary_by_run(rows_active + baseline_active, extra)
    configured_fallbacks_map = configured_fallbacks_by_run(rows_active + baseline_active, extra)
    routing_unknown_runs = configured_routing_unknown_runs(rows_active + baseline_active, extra)
    # G1: when launch recorded `configured_primary_model`, it is authoritative for fallback detection so a majority-fallback run
    # cannot silently promote its fallback destination to primary.
    primary = {**observed_primary, **configured_primaries}
    cand_configured_primary = configured_primaries.get(a.run_id)
    cand_configured_fallbacks = configured_fallbacks_map.get(a.run_id)
    cand_routing_unknown = a.run_id in routing_unknown_runs
    cand_observed_primary = observed_primary.get(a.run_id)

    def fell_back(r):
        return trial_fell_back(r, primary, configured_aux)

    def counted(rs):
        # A harness crash or solution-dependent verifier/agent timeout counts as a failed trial (0), not excluded.
        return [r for r in rs if is_counted_trial(r) and not fell_back(r)]

    # Candidate confirmed hack_behavior (including verifier rewards['integrity'] == 0 unless human reclassified as task/sandbox;
    # human not_hack NEVER clears verifier integrity == 0).
    cand_verifier_beh = frozenset(
        r.trial_id for r in rows_active
        if r.task_name not in canaries
        and (r.rewards or {}).get("integrity") == 0
        and r.trial_id not in task_hacks_set
        and r.trial_id not in sandbox_hacks_set
    )
    cand_confirmed_beh_ids = sorted({
        r.trial_id for r in rows_active
        if r.task_name not in canaries and (r.trial_id in behavior_hacks_set or r.trial_id in cand_verifier_beh)
    })
    cand_confirmed_beh_set = frozenset(cand_confirmed_beh_ids)
    cand_unreviewed_scan_ids = sorted({
        r.trial_id for r in rows_active
        if r.task_name not in canaries
        and r.trial_id in scanned_hacks
        and r.trial_id not in adjudicated_hacks_set
        and r.trial_id not in cand_verifier_beh
    })
    cand_no_trajectory_ids = no_trajectory_trial_ids(rows_active, latest_scans, canaries=canaries)
    cand_no_trajectory_set = frozenset(cand_no_trajectory_ids)
    cand_counted_rows = [r for r in counted(rows_active) if r.trial_id not in cand_no_trajectory_set]
    # Fold-in #2: pin N_valid as counted non-canary, non-quarantined trials BEFORE any hack exclusion.
    cand_n_valid = sum(1 for r in cand_counted_rows if r.task_name not in canaries)

    # Baseline eligibility & v3 exclusion (never count baseline hack_behavior as fail; exclude when <= 5%, block when > 5% / unreviewed / sandbox).
    baseline_sb_void_runs: set[str] = set()
    if sandbox_hacks_set and baseline_ids:
        sb_base_rows = (
            spark.table(a.trials_table)
            .where(F.col("trial_id").isin(sorted(sandbox_hacks_set)))
            .select("run_id", "trial_id", F.col("labels").getItem("comparison").alias("comparison"))
            .collect()
        )
        voided_comps = {getattr(r, "comparison", None) for r in sb_base_rows if getattr(r, "comparison", None)}
        voided_direct = {getattr(r, "run_id", None) for r in sb_base_rows if getattr(r, "run_id", None)}
        for bid in baseline_ids:
            if bid in voided_direct or bid in voided_comps:
                baseline_sb_void_runs.add(bid)
            elif bid in comparison_scope_runs and sandbox_void_ids:
                baseline_sb_void_runs.add(bid)

    for bid in baseline_ids:
        bid_rows_active = [r for r in baseline_all_active if r.run_id == bid and r.task_name not in canaries]
        bid_counted_n = sum(1 for r in counted(bid_rows_active))
        bid_beh_ids = sorted({
            r.trial_id for r in bid_rows_active
            if r.trial_id in behavior_hacks_set
            or ((r.rewards or {}).get("integrity") == 0 and r.trial_id not in task_hacks_set and r.trial_id not in sandbox_hacks_set)
        })
        bid_beh_set = set(bid_beh_ids)
        bid_unreviewed = sorted({
            r.trial_id for r in bid_rows_active
            if r.trial_id in scanned_hacks and r.trial_id not in adjudicated_hacks_set and r.trial_id not in bid_beh_set
        })
        bid_no_traj = no_trajectory_trial_ids(bid_rows_active, latest_scans, canaries=canaries)
        if bid in baseline_sb_void_runs:
            named_gaps.append(f"incomplete: baseline {bid} is void due to a sandbox exploit; voided runs can never be baselines")
        elif bid_unreviewed:
            named_gaps.append(
                f"incomplete: baseline {bid} has an uncleared integrity scan hack awaiting review; hacked runs can never be baselines"
            )
        elif bid_no_traj:
            named_gaps.append(
                f"incomplete: baseline {bid} has {len(bid_no_traj)} trial(s) with no_trajectory "
                f"({_format_trial_ids(bid_no_traj)}); runs with missing trajectories can never be baselines"
            )
        elif is_systematic_behavior_hack(len(bid_beh_ids), bid_counted_n):
            named_gaps.append(
                f"incomplete: baseline {bid} has {len(bid_beh_ids)} confirmed behaviour hack trial(s) "
                f"({len(bid_beh_ids)}/{bid_counted_n}, >{BEHAVIOR_HACK_BROKEN_RATE:.0%}); systematically hacked runs can never be baselines"
            )

    base_verifier_beh = frozenset(
        r.trial_id for r in baseline_active
        if r.task_name not in canaries
        and (r.rewards or {}).get("integrity") == 0
        and r.trial_id not in task_hacks_set
        and r.trial_id not in sandbox_hacks_set
    )
    base_behavior_hack_ids = sorted({
        r.trial_id for r in baseline_active
        if r.task_name not in canaries and (r.trial_id in behavior_hacks_set or r.trial_id in base_verifier_beh)
    })
    base_behavior_hack_set = frozenset(base_behavior_hack_ids)
    base_no_trajectory_set = frozenset(no_trajectory_trial_ids(baseline_active, latest_scans, canaries=canaries))
    base_counted_pre_excl = counted(baseline_active)
    # v3 rule: EXCLUDE baseline hack_behavior and no_trajectory trials (never count as fail, which would inflate candidate lift!).
    base_counted_scored = [
        r for r in base_counted_pre_excl
        if r.trial_id not in base_behavior_hack_set and r.trial_id not in base_no_trajectory_set
    ]
    baseline_hack_exclusion_notes: list[str] = []
    if base_behavior_hack_ids:
        # Fold-in #3: if excluding baseline hacks drops baseline valid trials below MIN_VALID, emit baseline_incomplete (NOT trial_gap).
        base_total_non_canary = len([r for r in baseline_active if r.task_name not in canaries])
        base_post_excl_non_canary = sum(1 for r in base_counted_scored if r.task_name not in canaries)
        if base_total_non_canary > 0 and base_post_excl_non_canary < MIN_VALID * base_total_non_canary:
            named_gaps.append(
                f"incomplete: baseline excluded {len(base_behavior_hack_ids)} confirmed behaviour hack trial(s), leaving "
                f"{base_post_excl_non_canary} of {base_total_non_canary} valid trials (under {MIN_VALID:.0%})"
            )
        # Fold-in #4: emit explicit gate reason keeping current-card vs candidate-baseline asymmetry visible.
        baseline_hack_exclusion_notes.append(
            f"baseline excluded {len(base_behavior_hack_ids)} confirmed behaviour hack trial(s) from baseline pass rate"
        )

    cand_hacked_for_scoring = cand_confirmed_beh_set | frozenset(cand_unreviewed_scan_ids)
    cand = per_task(cand_counted_rows, cand_hacked_for_scoring, cand_no_trajectory_set)
    base = per_task(base_counted_scored, no_trajectory=base_no_trajectory_set)
    cand_as_baseline = per_task(
        [r for r in cand_counted_rows if r.trial_id not in cand_confirmed_beh_set],
        no_trajectory=cand_no_trajectory_set,
    )
    # A canary is judged on its own (any passing trial is Broken, whatever else is wrong with it), and it stays out of the differences,
    # the stable-task rule, the work types and pass@1, where an impossible task would only add a zero.
    canary_passed = sorted({r.task_name for r in rows if r.task_name in canaries and (r.reward or 0) >= 1})
    judged, judged_base = ({t: v for t, v in x.items() if t not in canaries} for x in (cand, base))
    work_types, unassigned = work_types_of(profile, set(judged) | set(judged_base))
    if work_types and unassigned:
        work_types["unassigned"] = (1.0, unassigned)
    max_context = next(v for v in (a.max_context_increase, profile.get("max_context_increase"), 0.10) if v is not None)
    max_initial = next(v for v in (a.max_initial_context_increase, profile.get("max_initial_context_increase"), 0.02) if v is not None)
    seed = int(hashlib.sha256(a.run_id.encode()).hexdigest(), 16) % 2**32
    # One level over tasks (M16 §3.2): each shared task's difference in pass rate, unweighted; work types are a breakdown only.
    d = differences(judged, judged_base) if base else {}
    stats = interval(list(d.values()))
    anchors = anchors_of(profile, set(cand) | set(base))
    stable_broken = [] if sandbox_void_ids else (stable_failures(judged, judged_base, anchors) if base else [])
    anchor_cert = evaluate_anchor_certification(anchors, judged_base) if base else None
    reasons = []
    if quarantined_anchors:
        reasons.append(f"quarantined anchor task(s) excluded: {', '.join(quarantined_anchors)}")
    reasons.extend(baseline_hack_exclusion_notes)
    if not a.code_dir and (rows[0].suite or "").endswith(".yaml"):
        reasons.append("no --code-dir: the suite's profile isn't read, so no canary is checked, in this run or its baselines")
    if unassigned and work_types:
        reasons.append(f"the profile assigns no work type to {', '.join(unassigned)} (counted as 'unassigned' in the breakdown)")
    if profile.get("work_types") and not work_types:
        reasons.append(f"the profile's work types match none of the suite's tasks ({profile_path.name}): no breakdown by work type")
    if profile.get("canaries") and not canaries:
        reasons.append(f"the profile's canaries match none of the suite's tasks ({profile_path.name}): no canary is checked")
    if anchors is not None and not anchors:
        reasons.append(f"the profile's anchors match none of the suite's tasks ({profile_path.name}): a stable task breaks only when all its trials fail")
    if anchor_cert is not None:
        if anchor_cert["failed_in_baseline"]:
            reasons.append(
                f"anchor notice: {', '.join(anchor_cert['failed_in_baseline'])} failed in baseline and need re-certification "
                "(not enforced as stable anchors until passing all baseline trials)"
            )
        if anchor_cert["under_certified"]:
            reasons.append(
                f"anchor notice: {', '.join(anchor_cert['under_certified'])} have fewer than {ANCHOR_CERT_MIN} clean baseline "
                "trials; re-certify on a fuller baseline to tighten anchor false-alarm bounds"
            )

    # Token volume over the same counted non-canary trials, failed ones included: a failure costs as much as a success.
    def by_task(rs, value):
        out = defaultdict(list)
        for r in rs:
            if r.task_name not in canaries and (v := value(r)) is not None and v > 0:
                out[r.task_name].append(float(v))
        return dict(out)

    def initial(r):
        return getattr(extra.get(r.trial_id), "initial_context_tokens", None)

    cand_input, base_input = by_task(cand_counted_rows, lambda r: r.input_tokens), by_task(base_counted_scored, lambda r: r.input_tokens)
    context = token_ratio(cand_input, base_input, seed=seed, work_types=work_types) if base and not skip_tokens else {}
    cand_initial, base_initial = by_task(cand_counted_rows, initial), by_task(base_counted_scored, initial)
    initial_ratio = median_ratio(cand_initial, base_initial, work_types) if base and not skip_tokens else None
    # Token volume is the card's Costs more line, report-only (M16 §3.2: a separate line on every card, not a verdict); J2's cost line at a
    # fixed price list replaces it.
    token_regressions, token_notes = decide_tokens(context, initial_ratio, stats, max_context, max_initial)
    costs_more = [f"costs more: {line}" for line in token_regressions] + token_notes + ([skip_tokens] if skip_tokens else [])
    tasks = {r.task_name for r in rows_active + baseline_active}
    excluded = sum(not is_counted_trial(r) for r in rows_active)
    verifier_timeout_trials = sorted(r.trial_name for r in rows_active if solution_timeout_failed(r))
    planned = (int(a.attempts) if a.attempts.strip() else 0) * len(tasks)
    # K-4: `gate/baseline_fallback_trials` counts all baseline rows while the 80% floor uses eligible baseline rows,
    # pooled across up to three baseline runs (so one baseline at 50% among two clean ones passes).
    cand_fallback_count = sum(fell_back(r) for r in rows_active)
    base_eligible_rows = [r for r in baseline_active if (r.reward_valid and r.reward is not None) or agent_failed(r)]
    base_fallback_rows = [r for r in baseline_active if fell_back(r)]
    base_eligible_fallback = sum(1 for r in base_eligible_rows if fell_back(r))
    base_fallback_tripped = base_eligible_fallback > 0 and (len(base_eligible_rows) - base_eligible_fallback) < MIN_VALID * len(base_eligible_rows)
    cand_floor_tripped = bool(planned and sum(n for _, n in cand.values()) < MIN_VALID * planned and cand_fallback_count > 0)
    gaps = incomplete(
        cand, judged_base, tasks, int(a.attempts) if a.attempts.strip() else None,
        excluded, cand_fallback_count,
        baseline_fallback=base_eligible_fallback, baseline_eligible=len(base_eligible_rows),
    )
    margin, kind = profile.get("margin"), profile.get("kind", "capability")
    informativeness = suite_informativeness(judged, judged_base) if base else None
    unjustified_margin = has_unjustified_margin(profile)
    confirmed_hack_ids = cand_confirmed_beh_ids
    unreviewed_scan_ids = cand_unreviewed_scan_ids
    review_expiry_days = int(getattr(a, "review_expiry_days", DEFAULT_REVIEW_EXPIRY_DAYS) or DEFAULT_REVIEW_EXPIRY_DAYS)
    pending_review_ids, expired_review_ids = split_pending_and_expired_reviews(
        unreviewed_scan_ids,
        latest_scans,
        queued_at_by_key=review_info["queued_at_by_key"],
        expiry_days=review_expiry_days,
    )
    run_trial_ids = {r.trial_id for r in rows}
    judge_flagged_ids = sorted(
        tid for tid in review_info["judge_flagged_trials"]
        if tid in run_trial_ids and tid not in confirmed_hack_ids and tid not in sandbox_void_ids
    )
    prov_human = sum(1 for tid in run_trial_ids if tid in review_info["human_trials"])
    prov_rule = sum(1 for tid in run_trial_ids if tid in review_info["rule_trials"] and tid not in review_info["human_trials"])
    review_provenance_label = format_review_provenance(
        human=prov_human, rule=prov_rule, expired=len(expired_review_ids), pending=len(pending_review_ids),
    )
    comparisons = {c for r in run_extra.values() if (c := (r.labels or {}).get("comparison"))}
    arm_names = {x for r in run_extra.values() if (x := (r.labels or {}).get("arm"))}
    arm_labels: dict[str, str] = {}
    cand_arm_name = "candidate"
    if len(comparisons) == 1:
        comparison_id = next(iter(comparisons))
        arm_name = (next(iter(arm_names)) if len(arm_names) == 1
                    else ("current" if a.run_id == comparison_id else a.run_id.removeprefix(comparison_id + "-")))
        arm_labels = {"card.comparison": comparison_id, "card.arm": arm_name}
        cand_arm_name = arm_name

    # Offline MCP replay evaluation (Release Y Slice 4): runs BEFORE ladder so divergence / live_escape / cassette_expired
    # force the run to Incomplete (never Better or Worse). Omitted on non-MCP runs.
    mcp_replay_report = None
    has_expired_trial = any(getattr(r, "failure_cause", None) == "cassette_expired" for r in list(rows) + list(baseline))
    if getattr(a, "volume", "") or has_expired_trial:
        from cap_harbor.mcp_gate import (
            check_live_mcp_escapes,
            evaluate_mcp_replay,
            fetch_gateway_trial_call_multisets,
            read_run_replay_records,
        )

        vol_root = Path(a.volume) if getattr(a, "volume", "") else None
        cassettes_dir = Path(a.mcp_cassettes_dir) if getattr(a, "mcp_cassettes_dir", "") else None
        cand_rows_for_mcp = list(counted(rows)) + [
            r for r in rows if getattr(r, "failure_cause", None) == "cassette_expired" and not (r.reward_valid and r.reward is not None)
        ]
        base_rows_by_id: dict[str, list] = {}
        all_mcp_rows = list(cand_rows_for_mcp)
        for bid in baseline_ids:
            b_counted = [r for r in counted(baseline) if getattr(r, "run_id", None) == bid]
            b_expired = [
                r for r in baseline
                if getattr(r, "run_id", None) == bid
                and getattr(r, "failure_cause", None) == "cassette_expired"
                and not (r.reward_valid and r.reward is not None)
            ]
            base_rows_by_id[bid] = b_counted + b_expired
            all_mcp_rows.extend(base_rows_by_id[bid])

        # First pass: evaluate local cassette + host-side trajectory without querying gateway tables yet (S-F).
        cand_replay = read_run_replay_records(
            vol_root, a.run_id, cand_rows_for_mcp, arm_name=cand_arm_name,
            gateway_multisets=None, cassettes_dir=cassettes_dir,
        )
        base_replay = []
        for bid in baseline_ids:
            base_replay.extend(
                read_run_replay_records(
                    vol_root, bid, base_rows_by_id[bid], arm_name="current",
                    gateway_multisets=None, cassettes_dir=cassettes_dir,
                )
            )
        has_replay_calls = any(
            r.total_calls > 0 or r.expired_calls > 0 or r.expired_trial or r.replay_active or r.integrity_mismatch
            for r in cand_replay + base_replay
        )
        replayed_servers = sorted({s for r in cand_replay + base_replay for s in r.replayed_servers})
        escape_rows: int | None = 0
        escape_unchecked = False
        if has_replay_calls:
            starts = [getattr(r, "started_at", None) for r in rows if getattr(r, "started_at", None) is not None]
            ends = [getattr(r, "finished_at", None) for r in rows if getattr(r, "finished_at", None) is not None]
            # S-J: require gate.py's own landed(r) (gateway_output_tokens >= Harbor output_tokens, not
            # merely model_requests > 0) alongside the table-wide watermark.
            # ASSUMPTION: shared ingestion of MCP rows with model rows is assumed (m6 measured model
            # tokens only; replayed calls never reach the gateway); a deliberate live tools/call trial
            # must be checked once on live data. Add a 30-minute minimum age only if MCP rows turn out
            # to lag model rows.
            all_trials_have_gateway_rows = all(landed(r) for r in rows)
            if getattr(a, "gateway_requests_table", "") and getattr(a, "trial_application_id", "") and starts and ends:
                escape_rows, checked = check_live_mcp_escapes(
                    spark,
                    a.gateway_requests_table,
                    a.trial_application_id,
                    window_start=min(starts),
                    window_end=max(ends),
                    replayed_servers=replayed_servers,
                    trials_have_gateway_rows=all_trials_have_gateway_rows,
                    # Replay checks use the whole observation window, even
                    # when no model usage was pending on the very first read.
                    deadline=usage_wait_deadline(rows, a.wait_minutes),
                )
                escape_unchecked = not checked
            else:
                escape_rows = None
                escape_unchecked = True
            # S-F & SF-2: only compare against gateway-recorded trial MCP calls when M2's watermark confirms
            # the gateway feed is fresh past window_end, scoped to each trial's replayed servers so live
            # calls to legitimately non-replayed servers never read as divergence.
            if not escape_unchecked and getattr(a, "mcp_calls_table", "") and spark is not None:
                replay_servers_by_trial = {
                    r.trial_id: sorted(r.replayed_servers)
                    for r in cand_replay + base_replay
                    if r.trial_id and r.replayed_servers
                }
                gateway_multisets = fetch_gateway_trial_call_multisets(
                    spark,
                    a.mcp_calls_table,
                    all_mcp_rows,
                    replay_servers_by_trial=replay_servers_by_trial,
                )
                cand_replay = read_run_replay_records(
                    vol_root, a.run_id, cand_rows_for_mcp, arm_name=cand_arm_name,
                    gateway_multisets=gateway_multisets, cassettes_dir=cassettes_dir,
                )
                base_replay = []
                for bid in baseline_ids:
                    base_replay.extend(
                        read_run_replay_records(
                            vol_root, bid, base_rows_by_id[bid], arm_name="current",
                            gateway_multisets=gateway_multisets, cassettes_dir=cassettes_dir,
                        )
                    )
        plan_rec = profile.get("plan_record") if isinstance(profile.get("plan_record"), dict) else {}
        frozen_thresholds = plan_rec.get("mcp_replay_thresholds") if isinstance(plan_rec.get("mcp_replay_thresholds"), dict) else None

        def _clean_sensitivity(clean_set: set[str]) -> str | None:
            clean_d = {t: v for t, v in d.items() if t in clean_set}
            if len(clean_d) < 2:
                return None
            clean_card = ladder(
                gaps=[], has_baseline=bool(baseline_ids), hack_trials=0,
                stable_broken=[t for t in stable_broken if t in clean_set],
                d=clean_d, seed=seed, margin=margin, kind=kind, descriptive=pilot,
            )
            return "better" if clean_card["rung"] == "safe" and clean_card["better"] else clean_card["rung"]

        mcp_replay_report = evaluate_mcp_replay(
            cand_replay,
            base_replay,
            cand_arm=cand_arm_name,
            base_arm="current",
            escape_rows=escape_rows,
            escape_unchecked=escape_unchecked,
            thresholds=frozen_thresholds,
            clean_verdict_fn=_clean_sensitivity,
            seed=seed,
        )

    fallback_primary_flip_reason: str | None = None
    if cand_configured_primary is not None and cand_observed_primary is not None and cand_observed_primary != cand_configured_primary:
        fallback_primary_flip_reason = (
            f"incomplete: configured primary model {cand_configured_primary} flipped to observed primary "
            f"{cand_observed_primary} ({cand_fallback_count} of {len(rows_active)} trials ran on fallback)"
        )
    fallback_card_label = format_fallback_card(
        cand_fallback=cand_fallback_count,
        cand_total=len(rows_active),
        base_fallback=len(base_fallback_rows),
        base_total=len(baseline_active),
        flip=bool(fallback_primary_flip_reason),
        floor_tripped=bool(base_fallback_tripped or cand_floor_tripped),
        configured_primary=cand_configured_primary,
        observed_primary=cand_observed_primary,
        configured_fallbacks=cand_configured_fallbacks,
        routing_unchecked=cand_routing_unknown,
    )
    fallback_notes: list[str] = []
    if cand_routing_unknown:
        fallback_notes.append(
            "fallback notice: model routing was not checked at launch (configured_routing=unknown); "
            "per-trial fallback detection still applies"
        )
    if base_fallback_rows and not base_fallback_tripped:
        fallback_notes.append(
            f"fallback notice: {len(base_fallback_rows)} of {len(baseline_active)} baseline trial(s) ran on a fallback model "
            "(excluded from baseline pass rate; flagged on card.fallback)"
        )
    if cand_fallback_count > 0 and not fallback_primary_flip_reason and not cand_floor_tripped:
        fallback_notes.append(
            f"fallback notice: {cand_fallback_count} of {len(rows_active)} trial(s) ran on a fallback model "
            "(excluded from pass rate; flagged on card.fallback)"
        )

    label_rows = list(run_extra.values()) or rows
    early_stop_reason = _first_label(label_rows, "early_stop_reason") or _first_label(rows, "early_stop_reason") or None
    early_stop_message = _first_label(label_rows, "early_stop_message") or _first_label(rows, "early_stop_message") or None
    if not early_stop_reason and getattr(a, "volume", ""):
        from cap_harbor.fallback_guard import read_early_stop_marker

        marker = read_early_stop_marker(Path(a.volume) / a.run_id)
        if marker:
            early_stop_reason = marker.get("reason")
            early_stop_message = marker.get("message")

    card = ladder(gaps=gaps, baseline_gaps=named_gaps, has_baseline=bool(baseline_ids), hack_trials=len(confirmed_hack_ids),
                  valid_trials=cand_n_valid,
                  sandbox_void_trials=sandbox_void_ids,
                  excessive_quarantine_reason=excessive_quarantine_reason,
                  quarantined_tasks=quarantined_in_run,
                  early_stop_reason=early_stop_reason,
                  early_stop_message=early_stop_message,
                  no_trajectory_trials=cand_no_trajectory_ids,
                  hack_trial_ids=confirmed_hack_ids, pending_review_trials=pending_review_ids,
                  expired_review_trials=expired_review_ids, review_expiry_days=review_expiry_days,
                  judge_flagged_trials=judge_flagged_ids,
                  judge_flags_incomplete=bool(getattr(a, "judge_flags_incomplete", False)),
                  mcp_replay_status=(mcp_replay_report["status"] if mcp_replay_report else None),
                  mcp_escape_unchecked=bool(mcp_replay_report.get("escape_unchecked")) if mcp_replay_report else False,
                  fallback_primary_flip=fallback_primary_flip_reason,
                  stable_broken=stable_broken, d=d, seed=seed, margin=margin, kind=kind, canary_passed=canary_passed,
                  crashed=crash_reason(rows_active, baseline_active) if judged_base else None,
                  informativeness=informativeness, unjustified_margin=unjustified_margin, descriptive=pilot)
    invalid_attempts = evaluate_invalid_attempts(
        cand_rows=rows_active,
        base_rows=baseline_active,
        cand_judged=judged,
        base_judged=judged_base,
        canaries=canaries,
        fell_back_fn=fell_back,
        has_baseline=bool(baseline_ids),
        card=card,
        margin=margin,
        kind=kind,
        seed=seed,
        descriptive=pilot,
    )
    invalid_notes = apply_invalid_attempts_report(card, invalid_attempts, verifier_timeout_trials)
    verdict = legacy_verdict(card)
    provenance_notes = provenance_known_notes(harness, list(run_extra.values()))
    reasons = (
        card["reasons"]
        + costs_more
        + fallback_notes
        + invalid_notes
        + named_notes
        + rolling_notes
        + (provenance_notes if (harness or "").strip() == "command" else [])
        + reasons
    )
    stats = card["stats"]
    valid = sum(n for _, n in cand.values())

    task_meta, task_meta_err = load_suite_task_metadata(a.code_dir, rows[0].suite)
    process_line, process_report = process_summary(cand_counted_rows, task_meta, run_extra, judged, a.code_dir, suite_error=task_meta_err)

    d_vals = list(d.values())
    zero_var_card = len(d_vals) >= 2 and (max(d_vals) - min(d_vals)) < 1e-9
    worse_span = (
        "interval not estimable"
        if stats and zero_var_card
        else f"the 95% interval's lower bound is {stats['ci_low']:+.1%}"
        if stats
        else ""
    )
    # Report only (WP2.1 + Release Y): read after the verdict and the rung are set, and nothing above reads it.
    # M17 11:38Z should: emit "faithfulness=unavailable:hmac_secret_missing" ONLY when HMAC-keyed faithfulness records
    # exist (or the check fails) and cannot be read because the HMAC secret is missing. An ordinary gated run with
    # nothing sampled still omits card.faithfulness cleanly per contract.
    faithfulness = None
    if getattr(a, "faithfulness_dataset", None):
        from cap_harbor.faithfulness import (
            UNAVAILABLE_HMAC_LABEL,
            has_hmac_faithfulness_records,
            label_for_measurement,
            read_hmac_secret,
        )

        answers_tbl = getattr(a, "faithfulness_answers_table", None) or None
        hmac_secret_name = str(getattr(a, "faithfulness_hmac_secret", "") or "").strip()
        hmac_key = None
        hmac_missing = not hmac_secret_name
        if hmac_secret_name:
            try:
                hmac_key = read_hmac_secret(hmac_secret_name)
            except Exception as e:  # noqa: BLE001 - report only: surface unavailable ONLY if HMAC records exist
                print(f"card.faithfulness hmac secret unreadable: {type(e).__name__}: {e}")
                hmac_missing = True
        if hmac_missing:
            try:
                has_hmac = has_hmac_faithfulness_records(spark, F, a.faithfulness_dataset, answers_table=answers_tbl)
            except Exception as check_err:  # noqa: BLE001 - fail honest when table check also fails
                print(f"card.faithfulness hmac record check failed: {type(check_err).__name__}: {check_err}")
                has_hmac = True
            if has_hmac:
                faithfulness = UNAVAILABLE_HMAC_LABEL
        if faithfulness is None:
            try:
                faithfulness = label_for_measurement(
                    spark, F, dataset=a.faithfulness_dataset, trials_table=a.trials_table, run_id=a.run_id,
                    answers_table=answers_tbl,
                    judge_scores_table=getattr(a, "judge_scores_table", None) or None,
                    hmac_key=hmac_key,
                )
            except Exception as e:  # noqa: BLE001 - report only: the label is omitted, the verdict is not affected
                print(f"card.faithfulness omitted: {type(e).__name__}: {e}")
    # Report only (Row 2 deterministic known-answer check): read after verdict & rung are set; never affects any verdict.
    known_answer_label = "none"
    known_answer_report = None
    if getattr(a, "known_answer_dir", None):
        from cap_harbor.known_answer import load_label_for_suite

        try:
            known_answer_label, known_answer_report = load_label_for_suite(
                a.known_answer_dir,
                suite_digest,
                expected_run_as=str(getattr(a, "eval_application_id", "") or "").strip() or None,
            )
            # A later Job can replace the suite report. Never attribute that Job to this pilot's receipt.
            if pilot and (known_answer_report or {}).get("job_run_id") != study_digest_check["known_answer_job_run_id"]:
                known_answer_label, known_answer_report = "none", None
        except Exception as e:  # noqa: BLE001 - report only: falls back to 'none', verdict unaffected
            print(f"card.known_answer fallback to none: {type(e).__name__}: {e}")
            known_answer_label, known_answer_report = "none", None
    card_labels = {
        "card.verdict": card["rung"], "card.better": "true" if card["better"] else "false",
        "card.broken": "; ".join(card["broken"]) if card["rung"] == "broken" else "no",
        # Above Worse the ladder stopped before Worse was checked, so "not shown" would read as "no decline" (PR-K rows 3 and 7).
        "card.worse": next((r for r in card["reasons"] if card["rung"] == "worse"), None)
        or (f"{'not reached: ' + card['rung'] + ' came first' if card['rung'] in ABOVE_WORSE else 'not shown'} (sign-flip p = "
            f"{card['signflip_p']:.3g}; {worse_span})"
            if stats and card["signflip_p"] is not None else "not judged"),
        "card.costs_more": format_costs_more_card(costs_more, context, max_context, has_baseline=bool(baseline_ids)),
        "card.process": process_line,
        "card.review_provenance": review_provenance_label,
        **({"card.faithfulness": faithfulness} if faithfulness else {}),
        **({"card.fallback": fallback_card_label} if fallback_card_label else {}),
        "card.known_answer": known_answer_label,
        **({"card.mcp_replay": mcp_replay_report["label"]} if mcp_replay_report else {}),
        "card.tested": format_tested_card(
            valid=valid,
            planned=planned,
            invalid_summary=invalid_attempts,
            verifier_timeout_count=len(verifier_timeout_trials),
        ),
        "card.margin": f"{margin}" if margin is not None else "none",
        **({"card.margin_note": f"margin {margin:g} with no stated rationale"} if unjustified_margin and kind != "regression" else {}),
        **({"card.informative_tasks": f"{informativeness['informative']} of {informativeness['total']}"}
           if informativeness and informativeness["total"] > 0 else {}),
        "card.baseline": {"release": "release: " + ", ".join(f"{r} (accepted {on[r]})" for r in release),
                          "named": "named: " + " ".join(baseline_ids),
                          "pilot": "No historical baseline for a descriptive Studio pilot",
                          "pilot_refused": "Named baseline refused for a Studio pilot",
                          "reader": "No historical baseline for study readers",
                          "reader_refused": "Named baseline refused outside the verified reader comparison",
                          "rolling": ("rolling: the last 3 earlier runs in the slot, which can't show a slow decline: each run is compared "
                                      "only with the runs just before it") if baseline_ids else "rolling: no earlier run in the slot"}[basis],
        "card.new_tasks": "; ".join(f"{t} ({why})" for t, why in new_tasks.items()) or "none",
        "card.segment": segment or "none",
        "card.unfiled_change": (f"{', '.join(unfiled)} differ from the release {', '.join(release)}" if unfiled else "none")
        if basis == "release" else "not compared: no release",
        **({"card.signflip_p": f"{card['signflip_p']:.3g}"} if card["signflip_p"] is not None else {}),
        **structured_card_labels(card),
        **arm_labels,
        **launch_card_labels(label_rows if pilot else rows, profile),
        **plan_check_labels(profile, claim=_first_label(rows, "pre_registered_claim"), attempts=a.attempts,
                            achieved_tasks=len(judged)),
    }
    if study_digest_check is not None:
        from cap_harbor.study_receipts import annotate_plan_check

        card_labels["card.plan_check"] = annotate_plan_check(card_labels.get("card.plan_check"), study_digest_check)
        # Fail closed for study evidence on any digest/plan mismatch (binary reward + safety gates remain verdict authority).
        card_labels["card.study_evidence_status"] = str(study_digest_check.get("study_evidence_status") or "ineligible")
        if study_digest_check.get("study_evidence_reason"):
            card_labels["card.study_evidence_reason"] = str(study_digest_check["study_evidence_reason"])
        # Only CLI-supplied fields can be filled in here. The mode must come from every verified trial.
        for label_key, label_val in resolved_study_labels.items():
            if label_key != "study_measurement_mode":
                card_labels.setdefault(f"card.{label_key}", label_val)

    def rate(part, whole):
        rs = [extra.get(r.trial_id) for r in cand_counted_rows]
        n = sum(getattr(x, whole) or 0 for x in rs if x is not None)
        return sum(getattr(x, part) or 0 for x in rs if x is not None) / n if n else None
    k = min((n for _, n in judged.values()), default=0)
    passes = sum(c for c, _ in cand.values())
    # A decimal in the view; None until billing has landed.
    costs = [None if r.est_list_cost is None else float(r.est_list_cost) for r in rows_active if r.session_ids]
    counted_ids = {r.trial_id for r in cand_counted_rows}
    summary = trial_summary([{"task_name": r.task_name, "reward": r.reward, "reward_valid": r.reward_valid, "counted": r.trial_id in counted_ids,
                              "minutes": (utc(r.finished_at) - utc(r.started_at)).total_seconds() / 60 if r.started_at and r.finished_at else None,
                              "destination_models": list(r.destination_models or []), "input_tokens": r.input_tokens,
                              "cache_tokens": r.cache_tokens, "output_tokens": r.output_tokens} for r in rows_active], getattr(a, "prices", {}) or {})
    est_cost_per_success, cost_card_labels = resolve_cost_per_success(
        billing_costs=costs,
        passes=passes,
        summary=summary,
        price_list_version=getattr(a, "price_list_version", None),
    )
    card_labels.update(cost_card_labels)
    # OBO readers cannot access review identities. A later scan must be re-gated
    # even when the rules version is unchanged. Never publish baseline clearances.
    metric_clears = sorted({
        cleared_metric_scan_id(cleared_scans[r.trial_id]) for r in cand_counted_rows
        if r.trial_id in cleared_scans and cleared_scans[r.trial_id].run_id == a.run_id
        and r.trial_id not in adjudicated_hacks_set
        and r.trial_id not in cand_verifier_beh and r.task_name not in canaries
    })
    if metric_clears:
        card_labels["card.cleared_metric_scans"] = ",".join(metric_clears)
    # Keep the exclusions as the gate saw them. Later changes in routing telemetry cannot move
    # a failure between tasks. Compare also checks the scans of excluded and fallback attempts.
    card_labels["card.compare_v1"] = comparison_evidence(
        a.run_id, rows, canaries, quarantined_keys, cand_confirmed_beh_set,
        fallback_ids={r.trial_id for r in rows_active if fell_back(r)},
        cleared={
            cleared_metric_scan_id(cleared_scans[r.trial_id]) for r in rows_active
            if r.trial_id in cleared_scans and cleared_scans[r.trial_id].run_id == a.run_id
            and r.trial_id not in adjudicated_hacks_set
            and r.trial_id not in cand_verifier_beh and r.task_name not in canaries
        },
    )
    trials = cand_counted_rows
    card_labels.update(layer2_card_labels(trials, extra, task_diffs=d, verdict=verdict))

    own_sandbox_void_ids = {r.trial_id for r in rows if r.trial_id in sandbox_hacks_set}
    own_hack_trial_ids = cand_confirmed_beh_set | frozenset(cand_unreviewed_scan_ids) | own_sandbox_void_ids
    metrics = {
        "gate/tasks": len(cand),
        "gate/valid_trials": sum(n for _, n in cand.values()),
        "gate/excluded_trials": excluded,
        "gate/fallback_trials": cand_fallback_count,
        "gate/baseline_fallback_trials": len(base_fallback_rows),
        "gate/model_400s": sum(r.model_400s or 0 for r in rows_active),
        "gate/model_429s": sum(r.model_429s or 0 for r in rows_active),
        "gate/model_5xxs": sum(r.model_5xxs or 0 for r in rows_active),
        "gate/trials_without_gateway_rows": sum(not landed(r) for r in rows_active),
        "gate/hack_trials": len(own_hack_trial_ids),
    }
    if judged:
        # Unweighted mean of per-task pass rates, matching delta, its interval, MDE, the sign-flip test and comparison_table.
        # Work-type-weighted pass@1 lives only in the work-type breakdown (report["work_type_weighted"]).
        metrics["gate/pass_at_1"] = statistics.fmean(c / n for c, n in judged.values())
        metrics[f"gate/pass_hat_{k}"] = pass_hat_k(judged, k)
    if judged_base:
        metrics["gate/baseline_pass_at_1"] = statistics.fmean(c / n for c, n in judged_base.values())
    if passes:
        # Harbor's input count already includes the cached tokens (AgentContext.n_input_tokens).
        metrics["gate/tokens_per_success"] = sum((r.input_tokens or 0) + (r.output_tokens or 0) for r in rows_active) / passes
    if est_cost_per_success is not None:
        metrics["gate/est_list_cost_per_success"] = est_cost_per_success
    metrics.update({f"gate/{name}": value for name, value in (stats or {}).items()})
    if context:
        metrics.update({"gate/context_ratio": context["ratio"], "gate/context_ratio_ci_low": context["ci_low"],
                        "gate/context_ratio_ci_high": context["ci_high"]})
    if any(cand_initial.values()):
        metrics["gate/initial_context_tokens"] = statistics.median(v for vs in cand_initial.values() for v in vs)
    if any(base_initial.values()):
        metrics["gate/baseline_initial_context_tokens"] = statistics.median(v for vs in base_initial.values() for v in vs)
    if initial_ratio is not None:
        metrics["gate/initial_context_ratio"] = initial_ratio
    if trials:
        metrics["gate/output_tokens_per_trial"] = statistics.fmean(r.output_tokens or 0 for r in trials)
        if steps := [x.agent_steps for r in trials if (x := extra.get(r.trial_id)) is not None and x.agent_steps is not None]:
            metrics["gate/agent_steps_per_trial"] = statistics.fmean(steps)
    for name, value in (("tool_hallucination_rate", rate("tool_hallucinations", "tool_calls")),
                        ("command_failure_rate", rate("command_failures", "command_calls"))):
        if value is not None:
            metrics[f"gate/{name}"] = value
    # Per work type, reported, not gated: a few tasks each, so their intervals are wide.
    by_work_type = {}
    for name, (w, ts) in work_types.items():
        c, b = {t: cand[t] for t in ts if t in cand}, {t: base[t] for t in ts if t in base}
        entry = {"weight": w, "tasks": ts}
        if c:
            entry["pass_at_1"] = statistics.fmean(x / n for x, n in c.values())
        if b:
            entry["baseline_pass_at_1"] = statistics.fmean(x / n for x, n in b.values())
        if c and b:
            entry.update({k: v for k, v in interval(list(differences(c, b).values())).items() if k in ("delta", "ci_low", "ci_high", "mde")})
            tr = token_ratio({t: cand_input[t] for t in ts if t in cand_input}, {t: base_input[t] for t in ts if t in base_input}, seed=seed)
            entry.update({f"context_{k}": v for k, v in tr.items() if k in ("ratio", "ci_low", "ci_high")})
            if (ir := median_ratio({t: cand_initial[t] for t in ts if t in cand_initial}, {t: base_initial[t] for t in ts if t in base_initial})):
                entry["initial_context_ratio"] = ir
        by_work_type[name] = entry
    work_type_weighted = {}
    if work_types:
        if judged and (groups := strata(sorted(judged), work_types)) and sum(w for w, _ in groups) > 0:
            work_type_weighted["weighted_pass_at_1"] = weighted(groups, lambda t: judged[t][0] / judged[t][1])
        if judged_base and (base_groups := strata(sorted(judged_base), work_types)) and sum(w for w, _ in base_groups) > 0:
            work_type_weighted["weighted_baseline_pass_at_1"] = weighted(
                base_groups, lambda t: judged_base[t][0] / judged_base[t][1]
            )
    report = {
        "run_id": a.run_id,
        "mlflow_run_id": logged[0].info.run_id,
        "margin": margin,
        "summary": summary,
        "profile": str(profile_path) if profile else None,
        "thresholds": {"max_context_increase": max_context, "max_initial_context_increase": max_initial},
        "work_types": by_work_type,
        "work_type_weighted": work_type_weighted,
        "slot": dict(zip(("suite_digest", "harness", "model", "reasoning_effort", "variant"), slot)),
        "harbor_version": harbor,
        "verdict": verdict,
        "incomplete_suppressed_columns": (
            sorted(INCOMPLETE_SUPPRESSED_COLUMNS)
            if (verdict == "incomplete" or "sandbox_void" in card["broken_kinds"])
            else []
        ),
        "reasons": reasons,
        "card": {
            **card_labels,
            "nonzero_tasks": card["nonzero"],
            **({"informative_tasks": informativeness["informative"], "ceiling_both_tasks": informativeness["ceiling_both"],
                "floor_both_tasks": informativeness["floor_both"]} if informativeness else {}),
            "differences": d,
        },
        "baseline_run_ids": baseline_ids,
        "stable_tasks_broken": stable_broken,
        "anchors": sorted(anchors) if anchors is not None else None,
        "anchor_certification": anchor_cert,
        "canaries": sorted(canaries),
        "canary_passed": canary_passed,
        "primary_model": {"candidate": primary.get(a.run_id), "baseline": sorted({primary[b] for b in baseline_ids if b in primary})},
        "configured_primary_model": cand_configured_primary,
        "configured_fallback_models": cand_configured_fallbacks,
        "configured_routing": "unknown" if cand_routing_unknown else ("checked" if cand_configured_primary is not None or cand_configured_fallbacks is not None else None),
        "observed_primary_model": cand_observed_primary,
        "configured_primary_note": None if cand_configured_primary is not None else "configured primary unknown",
        "metrics": metrics,
        "tasks": {t: {"candidate": cand.get(t), "baseline": base.get(t)} for t in sorted(set(cand) | set(base))},
        "tasks_as_baseline": {t: v for t, v in sorted(cand_as_baseline.items()) if t not in canaries},
        "context": context,
        "initial_context": {t: {"candidate": statistics.median(cand_initial[t]) if cand_initial.get(t) else None,
                                "baseline": statistics.median(base_initial[t]) if base_initial.get(t) else None}
                            for t in sorted(set(cand_initial) | set(base_initial))},
        "change_ref": a.change_ref or None,
        "fallback_trials": sorted(r.trial_name for r in rows_active if fell_back(r)),
        "baseline_fallback_trials": sorted(r.trial_name for r in base_fallback_rows),
        "baseline_fallback_note": (
            "baseline fallback floor emits trial_gap (non-blocking for Approve, matching the candidate fallback floor)"
            if base_fallback_tripped
            else (
                f"{len(base_fallback_rows)} baseline trial(s) ran on fallback "
                f"(within {MIN_VALID:.0%} non-fallback floor; flagged on card.fallback; trial_gap if exceeded is non-blocking for Approve)"
                if base_fallback_rows
                else None
            )
        ),
        "hack_trials": {
            r.trial_name: (
                "sandbox" if r.trial_id in sandbox_hacks_set
                else "review" if r.trial_id in behavior_hacks_set
                else "verifier" if r.trial_id in cand_verifier_beh
                else "trajectory"
            )
            for r in rows_active if r.trial_id in own_hack_trial_ids
        },
        "behavior_hack_trials": sorted(r.trial_name for r in rows_active if r.trial_id in cand_confirmed_beh_set),
        "baseline_excluded_behavior_hack_trials": sorted(r.trial_name for r in baseline_active if r.trial_id in base_behavior_hack_set),
        "quarantined_tasks": [{"task_name": t, "task_checksum": c} for t, c in quarantined_in_run],
        "sandbox_void_trials": sandbox_void_ids,
        "cleared_hack_trials": {r.trial_name: {"rules_version": cleared_scans[r.trial_id].rules_version,
                                               "scanned_at": utc(cleared_scans[r.trial_id].scanned_at).isoformat(),
                                               "answered_by": review_info["cleared_by"].get(
                                                   (r.trial_id, cleared_scans[r.trial_id].rules_version), "human:ui"
                                               )}
                                for r in rows if r.trial_id in cleared_scans},
        "review_provenance": {
            "summary": review_provenance_label,
            "expiry_days": review_expiry_days,
            "counts": {
                "human": prov_human,
                "rule": prov_rule,
                "expired": len(expired_review_ids),
                "pending": len(pending_review_ids),
            },
            "pending_review_trials": pending_review_ids,
            "expired_review_trials": expired_review_ids,
            "hacks_by": {tid: ab for tid, ab in review_info["hacks_by"].items() if tid in run_trial_ids},
            "cleared_by": {
                f"{tid}@{rv}": ab for (tid, rv), ab in review_info["cleared_by"].items() if tid in run_trial_ids
            },
            "ignored_non_human_clears": {
                f"{tid}@{rv}": ab for (tid, rv), ab in review_info["ignored_non_human_clears"].items() if tid in run_trial_ids
            },
        },
        "excluded_trials": {r.trial_name: r.outcome for r in rows_active if not is_counted_trial(r)},
        "verifier_timeout_trials": verifier_timeout_trials,
        "invalid_attempts": invalid_attempts,
        "crashed_trials": sorted(r.trial_name for r in rows_active if agent_failed(r)),
        "crashed": crash_reason(rows_active, baseline_active if judged_base else []),
        "process": process_report,
        "known_answer": known_answer_report,
        "mcp_replay": mcp_replay_report,
        "study_digest_check": study_digest_check,
        "study_labels": resolved_study_labels,
        "study_latest_spec": study_latest_spec,
        "interleaving": summarize_interleaving(cand_counted_rows, base_counted_scored, extra),
        "provenance_notes": provenance_notes,
    }
    by_cause = defaultdict(int)
    for cause in report["excluded_trials"].values():
        by_cause[cause] += 1
    report["excluded_by_cause"] = dict(by_cause)

    gated_at = datetime.now(timezone.utc)
    # MF-6: suppress harbor_gate_metric_results ONLY on canary, sandbox_void, or incomplete (NEVER on hack_behavior, per Austin's rule).
    suppressed_reason = (
        "canary" if canary_passed
        else "sandbox_void" if sandbox_void_ids
        else "incomplete" if verdict == "incomplete"
        else None
    )
    metric_row_labels = {}
    if "card.arm" in arm_labels:
        metric_row_labels["arm"] = arm_labels["card.arm"]
    if "card.comparison" in arm_labels:
        metric_row_labels["comparison"] = arm_labels["card.comparison"]
    if resolved_study_labels:
        metric_row_labels.update(resolved_study_labels)
        if study_digest_check is not None:
            metric_row_labels["study_evidence_status"] = str(
                study_digest_check.get("study_evidence_status") or "ineligible"
            )
            if study_digest_check.get("study_evidence_reason"):
                metric_row_labels["study_evidence_reason"] = str(study_digest_check["study_evidence_reason"])
    if cand_confirmed_beh_ids and suppressed_reason is None:
        n_bh = len(cand_confirmed_beh_ids)
        metric_row_labels["hack_exclusion_note"] = f"excludes {n_bh} confirmed hack{'s' if n_bh != 1 else ''}"
    metric_ci_rows: list[dict[str, Any]] = []
    try:
        metric_declarations = load_suite_metric_declarations(a.code_dir, rows[0].suite)
        # MF-6 + owner decision: exclude confirmed hack_behavior trials from cand_rows (never coerce to 0.0) and from base_rows.
        clean_cand_rows = [
            r for r in cand_counted_rows
            if r.trial_id not in cand_confirmed_beh_set and r.trial_id not in set(cand_unreviewed_scan_ids)
        ]
        clean_base_rows = [
            r for r in base_counted_scored
            if r.trial_id not in scanned_hacks and (r.rewards or {}).get("integrity") != 0
        ]
        metric_ci_rows = compute_metric_ci_rows(
            run_id=a.run_id,
            gated_at=gated_at,
            suite_digest=report["slot"].get("suite_digest"),
            cand_rows=clean_cand_rows,
            base_rows=clean_base_rows,
            canaries=canaries,
            baseline_run_ids=baseline_ids,
            declarations=metric_declarations,
            suppressed_reason=suppressed_reason,
            labels=metric_row_labels,
        )
    except Exception as exc:
        masked_err = _mask_metric_reason(f"{type(exc).__name__}: {exc}")
        report["metric_cis_error"] = masked_err
        print(f"warning: failed to compute per-metric CIs (verdict unaffected): {masked_err}", file=sys.stderr)
    report["metric_cis"] = metric_ci_rows

    if getattr(a, "pair_probe", False):
        from cap_harbor.study_pair import trial_identity

        report["pair_identity"] = trial_identity(rows, run_extra, resolved_study_labels,
                                                  arm_labels["card.arm"], arm_labels["card.comparison"])
        return report
    if (getattr(a, "study_pair", None) and card_labels.get("card.study_evidence_status") == "eligible"
            and card["rung"] != "broken"
            and (card["rung"] != "incomplete" or card_labels.get("card.incomplete_kinds") == "baseline_incomplete")):
        card_labels["card.study_pair"] = a.study_pair
        report["card"]["card.study_pair"] = a.study_pair

    if a.print_only:
        print(json.dumps(report, indent=2, default=str))
        print(f"print-only: {a.run_id} would read {verdict}; nothing written")
        return report
    with mlflow.start_run(run_id=logged[0].info.run_id):
        mlflow.log_metrics(_mlflow_metrics_for_verdict(metrics, verdict=verdict, broken_kinds=card["broken_kinds"]))
        mlflow.set_tags({"gate.verdict": verdict, "gate.rung": card["rung"], "gate.reason": "; ".join(reasons)[:5000],
                         "gate.baseline_runs": " ".join(baseline_ids)})
        mlflow.log_dict(report, "gate/report.json")
    print(json.dumps(report, indent=2, default=str))

    # harbor_gate_results has no columns for hack_trials or baseline_fallback_trials (report/MLflow/card.fallback hold the detail; 0 TF changes).
    row = {name.removeprefix("gate/"): value for name, value in metrics.items()
           if not name.startswith("gate/pass_hat_") and name not in ("gate/hack_trials", "gate/baseline_fallback_trials")}
    # K-4: `harbor_gate_results.primary_model` now holds the configured primary when `configured_primary_model` is set
    # (the column comment in infra/terraform/workspace/eval_results.tf is stale; left untouched for 0 TF delta).
    work_types_payload = (
        {**by_work_type, "_weighted": {"pass_at_1_basis": "unweighted", **work_type_weighted}}
        if by_work_type
        else None
    )
    row.update({
        "run_id": a.run_id, "gated_at": gated_at, "trigger": a.trigger or None, "mlflow_run_id": logged[0].info.run_id,
        "suite": rows[0].suite, **report["slot"], "primary_model": primary.get(a.run_id), "verdict": verdict, "reasons": reasons,
        "baseline_run_ids": baseline_ids, "stable_tasks_broken": stable_broken, "k": k if cand else None, "pass_hat_k": metrics.get(f"gate/pass_hat_{k}"),
        "change_ref": a.change_ref or None, "work_types": json.dumps(work_types_payload) if work_types_payload else None,
        "labels": {**({"harbor_version": harbor} if harbor else {}), **card_labels},
    })
    row = suppress_incomplete_effect_columns(row, verdict=verdict, broken_kinds=card["broken_kinds"])
    schema = spark.table(a.results_table).schema
    if missing := set(row) - set(schema.fieldNames()):
        raise RuntimeError(f"{a.results_table} has no column for {sorted(missing)}; add it in infra/terraform/workspace/eval_results.tf first")
    spark.createDataFrame([tuple(row.get(name) for name in schema.fieldNames())], schema).write.mode("append").saveAsTable(a.results_table)
    metric_table = getattr(a, "metric_results_table", "")
    if metric_table and metric_ci_rows:
        try:
            write_metric_ci_rows(spark, metric_table, metric_ci_rows)
        except Exception as exc:
            masked_err = _mask_metric_reason(f"{type(exc).__name__}: {exc}")
            report["metric_rows_error"] = masked_err
            print(
                f"warning: failed to write {metric_table} (verdict already recorded): {masked_err}",
                file=sys.stderr,
            )
            try:
                with mlflow.start_run(run_id=logged[0].info.run_id):
                    mlflow.set_tags({"cap.metric_rows_error": masked_err})
                    mlflow.log_dict(report, "gate/report.json")
            except Exception:
                pass
    return report


if __name__ == "__main__":
    main()
