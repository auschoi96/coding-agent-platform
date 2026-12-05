"""E8: Multi-suite measurement group combination rule, error-rate accounting, and on-change suite resolution.

Implements packets/release-q/design-E8.md (v2, incorporating review-stats-E6-E8.md 692d4349 & owner decisions):
- Pre-registered combination rule (Approve iff Value passes pre-registered claim AND Guard is neither Worse nor Broken
  AND zero suites have an integrity Broken; diagnostic stable-task Broken never blocks; diagnostic never approves).
- No-peeking invariant (no provisional verdict while any child is running; any Incomplete child makes group Incomplete).
- Cross-time caveat on every on_change Decision line.
- Canonical 3-line card fields (Decision / Guard / Diagnostic) in points (never %), mirrored by the app lane.
"""

from __future__ import annotations

import re
import tomllib
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

VALID_ROLES = frozenset({"value", "guard", "diagnostic"})
VALID_CLAIMS = frozenset({"better", "safe"})
VALID_LAUNCH_MODES = frozenset({"measure_first", "on_change"})
VALID_RUNGS = frozenset({"better", "safe", "no_breakage", "inconclusive", "worse", "broken", "incomplete"})


def normalize_suite_role(role: str | None) -> str | None:
    """Canonical suite role normalizer: `targeted` is an alias for `diagnostic` across harbor_job, gate, and on_change."""
    raw = str(role or "").strip().lower()
    if not raw:
        return None
    if raw == "targeted":
        return "diagnostic"
    return raw


def validate_suite_role_match(launch_role: str | None, profile_role: str | None) -> str | None:
    """Compare launch-time `suite_role` against a suite profile's `suite_role` using `targeted ≡ diagnostic`.

    Raises ValueError on mismatch so a value claim can never be relabelled at launch; returns the canonical
    normalized role (`value`, `guard`, `diagnostic`, or None when undeclared)."""
    norm_launch = normalize_suite_role(launch_role)
    norm_profile = normalize_suite_role(profile_role)
    if norm_launch and norm_profile and norm_launch != norm_profile:
        raise ValueError(
            f"launch suite_role {launch_role!r} (normalized {norm_launch!r}) disagrees with suite profile "
            f"suite_role {profile_role!r} (normalized {norm_profile!r}): refusing to relabel suite_role at launch"
        )
    return norm_profile or norm_launch


def plan_check_mismatch_fields(raw: str | None) -> tuple[str, ...]:
    """The fields a `card.plan_check` mismatch names (`mismatch:measure,margin`), or () for ok, short, none or a missing label."""
    text = str(raw or "").strip()
    if not text.startswith("mismatch:"):
        return ()
    return tuple(field for field in text[len("mismatch:"):].split(",") if field)


def plan_check_unplanned(raw: str | None) -> bool:
    """True when `card.plan_check` is `unplanned`: the run carries no pre-registered claim, so it is not a planned measurement."""
    return str(raw or "").strip() == "unplanned"


def _fmt_points(val: float | None, *, signed: bool = True) -> str:
    if val is None:
        return "n/a"
    pts = val * 100.0
    return f"{pts:+.1f}" if signed else f"{pts:.1f}"


def _normalize_rung(child: Mapping[str, Any]) -> str:
    raw = str(child.get("rung") or "").lower()
    if raw == "safe" and bool(child.get("better")):
        return "better"
    if raw not in VALID_RUNGS:
        raise ValueError(f"invalid child rung {raw!r}: expected one of {sorted(VALID_RUNGS)}")
    return raw


def combine_group_verdicts(
    children: Sequence[Mapping[str, Any]],
    *,
    pre_registered_claim: str = "better",
    launch_mode: str = "measure_first",
) -> dict[str, Any]:
    """Combine 1..3 child suite gate verdicts into one pre-registered group verdict & 3-line card.

    Pure function shared as the exact specification for both backend and app-lane rendering."""
    if pre_registered_claim not in VALID_CLAIMS:
        raise ValueError(f"invalid pre_registered_claim {pre_registered_claim!r}: expected 'better' or 'safe'")
    if launch_mode not in VALID_LAUNCH_MODES:
        raise ValueError(f"invalid launch_mode {launch_mode!r}: expected 'measure_first' or 'on_change'")
    if not children or len(children) > 3:
        raise ValueError(f"measurement group must have 1..3 children, got {len(children)}")

    by_role: dict[str, Mapping[str, Any]] = {}
    for ch in children:
        role = str(ch.get("role") or "")
        if role not in VALID_ROLES:
            raise ValueError(f"invalid child role {role!r}: expected one of {sorted(VALID_ROLES)}")
        if role in by_role:
            raise ValueError(f"duplicate child role {role!r} in measurement group")
        by_role[role] = ch

    combination_rule_text = (
        "Approve iff: (1) Value suite reads "
        + ("Better" if pre_registered_claim == "better" else "Safe or Better")
        + ", (2) Guard suite reads neither Worse nor Broken, and (3) no suite has an integrity Broken "
        "(canary pass, uncleared hack, or harness crash). Diagnostic never approves and its stable-task Broken never blocks."
    )

    # No-peeking invariant (E8 change 3): compute verdict ONLY once every child has finished.
    running_roles = [role for role, ch in sorted(by_role.items()) if str(ch.get("status") or "finished") != "finished"]
    if running_roles:
        return {
            "group_status": "running",
            "approved": False,
            "provisional": False,
            "pre_registered_claim": pre_registered_claim,
            "launch_mode": launch_mode,
            "combination_rule": combination_rule_text,
            "running_roles": running_roles,
            "lines": None,
            "warnings": [],
        }

    warnings: list[str] = []
    rungs: dict[str, str] = {}
    incomplete_roles: list[str] = []
    integrity_blocks: list[str] = []
    expired_integrity_roles: list[str] = []

    for role, ch in sorted(by_role.items()):
        rung = _normalize_rung(ch)
        rungs[role] = rung
        if rung == "incomplete":
            incomplete_roles.append(role)
        if bool(ch.get("integrity_broken")):
            integrity_blocks.append(role)
        exp_int_n = int(ch.get("expired_integrity_review_count") or 0)
        if exp_int_n > 0:
            expired_integrity_roles.append(role)
            warnings.append(
                f"{role} suite has {exp_int_n} expired unreviewed integrity item{'s' if exp_int_n != 1 else ''} (>7d): "
                "remains Incomplete until human review"
            )
        inv_share = float(ch.get("invalid_trial_share") or 0.0)
        if inv_share > 0.10:
            warnings.append(
                f"{role} suite has {inv_share * 100:.1f}% invalid trials (> 10%): exclusion bias is not modelled"
            )

    # Error-rate accounting (E8 change 1).
    val_ch = by_role.get("value")
    grd_ch = by_role.get("guard")
    diag_ch = by_role.get("diagnostic")

    val_false_better = float(val_ch.get("null_false_better") or 0.021) if val_ch else None
    val_false_block = float(val_ch.get("null_false_block") or 0.009) if val_ch else 0.0
    guard_fa = float(grd_ch.get("guard_false_alarm") or 0.011) if grd_ch else 0.0
    p_false_approve = round(val_false_better, 4) if val_false_better is not None else None
    p_false_block = round(min(1.0, val_false_block + guard_fa), 4)
    planned_power = (
        float(val_ch["planned_power"])
        if val_ch and val_ch.get("planned_power") is not None
        else None
    )
    p_reject_given_helpful = (
        round(1.0 - planned_power * (1.0 - guard_fa), 4) if planned_power is not None else None
    )
    # WP0.6: the value run doesn't match its pre-registered plan (measure, claim, margin, attempts, seed, frame or record), or it has no
    # pre-registered claim (unplanned): either one means it can't approve.
    plan_mismatch = plan_check_mismatch_fields(val_ch.get("plan_check")) if val_ch else ()
    plan_unplanned = plan_check_unplanned(val_ch.get("plan_check")) if val_ch else False

    # Line 1: Decision (Value)
    if val_ch is None:
        decision_line: dict[str, Any] = {
            "role": "value",
            "status": "no_decision",
            "summary": "No decision (no value suite run; diagnostic suites never substitute for a value decision)",
            "caveats": [],
        }
        value_ok = value_rung_ok = False
    else:
        v_rung = rungs["value"]
        v_delta = val_ch.get("delta")
        v_lo = val_ch.get("ci_low")
        v_hi = val_ch.get("ci_high")
        v_n = val_ch.get("n_tasks")
        v_seed = val_ch.get("seed") or "unrecorded"
        v_draws = int(val_ch.get("draw_count") or 1)
        v_margin = val_ch.get("margin")
        caveats = ["Better = the 95% interval is above 0, not a size."]
        if v_draws > 1:
            msg = f"Sample redrawn ({v_draws} draws recorded for seed {v_seed}); treat value claim with caution."
            caveats.append(msg)
            warnings.append(msg)
        if planned_power is not None and planned_power < 0.80:
            msg = f"a Better here repeats with probability about {planned_power * 100:.0f}%"
            caveats.append(msg)
            warnings.append(msg)
        plan_check = str(val_ch.get("plan_check") or "")
        if plan_check.startswith("short:"):
            # The planned chance is an upper bound here: the run judged fewer tasks, and detection rises with the count.
            achieved, _, planned = plan_check[len("short:"):].partition("/")
            msg = f"value suite judged {achieved} of {planned} planned tasks"
            if planned_power is not None:
                msg += f"; a Better here repeats with probability at most {planned_power * 100:.0f}%"
            caveats.append(msg)
            warnings.append(msg)
        if launch_mode == "on_change":
            msg = (
                "Cross-time comparison against stored baseline (cap-evals-on-change): "
                "unbiased value claims require a same-window Measure it first launch."
            )
            caveats.append(msg)
            warnings.append(msg)
        value_expired_rate = float(val_ch.get("expired_review_rate") or 0.0)
        if value_expired_rate > 0.05:
            msg = (
                f"value sample has {value_expired_rate * 100:.1f}% expired unreviewed sessions (> 5% cap): "
                "cannot approve a value claim"
            )
            caveats.append(msg)
            warnings.append(msg)
        elif value_expired_rate > 0.0:
            msg = (
                f"value sample has {value_expired_rate * 100:.1f}% expired unreviewed sessions "
                "(excluded, never defaulted to no)"
            )
            caveats.append(msg)
            warnings.append(msg)
        frame = (
            f"on {v_n} proved tasks sampled from your offline-testable sessions "
            f"(seed {v_seed}; {v_draws} draw{'s' if v_draws != 1 else ''})"
            if v_n is not None
            else f"seed {v_seed}; {v_draws} draw{'s' if v_draws != 1 else ''}"
        )
        margin_txt = f"margin {_fmt_points(v_margin, signed=False)} points" if v_margin is not None else "no margin"
        summary = (
            f"Value Δ = {_fmt_points(v_delta)} points [{_fmt_points(v_lo)}, {_fmt_points(v_hi)}] · "
            f"{v_rung.replace('_', ' ')} (claim: {pre_registered_claim}, {margin_txt}, {frame})"
        )
        decision_line = {
            "role": "value",
            "status": v_rung,
            "summary": summary,
            "delta_points": None if v_delta is None else round(v_delta * 100.0, 2),
            "ci_points": None if (v_lo is None or v_hi is None) else [round(v_lo * 100.0, 2), round(v_hi * 100.0, 2)],
            "planned_power": planned_power,
            "plan_check": val_ch.get("plan_check"),
            "expired_review_rate": value_expired_rate,
            "caveats": caveats,
        }
        value_rung_ok = (
            ((v_rung == "better") if pre_registered_claim == "better" else (v_rung in ("safe", "better")))
            and value_expired_rate <= 0.05
        )
        value_ok = value_rung_ok and not plan_mismatch and not plan_unplanned

    # Line 2: Guard
    if grd_ch is None:
        guard_line: dict[str, Any] = {
            "role": "guard",
            "status": "not_run",
            "blocks": False,
            "summary": "No separate guard suite run",
        }
        guard_ok = True
    else:
        g_rung = rungs["guard"]
        g_blocks = g_rung in ("worse", "broken")
        guard_ok = not g_blocks
        catch_15 = grd_ch.get("guard_catch_15pt")
        catch_txt = f"{catch_15 * 100:.0f}%" if catch_15 is not None else "unknown%"
        if not g_blocks:
            # Never call guard OK "Safe" (E8 change 2).
            g_summary = f"no breakage detected (catches a 15-point easy-task drop about {catch_txt} of the time)"
        else:
            g_delta = grd_ch.get("delta")
            g_lo = grd_ch.get("ci_low")
            g_hi = grd_ch.get("ci_high")
            reason = grd_ch.get("reason") or g_rung
            span = (
                f" (guard Δ = {_fmt_points(g_delta)} points [{_fmt_points(g_lo)}, {_fmt_points(g_hi)}])"
                if g_delta is not None
                else ""
            )
            g_summary = f"Guard {g_rung}: {reason}{span} — blocks approval"
        guard_line = {
            "role": "guard",
            "status": g_rung,
            "blocks": g_blocks,
            "summary": g_summary,
        }

    # Line 3: Diagnostic (never says "improved"; never approves; stable-task Broken never blocks)
    if diag_ch is None:
        diagnostic_line: dict[str, Any] = {
            "role": "diagnostic",
            "status": "not_run",
            "moved": False,
            "summary": "No targeted/diagnostic suite run",
            "excluded_from_value_page": True,
        }
    else:
        d_delta = diag_ch.get("delta")
        d_lo = diag_ch.get("ci_low")
        d_hi = diag_ch.get("ci_high")
        moved = (d_lo is not None and d_lo > 0.0) or (d_hi is not None and d_hi < 0.0)
        if moved:
            d_summary = (
                f"Moved ({_fmt_points(d_delta)} points [{_fmt_points(d_lo)}, {_fmt_points(d_hi)}]) — "
                "diagnostic only; its sign can differ from your workload's; excluded from Value page"
            )
        else:
            d_summary = (
                "No detectable move — diagnostic only; its sign can differ from your workload's; "
                "excluded from Value page"
            )
        diagnostic_line = {
            "role": "diagnostic",
            "status": rungs["diagnostic"],
            "moved": moved,
            "summary": d_summary,
            "excluded_from_value_page": True,
        }

    if incomplete_roles or expired_integrity_roles:
        inc_reasons = []
        if expired_integrity_roles:
            inc_reasons.append(f"expired unreviewed integrity review (>7d) in suite(s): {', '.join(expired_integrity_roles)}")
        if incomplete_roles:
            inc_reasons.append(f"incomplete child suite(s): {', '.join(incomplete_roles)}")
        return {
            "group_status": "incomplete",
            "approved": False,
            "provisional": False,
            "pre_registered_claim": pre_registered_claim,
            "launch_mode": launch_mode,
            "combination_rule": combination_rule_text,
            "blocking_reasons": inc_reasons,
            "error_rates": {
                "p_false_approve": p_false_approve,
                "p_false_block": p_false_block,
                "p_reject_given_helpful": p_reject_given_helpful,
            },
            "lines": {"decision": decision_line, "guard": guard_line, "diagnostic": diagnostic_line},
            "warnings": warnings,
        }

    blocking_reasons: list[str] = []
    if integrity_blocks:
        blocking_reasons.append(f"integrity Broken in suite(s): {', '.join(integrity_blocks)}")
    if not guard_ok:
        blocking_reasons.append(f"guard suite read {rungs['guard']}")
    if not value_ok:
        if val_ch is None:
            blocking_reasons.append("no value suite run")
        elif float(val_ch.get("expired_review_rate") or 0.0) > 0.05:
            blocking_reasons.append(
                f"value sample expired unreviewed rate {float(val_ch['expired_review_rate']) * 100:.1f}% exceeds 5% cap"
            )
        elif not value_rung_ok:
            blocking_reasons.append(f"value suite read {rungs['value']} (claim: {pre_registered_claim})")
    if val_ch is not None and plan_unplanned:
        blocking_reasons.append("Not a planned measurement: the value suite run has no pre-registered claim")
    elif val_ch is not None and plan_mismatch:
        blocking_reasons.append(f"value suite doesn't match its pre-registered plan ({', '.join(plan_mismatch)})")

    approved = value_ok and guard_ok and not integrity_blocks
    group_status = "approve" if approved else ("blocked" if (integrity_blocks or not guard_ok) else "not_approved")
    return {
        "group_status": group_status,
        "approved": approved,
        "provisional": False,
        "pre_registered_claim": pre_registered_claim,
        "launch_mode": launch_mode,
        "combination_rule": combination_rule_text,
        "blocking_reasons": blocking_reasons,
        "error_rates": {
            "p_false_approve": p_false_approve,
            "p_false_block": p_false_block,
            "p_reject_given_helpful": p_reject_given_helpful,
        },
        "lines": {"decision": decision_line, "guard": guard_line, "diagnostic": diagnostic_line},
        "warnings": warnings,
    }


def _changed_components_from_paths(changed_paths: Sequence[str]) -> dict[str, set[str]]:
    skills: set[str] = set()
    mcps: set[str] = set()
    harnesses: set[str] = set()
    for raw in changed_paths:
        p = str(raw).removeprefix("clients:")
        if m := re.match(r"^skills/([A-Za-z0-9._-]+)/", p):
            skills.add(m.group(1))
        if "mcp" in p.lower():
            mcps.add(Path(p).stem)
        if "claude" in p.lower():
            harnesses.add("claude-code")
        if "codex" in p.lower():
            harnesses.add("codex")
    return {"skills": skills, "mcp_servers": mcps, "harnesses": harnesses}


def _suite_covers(code_dir: Path, suite_rel: str) -> dict[str, set[str]]:
    import yaml

    out: dict[str, set[str]] = {"skills": set(), "mcp_servers": set(), "harnesses": set()}
    sf = code_dir / suite_rel
    if not sf.is_file():
        return out
    try:
        doc = yaml.safe_load(sf.read_text(encoding="utf-8")) or {}
    except Exception:
        return out
    for entry in doc.get("tasks") or []:
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str):
            continue
        toml_p = (code_dir / entry["path"] / "task.toml").resolve()
        if not toml_p.is_file():
            continue
        try:
            meta = (tomllib.loads(toml_p.read_text(encoding="utf-8")) or {}).get("metadata") or {}
        except Exception:
            continue
        for src_k, dst_k in (
            ("covers_skills", "skills"),
            ("covers_mcp_servers", "mcp_servers"),
            ("covers_harnesses", "harnesses"),
        ):
            vals = meta.get(src_k)
            if isinstance(vals, list):
                out[dst_k].update(str(v) for v in vals if isinstance(v, str) and v.strip())
    return out


def _read_suite_profile(code_dir: Path, suite_rel: str) -> dict[str, Any]:
    """Read a suite's optional `.profile.yaml`; fail closed (raise ValueError) on unreadable or invalid YAML."""
    import yaml
    from cap_harbor import plain_yaml

    prof = code_dir / Path(suite_rel).with_suffix(".profile.yaml")
    if not prof.is_file():
        return {}
    try:
        text = prof.read_text(encoding="utf-8")
    except OSError as exc:
        raise ValueError(f"cannot read suite profile {prof}: {exc}") from exc
    if problems := plain_yaml.problems(text):
        raise ValueError(f"suite profile {prof.name} is not plain YAML: {'; '.join(problems)}")
    try:
        doc = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        raise ValueError(f"suite profile {prof.name} is not valid YAML: {exc}") from exc
    if doc is None:
        return {}
    if not isinstance(doc, dict):
        raise ValueError(f"suite profile {prof.name} must be a YAML mapping")
    return doc


def _role_of(code_dir: Path, suite_rel: str) -> str:
    """Return canonical normalized suite_role for `suite_rel`, or '' when unset; fails closed on bad profiles."""
    doc = _read_suite_profile(code_dir, suite_rel)
    return normalize_suite_role(doc.get("suite_role")) or ""


def validate_on_change_plan(plan: Mapping[str, str], code_dir: Path) -> None:
    """Enforce E8 on-change invariants: a suite holds at most one role per measurement group,
    `targeted_suite` is never a value suite, and `guard_suite` never carries a non-guard role."""
    value_suite = str(plan.get("value_suite") or "").strip()
    guard_suite = str(plan.get("guard_suite") or "").strip()
    targeted_suite = str(plan.get("targeted_suite") or "").strip()
    assigned = [(role, s) for role, s in (("value", value_suite), ("guard", guard_suite), ("diagnostic", targeted_suite)) if s]
    seen: dict[str, str] = {}
    for role, suite in assigned:
        if suite in seen:
            raise ValueError(
                f"suite {suite!r} cannot serve both {seen[suite]!r} and {role!r} in one measurement group: "
                "a suite has one role per group"
            )
        seen[suite] = role
    if targeted_suite and _role_of(code_dir, targeted_suite) == "value":
        raise ValueError(
            f"refusing to run value suite {targeted_suite!r} as targeted_suite: a value suite cannot be paired as targeted"
        )
    if guard_suite:
        g_role = _role_of(code_dir, guard_suite)
        if g_role and g_role != "guard":
            raise ValueError(
                f"refusing to run {guard_suite!r} (suite_role={g_role!r}) as guard_suite: guard child requires guard or unset role"
            )


def resolve_on_change_suites(
    code_dir: Path,
    *,
    env: str,
    changed_paths: Sequence[str],
    default_suite: str = "suites/calibrated.yaml",
    guard_suite: str = "suites/calibrated.yaml",
    targeted_suite: str = "",
) -> dict[str, str]:
    """Resolve up to 3 suites (value_suite, guard_suite, targeted_suite) + pre_registered_claim for cap-evals-on-change."""
    value_suite = ""
    if _role_of(code_dir, default_suite) == "value":
        value_suite = default_suite

    env_suites_dir = code_dir / "envs" / env / "suites"
    candidates: list[str] = []
    if env_suites_dir.is_dir():
        for sf in sorted(env_suites_dir.glob("*.yaml")):
            if sf.name.endswith(".profile.yaml"):
                continue
            rel = sf.relative_to(code_dir).as_posix()
            candidates.append(rel)
            if not value_suite and _role_of(code_dir, rel) == "value":
                value_suite = rel

    candidate_guard = (guard_suite or default_suite or "").strip()
    resolved_guard = ""
    if candidate_guard:
        g_role = _role_of(code_dir, candidate_guard)
        if g_role in ("", "guard") and candidate_guard != value_suite:
            resolved_guard = candidate_guard
        else:
            print(
                f"skipping guard child for {candidate_guard}: profile declares suite_role={g_role or 'value'!r}, "
                "not guard (omitting guard from measurement_group_roles)"
            )

    resolved_targeted = str(targeted_suite or "").strip()
    if not resolved_targeted:
        changed = _changed_components_from_paths(changed_paths)
        for rel in candidates:
            if rel in (value_suite, resolved_guard):
                continue
            if _role_of(code_dir, rel) == "value":
                continue
            covers = _suite_covers(code_dir, rel)
            if (
                (changed["skills"] and (covers["skills"] & changed["skills"]))
                or (changed["mcp_servers"] and (covers["mcp_servers"] & changed["mcp_servers"]))
                or (changed["harnesses"] and (covers["harnesses"] & changed["harnesses"]))
            ):
                resolved_targeted = rel
                break

    claim = "better"
    if value_suite:
        v_prof = _read_suite_profile(code_dir, value_suite)
        raw_claim = str(v_prof.get("pre_registered_claim") or "").strip().lower()
        if raw_claim:
            if raw_claim not in VALID_CLAIMS:
                raise ValueError(f"invalid pre_registered_claim {raw_claim!r} in {value_suite}: expected 'better' or 'safe'")
            claim = raw_claim

    roles = [
        role
        for role, suite in (("value", value_suite), ("guard", resolved_guard), ("diagnostic", resolved_targeted))
        if suite
    ]
    plan = {
        "value_suite": value_suite,
        "guard_suite": resolved_guard,
        "targeted_suite": resolved_targeted,
        "measurement_group_roles": ",".join(roles),
        "pre_registered_claim": claim,
    }
    validate_on_change_plan(plan, code_dir)
    return plan


ROLLOUT_MAX_MISSING_RATE = 0.10
ROLLOUT_MAX_ARM_MISSING_DIFF = 0.05


def check_rollout_missingness(
    *,
    curr_sampled: int,
    curr_reviewed: int,
    curr_done: int,
    cand_sampled: int,
    cand_reviewed: int,
    cand_done: int,
    curr_pending: int = 0,
    cand_pending: int = 0,
    curr_answered_by: dict[str, int] | None = None,
    cand_answered_by: dict[str, int] | None = None,
    max_missing: float = ROLLOUT_MAX_MISSING_RATE,
    max_diff: float = ROLLOUT_MAX_ARM_MISSING_DIFF,
) -> dict[str, Any]:
    """WP3.8-lite §4 missingness rule for live rollout arms (`current` vs `candidate`).

    - Tracks per-arm `sampled`, `reviewed`, `pending`, `unreviewed_expired`, `missing_rate`, and `answered_by` counts.
    - Stays `pending_review` while either arm has unreviewed items still within the review window (`pending > 0`).
    - Refuses `"confirmed"` (`status = "inconclusive_missingness"`, `can_confirm = False`) when:
      1. Either arm has `missing_rate > max_missing` (default 10%), OR
      2. Arm missingness imbalance `|missing_rate_curr - missing_rate_cand| > max_diff` (default 5 percentage points).
    - Computes worst-case Manski bounds `[manski_lo, manski_hi]` on `Δ = done_cand - done_curr` whenever both arms
      have at least one reviewed session.
    """
    for arm_name, sampled, reviewed, done, pending in (
        ("current", curr_sampled, curr_reviewed, curr_done, curr_pending),
        ("candidate", cand_sampled, cand_reviewed, cand_done, cand_pending),
    ):
        if sampled <= 0:
            raise ValueError(f"{arm_name} sampled count must be > 0, got {sampled}")
        if reviewed < 0 or reviewed > sampled:
            raise ValueError(f"{arm_name} reviewed count {reviewed} out of range [0, {sampled}]")
        if done < 0 or done > reviewed:
            raise ValueError(f"{arm_name} done count {done} out of range [0, {reviewed}]")
        if pending < 0 or (reviewed + pending) > sampled:
            raise ValueError(f"{arm_name} pending count {pending} invalid with reviewed={reviewed}, sampled={sampled}")
    if max_missing < 0.0 or max_missing > 1.0:
        raise ValueError(f"max_missing must be in [0, 1], got {max_missing}")
    if max_diff < 0.0 or max_diff > 1.0:
        raise ValueError(f"max_diff must be in [0, 1], got {max_diff}")

    curr_expired = curr_sampled - curr_reviewed - curr_pending
    cand_expired = cand_sampled - cand_reviewed - cand_pending
    curr_missing = (curr_sampled - curr_reviewed) / curr_sampled
    cand_missing = (cand_sampled - cand_reviewed) / cand_sampled
    missing_diff = abs(curr_missing - cand_missing)

    curr_done_rate = (curr_done / curr_reviewed) if curr_reviewed > 0 else None
    cand_done_rate = (cand_done / cand_reviewed) if cand_reviewed > 0 else None
    observed_delta = (
        round(cand_done_rate - curr_done_rate, 6)
        if curr_done_rate is not None and cand_done_rate is not None
        else None
    )

    manski_bounds: list[float] | None = None
    if curr_reviewed > 0 and cand_reviewed > 0:
        cand_lo = cand_done / cand_sampled
        cand_hi = (cand_done + (cand_sampled - cand_reviewed)) / cand_sampled
        curr_lo = curr_done / curr_sampled
        curr_hi = (curr_done + (curr_sampled - curr_reviewed)) / curr_sampled
        manski_bounds = [round(cand_lo - curr_hi, 6), round(cand_hi - curr_lo, 6)]

    reasons: list[str] = []
    if curr_pending > 0 or cand_pending > 0:
        status = "pending_review"
        can_confirm = False
        reasons.append(
            f"pending review items remain (current={curr_pending}, candidate={cand_pending}); wait until reviewed or expired"
        )
    else:
        if max(curr_missing, cand_missing) > max_missing + 1e-12:
            reasons.append(
                f"arm missingness exceeds {max_missing * 100:.0f}% cap "
                f"(current {curr_reviewed}/{curr_sampled} reviewed [{curr_missing * 100:.1f}% missing], "
                f"candidate {cand_reviewed}/{cand_sampled} reviewed [{cand_missing * 100:.1f}% missing])"
            )
        if missing_diff > max_diff + 1e-12:
            reasons.append(
                f"unbalanced arm missingness ({missing_diff * 100:.1f}pp > {max_diff * 100:.0f}pp cap: "
                f"current {curr_missing * 100:.1f}% vs candidate {cand_missing * 100:.1f}%)"
            )
        if reasons:
            status = "inconclusive_missingness"
            can_confirm = False
        else:
            status = "eligible_for_confirmation"
            can_confirm = True

    def _arm_summary(
        sampled: int, reviewed: int, done: int, pending: int, expired: int, missing: float,
        done_rate: float | None, answered_by: dict[str, int] | None,
    ) -> dict[str, Any]:
        return {
            "sampled": int(sampled),
            "reviewed": int(reviewed),
            "done": int(done),
            "pending": int(pending),
            "unreviewed_expired": int(expired),
            "missing_rate": round(missing, 6),
            "done_rate": None if done_rate is None else round(done_rate, 6),
            "answered_by": dict(answered_by or {}),
        }

    return {
        "status": status,
        "can_confirm": can_confirm,
        "reasons": reasons,
        "thresholds": {"max_missing": max_missing, "max_diff": max_diff},
        "max_arm_missing_rate": round(max(curr_missing, cand_missing), 6),
        "arm_missing_diff": round(missing_diff, 6),
        "observed_delta": observed_delta,
        "manski_bounds": manski_bounds,
        "arms": {
            "current": _arm_summary(
                curr_sampled, curr_reviewed, curr_done, curr_pending, curr_expired, curr_missing,
                curr_done_rate, curr_answered_by,
            ),
            "candidate": _arm_summary(
                cand_sampled, cand_reviewed, cand_done, cand_pending, cand_expired, cand_missing,
                cand_done_rate, cand_answered_by,
            ),
        },
    }
