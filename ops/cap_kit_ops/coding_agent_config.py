"""Shared authoritative validator for `config/<env>/coding-agent-config.json`.

Stdlib-only, Python 3.10+ compatible. Used by:
- `.github/workflows/config-check.yml` (via `python3 ops/cap_kit_ops/coding_agent_config.py --repo . --env <env>`)
- `evals/harbor/cap_harbor/draft_change.py` (loaded from the MANIFEST-verified installed release zip)

Note: `policies/codex/standard/requirements.toml` MCP identity checks apply only when
`CODING_AGENT_CODEX` is enabled (a deliberate relaxation vs the old unconditional grep).
CI's `config-check` does not judge new versus existing direct `system.ai` entries (there is
no base config to compare against); the NEW-only refusal lives in the drafting Job
(`evals/harbor/cap_harbor/draft_change.py`), and the approval card shows the entry.
"""

from __future__ import annotations

import argparse
import bisect
import functools
import json
import math
import re
import unicodedata
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Iterable

# Exact mirror of ops/cap_kit_ops/changes.py UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES (self-contained so exec() without __file__ works).
UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES: tuple[tuple[int, int], ...] = (
    (0x00AD, 0x00AD),
    (0x034F, 0x034F),
    (0x0600, 0x0605),
    (0x061C, 0x061C),
    (0x06DD, 0x06DD),
    (0x070F, 0x070F),
    (0x0890, 0x0891),
    (0x08E2, 0x08E2),
    (0x115F, 0x1160),
    (0x17B4, 0x17B5),
    (0x180B, 0x180F),
    (0x200B, 0x200F),
    (0x202A, 0x202E),
    (0x2060, 0x206F),
    (0x3164, 0x3164),
    (0xFE00, 0xFE0F),
    (0xFEFF, 0xFEFF),
    (0xFFA0, 0xFFA0),
    (0xFFF0, 0xFFFB),
    (0x110BD, 0x110BD),
    (0x110CD, 0x110CD),
    (0x13430, 0x1343F),
    (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A),
    (0xE0000, 0xE0FFF),
)
_PINNED_UNICODE_15_1_STARTS: tuple[int, ...] = tuple(lo for lo, _ in UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES)


def _is_pinned_unicode_15_1(cp: int) -> bool:
    idx = bisect.bisect_right(_PINNED_UNICODE_15_1_STARTS, cp) - 1
    if idx < 0:
        return False
    lo, hi = UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES[idx]
    return lo <= cp <= hi

CODING_AGENT_UPDATE_MASK_KEYS: frozenset[str] = frozenset({
    "default_agent",
    "enabled_agents",
    "mcp_servers",
    "skills",
    "smart_defaults",
})
ALLOWED_CODING_AGENTS: frozenset[str] = frozenset({
    "CODING_AGENT_CLAUDE_CODE",
    "CODING_AGENT_CODEX",
})
ALLOWED_HARNESS_CONFIG_KEYS: frozenset[str] = frozenset({
    "models",
    "default_models",
    "http_headers",
    "smart_routing",
    "tracing",
    "agent_native_config",
})
KIT_DEFAULT_MODEL_SERVICES: frozenset[str] = frozenset({
    "coding_default",
    "coding_fast",
    "coding_codex",
})
ADMIN_ONLY_MODEL_SERVICES: frozenset[str] = frozenset({
    "cap_assistant",
})
CLAUDE_DEFAULT_MODEL_KEYS: frozenset[str] = frozenset({
    "default_model",
    "default_opus_model",
    "default_sonnet_model",
    "default_haiku_model",
})
CODEX_DEFAULT_MODEL_KEYS: frozenset[str] = frozenset({
    "default_model",
})
DEFAULT_MODEL_KEYS_BY_AGENT: dict[str, frozenset[str]] = {
    "CODING_AGENT_CLAUDE_CODE": CLAUDE_DEFAULT_MODEL_KEYS,
    "CODING_AGENT_CODEX": CODEX_DEFAULT_MODEL_KEYS,
}

CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f\x85\u2028\u2029]")
SERVICE_SHORT_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")
SYSTEM_AI_MODEL_RE = re.compile(r"^system\.ai\.[A-Za-z0-9_.-]+$")
MCP_SERVER_FQN_RE = re.compile(r"^[A-Za-z0-9_]+\.[A-Za-z0-9_]+\.[A-Za-z0-9_-]+$")
SKILL_FQN_RE = re.compile(r"^[A-Za-z0-9_]+\.[A-Za-z0-9_]+\.([a-z0-9][a-z0-9-]*)-v([1-9][0-9]*)$")
HEADER_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")

MAX_HTTP_HEADERS = 32
MAX_HTTP_HEADER_VALUE_LEN = 1024
MAX_SETTING_DEPTH = 16
MAX_AGENT_NATIVE_CONFIG_BYTES = 16384
MAX_AGENT_NATIVE_SETTINGS_BYTES = MAX_AGENT_NATIVE_CONFIG_BYTES
MAX_MCP_SERVER_FQN_LEN = 255
AGENT_NATIVE_OWNERSHIP_RELPATH = Path("data") / "agent_native_ownership.json"


@functools.lru_cache(maxsize=1)
def load_agent_native_ownership() -> dict[str, Any]:
    """Load ops/cap_kit_ops/data/agent_native_ownership.json (pinned to databricks/unity-gateway)."""
    spec_path = Path(__file__).resolve().parent / AGENT_NATIVE_OWNERSHIP_RELPATH
    return json.loads(spec_path.read_text(encoding="utf-8"))


def _active_ug_features(agent_cfg: dict[str, Any]) -> set[str]:
    """Return active Unity Gateway feature names ('models', 'tracing', 'smart_routing') for an agent config."""
    active: set[str] = set()
    models_obj = agent_cfg.get("models")
    if isinstance(models_obj, dict) and any(
        models_obj.get(k) for k in ("model_services", "sources", "model_provider_service", "unity_catalog_location")
    ):
        active.add("models")
    tracing_obj = agent_cfg.get("tracing")
    if isinstance(tracing_obj, dict) and tracing_obj.get("enabled") is True:
        active.add("tracing")
    sr_obj = agent_cfg.get("smart_routing")
    if isinstance(sr_obj, dict) and sr_obj.get("enabled") is True:
        active.add("smart_routing")
    return active


def _iter_json_paths(obj: dict[str, Any], prefix: str = "") -> list[tuple[str, Any]]:
    """Yield every (dot_path, value) in a nested dict, including intermediate dicts and leaves."""
    items: list[tuple[str, Any]] = []
    for k, v in obj.items():
        if not isinstance(k, str):
            continue
        p = f"{prefix}.{k}" if prefix else k
        items.append((p, v))
        if isinstance(v, dict):
            items.extend(_iter_json_paths(v, p))
    return items


def _check_codex_toml_value(
    value: Any,
    where: str,
    *,
    bare_key_re: re.Pattern[str] | None,
    forbidden_substrings: tuple[str, ...],
    max_table_depth: int,
    table_depth: int,
    errors: list[str],
) -> None:
    """Validate that a Codex native JSON value can be safely serialized as TOML 1.0 by pure HCL."""
    if value is None:
        errors.append(f"{where} cannot be null (TOML has no null value)")
        return
    if type(value) is bool or type(value) is int or type(value) is float:
        return
    if isinstance(value, str):
        for bad in forbidden_substrings:
            if bad in value:
                errors.append(f"{where} contains forbidden substring {bad!r} for Codex requirements.toml")
        return
    if isinstance(value, list):
        for idx, item in enumerate(value):
            if item is None:
                errors.append(f"{where}[{idx}] cannot be null (TOML has no null value)")
            elif isinstance(item, dict):
                errors.append(
                    f"{where}[{idx}] cannot be an object inside an array (arrays of tables are not supported by the kit's TOML renderer)"
                )
            else:
                _check_codex_toml_value(
                    item,
                    f"{where}[{idx}]",
                    bare_key_re=bare_key_re,
                    forbidden_substrings=forbidden_substrings,
                    max_table_depth=max_table_depth,
                    table_depth=table_depth,
                    errors=errors,
                )
        return
    if isinstance(value, dict):
        if table_depth > max_table_depth:
            errors.append(f"{where} exceeds maximum Codex TOML table nesting depth ({max_table_depth})")
            return
        for k, v in value.items():
            if not isinstance(k, str) or not k:
                continue
            if bare_key_re is not None and not bare_key_re.fullmatch(k):
                errors.append(
                    f"{where}.{k}: key {k!r} must match {bare_key_re.pattern} (bare TOML key required by clients/install.sh)"
                )
            next_depth = table_depth + 1 if isinstance(v, dict) else table_depth
            _check_codex_toml_value(
                v,
                f"{where}.{k}",
                bare_key_re=bare_key_re,
                forbidden_substrings=forbidden_substrings,
                max_table_depth=max_table_depth,
                table_depth=next_depth,
                errors=errors,
            )


def _path_matches_rule(path: str, rule_path: str) -> bool:
    return path == rule_path or path.startswith(f"{rule_path}.")


def validate_agent_native_config(
    anc: Any,
    *,
    agent: str,
    agent_cfg: dict[str, Any],
    where: str,
    env: str,
    policy_tiers: set[str] | None = None,
    errors: list[str],
    warnings: list[str] | None = None,
) -> None:
    """Validate `enabled_agents[].config.agent_native_config` against UG ownership and kit policy precedence."""
    spec = load_agent_native_ownership()
    agent_meta = (spec.get("agents") or {}).get(agent)
    if agent_meta is None:
        errors.append(f"{env}: {where}.config.agent_native_config is not supported for {agent}")
        return
    if not isinstance(anc, dict):
        errors.append(f"{env}: {where}.config.agent_native_config must be a JSON object")
        return

    _check_plain_json_value(anc, f"{where}.config.agent_native_config", allow_nested=True, errors=errors)
    max_bytes = int(spec.get("max_bytes", MAX_AGENT_NATIVE_CONFIG_BYTES))
    try:
        encoded_len = len(json.dumps(anc, ensure_ascii=False).encode("utf-8"))
    except (TypeError, ValueError):
        encoded_len = 0
    if encoded_len > max_bytes:
        errors.append(
            f"{env}: {where}.config.agent_native_config ({encoded_len} bytes) exceeds {max_bytes} bytes"
        )

    expected_variant = str(agent_meta["variant"])
    allowed_sections = set(agent_meta["sections"])
    if not anc:
        errors.append(
            f"{env}: {where}.config.agent_native_config must specify {expected_variant!r} (or clear agent_native_config)"
        )
        return
    if extra_variants := sorted(set(anc.keys()) - {expected_variant}):
        errors.append(
            f"{env}: {where}.config.agent_native_config for {agent} only allows variant {expected_variant!r}, "
            f"not {', '.join(extra_variants)}"
        )
    if expected_variant not in anc:
        return

    variant_obj = anc[expected_variant]
    variant_where = f"{where}.config.agent_native_config.{expected_variant}"
    if not isinstance(variant_obj, dict):
        errors.append(f"{env}: {variant_where} must be a JSON object")
        return
    if not variant_obj:
        errors.append(
            f"{env}: {variant_where} must specify at least one of {sorted(allowed_sections)}"
        )
        return
    if extra_sections := sorted(set(variant_obj.keys()) - allowed_sections):
        errors.append(
            f"{env}: {variant_where} has unsupported keys: {', '.join(extra_sections)} "
            f"(allowed: {sorted(allowed_sections)})"
        )

    active_features = _active_ug_features(agent_cfg)
    ug_sections = (spec.get("ug_ownership") or {}).get(expected_variant) or {}
    kit_sections = (spec.get("kit_policy") or {}).get(expected_variant) or {}

    if expected_variant == "claude_code":
        ms = variant_obj.get("managed_settings")
        if ms is None:
            return
        sec_where = f"{variant_where}.managed_settings"
        if not isinstance(ms, dict):
            errors.append(f"{env}: {sec_where} must be a JSON object")
            return
        ug_rules = ug_sections.get("managed_settings") or []
        kit_rules = kit_sections.get("managed_settings") or {}
        refused_scalars = kit_rules.get("refused_scalars") or []
        strict_scalars = kit_rules.get("strict_tier_scalars") or []
        refused_tables = kit_rules.get("refused_tables") or []
        refused_arrays = kit_rules.get("refused_arrays") or []
        allowed_arrays = {e["path"] for e in (kit_rules.get("allowed_add_only_arrays") or [])}

        seen_paths: set[str] = set()
        for path, val in _iter_json_paths(ms):
            if path in seen_paths:
                continue
            # 1. UG reserved and active conditionally_reserved rules (reported with UG's verbatim note).
            ug_blocked = False
            for rule in ug_rules:
                rpath = rule["path"]
                rcls = rule["class"]
                if not _path_matches_rule(path, rpath):
                    continue
                if rcls == "reserved":
                    errors.append(
                        f"{env}: {sec_where}.{path} is reserved by Unity Gateway: {rule['note']}"
                    )
                    seen_paths.add(path)
                    ug_blocked = True
                    break
                if rcls == "conditionally_reserved" and rule.get("feature") in active_features:
                    errors.append(
                        f"{env}: {sec_where}.{path} is reserved by Unity Gateway while {rule['feature']} is active: {rule['note']}"
                    )
                    seen_paths.add(path)
                    ug_blocked = True
                    break
            if ug_blocked:
                continue

            # 2. Kit policy refused tables (e.g. extraKnownMarketplaces, enabledPlugins).
            tbl_blocked = False
            for rule in refused_tables:
                if _path_matches_rule(path, rule["path"]):
                    errors.append(f"{env}: {sec_where}.{path} is refused by kit policy: {rule['reason']}")
                    seen_paths.add(path)
                    tbl_blocked = True
                    break
            if tbl_blocked:
                continue

            # 3. Kit policy refused arrays (concatenation would loosen tiers).
            arr_blocked = False
            for rule in refused_arrays:
                if _path_matches_rule(path, rule["path"]):
                    errors.append(f"{env}: {sec_where}.{path} is refused by kit policy: {rule['reason']}")
                    seen_paths.add(path)
                    arr_blocked = True
                    break
            if arr_blocked:
                continue

            # 4. Kit policy refused scalars (gateway, standard, tracing).
            scalar_blocked = False
            for rule in refused_scalars:
                if path == rule["path"]:
                    tier = rule.get("tier")
                    if tier != "tracing" or policy_tiers is None or "tracing" in policy_tiers:
                        errors.append(f"{env}: {sec_where}.{path} is refused by kit policy: {rule['reason']}")
                        seen_paths.add(path)
                        scalar_blocked = True
                    break
            if scalar_blocked:
                continue

            # 5. Kit strict-tier scalars: refuse when strict is active, warn otherwise.
            for rule in strict_scalars:
                if path == rule["path"]:
                    if policy_tiers is not None and "strict" in policy_tiers:
                        errors.append(f"{env}: {sec_where}.{path} is refused by kit policy: {rule['reason']}")
                    elif warnings is not None:
                        warnings.append(
                            f"{env}: {sec_where}.{path} would be overridden if the strict policy tier is enabled ({rule['reason']})"
                        )
                    seen_paths.add(path)
                    break

            # 6. Allowed add-only arrays must be lists when set.
            if path in allowed_arrays and not isinstance(val, list):
                errors.append(f"{env}: {sec_where}.{path} must be a JSON array")

    elif expected_variant == "codex":
        max_depth = int(spec.get("codex_max_depth", 3))
        bare_re = re.compile(str(spec.get("codex_bare_key_regex", r"^[A-Za-z0-9_-]+$")))

        for sec_name in ("config", "requirements"):
            if sec_name not in variant_obj:
                continue
            sec_val = variant_obj[sec_name]
            sec_where = f"{variant_where}.{sec_name}"
            if not isinstance(sec_val, dict):
                errors.append(f"{env}: {sec_where} must be a JSON object")
                continue

            kit_sec = kit_sections.get(sec_name) or {}
            ug_rules = ug_sections.get(sec_name) or []
            req_bare = bool(kit_sec.get("require_bare_keys", False))
            forbidden_subs = tuple(kit_sec.get("forbidden_value_substrings") or ())

            # TOML 1.0 / pure-HCL safety checks (depth <= 3, no null, no arrays-of-objects, bare keys/substrings).
            _check_codex_toml_value(
                sec_val,
                f"{env}: {sec_where}",
                bare_key_re=bare_re if req_bare else None,
                forbidden_substrings=forbidden_subs,
                max_table_depth=max_depth,
                table_depth=0,
                errors=errors,
            )

            refused_top = kit_sec.get("refused_top_level_keys") or []
            refused_tables = kit_sec.get("refused_tables") or []
            seen_paths: set[str] = set()
            for path, _val in _iter_json_paths(sec_val):
                if path in seen_paths:
                    continue
                ug_blocked = False
                for rule in ug_rules:
                    rpath = rule["path"]
                    rcls = rule["class"]
                    if not _path_matches_rule(path, rpath):
                        continue
                    if rcls == "reserved":
                        errors.append(
                            f"{env}: {sec_where}.{path} is reserved by Unity Gateway: {rule['note']}"
                        )
                        seen_paths.add(path)
                        ug_blocked = True
                        break
                    if rcls == "conditionally_reserved" and rule.get("feature") in active_features:
                        errors.append(
                            f"{env}: {sec_where}.{path} is reserved by Unity Gateway while {rule['feature']} is active: {rule['note']}"
                        )
                        seen_paths.add(path)
                        ug_blocked = True
                        break
                if ug_blocked:
                    continue

                kit_blocked = False
                for rule in refused_top:
                    if path == rule["path"]:
                        errors.append(f"{env}: {sec_where}.{path} is refused by kit policy: {rule['reason']}")
                        seen_paths.add(path)
                        kit_blocked = True
                        break
                if kit_blocked:
                    continue

                for rule in refused_tables:
                    if _path_matches_rule(path, rule["path"]):
                        errors.append(f"{env}: {sec_where}.{path} is refused by kit policy: {rule['reason']}")
                        seen_paths.add(path)
                        break


def load_json_no_duplicates(text: str, *, label: str = "coding-agent-config.json") -> Any:
    """Parse JSON while refusing duplicate keys and non-finite constants (NaN/Infinity)."""

    def _no_dups(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for k, v in pairs:
            if k in out:
                raise ValueError(f"{label} contains duplicate JSON key {k!r}")
            out[k] = v
        return out

    def _reject_const(token: str) -> Any:
        raise ValueError(f"{label} contains non-finite JSON constant {token!r}")

    try:
        return json.loads(text, object_pairs_hook=_no_dups, parse_constant=_reject_const)
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid JSON in {label}: {exc}") from None


def is_cap_assistant_model(model: str) -> bool:
    """Return True if `model` references admin-only `cap_assistant` (with or without `[1m]`)."""
    base = model[:-4] if model.endswith("[1m]") else model
    short = base.split(".")[-1]
    return base == "cap_assistant" or base.endswith(".cap_gateway.cap_assistant") or short == "cap_assistant"


def find_forbidden_unicode_char(value: str) -> str | None:
    """Return U+XXXX for the first forbidden control (Cc: C0/DEL/C1), Cf, Co, Tag, or pinned Unicode 15.1 Default_Ignorable char, else None.

    Uses the union of `changes.is_pinned_unicode_15_1_cf_or_default_ignorable` (Python 3.10-safe)
    and stdlib `unicodedata.category` so every control (Cc, including C0, DEL, and full C1
    U+0080-U+009F), format (Cf), Default_Ignorable (incl. U+FE0F, U+3164, U+0890, U+13439),
    private-use (Co, all planes), and Tag (U+E0000-U+E0FFF) char is refused identically to
    `changes.check_config_invisible_unicode` and TypeScript `findForbiddenUnicodeChar`.
    """
    for ch in value:
        cp = ord(ch)
        if (
            cp <= 0x1F
            or 0x7F <= cp <= 0x9F
            or cp in (0x2028, 0x2029)
            or 0xE0000 <= cp <= 0xE0FFF
            or _is_pinned_unicode_15_1(cp)
            or unicodedata.category(ch) in ("Cc", "Cf", "Co")
        ):
            return f"U+{cp:04X}"
    return None


def _has_control_chars(value: str) -> bool:
    return find_forbidden_unicode_char(value) is not None


def _check_plain_json_value(
    value: Any,
    where: str,
    *,
    allow_nested: bool = True,
    max_depth: int = MAX_SETTING_DEPTH,
    depth: int = 0,
    errors: list[str],
) -> None:
    if depth > max_depth:
        errors.append(f"{where} exceeds maximum nesting depth ({max_depth})")
        return
    if value is None or type(value) is bool or type(value) is int:
        return
    if type(value) is float:
        if not math.isfinite(value):
            errors.append(f"{where} contains non-finite float {value!r}")
        return
    if isinstance(value, str):
        if _has_control_chars(value):
            errors.append(f"{where} contains control characters")
        return
    if isinstance(value, list):
        if not allow_nested:
            errors.append(f"{where} must be a scalar value, not list")
            return
        for idx, item in enumerate(value):
            _check_plain_json_value(
                item,
                f"{where}[{idx}]",
                allow_nested=allow_nested,
                max_depth=max_depth,
                depth=depth + 1,
                errors=errors,
            )
        return
    if isinstance(value, dict):
        if not allow_nested:
            errors.append(f"{where} must be a scalar value, not object")
            return
        for k, v in value.items():
            if not isinstance(k, str) or not k or _has_control_chars(k):
                errors.append(f"{where} contains invalid key {k!r}")
            _check_plain_json_value(
                v,
                f"{where}.{k}",
                allow_nested=allow_nested,
                max_depth=max_depth,
                depth=depth + 1,
                errors=errors,
            )
        return
    errors.append(f"{where} has unsupported type {type(value).__name__}")


def _validate_model_ref(
    model: Any,
    where: str,
    *,
    env: str,
    catalog: str,
    granted_services: set[str],
    defined_services: set[str],
    pilot_services: set[str] = frozenset(),
    errors: list[str],
) -> None:
    if not isinstance(model, str) or not model.strip():
        errors.append(f"{where} must be a non-empty string")
        return
    if _has_control_chars(model):
        errors.append(f"{where} contains control characters")
        return
    if is_cap_assistant_model(model):
        errors.append(
            f"{where}: {model!r} references admin-only cap_assistant and gets no EXECUTE grants"
        )
        return

    base = model[:-4] if model.endswith("[1m]") else model
    if ".cap_gateway." in base:
        prefix = f"{catalog}.cap_gateway."
        if not base.startswith(prefix):
            errors.append(f"{env}: {where}: {model!r} isn't in this environment's catalog {catalog!r}")
            return
        short = base[len(prefix):]
        if not SERVICE_SHORT_NAME_RE.fullmatch(short):
            errors.append(f"{env}: {where}: invalid org model service name {model!r}")
            return
        if short in ADMIN_ONLY_MODEL_SERVICES:
            errors.append(
                f"{env}: {where}: {model!r} references admin-only cap_assistant and gets no EXECUTE grants"
            )
            return
        if short not in defined_services:
            errors.append(f"{env}: {where}: {model!r} isn't a model service bundles/core creates for target {env}")
            return
        if short in pilot_services:
            errors.append(
                f"{env}: {where}: {model!r} is in terraform.pilot_model_service_users and cannot be listed in "
                "coding-agent-config.json (every non-pilot developer would get 403; pilot users select it by name)"
            )
            return
        if short not in granted_services:
            errors.append(
                f"{env}: {where}: {model!r} gets no EXECUTE grants: add {short!r} to terraform.extra_model_services"
            )
        return

    if base.startswith("system.ai."):
        if not SYSTEM_AI_MODEL_RE.fullmatch(base):
            errors.append(f"{env}: {where}: invalid system.ai model reference {model!r}")
        return

    errors.append(
        f"{env}: {where}: {model!r} must be an org service '{catalog}.cap_gateway.<service>' or 'system.ai.<model>'"
    )


def _normalize_available_skills(
    available_skills: Iterable[tuple[str, int] | str] | None,
) -> tuple[set[tuple[str, int]], set[str]] | None:
    if available_skills is None:
        return None
    pairs: set[tuple[str, int]] = set()
    paths: set[str] = set()
    for item in available_skills:
        if isinstance(item, tuple) and len(item) == 2:
            pairs.add((str(item[0]), int(item[1])))
        elif isinstance(item, str):
            norm = item.lstrip("./")
            paths.add(norm)
            m = re.fullmatch(r"skills/([a-z0-9][a-z0-9-]*)/v([1-9][0-9]*)/([a-z0-9][a-z0-9-]*)/SKILL\.md", norm)
            if m and m.group(1) == m.group(3):
                pairs.add((m.group(1), int(m.group(2))))
    return pairs, paths


def validate_kill_switch_services(
    kill_switch_services: Iterable[str],
    *,
    env: str,
    extra_model_services: Iterable[str],
    defined_model_services: Iterable[str],
) -> list[str]:
    """Validate `kill-switch.json` service names against `bundles/core` and granted services."""
    errors: list[str] = []
    extra_set = {str(s) for s in extra_model_services}
    defined_set = {str(s) for s in defined_model_services}
    killable = set(KIT_DEFAULT_MODEL_SERVICES) | extra_set | ADMIN_ONLY_MODEL_SERVICES
    for short in kill_switch_services:
        if short not in killable:
            errors.append(
                f"{env}: the kill switch lists {short!r}, which isn't one of this environment's org services, so it kills nothing"
            )
        elif short not in defined_set:
            errors.append(
                f"{env}: the kill switch lists {short!r}, which is not a defined model service in bundles/core for target {env}"
            )
    return errors


def validate_coding_agent_config(
    cfg: Any,
    *,
    env: str,
    catalog: str,
    extra_model_services: Iterable[str],
    defined_model_services: Iterable[str],
    pilot_model_services: Iterable[str] = (),
    codex_requirements_text: str | None = None,
    available_skills: Iterable[tuple[str, int] | str] | None = None,
    kill_switch_services: Iterable[str] | None = None,
    policy_tiers: Iterable[str] | None = None,
    warnings: list[str] | None = None,
) -> list[str]:
    """Validate `coding-agent-config.json` against kit rules and return a list of human-readable errors."""
    errors: list[str] = []
    if not isinstance(cfg, dict):
        return [f"{env}: coding-agent-config.json must be a JSON object"]

    if extra_top := sorted(set(cfg.keys()) - CODING_AGENT_UPDATE_MASK_KEYS):
        errors.append(
            f"{env}: coding-agent-config.json contains keys outside update_mask "
            f"({sorted(CODING_AGENT_UPDATE_MASK_KEYS)}): {', '.join(extra_top)}"
        )

    extra_set = {str(s) for s in extra_model_services}
    defined_set = {str(s) for s in defined_model_services}
    pilot_set = {str(s) for s in pilot_model_services}
    granted_services = set(KIT_DEFAULT_MODEL_SERVICES) | extra_set

    # Check admin-only services (e.g. cap_assistant) are still created by bundles/core for this target.
    for admin_svc in sorted(ADMIN_ONLY_MODEL_SERVICES):
        if admin_svc not in defined_set:
            errors.append(
                f"{env}: {admin_svc!r} isn't a model service bundles/core creates for target {env}"
            )

    # Check extra_model_services against defined_model_services.
    for short in sorted(extra_set):
        if short not in defined_set:
            errors.append(
                f"{env}: terraform.extra_model_services lists {short!r}, which bundles/core doesn't create for target {env}"
            )

    # Check kill-switch services if provided (cap_assistant is allowed in kill-switch.json).
    if kill_switch_services is not None:
        errors.extend(
            validate_kill_switch_services(
                kill_switch_services,
                env=env,
                extra_model_services=extra_set,
                defined_model_services=defined_set,
            )
        )

    # Validate enabled_agents.
    enabled_agents_raw = cfg.get("enabled_agents")
    enabled_agent_names: set[str] = set()
    agent_static_models: dict[str, set[str] | None] = {}
    if not isinstance(enabled_agents_raw, list) or not enabled_agents_raw:
        errors.append(f"{env}: enabled_agents must be a non-empty list")
    else:
        for idx, entry in enumerate(enabled_agents_raw):
            where = f"enabled_agents[{idx}]"
            if not isinstance(entry, dict):
                errors.append(f"{env}: {where} must be a JSON object")
                continue
            if extra_entry_keys := sorted(set(entry.keys()) - {"agent", "config"}):
                errors.append(f"{env}: {where} has unknown keys: {', '.join(extra_entry_keys)}")
            agent = entry.get("agent")
            if not isinstance(agent, str) or agent not in ALLOWED_CODING_AGENTS:
                errors.append(f"{env}: {where}.agent {agent!r} must be one of {sorted(ALLOWED_CODING_AGENTS)}")
                continue
            if agent in enabled_agent_names:
                errors.append(f"{env}: duplicate enabled_agents entry for {agent!r}")
                continue
            enabled_agent_names.add(agent)

            agent_cfg = entry.get("config")
            if not isinstance(agent_cfg, dict):
                errors.append(f"{env}: {where}.config must be a JSON object")
                agent_static_models[agent] = None
                continue
            policy_tier_set = {str(t) for t in policy_tiers} if policy_tiers is not None else None
            if "agent_native_settings" in agent_cfg:
                legacy_msg = load_agent_native_ownership()["legacy_migration_message"]
                errors.append(f"{env}: {where}.config.{legacy_msg}")
            if extra_cfg_keys := sorted(set(agent_cfg.keys()) - ALLOWED_HARNESS_CONFIG_KEYS - {"agent_native_settings"}):
                errors.append(
                    f"{env}: {where}.config has unsupported keys: {', '.join(extra_cfg_keys)}"
                )

            # Per-harness models.
            static_models_set: set[str] | None = None
            if "models" in agent_cfg:
                models_obj = agent_cfg["models"]
                if not isinstance(models_obj, dict):
                    errors.append(f"{env}: {where}.config.models must be a JSON object")
                elif "model_services" in models_obj:
                    ms = models_obj["model_services"]
                    if not isinstance(ms, list) or not ms:
                        errors.append(f"{env}: {where}.config.models.model_services must be a non-empty list")
                    else:
                        seen_ms: set[str] = set()
                        for midx, m in enumerate(ms):
                            _validate_model_ref(
                                m,
                                f"{where}.config.models.model_services[{midx}]",
                                env=env,
                                catalog=catalog,
                                granted_services=granted_services,
                                defined_services=defined_set,
                                pilot_services=pilot_set,
                                errors=errors,
                            )
                            if isinstance(m, str):
                                if m in seen_ms:
                                    errors.append(f"{env}: {where}.config.models.model_services has duplicate {m!r}")
                                seen_ms.add(m)
                        static_models_set = seen_ms
            agent_static_models[agent] = static_models_set

            # Per-harness default_models.
            if "default_models" in agent_cfg:
                dm = agent_cfg["default_models"]
                if not isinstance(dm, dict):
                    errors.append(f"{env}: {where}.config.default_models must be a JSON object")
                else:
                    allowed_dm_keys = DEFAULT_MODEL_KEYS_BY_AGENT.get(agent, frozenset())
                    for k, v in dm.items():
                        if not isinstance(k, str) or k not in allowed_dm_keys:
                            errors.append(
                                f"{env}: {where}.config.default_models has invalid key {k!r} for {agent} "
                                f"(allowed: {sorted(allowed_dm_keys)})"
                            )
                        _validate_model_ref(
                            v,
                            f"{where}.config.default_models.{k}",
                            env=env,
                            catalog=catalog,
                            granted_services=granted_services,
                            defined_services=defined_set,
                            pilot_services=pilot_set,
                            errors=errors,
                        )
                        if static_models_set is not None and isinstance(v, str) and v not in static_models_set:
                            errors.append(
                                f"{env}: {where}.config.default_models.{k} ({v!r}) is not in {agent}'s model_services"
                            )

            # Per-harness http_headers.
            if "http_headers" in agent_cfg:
                headers = agent_cfg["http_headers"]
                if not isinstance(headers, dict):
                    errors.append(f"{env}: {where}.config.http_headers must be a JSON object")
                else:
                    if len(headers) > MAX_HTTP_HEADERS:
                        errors.append(
                            f"{env}: {where}.config.http_headers has {len(headers)} headers (max {MAX_HTTP_HEADERS})"
                        )
                    for hk, hv in headers.items():
                        if (
                            not isinstance(hk, str)
                            or not hk
                            or _has_control_chars(hk)
                            or not HEADER_NAME_RE.fullmatch(hk)
                        ):
                            errors.append(f"{env}: {where}.config.http_headers has invalid header name {hk!r}")
                        if not isinstance(hv, str):
                            errors.append(f"{env}: {where}.config.http_headers[{hk!r}] value must be a string")
                        else:
                            if _has_control_chars(hv):
                                errors.append(
                                    f"{env}: {where}.config.http_headers[{hk!r}] value contains control characters"
                                )
                            if len(hv) > MAX_HTTP_HEADER_VALUE_LEN:
                                errors.append(
                                    f"{env}: {where}.config.http_headers[{hk!r}] exceeds {MAX_HTTP_HEADER_VALUE_LEN} chars"
                                )

            # Per-harness smart_routing.
            if "smart_routing" in agent_cfg:
                sr = agent_cfg["smart_routing"]
                if not isinstance(sr, dict):
                    errors.append(f"{env}: {where}.config.smart_routing must be a JSON object")
                else:
                    _check_plain_json_value(sr, f"{where}.config.smart_routing", allow_nested=True, errors=errors)

            # Per-harness tracing.
            if "tracing" in agent_cfg:
                tr = agent_cfg["tracing"]
                if not isinstance(tr, dict):
                    errors.append(f"{env}: {where}.config.tracing must be a JSON object")
                else:
                    for tk, tv in tr.items():
                        if not isinstance(tk, str) or not tk or _has_control_chars(tk):
                            errors.append(f"{env}: {where}.config.tracing contains invalid key {tk!r}")
                        _check_plain_json_value(
                            tv, f"{where}.config.tracing.{tk}", allow_nested=False, errors=errors
                        )

            # Per-harness agent_native_config (Unity Gateway managed native settings).
            if "agent_native_config" in agent_cfg:
                validate_agent_native_config(
                    agent_cfg["agent_native_config"],
                    agent=agent,
                    agent_cfg=agent_cfg,
                    where=where,
                    env=env,
                    policy_tiers=policy_tier_set,
                    errors=errors,
                    warnings=warnings,
                )

    # Validate default_agent (optional; if present, must be allowed and enabled).
    if "default_agent" in cfg:
        default_agent = cfg.get("default_agent")
        if not isinstance(default_agent, str) or default_agent not in ALLOWED_CODING_AGENTS:
            errors.append(f"{env}: default_agent {default_agent!r} must be one of {sorted(ALLOWED_CODING_AGENTS)}")
        elif default_agent not in enabled_agent_names:
            errors.append(f"{env}: default_agent {default_agent!r} must appear in enabled_agents")

    # Validate mcp_servers.
    if "mcp_servers" in cfg:
        mcp = cfg["mcp_servers"]
        if not isinstance(mcp, dict):
            errors.append(f"{env}: mcp_servers must be a JSON object")
        else:
            if extra_mcp_keys := sorted(set(mcp.keys()) - {"names", "unity_catalog_location"}):
                errors.append(f"{env}: mcp_servers has unknown keys: {', '.join(extra_mcp_keys)}")
            if "unity_catalog_location" in mcp:
                if "names" in mcp:
                    errors.append(f"{env}: mcp_servers cannot set both 'names' and 'unity_catalog_location'")
                uc_loc = mcp.get("unity_catalog_location")
                if not isinstance(uc_loc, str) or not uc_loc.strip() or _has_control_chars(uc_loc):
                    errors.append(f"{env}: mcp_servers.unity_catalog_location must be a non-empty plain string")
            else:
                names = mcp.get("names")
                if not isinstance(names, list):
                    errors.append(f"{env}: mcp_servers.names must be a list")
                else:
                    seen_fqns: set[str] = set()
                    seen_dashed: dict[str, str] = {}
                    req_lines = (
                        {line.strip() for line in codex_requirements_text.splitlines()}
                        if codex_requirements_text is not None
                        else None
                    )
                    for idx, fqn in enumerate(names):
                        if not isinstance(fqn, str):
                            errors.append(
                                f"{env}: mcp_servers.names[{idx}] ({fqn!r}) must be <catalog>.<schema>.<name>"
                            )
                            continue
                        if fqn in seen_fqns:
                            errors.append(f"{env}: mcp_servers.names has duplicate entry {fqn!r}")
                            continue
                        seen_fqns.add(fqn)
                        dashed = fqn.replace(".", "-")
                        if dashed in seen_dashed:
                            errors.append(
                                f"{env}: mcp_servers.names {fqn!r} collides with {seen_dashed[dashed]!r} "
                                f"once dots become dashes ({dashed!r})"
                            )
                        else:
                            seen_dashed[dashed] = fqn
                        if len(fqn) > MAX_MCP_SERVER_FQN_LEN:
                            errors.append(
                                f"{env}: mcp_servers.names[{idx}] ({fqn!r}) exceeds {MAX_MCP_SERVER_FQN_LEN} characters ({len(fqn)})"
                            )
                            continue
                        if not MCP_SERVER_FQN_RE.fullmatch(fqn):
                            errors.append(
                                f"{env}: mcp_servers.names[{idx}] ({fqn!r}) must be <catalog>.<schema>.<name>"
                            )
                            continue
                        if req_lines is not None and "CODING_AGENT_CODEX" in enabled_agent_names:
                            header = f"[mcp_servers.{dashed}.identity]"
                            if header not in req_lines and warnings is not None:
                                warnings.append(
                                    f"{env}: MCP server {fqn} differs from static policies/codex/standard/requirements.toml "
                                    f"(missing {header}); MDM machines will not get this server until the package is rebuilt "
                                    f"from policies/codex/{env}/requirements.toml"
                                )

    if (
        codex_requirements_text is not None
        and "CODING_AGENT_CODEX" in enabled_agent_names
        and warnings is not None
    ):
        mcp_obj = cfg.get("mcp_servers")
        if mcp_obj is None or (isinstance(mcp_obj, dict) and "unity_catalog_location" not in mcp_obj):
            raw_names = mcp_obj.get("names") if isinstance(mcp_obj, dict) else []
            if isinstance(raw_names, list):
                configured_dashed = {n.replace(".", "-") for n in raw_names if isinstance(n, str)}
                for req_line in sorted({line.strip() for line in codex_requirements_text.splitlines()}):
                    m_hdr = re.fullmatch(r"\[mcp_servers\.([^].]+)\.identity\]", req_line)
                    if m_hdr and m_hdr.group(1) not in configured_dashed:
                        warnings.append(
                            f"{env}: MCP server {m_hdr.group(1)} is still in static policies/codex/standard/requirements.toml "
                            f"(removed from config); MDM machines keep allowing this server until the package is rebuilt "
                            f"from policies/codex/{env}/requirements.toml"
                        )

    # Validate skills.
    if "skills" in cfg:
        skills_obj = cfg["skills"]
        if not isinstance(skills_obj, dict):
            errors.append(f"{env}: skills must be a JSON object")
        else:
            if extra_skill_keys := sorted(set(skills_obj.keys()) - {"names", "unity_catalog_location"}):
                errors.append(f"{env}: skills has unknown keys: {', '.join(extra_skill_keys)}")
            if "unity_catalog_location" in skills_obj:
                if "names" in skills_obj:
                    errors.append(f"{env}: skills cannot set both 'names' and 'unity_catalog_location'")
                uc_loc = skills_obj.get("unity_catalog_location")
                if not isinstance(uc_loc, str) or not uc_loc.strip() or _has_control_chars(uc_loc):
                    errors.append(f"{env}: skills.unity_catalog_location must be a non-empty plain string")
            else:
                snames = skills_obj.get("names")
                if not isinstance(snames, list):
                    errors.append(f"{env}: skills.names must be a list")
                else:
                    avail = _normalize_available_skills(available_skills)
                    seen_skills: set[str] = set()
                    for idx, fqn in enumerate(snames):
                        if not isinstance(fqn, str):
                            errors.append(f"{env}: skills.names[{idx}] must be a string")
                            continue
                        m = SKILL_FQN_RE.fullmatch(fqn)
                        if not m:
                            errors.append(
                                f"{env}: skill {fqn!r} isn't named <catalog>.<schema>.<name>-v<N> (skills/README.md)"
                            )
                            continue
                        if fqn in seen_skills:
                            errors.append(f"{env}: skills.names has duplicate entry {fqn!r}")
                            continue
                        seen_skills.add(fqn)
                        if avail is not None:
                            avail_pairs, avail_paths = avail
                            skill_name, ver_str = m.group(1), m.group(2)
                            ver_int = int(ver_str)
                            expected_rel = f"skills/{skill_name}/v{ver_int}/{skill_name}/SKILL.md"
                            if (skill_name, ver_int) not in avail_pairs and expected_rel not in avail_paths:
                                errors.append(f"{env}: skill {fqn} has no {expected_rel}")

    # Validate smart_defaults.
    if "smart_defaults" in cfg:
        sd = cfg["smart_defaults"]
        if not isinstance(sd, dict):
            errors.append(f"{env}: smart_defaults must be a JSON object")
        else:
            if extra_sd_keys := sorted(set(sd.keys()) - {"budget_id", "tiers"}):
                errors.append(f"{env}: smart_defaults has unknown keys: {', '.join(extra_sd_keys)}")
            budget_id = sd.get("budget_id")
            if not isinstance(budget_id, str) or not budget_id.strip() or _has_control_chars(budget_id):
                errors.append(f"{env}: smart_defaults.budget_id must be a non-empty plain string")
            tiers = sd.get("tiers")
            if not isinstance(tiers, list) or not tiers:
                errors.append(f"{env}: smart_defaults.tiers must be a non-empty list")
            else:
                for tidx, tier in enumerate(tiers):
                    twhere = f"smart_defaults.tiers[{tidx}]"
                    if not isinstance(tier, dict):
                        errors.append(f"{env}: {twhere} must be a JSON object")
                        continue
                    if extra_tkeys := sorted(
                        set(tier.keys()) - {"spending_percentage", "recommended_agent", "recommended_model"}
                    ):
                        errors.append(f"{env}: {twhere} has unknown keys: {', '.join(extra_tkeys)}")
                    pct = tier.get("spending_percentage")
                    if (
                        type(pct) not in (int, float)
                        or not math.isfinite(float(pct))
                        or not (0.0 < float(pct) <= 1.0)
                    ):
                        errors.append(
                            f"{env}: {twhere}.spending_percentage ({pct!r}) must be a finite number with 0 < x <= 1"
                        )
                    rec_agent = tier.get("recommended_agent")
                    if not isinstance(rec_agent, str) or rec_agent not in ALLOWED_CODING_AGENTS:
                        errors.append(
                            f"{env}: {twhere}.recommended_agent {rec_agent!r} must be one of {sorted(ALLOWED_CODING_AGENTS)}"
                        )
                    elif rec_agent not in enabled_agent_names:
                        errors.append(
                            f"{env}: {twhere}.recommended_agent {rec_agent!r} is not in enabled_agents"
                        )
                    rec_model = tier.get("recommended_model")
                    _validate_model_ref(
                        rec_model,
                        f"{twhere}.recommended_model",
                        env=env,
                        catalog=catalog,
                        granted_services=granted_services,
                        defined_services=defined_set,
                        pilot_services=pilot_set,
                        errors=errors,
                    )
                    if (
                        isinstance(rec_agent, str)
                        and rec_agent in agent_static_models
                        and agent_static_models[rec_agent] is not None
                        and isinstance(rec_model, str)
                        and not rec_model.startswith("system.ai.")
                        and rec_model not in agent_static_models[rec_agent]  # type: ignore[operator]
                    ):
                        errors.append(
                            f"{env}: {twhere}.recommended_model ({rec_model!r}) is not in {rec_agent}'s model_services"
                        )

    return errors


def _load_yaml_file(path: Path) -> Any:
    """Load a YAML file using PyYAML if available, else `yq -o=json`, else minimal stdlib parser."""
    try:
        import yaml  # type: ignore[import-not-found]

        return yaml.safe_load(path.read_text(encoding="utf-8"))
    except ImportError:
        pass

    if shutil.which("yq"):
        proc = subprocess.run(
            ["yq", "-o=json", ".", str(path)],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode == 0:
            return json.loads(proc.stdout)

    # Minimal stdlib fallback for plain kit.yaml / bundles/core YAML when neither PyYAML nor yq is installed.
    print(
        f"warning: PyYAML and yq unavailable; using minimal stdlib YAML fallback for {path}",
        file=sys.stderr,
    )
    return _minimal_yaml_parse(path.read_text(encoding="utf-8"))


def _minimal_yaml_parse(text: str) -> dict[str, Any]:
    """Minimal indentation-based YAML mapping parser for stdlib-only environments."""
    root: dict[str, Any] = {}
    stack: list[tuple[int, dict[str, Any]]] = [(-1, root)]
    current_list_key: tuple[dict[str, Any], str, int] | None = None

    for raw_line in text.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(raw_line) - len(raw_line.lstrip(" "))
        if stripped.startswith("- ") and current_list_key is not None and indent >= current_list_key[2]:
            parent_dict, lkey, _ = current_list_key
            item = stripped[2:].strip().strip('"').strip("'")
            if not isinstance(parent_dict.get(lkey), list):
                parent_dict[lkey] = []
            parent_dict[lkey].append(item)
            continue
        current_list_key = None
        if ":" not in stripped:
            continue
        key, _, rest = stripped.partition(":")
        key = key.strip().strip('"').strip("'")
        val_str = rest.strip()
        while stack and stack[-1][0] >= indent:
            stack.pop()
        parent = stack[-1][1]
        if not val_str or val_str.startswith("#"):
            child: dict[str, Any] = {}
            parent[key] = child
            stack.append((indent, child))
            current_list_key = (parent, key, indent)
        elif val_str.startswith("[") and val_str.endswith("]"):
            try:
                parent[key] = json.loads(val_str)
            except json.JSONDecodeError:
                inner = [x.strip().strip('"').strip("'") for x in val_str[1:-1].split(",") if x.strip()]
                parent[key] = inner
        else:
            if val_str.startswith('"') and val_str.endswith('"'):
                parent[key] = val_str[1:-1]
            elif val_str.startswith("'") and val_str.endswith("'"):
                parent[key] = val_str[1:-1]
            else:
                parent[key] = val_str.split("#", 1)[0].strip()
    return root


def _collect_defined_model_services(repo: Path, env: str) -> set[str]:
    defined: set[str] = set()
    files: list[Path] = []
    main_yml = repo / "bundles" / "core" / "databricks.yml"
    if main_yml.is_file():
        files.append(main_yml)
    res_dir = repo / "bundles" / "core" / "resources"
    if res_dir.is_dir():
        files.extend(sorted(res_dir.glob("*.yml")))
    for path in files:
        doc = _load_yaml_file(path) or {}
        if not isinstance(doc, dict):
            continue
        for section in (
            (doc.get("resources") or {}).get("model_services") or {},
            (((doc.get("targets") or {}).get(env) or {}).get("resources") or {}).get("model_services") or {},
        ):
            if isinstance(section, dict):
                for key, val in section.items():
                    if isinstance(val, dict) and val.get("model_service_id"):
                        defined.add(str(val["model_service_id"]))
                    else:
                        defined.add(str(key))
    return defined


def _collect_repo_skills(repo: Path) -> set[tuple[str, int]]:
    skills_dir = repo / "skills"
    found: set[tuple[str, int]] = set()
    if not skills_dir.is_dir():
        return found
    for skill_md in skills_dir.glob("*/v*/*/SKILL.md"):
        rel = skill_md.relative_to(repo).as_posix()
        m = re.fullmatch(r"skills/([a-z0-9][a-z0-9-]*)/v([1-9][0-9]*)/([a-z0-9][a-z0-9-]*)/SKILL\.md", rel)
        if m and m.group(1) == m.group(3):
            found.add((m.group(1), int(m.group(2))))
    return found


def validate_repo_env(repo: Path, env: str, *, warnings: list[str] | None = None) -> list[str]:
    """Validate `config/<env>/coding-agent-config.json` against repo files for `env`."""
    cfg_path = repo / "config" / env / "coding-agent-config.json"
    kit_path = repo / "config" / env / "kit.yaml"
    if not cfg_path.is_file():
        return [f"{env}: missing {cfg_path}"]
    if not kit_path.is_file():
        return [f"{env}: {cfg_path}: no {kit_path}, so nothing grants EXECUTE on its services"]

    try:
        cfg = load_json_no_duplicates(cfg_path.read_text(encoding="utf-8"), label=str(cfg_path))
    except ValueError as exc:
        return [f"{env}: {exc}"]

    kit_doc = _load_yaml_file(kit_path) or {}
    if not isinstance(kit_doc, dict):
        return [f"{env}: {kit_path} must parse as a YAML mapping"]
    catalog = str(kit_doc.get("catalog") or "")
    tf_section = kit_doc.get("terraform") if isinstance(kit_doc.get("terraform"), dict) else {}
    extra = [str(s) for s in (tf_section.get("extra_model_services") or [])]
    pilot_raw = tf_section.get("pilot_model_service_users")
    pilot_services = [str(k) for k in pilot_raw.keys()] if isinstance(pilot_raw, dict) else []

    defined = _collect_defined_model_services(repo, env)

    ks_path = repo / "config" / env / "kill-switch.json"
    kill_switch_services: list[str] | None = None
    if ks_path.is_file():
        try:
            ks_doc = load_json_no_duplicates(ks_path.read_text(encoding="utf-8"), label=str(ks_path))
        except ValueError as exc:
            return [f"{env}: {exc}"]
        if isinstance(ks_doc, dict) and isinstance(ks_doc.get("killed_model_services"), list):
            kill_switch_services = [str(x) for x in ks_doc["killed_model_services"]]

    client_path = repo / "config" / env / "client.json"
    policy_tiers: list[str] | None = None
    if client_path.is_file():
        try:
            client_doc = load_json_no_duplicates(client_path.read_text(encoding="utf-8"), label=str(client_path))
        except ValueError:
            client_doc = None
        if isinstance(client_doc, dict) and isinstance(client_doc.get("policy_tiers"), list):
            policy_tiers = [str(t) for t in client_doc["policy_tiers"]]

    req_path = repo / "policies" / "codex" / "standard" / "requirements.toml"
    codex_req = req_path.read_text(encoding="utf-8") if req_path.is_file() else None
    avail_skills = _collect_repo_skills(repo)

    return validate_coding_agent_config(
        cfg,
        env=env,
        catalog=catalog,
        extra_model_services=extra,
        defined_model_services=defined,
        pilot_model_services=pilot_services,
        codex_requirements_text=codex_req,
        available_skills=avail_skills,
        kill_switch_services=kill_switch_services,
        policy_tiers=policy_tiers,
        warnings=warnings,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate config/<env>/coding-agent-config.json.")
    parser.add_argument("--repo", type=Path, default=Path("."), help="Repository root.")
    parser.add_argument("--env", action="append", default=[], help="Environment to validate (repeatable; default: all).")
    args = parser.parse_args(argv)

    repo = args.repo.resolve()
    envs = args.env
    if not envs:
        cfg_root = repo / "config"
        envs = sorted(
            p.parent.name for p in cfg_root.glob("*/coding-agent-config.json") if p.is_file()
        )
    if not envs:
        print("::error::no config/*/coding-agent-config.json files found", file=sys.stderr)
        return 1

    all_errors: list[str] = []
    for env in envs:
        env_warnings: list[str] = []
        errs = validate_repo_env(repo, env, warnings=env_warnings)
        for warn in env_warnings:
            print(f"::warning file=config/{env}/coding-agent-config.json::{warn}", file=sys.stderr)
        if errs:
            for err in errs:
                print(f"::error file=config/{env}/coding-agent-config.json::{err}", file=sys.stderr)
            all_errors.extend(errs)
        else:
            print(f"{env}: coding-agent-config.json validated cleanly")
    return 1 if all_errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
