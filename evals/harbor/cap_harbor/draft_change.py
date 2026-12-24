"""Deterministic change-set drafter for benchmark adoption, baseline promotion, and input edits (`cap-draft-change`).

Runs via `cap_kit_evals.run` on Databricks Serverless (`run_as: cap-eval`, zero Sandbox, zero secrets).
Never writes `change.json` or `cap_ops/changes/` directly:
1. Validates every path-forming parameter against strict allowlist regexes (blocking `.`, `..`, `/`, `\\`).
2. Enforces `os.path.realpath` containment under fixed volume roots and rejects any symlinks.
3. Enforces draft-time entry-count (`CHANGE_ENTRIES = 10_000`) and byte-size (`FILE_MAX = 1 MiB`, `CHANGE_MAX = 20 MiB`) bounds.
4. Extracts ONLY `MANIFEST`, `ops/cap_kit_ops/changes.py`, and anchored `bundles/core/resources/model_services*.yml`
   from `<releases_volume>/<base_release>/cap-kit-*.zip` into a temporary directory, verifying BOTH
   `sha256(MANIFEST) == base_release` AND that every extracted file's SHA-256 matches its single entry in `MANIFEST`
   before writing or executing anything.
5. Refuses to overwrite an existing `<changes_volume>/<change_id>` or `<changes_volume>/<change_id>.partial`.
6. Delegates:
   - `adopt` to `adopt_benchmark.adopt_benchmark()`;
   - `promote_baseline` to plain-YAML `accepted.yaml` update checked by `gate.load_accepted()`,
     `gate.check_accepted_runs_spark()` / `gate.validate_accepted_runs()`, and `plain_yaml.problems()`;
   - `edit_inputs` to strict structured operations on `kit.yaml` and `kill-switch.json` only, checked by the verified
     installed release's `changes.check_kit_yaml()` and `changes.check_inputs()`;
   - `set_harness_models` to typed model-list / default-model updates on `coding-agent-config.json` only, checked
     against `update_mask`, `cap_assistant` exclusion, anchored `bundles/core` services, grants, and Codex templates;
   - `draft_skill_version` to immutable `skills/<name>/v<N>/<name>/SKILL.md` overlays (refusing release skill-version
     collisions and existing applied versions) and/or `coding-agent-config.json` `skills.names` updates;
   then invokes the verified release's `changes.py draft`.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import os
import posixpath
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import types
import unicodedata
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable

ACTIONS = (
    "adopt",
    "promote_baseline",
    "edit_inputs",
    "set_harness_models",
    "edit_coding_agent_config",
    "offer_system_ai_model",
    "edit_prices",
    "edit_eval_suite",
    "draft_skill_version",
    "draft_benchmark_task",
    "draft_environment_image",
    "rollback_part",
    "add_model_service",
    "upgrade",
)
VALID_ACTIONS = ACTIONS
TASK_MODES = ("import_task", "remove_task")
MAX_TASK_FILES = 128
MAX_TASK_FILE_BYTES = 1 << 20           # 1,048,576 bytes (1 MiB)
MAX_TASK_TOTAL_BYTES = 3 * 1024 * 1024  # 3,145,728 bytes (3 MiB)
MAX_TASK_EDITS_BYTES = 64 * 1024
MAX_BATCH_IMPORT_TASKS = 25
TASK_REL_SEG_RE = re.compile(r"^[A-Za-z0-9._@+-]{1,128}\Z")
ROLLBACK_PART_KINDS = (
    "model_service",
    "mcp_servers",
    "skills",
    "coding_agent_config",
    "client_pins",
    "kill_switch",
)
OFFER_SYSTEM_AI_MODEL_RE = re.compile(r"^system\.ai\.[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
ALLOWED_OFFER_AGENTS = frozenset({"CODING_AGENT_CLAUDE_CODE", "CODING_AGENT_CODEX"})
OFFER_SYSTEM_AI_WARNINGS: tuple[str, ...] = (
    "The kill switch can't stop it.",
    "It has no kit rate limit.",
    "Every account user with system.ai access can call it anyway.",
    "The kit hasn't tested a direct entry in a client list.",
)
ENV_RE = re.compile(r"^[a-z][a-z0-9-]*$")
PLAIN_CATALOG_RE = re.compile(r"^[A-Za-z0-9_]+$")
CHANGE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
SAFE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
WORK_TYPE_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,63}$")
RUN_ID_RE = re.compile(r"^job-[A-Za-z0-9._-]{1,64}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MCP_SERVER_FQN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$")
SKILL_SHORT_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
SKILL_FQN_SUFFIX_RE = re.compile(r"^([a-z0-9][a-z0-9._-]*)-(v[0-9]+)$")
DIRECT_SYSTEM_AI_MODEL_RE = re.compile(r"^system\.ai\.[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f\x85\u2028\u2029]")
MAX_SKILL_FILE_BYTES = 262144  # 256 KiB per skill text file
MAX_SKILL_DESCRIPTION_CHARS = 512
SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
KIT_DEFAULT_MODEL_SERVICES = frozenset({"coding_default", "coding_fast", "coding_codex"})
CODING_AGENT_UPDATE_MASK_KEYS = frozenset({
    "default_agent",
    "enabled_agents",
    "mcp_servers",
    "skills",
    "smart_defaults",
    "spend_tiers",
})


def _check_not_cap_assistant(model: str, where: str) -> None:
    if _is_cap_assistant_model(model):
        raise ValueError(
            f"invalid {where} {model!r}: cap_assistant is admin-only and forbidden in coding-agent-config.json"
        )


def _has_forbidden_config_chars(value: str) -> bool:
    return find_forbidden_config_unicode(value) is not None


def _reject_forbidden_config_unicode_recursive(obj: Any, where: str) -> None:
    if isinstance(obj, str):
        if bad := find_forbidden_config_unicode(obj):
            raise ValueError(f"invalid rollback config: {where} contains forbidden Unicode character {bad}")
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            _reject_forbidden_config_unicode_recursive(item, f"{where}[{idx}]")
    elif isinstance(obj, dict):
        for k, v in obj.items():
            if isinstance(k, str):
                if bad_k := find_forbidden_config_unicode(k):
                    raise ValueError(f"invalid rollback config: {where} key {k!r} contains forbidden Unicode character {bad_k}")
            _reject_forbidden_config_unicode_recursive(v, f"{where}.{k}")

def find_forbidden_config_unicode(value: str) -> str | None:
    """Return U+XXXX for the first forbidden control (Cc: C0/DEL/C1), Cf, Co, Tag, or pinned Unicode 15.1 Default_Ignorable character, else None."""
    _ensure_harbor_path()
    from cap_harbor.plain_yaml import _is_pinned_unicode_15_1_cf_or_default_ignorable

    for ch in value:
        cp = ord(ch)
        if (
            cp <= 0x1F
            or 0x7F <= cp <= 0x9F
            or cp in (0x2028, 0x2029)
            or 0xE0000 <= cp <= 0xE0FFF
            or _is_pinned_unicode_15_1_cf_or_default_ignorable(cp)
            or unicodedata.category(ch) in ("Cc", "Cf", "Co")
        ):
            return f"U+{cp:04X}"
    return None


def _has_forbidden_config_chars(value: str) -> bool:
    return find_forbidden_config_unicode(value) is not None


# Bounds for edit_inputs, set_harness_models, and draft_skill_version
# (Databricks Jobs API job_parameters cap is ~10 KB, so edits_json is capped at 8 KB across all actions).
MAX_EDITS_BYTES = 8192
MAX_SKILL_EDITS_BYTES = 8192
MAX_SKILL_FILE_BYTES = 262144  # 256 KiB per skill text file
MAX_SKILL_TOTAL_BYTES = 2097152  # 2 MiB total per skill overlay (text only)
MAX_SKILL_DESCRIPTION_CHARS = 512
MAX_SKILL_EXTRA_FILES = 16
SKILL_VERSION_MIN = 1
SKILL_VERSION_MAX = 999
MAX_EDITS_OPS = 50
MAX_PATH_DEPTH = 8

SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
SKILL_ID_RE = re.compile(r"^([a-z0-9][a-z0-9-]{0,62})-v([1-9][0-9]{0,2})$")
SKILL_FILE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
STAGING_USER_HASH_RE = re.compile(r"^[0-9a-f]{16}$")
STAGING_ID_RE = re.compile(r"^stg-[0-9a-f]{24}$")
SKILL_SCHEMAS = frozenset({"cap_skills_stable", "cap_skills_beta"})
SKILL_MODES = ("stage_version", "set_enabled_skills")
# Two-tier skill-text invisible-character rule (must stay in sync with bundles/admin/app/server/input-edits.ts):
# - REFUSE: Unicode Tag characters (U+E0000..U+E007F), bidi embedding/override/isolate controls
#   (U+202A..U+202E, U+2066..U+2069), Private-Use (Co) across all planes (BMP U+E000..U+F8FF,
#   Plane 15 U+F0000..U+FFFFD, Plane 16 U+100000..U+10FFFD), plus C0 (except tab/LF when allowed),
#   DEL (U+007F), C1 (U+0080..U+009F, incl. NEL U+0085), U+2028, U+2029, and BOM (U+FEFF).
# - ALLOW: Other Cf characters in skill text (ZWJ U+200D, ZWNJ U+200C, LRM U+200E, RLM U+200F,
#   ZWSP U+200B, word joiner U+2060, soft hyphen U+00AD) needed for Persian/Hindi/Malayalam words
#   and compound emoji (rendered visibly as <U+XXXX> on the UI confirm card).

EDIT_INPUTS_FILES = ("kit.yaml", "kill-switch.json")
EDIT_INPUTS_OPS = ("set", "delete", "add_unique", "remove")

# Derived from infra/terraform/workspace/kit.tf:26-41.
KIT_TOP_REQUIRED = frozenset({
    "catalog",
    "workspace_host",
    "workspace_id",
    "account_id",
    "warehouse_id",
    "kit_folder",
    "ci_client_id",
    "probe_client_id",
    "eval_client_id",
    "trial_client_id",
})
KIT_TOP_OPTIONAL = frozenset({"image_publisher_client_id", "provisioning_client_id", "command_center_group"})
KIT_BUNDLES = frozenset({"core", "telemetry", "evals", "admin"})
KIT_TF_REQUIRED = frozenset({
    "eval_job_deployers",
    "obs_readers",
    "model_service_users",
    "eval_readers",
    "trace_table",
})
KIT_TF_OPTIONAL = frozenset({
    "extra_model_services",
    "developer_owned_model_services",
    "study_reader_model_services",
    "trace_writers",
    "trace_row_filter_function",
    "trace_readers",
    "trace_view_days",
    "sensitive_tool_pattern",
    "transcript_readers",
    "grant_policies",
    "admin_app_name",
    "secret_recorders",
    "pilot_model_service_users",
    "beta_skill_users",
})
KIT_TF_STRINGS = frozenset({
    "trace_table",
    "trace_row_filter_function",
    "sensitive_tool_pattern",
    "admin_app_name",
})
KIT_TF_LISTS = frozenset({
    "eval_job_deployers",
    "obs_readers",
    "model_service_users",
    "eval_readers",
    "extra_model_services",
    "developer_owned_model_services",
    "study_reader_model_services",
    "trace_writers",
    "trace_readers",
    "transcript_readers",
    "secret_recorders",
    "beta_skill_users",
})
KIT_POLICY_REQUIRED = frozenset({"schema", "for_securable_type", "to_principals", "when_condition"})
KIT_POLICY_STRINGS = frozenset({"schema", "for_securable_type", "when_condition", "comment"})
KIT_POLICY_ATTRIBUTES = KIT_POLICY_REQUIRED | KIT_POLICY_STRINGS

AGENT_NAME_RE = re.compile(r"^CODING_AGENT_[A-Z0-9_]+$")
DEFAULT_MODEL_KEY_RE = re.compile(r"^[a-z][a-z0-9_]*$")
SERVICE_SHORT_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")
BUNDLE_VAR_NAME_RE = re.compile(r"^[a-z][a-z0-9_]*$")
POLICY_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
CODEX_BACKING_RE = re.compile(r"^[a-z0-9-]+$")
PLAIN_DECIMAL_RE = re.compile(r"^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$")
EVAL_SPEND_CAP_KEYS = frozenset({"eval_daily_usd_cap", "max_launch_usd"})
MAX_EVAL_SPEND_CAP_USD = 1000.0
MODEL_SERVICES_MEMBER_RE = re.compile(r"^bundles/core/resources/model_services[^/]*\.yml$")
CODEX_MODEL_TEMPLATE_PREFIX = "infra/terraform/workspace/modules/client-files/templates/codex-models/"
CODEX_MODEL_TEMPLATE_SUFFIX = ".json.tftpl"
CODEX_REQUIREMENTS_MEMBER = "policies/codex/standard/requirements.toml"
AGENT_NATIVE_OWNERSHIP_MEMBER = "ops/cap_kit_ops/data/agent_native_ownership.json"
HARNESS_SETTING_KEYS = frozenset({"http_headers", "smart_routing", "tracing", "agent_native_config"})
LEGACY_AGENT_NATIVE_KEY = "agent_native_settings"
_EVALS_OWNERSHIP_PATH = Path(__file__).resolve().parent / "data" / "agent_native_ownership.json"
_LEGACY_AGENT_NATIVE_MSG_CACHE: str | None = None


def _legacy_agent_native_message() -> str:
    """Return reason_templates.legacy from the evals wheel's byte-pinned agent_native_ownership.json."""
    global _LEGACY_AGENT_NATIVE_MSG_CACHE
    if _LEGACY_AGENT_NATIVE_MSG_CACHE is None:
        spec = json.loads(_EVALS_OWNERSHIP_PATH.read_text(encoding="utf-8"))
        _LEGACY_AGENT_NATIVE_MSG_CACHE = str(spec["reason_templates"]["legacy"])
    return _LEGACY_AGENT_NATIVE_MSG_CACHE
SKILL_MD_PATH_RE = re.compile(r"^skills/([a-z0-9][a-z0-9-]*)/v([1-9][0-9]*)/([a-z0-9][a-z0-9-]*)/SKILL\.md$")
MAX_MCP_SERVER_FQN_LEN = 255
KIT_DEFAULT_MODEL_SERVICES = frozenset({"coding_default", "coding_fast", "coding_codex"})
ADMIN_ONLY_MODEL_SERVICES = frozenset({"cap_assistant"})
CODING_AGENT_UPDATE_MASK_KEYS = frozenset({
    "default_agent",
    "enabled_agents",
    "mcp_servers",
    "skills",
    "smart_defaults",
})

# Safe unquoted YAML mapping keys (matching kit.tf:88 and excluding YAML_BOOLISH / YAML_NOT_TEXT_KEY / NUMBERISH).
PLAIN_YAML_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]*$")
YAML_UNSAFE_KEY_RE = re.compile(r"(?i)^(y|n|yes|no|on|off|true|false|null|~)$")

# edit_prices constants (matching gate.py:load_prices).
PRICE_MODEL_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$")
PRICE_SET_ALLOWED_KEYS = frozenset({
    "op",
    "model",
    "input_per_1m_usd",
    "output_per_1m_usd",
    "cache_read_per_1m_usd",
    "kind",
    "source",
})
PRICE_REMOVE_ALLOWED_KEYS = frozenset({"op", "model"})
PRICE_KINDS = frozenset({"list", "fitted"})
MAX_PRICE_SOURCE_LEN = 512

# edit_eval_suite constants (matching ops/cap_kit_ops/changes.py and gate.py:load_profile).
SUITE_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
EDIT_EVAL_SUITE_ALLOWED_KEYS = frozenset({"suite_name", "suite", "profile"})
EVAL_SUITE_KEYS = frozenset({"tasks", "datasets", "environment"})
EVAL_TASK_KEYS = frozenset({"path", "name"})
EVAL_HUB_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$")
EVAL_REGISTRY_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
EVAL_DATASET_KEYS = frozenset({"name", "version", "task_names"})
EVAL_ENVIRONMENT_KEYS = frozenset({"force_build"})
EVAL_PROFILE_KEYS = frozenset({
    "work_types",
    "anchors",
    "canaries",
    "max_context_increase",
    "max_initial_context_increase",
    "margin",
    "margin_rationale",
    "target_gain",
    "power",
    "pre_registration_digest",
    "suite_role",
    "sample_manifest",
    "plan_record",
    "kind",
    "mcp_read_only_tools",
})
EVAL_SUITE_ROLES = frozenset({"value", "guard", "diagnostic", "targeted"})
EVAL_WORK_TYPE_KEYS = frozenset({"weight", "tasks"})
EVAL_PROFILE_KINDS = frozenset({"capability", "regression"})
MIN_PROFILE_MARGIN = 0.001
EVAL_TASK_ROOTS = ("evals/harbor/tasks/", "evals/kit-tests/tasks/")
EVAL_CODE_DIR = "evals/harbor"
MAX_SUITE_TASKS = 200
MAX_SUITE_DATASETS = 50

# Matches ops/cap_kit_ops/deploy.py:CHANGE_ENTRIES and ops/cap_kit_ops/changes.py:FILE_MAX, CHANGE_MAX
CHANGE_ENTRIES = 10_000
FILE_MAX = 1 << 20      # 1,048,576 bytes (1 MiB)
CHANGE_MAX = 20 << 20   # 20,971,520 bytes (20 MiB)


def _ensure_harbor_path() -> None:
    harbor_dir = str(Path(__file__).resolve().parent.parent)
    if harbor_dir not in sys.path:
        sys.path.insert(0, harbor_dir)


def _reject_path_meta(value: str, label: str) -> None:
    if value in (".", "..") or ".." in value or "/" in value or "\\" in value:
        raise ValueError(f"invalid {label} {value!r}: path metacharacters ('.', '..', '/', '\\') are forbidden")


def _check_regex(pattern: re.Pattern[str], value: str, label: str, *, allow_empty: bool = False) -> str:
    if not isinstance(value, str):
        raise ValueError(f"invalid {label}: expected string, got {type(value).__name__}")
    if allow_empty and value == "":
        return ""
    _reject_path_meta(value, label)
    if not pattern.fullmatch(value):
        raise ValueError(f"invalid {label} {value!r}: expected {pattern.pattern}")
    return value


def _check_date(value: str) -> str:
    _check_regex(DATE_RE, value, "accepted_on")
    try:
        datetime.strptime(value, "%Y-%m-%d")
    except ValueError as exc:
        raise ValueError(f"invalid accepted_on date {value!r}: {exc}") from None
    return value


def _check_margin(value: str) -> float:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"invalid margin {value!r}: expected float in (0.0, 1.0)")
    try:
        val = float(value)
    except ValueError as exc:
        raise ValueError(f"invalid margin {value!r}: {exc}") from None
    if not math.isfinite(val) or not (0.0 < val < 1.0):
        raise ValueError(f"invalid margin {value!r}: must be a finite float strictly between 0.0 and 1.0")
    return round(val, 4)


def _format_change_note(note: str, by: str) -> str:
    """Fold validated `by` into the change note passed to `changes.py draft`."""
    if by and note:
        return f"by {by}: {note}"
    if by:
        return f"by {by}"
    return note


MAX_AUDIT_TEXT = 500


def _sanitize_audit_text(value: str, label: str, *, max_len: int = MAX_AUDIT_TEXT, required: bool = False) -> str:
    if not isinstance(value, str):
        raise ValueError(f"invalid {label}: expected string")
    cleaned = value.replace("\r", " ").replace("\n", " ").replace("\t", " ")
    cleaned = "".join(ch for ch in cleaned if find_forbidden_config_unicode(ch) is None).strip()
    if len(cleaned) > max_len:
        raise ValueError(f"{label} must be at most {max_len} characters")
    if required and not cleaned:
        raise ValueError(f"{label} is required and cannot be empty")
    return cleaned


def _json_loads_strict(raw: str, label: str) -> Any:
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
        return json.loads(raw, object_pairs_hook=_no_dups, parse_constant=_reject_const)
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid JSON in {label}: {exc}") from None


def _type_tag(value: Any) -> str:
    """Return a strict JSON type tag that distinguishes Python bool from int."""
    if value is None:
        return "null"
    if type(value) is bool:
        return "bool"
    if type(value) is int:
        return "int"
    if type(value) is float:
        return "float"
    if type(value) is str:
        return "str"
    if type(value) is list:
        return "list"
    if type(value) is dict:
        return "dict"
    return type(value).__name__


def _is_scalar(value: Any) -> bool:
    """Return True for JSON scalars (str, int, finite float, bool); False for None, list, dict."""
    tag = _type_tag(value)
    if tag == "float":
        return math.isfinite(value)
    return tag in ("str", "int", "bool")


def _strict_equal(a: Any, b: Any) -> bool:
    """Recursive equality with strict type distinction (e.g. True != 1, False != 0, 1 != 1.0)."""
    if _type_tag(a) != _type_tag(b):
        return False
    if isinstance(a, list):
        return len(a) == len(b) and all(_strict_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict):
        return set(a) == set(b) and all(_strict_equal(a[k], b[k]) for k in a)
    return bool(a == b)


def _check_finite_values(obj: Any, where: str) -> None:
    if type(obj) is float and not math.isfinite(obj):
        raise ValueError(f"non-finite float at {where}")
    elif isinstance(obj, list):
        for i, item in enumerate(obj):
            _check_finite_values(item, f"{where}[{i}]")
    elif isinstance(obj, dict):
        for k, v in obj.items():
            if not isinstance(k, str):
                raise ValueError(f"non-string key {k!r} at {where}")
            _check_finite_values(v, f"{where}.{k}")


def dump_plain_yaml(doc: Any) -> str:
    """Deterministically serialize `doc` as plain YAML: every str value double-quoted, ints/floats/bools plain, no aliases."""
    import yaml


    _check_finite_values(doc, "kit.yaml")

    class _PlainYamlDumper(yaml.SafeDumper):
        def ignore_aliases(self, data: Any) -> bool:
            return True

        def represent_mapping(self, tag: str, mapping: Any, flow_style: bool | None = None) -> Any:
            node = super().represent_mapping(tag, mapping, flow_style=flow_style)
            for key_node, _ in node.value:
                if (
                    isinstance(key_node, yaml.ScalarNode)
                    and key_node.tag == "tag:yaml.org,2002:str"
                    and PLAIN_YAML_KEY_RE.fullmatch(key_node.value)
                    and not YAML_UNSAFE_KEY_RE.fullmatch(key_node.value)
                ):
                    key_node.style = None
            return node

    def _represent_str(dumper: yaml.SafeDumper, data: str) -> Any:
        return dumper.represent_scalar("tag:yaml.org,2002:str", data, style='"')

    _PlainYamlDumper.add_representer(str, _represent_str)
    rendered = yaml.dump(
        doc,
        Dumper=_PlainYamlDumper,
        default_flow_style=False,
        sort_keys=False,
        width=10_000,
        allow_unicode=True,
    )
    if not rendered.endswith("\n"):
        rendered += "\n"
    return rendered


def _detect_json_format(raw_text: str) -> tuple[int | str, bool]:
    """Detect indentation (tab or space count, default 2) and trailing newline from an installed JSON file."""
    trailing_newline = raw_text.endswith("\n")
    indent: int | str = 2
    lines = raw_text.splitlines()
    for line in lines[1:]:
        if not line.strip():
            continue
        if line.startswith("\t"):
            indent = "\t"
            break
        leading = len(line) - len(line.lstrip(" "))
        if leading > 0:
            indent = leading
            break
    return indent, trailing_newline


def _dump_json_preserving_format(doc: Any, raw_text: str) -> str:
    indent, trailing_newline = _detect_json_format(raw_text)
    ensure_ascii = "\\u" in raw_text
    rendered = json.dumps(doc, indent=indent, sort_keys=False, ensure_ascii=ensure_ascii)
    if trailing_newline:
        rendered += "\n"
    return rendered


def _check_contained(root: Path, target: Path, label: str) -> Path:
    """Verify `realpath(target)` is strictly inside `realpath(root)` and no existing component is a symlink."""
    if root.is_symlink():
        raise ValueError(f"{label} root must not be a symlink: {root}")
    real_root = os.path.realpath(root)
    real_target = os.path.realpath(target)
    if not real_target.startswith(real_root + os.sep):
        raise ValueError(f"{label} escapes fixed root {real_root}: {real_target}")
    # Check each existing relative component from root -> target for symlinks.
    try:
        rel = target.relative_to(root)
    except ValueError:
        raise ValueError(f"{label} {target} is not lexically under {root}") from None
    cur = root
    for part in rel.parts:
        cur = cur / part
        if cur.is_symlink():
            raise ValueError(f"symlink not allowed in {label} path: {cur}")
    return Path(real_target)


def _check_value_input_path(raw: str, sessions_volume: Path, label: str) -> Path | None:
    """A value export or value plan named by the Job: None when empty, else an existing regular JSON or YAML file under sessions_volume."""
    text = raw.strip()
    if not text:
        return None
    path = Path(text)
    if not path.is_absolute():
        raise ValueError(f"{label} must be an absolute volume path, got {text!r}")
    if path.suffix.lower() not in (".json", ".yaml", ".yml"):
        raise ValueError(f"{label} must be a .json or .yaml file, got {text!r}")
    _check_contained(sessions_volume, path, label)
    if not path.is_file():
        raise ValueError(f"{label} is missing: {text}")
    return path


class _DirectoryEnumerationError(ValueError):
    """An incomplete listing cannot establish whether an upload violates the staging rules."""


def _raise_walk_error(err: OSError) -> None:
    raise _DirectoryEnumerationError(f"unreadable directory during tree check ({type(err).__name__})") from None


def _walk_file_stat(path: Path) -> os.stat_result:
    # os.walk can list a directory as a file when DirEntry.is_dir() raises OSError.
    try:
        info = path.lstat()
    except OSError:
        raise _DirectoryEnumerationError("file metadata unavailable during tree check") from None
    if stat.S_ISDIR(info.st_mode) or not stat.S_IFMT(info.st_mode):
        raise _DirectoryEnumerationError("inconsistent file type during tree check")
    return info


def _check_tree_no_symlinks_and_bounds(tree: Path, label: str) -> tuple[int, int]:
    """Walk `tree` with followlinks=False, reject symlinks/non-regular files, and enforce CHANGE_ENTRIES/FILE_MAX/CHANGE_MAX."""
    if tree.is_symlink() or not tree.is_dir():
        raise ValueError(f"{label} must be a non-symlink directory: {tree}")
    entries = 0
    total_bytes = 0
    for top, dirs, files in os.walk(tree, followlinks=False, onerror=_raise_walk_error):
        top_path = Path(top)
        for name in sorted(dirs):
            entries += 1
            if entries > CHANGE_ENTRIES:
                raise ValueError(f"{label} exceeds {CHANGE_ENTRIES} entries")
            d = top_path / name
            if d.is_symlink():
                raise ValueError(f"symlink not allowed in {label}: {d}")
        for name in sorted(files):
            entries += 1
            if entries > CHANGE_ENTRIES:
                raise ValueError(f"{label} exceeds {CHANGE_ENTRIES} entries")
            f = top_path / name
            info = _walk_file_stat(f)
            if not stat.S_ISREG(info.st_mode):
                raise ValueError(f"symlink or non-regular file not allowed in {label}: {f}")
            size = info.st_size
            if size > FILE_MAX:
                raise ValueError(f"{label} file {f.name} ({size} bytes) exceeds FILE_MAX ({FILE_MAX} bytes)")
            total_bytes += size
            if total_bytes > CHANGE_MAX:
                raise ValueError(f"{label} total size ({total_bytes} bytes) exceeds CHANGE_MAX ({CHANGE_MAX} bytes)")
    return entries, total_bytes


def _copy_no_symlinks(src: Path, dst: Path, *, skip_root_names: set[str] | None = None) -> None:
    _check_tree_no_symlinks_and_bounds(src, str(src))
    dst.mkdir(parents=True, exist_ok=True)
    for top, dirs, files in os.walk(src, followlinks=False, onerror=_raise_walk_error):
        top_path = Path(top)
        rel_dir = top_path.relative_to(src)
        for name in sorted(dirs):
            (dst / rel_dir / name).mkdir(parents=True, exist_ok=True)
        for name in sorted(files):
            if rel_dir == Path(".") and skip_root_names and name in skip_root_names:
                continue
            shutil.copyfile(top_path / name, dst / rel_dir / name)


def _anchored(zf: zipfile.ZipFile, manifest: bytes, member: str) -> bytes:
    """Return `member` bytes from `zf` ONLY if `manifest` has exactly one line for `member` whose SHA-256 matches."""
    digests = [
        fields[1]
        for fields in (line.split(" ", 2) for line in manifest.decode("utf-8", errors="replace").split("\n"))
        if len(fields) == 3 and fields[2] == member
    ]
    try:
        data = zf.read(member)
    except KeyError:
        data = None
    if len(digests) != 1 or data is None or hashlib.sha256(data).hexdigest() != digests[0]:
        raise ValueError(
            f"release {member!r} SHA-256 does not match MANIFEST: the archive was changed after the release was made"
        )
    return data


def _extract_verified_release(
    releases_volume: Path,
    base_release: str,
    dest: Path,
    *,
    require_coding_agent_config: bool = False,
) -> Path:
    """Verify `sha256(MANIFEST) == base_release`, `ops/cap_kit_ops/changes.py`, and anchored model_services*.yml before extracting."""
    release_dir = _check_contained(releases_volume, releases_volume / base_release, "release_dir")
    if not release_dir.is_dir():
        raise ValueError(f"release directory not found: {release_dir}")
    zips = sorted(p for p in release_dir.glob("cap-kit-*.zip") if not p.is_symlink() and p.is_file())
    if len(zips) != 1:
        raise ValueError(f"expected exactly 1 cap-kit-*.zip in {release_dir}, found {len(zips)}")
    zip_path = _check_contained(release_dir, zips[0], "release_zip")

    required_members: tuple[str, ...] = ("MANIFEST", "ops/cap_kit_ops/changes.py")
    if require_coding_agent_config:
        required_members = required_members + ("ops/cap_kit_ops/coding_agent_config.py",)
    anchored_files: dict[str, bytes] = {}
    with zipfile.ZipFile(zip_path, "r") as zf:
        infos = {info.filename: info for info in zf.infolist()}
        for member in required_members:
            info = infos.get(member)
            if info is None:
                raise ValueError(f"release zip {zip_path.name} missing required entry {member!r}")
            # Reject symlinks stored in zip (unix mode 0120000).
            if ((info.external_attr >> 16) & 0o170000) == 0o120000:
                raise ValueError(f"release zip {zip_path.name} entry {member!r} is a symlink")
        manifest_bytes = zf.read("MANIFEST")
        actual_sha = hashlib.sha256(manifest_bytes).hexdigest()
        if actual_sha != base_release:
            raise ValueError(
                f"release MANIFEST SHA-256 mismatch: expected {base_release}, got {actual_sha}"
            )
        anchored_files["ops/cap_kit_ops/changes.py"] = _anchored(zf, manifest_bytes, "ops/cap_kit_ops/changes.py")
        if require_coding_agent_config:
            anchored_files["ops/cap_kit_ops/coding_agent_config.py"] = _anchored(
                zf, manifest_bytes, "ops/cap_kit_ops/coding_agent_config.py"
            )
        overlay_member = "ops/cap_kit_ops/model_services_overlay.py"
        if overlay_member in infos:
            info = infos[overlay_member]
            if ((info.external_attr >> 16) & 0o170000) == 0o120000:
                raise ValueError(f"release zip {zip_path.name} entry {overlay_member!r} is a symlink")
            anchored_files[overlay_member] = _anchored(zf, manifest_bytes, overlay_member)

        # Also verify and stage every anchored bundles/core/resources/model_services*.yml
        # and (if listed in MANIFEST) policies/codex/standard/requirements.toml and
        # ops/cap_kit_ops/data/agent_native_ownership.json
        # (plus ops/cap_kit_ops/coding_agent_config.py when optional).
        optional_anchored: list[str] = []
        for line in manifest_bytes.decode("utf-8", errors="replace").splitlines():
            fields = line.split(" ", 2)
            if len(fields) != 3:
                continue
            member_name = fields[2]
            if (
                MODEL_SERVICES_MEMBER_RE.fullmatch(member_name)
                or member_name == CODEX_REQUIREMENTS_MEMBER
                or member_name == AGENT_NATIVE_OWNERSHIP_MEMBER
                or (not require_coding_agent_config and member_name == "ops/cap_kit_ops/coding_agent_config.py")
            ):
                if member_name not in optional_anchored:
                    optional_anchored.append(member_name)
        for member in sorted(optional_anchored):
            info = infos.get(member)
            if info is None:
                raise ValueError(f"release zip {zip_path.name} missing MANIFEST entry {member!r}")
            if ((info.external_attr >> 16) & 0o170000) == 0o120000:
                raise ValueError(f"release zip {zip_path.name} entry {member!r} is a symlink")
            anchored_files[member] = _anchored(zf, manifest_bytes, member)

    dest.mkdir(parents=True, exist_ok=True)
    (dest / "MANIFEST").write_bytes(manifest_bytes)
    for member, content in anchored_files.items():
        member_dst = _check_contained(dest, dest / member, f"release:{member}")
        member_dst.parent.mkdir(parents=True, exist_ok=True)
        member_dst.write_bytes(content)
    return dest


def _load_verified_changes_module(release_dir: Path) -> types.ModuleType:
    """Import the verified installed release's own `ops/cap_kit_ops/changes.py` in isolation."""
    changes_py = _check_contained(release_dir, release_dir / "ops" / "cap_kit_ops" / "changes.py", "changes_py")
    source = changes_py.read_bytes()
    name = "cap_release_changes"
    module = types.ModuleType(name)
    module.__file__ = str(changes_py)
    sys.modules[name] = module  # dataclasses in changes.py look up their own module during class creation
    try:
        exec(compile(source, str(changes_py), "exec"), module.__dict__)
    finally:
        sys.modules.pop(name, None)
    return module


def _load_verified_coding_agent_config_module(release_dir: Path) -> types.ModuleType:
    """Import the verified installed release's own `ops/cap_kit_ops/coding_agent_config.py` in isolation."""
    cac_py = _check_contained(
        release_dir,
        release_dir / "ops" / "cap_kit_ops" / "coding_agent_config.py",
        "coding_agent_config_py",
    )
    source = cac_py.read_bytes()
    name = "cap_release_coding_agent_config"
    module = types.ModuleType(name)
    module.__file__ = str(cac_py)
    sys.modules[name] = module
    try:
        exec(compile(source, str(cac_py), "exec"), module.__dict__)
    finally:
        sys.modules.pop(name, None)
    return module


def _load_verified_overlay_module(release_dir: Path) -> types.ModuleType:
    """Import the verified installed release's own `ops/cap_kit_ops/model_services_overlay.py` in isolation."""
    overlay_py = _check_contained(
        release_dir, release_dir / "ops" / "cap_kit_ops" / "model_services_overlay.py", "model_services_overlay_py"
    )
    source = overlay_py.read_bytes()
    name = "cap_release_model_services_overlay"
    module = types.ModuleType(name)
    module.__file__ = str(overlay_py)
    sys.modules[name] = module
    try:
        exec(compile(source, str(overlay_py), "exec"), module.__dict__)
    finally:
        sys.modules.pop(name, None)
    return module


def _read_codex_requirements_text(release_dir: Path) -> str | None:
    req_path = release_dir / CODEX_REQUIREMENTS_MEMBER
    if not req_path.is_file():
        return None
    _check_contained(release_dir, req_path, "codex_requirements_toml")
    return req_path.read_text(encoding="utf-8")


def _collect_available_skills(release_paths: Iterable[str], edited_dir: Path) -> set[str]:
    """Return relative `skills/<name>/v<N>/<name>/SKILL.md` paths from release MANIFEST and applied inputs."""
    found: set[str] = set()
    for rel in release_paths:
        norm = str(rel).lstrip("./")
        if SKILL_MD_PATH_RE.fullmatch(norm):
            found.add(norm)
    skills_dir = edited_dir / "skills"
    if skills_dir.is_dir() and not skills_dir.is_symlink():
        for skill_md in skills_dir.glob("*/v*/*/SKILL.md"):
            if skill_md.is_symlink() or not skill_md.is_file():
                continue
            rel = skill_md.relative_to(edited_dir).as_posix()
            if SKILL_MD_PATH_RE.fullmatch(rel):
                found.add(rel)
    return found


def _load_anchored_model_services(
    release_dir: Path,
    env: str,
    *,
    installed_dir: Path | None = None,
) -> dict[str, str]:
    """Return `{service_short_name: backing_model_name}` from verified `bundles/core/resources/model_services*.yml`
    plus any validated installed overlay `bundles/core/resources/model_services_<env>.yml`."""
    import yaml

    from cap_harbor import plain_yaml

    res_dir = release_dir / "bundles" / "core" / "resources"
    files = sorted(
        p for p in (res_dir.glob("model_services*.yml") if res_dir.is_dir() else [])
        if p.is_file() and not p.is_symlink()
    )
    if not files:
        raise ValueError("verified release MANIFEST lists no bundles/core/resources/model_services*.yml")

    service_defs: dict[str, dict[str, Any]] = {}
    for path in files:
        doc = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        if not isinstance(doc, dict):
            continue
        base_svcs = (doc.get("resources") or {}).get("model_services") or {}
        if isinstance(base_svcs, dict):
            for key, val in base_svcs.items():
                if isinstance(val, dict):
                    service_defs[str(key)] = val
        target_svcs = (((doc.get("targets") or {}).get(env) or {}).get("resources") or {}).get("model_services") or {}
        if isinstance(target_svcs, dict):
            for key, val in target_svcs.items():
                if isinstance(val, dict):
                    service_defs[str(key)] = val

    if installed_dir is not None and env and env != "dev":
        overlay_rel = f"bundles/core/resources/model_services_{env}.yml"
        overlay_path = installed_dir / overlay_rel
        if overlay_path.is_file():
            if overlay_path.is_symlink():
                raise ValueError(f"{overlay_rel} must not be a symlink")
            raw_overlay = overlay_path.read_text(encoding="utf-8")
            rel_changes = _load_verified_changes_module(release_dir)
            if plain_probs := rel_changes.check_plain_yaml(raw_overlay):
                raise ValueError(f"{overlay_rel}: " + "; ".join(plain_probs))
            if py_probs := plain_yaml.problems(raw_overlay):
                raise ValueError(f"{overlay_rel}: " + "; ".join(py_probs))
            overlay_doc = yaml.safe_load(raw_overlay)
            rel_overlay = _load_verified_overlay_module(release_dir)
            if overlay_probs := rel_overlay.check_overlay(overlay_doc, env):
                raise ValueError(f"{overlay_rel}: " + "; ".join(overlay_probs))
            kit_svcs = (((overlay_doc.get("targets") or {}).get("kit") or {}).get("resources") or {}).get("model_services") or {}
            if isinstance(kit_svcs, dict):
                for key, val in kit_svcs.items():
                    if isinstance(val, dict):
                        service_defs[str(key)] = val

    services: dict[str, str] = {}
    for key, s in service_defs.items():
        short_name = str(s.get("model_service_id") or key)
        dests = ((s.get("config") or {}).get("routing") or {}).get("destinations") or []
        raw_model = ""
        if isinstance(dests, list) and dests and isinstance(dests[0], dict):
            ppt = dests[0].get("pay_per_token_config") or {}
            if isinstance(ppt, dict) and isinstance(ppt.get("model"), str):
                raw_model = ppt["model"]
        backing = ""
        if raw_model.startswith("models/system.ai."):
            candidate = raw_model.removeprefix("models/system.ai.")
            if CODEX_BACKING_RE.fullmatch(candidate):
                backing = candidate
        services[short_name] = backing
    return services


def _resolve_installed_dir(
    *,
    releases_volume: Path,
    inputs_volume: Path,
    env: str,
    installed_digest: str,
    tmp_root: Path,
) -> Path:
    """Resolve and validate the installed inputs directory (staging v0 config/<env> under `config/<env>/` if digest is empty)."""
    if installed_digest:
        installed = _check_contained(inputs_volume, inputs_volume / env / installed_digest, "installed_dir")
        _check_tree_no_symlinks_and_bounds(installed, "installed_dir")
        return installed

    v0_src = _check_contained(releases_volume, releases_volume / "config" / env, "v0_config_dir")
    _check_tree_no_symlinks_and_bounds(v0_src, "v0_config_dir")
    staged = tmp_root / "v0_installed"
    _copy_no_symlinks(v0_src, staged / "config" / env)
    return staged


_ACTIVE_EXTERNAL_NAME_API_GET: Callable[[str, dict[str, Any] | None], Any] | None = None


def _default_workspace_api_get() -> Callable[[str, dict[str, Any] | None], Any] | None:
    """Build a bounded Databricks workspace REST GET callable for live `cap-draft-change` runs,
    returning None when no workspace runtime auth is configured (e.g. offline unit tests)."""
    try:
        from databricks.sdk import WorkspaceClient

        client = WorkspaceClient().api_client
    except Exception:
        return None

    def _get(path: str, query: dict[str, Any] | None = None) -> Any:
        return client.do("GET", path, query=query)

    return _get


def audit_draft_external_names(
    *,
    release: Path,
    installed: Path,
    edited: Path,
    env: str,
    api_get: Callable[[str, dict[str, Any] | None], Any],
) -> dict[str, list[str]]:
    """Run H13's bounded external-name audit against `installed` -> `edited` using Databricks workspace APIs only."""
    import yaml

    rel_changes = _load_verified_changes_module(release)
    if not hasattr(rel_changes, "audit_external_names"):
        # The eval wheel does not ship `ops/`; when drafting against an older verified release whose
        # changes.py predates H13, skip gracefully with an explicit advisory warning instead of crashing.
        return {
            "errors": [],
            "warnings": [
                "external-name audit skipped (advisory): target release changes.py does not include "
                "audit_external_names"
            ],
            "checked": [],
        }
    listing = (installed / "INPUTS").read_bytes() if (installed / "INPUTS").is_file() else None
    old_tree = rel_changes.read_tree(installed, env, listing)
    new_tree = rel_changes.read_tree(edited, env, listing)
    return rel_changes.audit_external_names(old_tree, new_tree, env, api_get=api_get, load_yaml=yaml.safe_load)


def _invoke_changes_draft(
    *,
    release: Path,
    installed: Path,
    edited: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str | None,
    note: str,
    tree_release: str | None = None,
    run_external_name_audit: bool = True,
) -> dict[str, Any]:
    audit_warnings: list[str] = []
    if run_external_name_audit and _ACTIVE_EXTERNAL_NAME_API_GET is not None:
        audit = audit_draft_external_names(
            release=release,
            installed=installed,
            edited=edited,
            env=env,
            api_get=_ACTIVE_EXTERNAL_NAME_API_GET,
        )
        if audit.get("errors"):
            raise ValueError("external-name audit failed: " + "; ".join(audit["errors"]))
        audit_warnings = list(audit.get("warnings") or [])

    changes_py = release / "ops" / "cap_kit_ops" / "changes.py"
    cmd = [
        sys.executable, "-I", str(changes_py), "draft",
        "--env", env, "--id", change_id,
        "--installed", str(installed), "--edited", str(edited),
        "--base-release", base_release, "--release", str(release),
        "--out", str(out),
    ]
    if tree_release:
        cmd += ["--tree-release", tree_release]
    if installed_digest:
        cmd += ["--installed-digest", installed_digest]
    if note:
        cmd.append(f"--note={note}")
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"changes.py draft failed (rc={proc.returncode}): {(proc.stderr or proc.stdout).strip()}")
    summary = json.loads(proc.stdout)
    if audit_warnings:
        summary.setdefault("warnings", []).extend(audit_warnings)
    return summary


def _other_upgrade_changes(
    changes_volume: Path,
    change_id: str,
    base_release: str,
    target_release: str,
) -> list[str]:
    """Return any other change sets under `changes_volume` that already move `base_release` -> `target_release`."""
    found: list[str] = []
    if not changes_volume.is_dir():
        return found
    for folder in sorted(changes_volume.iterdir()):
        if folder.name == change_id or folder.is_symlink() or not folder.is_dir():
            continue
        if not CHANGE_ID_RE.fullmatch(folder.name):
            continue
        change_json = folder / "change.json"
        if change_json.is_symlink() or not change_json.is_file():
            continue
        try:
            body = json.loads(change_json.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if (
            isinstance(body, dict)
            and (body.get("base") or {}).get("release") == base_release
            and (body.get("tree") or {}).get("release") == target_release
        ):
            found.append(folder.name)
    return found


def _run_upgrade(
    *,
    installed: Path,
    release: Path,
    out: Path,
    partial_dir: Path,
    env: str,
    change_id: str,
    base_release: str,
    target_release: str,
    installed_digest: str,
    note: str,
    tmp_root: Path,
) -> dict[str, Any]:
    """Draft a release-only upgrade change set (`up-<from12>-<to12>/change.json`, zero input changes).
    Matches `ops/bootstrap.py:upgrade_draft`: idempotent when `out` already holds identical `change.json` and nothing else;
    refuses otherwise."""
    effective_note = note or f"upgrade {base_release[:12]} to {target_release[:12]}, drafted by cap-draft-change"
    staged_out = tmp_root / "upgrade_draft"
    summary = _invoke_changes_draft(
        release=release,
        installed=installed,
        edited=installed,
        out=staged_out,
        env=env,
        change_id=change_id,
        base_release=base_release,
        tree_release=target_release,
        installed_digest=installed_digest or None,
        note=effective_note,
        run_external_name_audit=False,
    )
    body = (staged_out / "change.json").read_bytes()
    if out.is_symlink():
        raise ValueError(f"change destination must not be a symlink: {out}")
    if out.exists():
        if not out.is_dir():
            raise ValueError(f"change destination already exists and is not a directory: {out}")
        entries = sorted(p.name for p in out.iterdir())
        target = out / "change.json"
        if entries != ["change.json"] or target.is_symlink() or not target.is_file() or target.read_bytes() != body:
            raise ValueError(
                f"change destination already exists and does not match this upgrade draft: {out}"
            )
        return {**summary, "status": "already"}
    partial_dir.mkdir(parents=True, exist_ok=False)
    try:
        partial_target = partial_dir / "change.json"
        partial_target.write_bytes(body)
        if partial_target.read_bytes() != body:
            raise RuntimeError(f"{partial_target} did not read back equal to what was written")
        partial_dir.rename(out)
    except Exception:
        shutil.rmtree(partial_dir, ignore_errors=True)
        raise
    return {**summary, "status": "drafted"}


def _verify_baseline_eligibility(
    run_ids: set[str],
    *,
    trials_table: str = "",
    integrity_table: str = "",
    gate_results_table: str = "",
    review_dataset: str = "",
    quarantine_table: str = "",
    code_dir: str = "",
    baseline_validator: Callable[[set[str]], None] | None = None,
) -> None:
    """Enforce gate.py's exact baseline eligibility rule (canary passes, hacked trials, incomplete verdicts, missing trials)."""
    if baseline_validator is not None:
        baseline_validator(run_ids)
        return
    for flag, value in (
        ("--trials-table", trials_table),
        ("--integrity-table", integrity_table),
        ("--gate-results-table", gate_results_table),
        ("--review-dataset", review_dataset),
    ):
        if not value:
            raise ValueError(f"promote_baseline requires {flag} to verify baseline eligibility via gate.py")
    _ensure_harbor_path()
    import gate
    from pyspark.sql import SparkSession
    from pyspark.sql import functions as F

    spark = SparkSession.builder.getOrCreate()
    resolved_code_dir = code_dir or str(Path(__file__).resolve().parent.parent)
    gate.check_accepted_runs_spark(
        spark,
        F,
        run_ids,
        trials_table=trials_table,
        integrity_table=integrity_table,
        review_dataset=review_dataset,
        code_dir=resolved_code_dir,
        gate_results_table=gate_results_table,
        quarantine_table=quarantine_table or None,
    )


def _run_promote_baseline(
    *,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str | None,
    note: str,
    run_id: str,
    accepted_on: str,
    reason: str,
    by: str,
    trials_table: str = "",
    integrity_table: str = "",
    gate_results_table: str = "",
    review_dataset: str = "",
    quarantine_table: str = "",
    code_dir: str = "",
    baseline_validator: Callable[[set[str]], None] | None = None,
) -> dict[str, Any]:
    _ensure_harbor_path()
    import gate
    import yaml

    from cap_harbor import plain_yaml

    with tempfile.TemporaryDirectory(prefix="cap-promote-") as tmp:
        edited = Path(tmp) / "edited"
        _copy_no_symlinks(installed, edited, skip_root_names={"INPUTS"})

        accepted_path = edited / "evals" / "harbor" / "envs" / env / "accepted.yaml"
        accepted_path.parent.mkdir(parents=True, exist_ok=True)
        existing = gate.load_accepted(accepted_path if accepted_path.is_file() else None)
        if any(entry.get("run_id") == run_id for entry in existing):
            raise ValueError(f"run_id {run_id!r} is already present in accepted.yaml")

        # Enforce gate.py's exact baseline eligibility rule BEFORE drafting anything into cap_ops/changes.
        _verify_baseline_eligibility(
            {run_id},
            trials_table=trials_table,
            integrity_table=integrity_table,
            gate_results_table=gate_results_table,
            review_dataset=review_dataset,
            quarantine_table=quarantine_table,
            code_dir=code_dir,
            baseline_validator=baseline_validator,
        )

        new_entry: dict[str, str] = {
            "run_id": str(run_id),
            "accepted_on": str(accepted_on),
            "reason": str(reason),
        }
        if by:
            new_entry["by"] = str(by)

        updated = [*existing, new_entry]
        # Render with double-quoted strings so accepted_on (YYYY-MM-DD) and free-text fields stay plain YAML.
        lines: list[str] = []
        for entry in updated:
            lines.append(f"- run_id: {json.dumps(str(entry['run_id']))}")
            lines.append(f"  accepted_on: {json.dumps(str(entry['accepted_on']))}")
            if entry.get("by"):
                lines.append(f"  by: {json.dumps(str(entry['by']))}")
            lines.append(f"  reason: {json.dumps(str(entry['reason']))}")
        rendered = "\n".join(lines) + "\n"

        if problems := plain_yaml.problems(rendered):
            raise ValueError(f"rendered accepted.yaml is not plain YAML: {'; '.join(problems)}")
        # Also confirm PyYAML parses it identically.
        yaml.safe_load(rendered)
        accepted_path.write_text(rendered, encoding="utf-8")
        gate.load_accepted(accepted_path)

        _check_tree_no_symlinks_and_bounds(edited, "edited_tree")

        return _invoke_changes_draft(
            release=release,
            installed=installed,
            edited=edited,
            out=out,
            env=env,
            change_id=change_id,
            base_release=base_release,
            installed_digest=installed_digest,
            note=note,
        )


def _check_edits_json_size(edits_json: str) -> bytes:
    if not isinstance(edits_json, str) or not edits_json.strip():
        raise ValueError("edits_json is required and cannot be empty")
    raw_bytes = edits_json.encode("utf-8")
    if len(raw_bytes) > MAX_EDITS_BYTES:
        raise ValueError(f"edits_json ({len(raw_bytes)} bytes) exceeds maximum allowed size of {MAX_EDITS_BYTES} bytes")
    return raw_bytes


def _parse_edit_inputs_payload(edits_json: str) -> list[dict[str, Any]]:
    """Parse and structurally validate `edits_json` for `action='edit_inputs'`."""
    _check_edits_json_size(edits_json)
    parsed = _json_loads_strict(edits_json, "edits_json")
    if not isinstance(parsed, list):
        raise ValueError("edits_json for edit_inputs must be a JSON array of operations")
    if len(parsed) == 0:
        raise ValueError("edits_json must contain at least 1 operation")
    if len(parsed) > MAX_EDITS_OPS:
        raise ValueError(f"edits_json has {len(parsed)} operations; at most {MAX_EDITS_OPS} operations are allowed")

    validated: list[dict[str, Any]] = []
    for idx, entry in enumerate(parsed):
        where = f"edits_json[{idx}]"
        if not isinstance(entry, dict):
            raise ValueError(f"{where} must be a JSON object")
        file_name = entry.get("file")
        if not isinstance(file_name, str) or file_name not in EDIT_INPUTS_FILES:
            if file_name == "coding-agent-config.json":
                raise ValueError(
                    f"{where}: coding-agent-config.json is not editable via edit_inputs; use action='set_harness_models'"
                )
            if file_name == "client.json":
                raise ValueError(
                    f"{where}: client.json is not editable via edit_inputs (client pins move only with releases)"
                )
            raise ValueError(
                f"{where}: invalid file {file_name!r}; edit_inputs allows only {EDIT_INPUTS_FILES}"
            )

        op = entry.get("op")
        if not isinstance(op, str) or op not in EDIT_INPUTS_OPS:
            raise ValueError(f"{where}: invalid op {op!r}; expected one of {EDIT_INPUTS_OPS}")

        path = entry.get("path")
        if not isinstance(path, list) or not (1 <= len(path) <= MAX_PATH_DEPTH):
            raise ValueError(f"{where}: path must be a non-empty list of 1..{MAX_PATH_DEPTH} string keys")
        for seg_idx, seg in enumerate(path):
            if not isinstance(seg, str) or not seg or _has_forbidden_config_chars(seg):
                raise ValueError(f"{where}.path[{seg_idx}] must be a non-empty plain string key")

        keys = set(entry.keys())
        if op == "set":
            if keys != {"file", "op", "path", "value"}:
                raise ValueError(f"{where}: 'set' requires exact keys file, op, path, value")
            if entry["value"] is None:
                raise ValueError(f"{where}: 'set' cannot set null; use op='delete' to remove an optional key")
            _check_finite_values(entry["value"], f"{where}.value")
        elif op == "delete":
            if keys != {"file", "op", "path"}:
                raise ValueError(f"{where}: 'delete' allows only keys file, op, path")
        elif op == "add_unique":
            if keys != {"file", "op", "path", "value"}:
                raise ValueError(f"{where}: 'add_unique' requires exact keys file, op, path, value")
            if not _is_scalar(entry["value"]):
                raise ValueError(f"{where}: 'add_unique' value must be a JSON scalar (str, int, float, or bool)")
        elif op == "remove":
            has_val = "value" in keys
            has_match = "match" in keys
            if has_val == has_match or keys - {"file", "op", "path", "value", "match"}:
                raise ValueError(f"{where}: 'remove' requires exact keys file, op, path and either 'value' or 'match'")
            if has_val:
                if not _is_scalar(entry["value"]):
                    raise ValueError(f"{where}: 'remove' value must be a JSON scalar (str, int, float, or bool)")
            else:
                match = entry["match"]
                if not isinstance(match, dict) or not match:
                    raise ValueError(f"{where}: 'remove' match must be a non-empty object of key -> scalar")
                for mk, mv in match.items():
                    if not isinstance(mk, str) or not mk or not _is_scalar(mv):
                        raise ValueError(f"{where}: 'remove' match[{mk!r}] must map a non-empty key to a scalar")

        # Hard refuse terraform.trace_table regardless of op.
        if file_name == "kit.yaml" and path[:2] == ["terraform", "trace_table"]:
            raise ValueError(
                f"{where}: kit.yaml terraform.trace_table cannot be edited via edit_inputs (never auto-filled)"
            )

        validated.append(entry)
    return validated


def _check_non_blank_str(value: Any, label: str) -> None:
    if _type_tag(value) != "str" or not value.strip():
        raise ValueError(f"{label} must be a non-blank string, got {_type_tag(value)}")


def _check_str_list(value: Any, label: str) -> None:
    if _type_tag(value) != "list":
        raise ValueError(f"{label} must be a list of strings, got {_type_tag(value)}")
    for i, item in enumerate(value):
        _check_non_blank_str(item, f"{label}[{i}]")


def _check_grant_policy_dict(value: Any, label: str) -> None:
    if _type_tag(value) != "dict":
        raise ValueError(f"{label} must be a mapping, got {_type_tag(value)}")
    if missing := sorted(KIT_POLICY_REQUIRED - set(value)):
        raise ValueError(f"{label} is missing required attributes: {', '.join(missing)}")
    if extra := sorted(set(value) - KIT_POLICY_ATTRIBUTES):
        raise ValueError(f"{label} has unknown attributes: {', '.join(extra)}")
    for attr in KIT_POLICY_STRINGS:
        if attr in value:
            _check_non_blank_str(value[attr], f"{label}.{attr}")
    _check_str_list(value["to_principals"], f"{label}.to_principals")


def _validate_kit_yaml_op(doc: dict[str, Any], op_entry: dict[str, Any]) -> tuple[bool, bool]:
    """Validate a kit.yaml operation against kit.tf's schema; return `(allow_create_leaf, allow_create_list)`."""
    op = op_entry["op"]
    path: list[str] = op_entry["path"]
    dot_path = ".".join(path)

    if path[:2] == ["terraform", "trace_table"]:
        raise ValueError("kit.yaml terraform.trace_table cannot be edited via edit_inputs (never auto-filled)")

    top = path[0]
    if top in KIT_TOP_REQUIRED or top in KIT_TOP_OPTIONAL:
        if len(path) != 1:
            raise ValueError(f"kit.yaml {dot_path}: {top} is a scalar string, not a mapping")
        if op == "delete":
            if top in KIT_TOP_REQUIRED:
                raise ValueError(f"kit.yaml {top} is a required key and cannot be deleted")
            return False, False
        if op != "set":
            raise ValueError(f"kit.yaml {top}: op {op!r} is only valid on lists")
        _check_non_blank_str(op_entry["value"], f"kit.yaml {top}")
        if top == "command_center_group":
            normalized = op_entry["value"].strip().lower()
            if normalized == "users":
                raise ValueError(
                    'kit.yaml command_center_group: "users" is every workspace user: it would give them all CAN_USE on cap-evals '
                    "and open the command center to everyone. Name a group of the people who run the kit"
                )
            if normalized == "account users":
                raise ValueError(
                    'kit.yaml command_center_group: "account users" is every user in the account: it would open the command center '
                    "to everyone. Name a group of the people who run the kit"
                )
        return top in KIT_TOP_OPTIONAL, False

    if top == "model_labels":
        if len(path) == 1:
            if op == "delete":
                return False, False
            if op != "set":
                raise ValueError("kit.yaml model_labels: only 'set' or 'delete' is allowed on a mapping")
            val = op_entry["value"]
            if _type_tag(val) != "dict":
                raise ValueError(f"kit.yaml model_labels must be a mapping, got {_type_tag(val)}")
            for k, v in val.items():
                if not SERVICE_SHORT_NAME_RE.fullmatch(k):
                    raise ValueError(f"kit.yaml model_labels.{k}: invalid service short name")
                _check_non_blank_str(v, f"kit.yaml model_labels.{k}")
            return True, False
        if len(path) == 2:
            if not SERVICE_SHORT_NAME_RE.fullmatch(path[1]):
                raise ValueError(f"kit.yaml {dot_path}: invalid service short name {path[1]!r}")
            if op == "delete":
                return False, False
            if op != "set":
                raise ValueError(f"kit.yaml {dot_path}: op {op!r} is only valid on lists")
            _check_non_blank_str(op_entry["value"], f"kit.yaml {dot_path}")
            return True, False
        raise ValueError(f"kit.yaml {dot_path}: model_labels values are strings, not nested objects")

    if top == "bundles":
        if len(path) < 2:
            raise ValueError("kit.yaml bundles cannot be replaced or deleted wholesale; target bundles.<bundle>.<var>")
        bundle = path[1]
        if bundle not in KIT_BUNDLES:
            raise ValueError(f"kit.yaml bundles.{bundle}: unknown bundle (expected one of {sorted(KIT_BUNDLES)})")
        if len(path) == 2:
            if op == "delete":
                return False, False
            raise ValueError(f"kit.yaml bundles.{bundle}: target individual variable paths bundles.{bundle}.<var>")
        if len(path) == 3:
            var_name = path[2]
            if var_name == "command_center_group":
                raise ValueError(
                    f"kit.yaml bundles.{bundle}.command_center_group: set it once at kit.yaml's top level, "
                    "where the users and group checks read it"
                )
            if not BUNDLE_VAR_NAME_RE.fullmatch(var_name):
                raise ValueError(f"kit.yaml {dot_path}: invalid bundle variable name {var_name!r}")
            if op == "delete":
                return False, False
            if op != "set":
                raise ValueError(f"kit.yaml {dot_path}: op {op!r} is only valid on lists")
            _check_non_blank_str(op_entry["value"], f"kit.yaml {dot_path}")
            if bundle == "admin" and var_name == "allow_eval_launch":
                if op_entry["value"] not in ("true", "false"):
                    raise ValueError(
                        f'kit.yaml bundles.admin.allow_eval_launch must be "true" or "false", got {op_entry["value"]!r}'
                    )
            elif bundle == "admin" and var_name in EVAL_SPEND_CAP_KEYS:
                raw_cap = op_entry["value"]
                if not PLAIN_DECIMAL_RE.fullmatch(raw_cap):
                    raise ValueError(
                        f"kit.yaml bundles.admin.{var_name} must be a positive finite decimal number <= {MAX_EVAL_SPEND_CAP_USD:g}, got {raw_cap!r}"
                    )
                cap_val = float(raw_cap)
                if not (0.0 < cap_val <= MAX_EVAL_SPEND_CAP_USD):
                    raise ValueError(
                        f"kit.yaml bundles.admin.{var_name} must be > 0 and <= {MAX_EVAL_SPEND_CAP_USD:g}, got {raw_cap!r}"
                    )
            return True, False
        raise ValueError(f"kit.yaml {dot_path}: bundle variable values are strings, not nested objects")

    if top == "terraform":
        if len(path) == 1:
            raise ValueError("kit.yaml terraform cannot be replaced or deleted wholesale; target terraform.<key>")
        tf_key = path[1]
        if tf_key not in (KIT_TF_REQUIRED | KIT_TF_OPTIONAL):
            raise ValueError(f"kit.yaml terraform.{tf_key}: unknown terraform key")
        if tf_key in KIT_TF_LISTS:
            if len(path) != 2:
                raise ValueError(f"kit.yaml {dot_path}: terraform.{tf_key} is a list, not a mapping")
            if op == "delete":
                if tf_key in KIT_TF_REQUIRED:
                    raise ValueError(f"kit.yaml terraform.{tf_key} is a required key and cannot be deleted")
                return False, False
            if op == "set":
                _check_str_list(op_entry["value"], f"kit.yaml {dot_path}")
                return tf_key in KIT_TF_OPTIONAL, False
            if op == "add_unique":
                _check_non_blank_str(op_entry["value"], f"kit.yaml {dot_path} element")
                return False, tf_key in KIT_TF_OPTIONAL
            # remove
            return False, False
        if tf_key in KIT_TF_STRINGS:
            if len(path) != 2:
                raise ValueError(f"kit.yaml {dot_path}: terraform.{tf_key} is a string, not a mapping")
            if op == "delete":
                if tf_key in KIT_TF_REQUIRED:
                    raise ValueError(f"kit.yaml terraform.{tf_key} is a required key and cannot be deleted")
                return False, False
            if op != "set":
                raise ValueError(f"kit.yaml {dot_path}: op {op!r} is only valid on lists")
            _check_non_blank_str(op_entry["value"], f"kit.yaml {dot_path}")
            return tf_key in KIT_TF_OPTIONAL, False
        if tf_key == "trace_view_days":
            if len(path) != 2:
                raise ValueError(f"kit.yaml {dot_path}: terraform.trace_view_days is an integer, not a mapping")
            if op == "delete":
                return False, False
            if op != "set":
                raise ValueError(f"kit.yaml {dot_path}: op {op!r} is only valid on lists")
            val = op_entry["value"]
            if _type_tag(val) != "int" or not (1 <= val <= 365):
                raise ValueError(
                    f"kit.yaml terraform.trace_view_days must be an integer between 1 and 365, got {_type_tag(val)} ({val!r})"
                )
            return True, False
        if tf_key == "grant_policies":
            if len(path) == 2:
                if op == "delete":
                    return False, False
                if op != "set":
                    raise ValueError("kit.yaml terraform.grant_policies: only 'set' or 'delete' is allowed on a mapping")
                val = op_entry["value"]
                if _type_tag(val) != "dict":
                    raise ValueError(f"kit.yaml terraform.grant_policies must be a mapping, got {_type_tag(val)}")
                for pname, pval in val.items():
                    if not POLICY_NAME_RE.fullmatch(pname):
                        raise ValueError(f"kit.yaml terraform.grant_policies.{pname}: invalid policy name")
                    _check_grant_policy_dict(pval, f"kit.yaml terraform.grant_policies.{pname}")
                return True, False
            if len(path) == 3:
                if not POLICY_NAME_RE.fullmatch(path[2]):
                    raise ValueError(f"kit.yaml {dot_path}: invalid grant policy name {path[2]!r}")
                if op == "delete":
                    return False, False
                if op != "set":
                    raise ValueError(f"kit.yaml {dot_path}: only 'set' or 'delete' is allowed on a grant policy")
                _check_grant_policy_dict(op_entry["value"], f"kit.yaml {dot_path}")
                return True, False
            if len(path) == 4:
                attr = path[3]
                if attr not in KIT_POLICY_ATTRIBUTES:
                    raise ValueError(f"kit.yaml {dot_path}: unknown grant policy attribute {attr!r}")
                if op == "delete":
                    if attr in KIT_POLICY_REQUIRED:
                        raise ValueError(f"kit.yaml {dot_path}: {attr} is a required grant policy attribute")
                    return False, False
                if attr == "to_principals":
                    if op == "set":
                        _check_str_list(op_entry["value"], f"kit.yaml {dot_path}")
                        return False, False
                    if op == "add_unique":
                        _check_non_blank_str(op_entry["value"], f"kit.yaml {dot_path} element")
                        return False, False
                    return False, False
                if op != "set":
                    raise ValueError(f"kit.yaml {dot_path}: op {op!r} is only valid on lists")
                _check_non_blank_str(op_entry["value"], f"kit.yaml {dot_path}")
                return attr == "comment", False
            raise ValueError(f"kit.yaml {dot_path}: unsupported grant_policies path depth")
        if tf_key == "pilot_model_service_users":
            if len(path) == 2:
                if op == "delete":
                    return False, False
                if op != "set":
                    raise ValueError("kit.yaml terraform.pilot_model_service_users: only 'set' or 'delete' is allowed on a mapping")
                val = op_entry["value"]
                if _type_tag(val) != "dict":
                    raise ValueError(f"kit.yaml terraform.pilot_model_service_users must be a mapping, got {_type_tag(val)}")
                for svc, principals in val.items():
                    _check_non_blank_str(svc, "kit.yaml terraform.pilot_model_service_users key")
                    _check_str_list(principals, f"kit.yaml terraform.pilot_model_service_users.{svc}")
                return True, False
            if len(path) == 3:
                _check_non_blank_str(path[2], f"kit.yaml {dot_path} service name")
                if op == "delete":
                    return False, False
                if op == "set":
                    _check_str_list(op_entry["value"], f"kit.yaml {dot_path}")
                    return True, False
                if op == "add_unique":
                    _check_non_blank_str(op_entry["value"], f"kit.yaml {dot_path} element")
                    return False, True
                return False, False
            raise ValueError(f"kit.yaml {dot_path}: unsupported pilot_model_service_users path depth")

    raise ValueError(f"kit.yaml {dot_path}: unknown key {top!r}")


def _validate_kill_switch_op(op_entry: dict[str, Any]) -> tuple[bool, bool]:
    """Validate an operation targeting `kill-switch.json`."""
    op = op_entry["op"]
    path: list[str] = op_entry["path"]
    if path != ["killed_model_services"]:
        raise ValueError(
            f"kill-switch.json {'.'.join(path)}: only path ['killed_model_services'] may be edited"
        )
    if op == "delete":
        raise ValueError("kill-switch.json killed_model_services is required and cannot be deleted")
    if op == "set":
        _check_str_list(op_entry["value"], "kill-switch.json killed_model_services")
    elif op == "add_unique":
        _check_non_blank_str(op_entry["value"], "kill-switch.json killed_model_services element")
    return False, False


def _apply_document_op(
    doc: dict[str, Any],
    op_entry: dict[str, Any],
    *,
    allow_create_leaf: bool = False,
    allow_create_list: bool = False,
    allow_create_parents: bool = False,
) -> bool:
    """Apply one structured op (`set`, `delete`, `add_unique`, `remove`) to `doc` in-place.

    Returns True if `doc` changed, False only on an `add_unique` no-op (value already present).
    """
    op = op_entry["op"]
    path: list[str] = op_entry["path"]
    dot_path = ".".join(path)

    parent: Any = doc
    for i, seg in enumerate(path[:-1]):
        if not isinstance(parent, dict):
            raise ValueError(f"cannot traverse non-object at {'.'.join(path[:i])}")
        if seg not in parent:
            if allow_create_parents and op in ("set", "add_unique"):
                parent[seg] = {}
            else:
                raise ValueError(f"path {dot_path!r} does not exist (missing {'.'.join(path[:i + 1])!r})")
        if not isinstance(parent[seg], dict):
            raise ValueError(f"parent {'.'.join(path[:i + 1])!r} is {_type_tag(parent[seg])}, expected object")
        parent = parent[seg]

    leaf = path[-1]
    if op == "set":
        new_val = copy.deepcopy(op_entry["value"])
        if leaf in parent:
            old_val = parent[leaf]
            if _type_tag(old_val) != _type_tag(new_val):
                raise ValueError(
                    f"type mismatch at {dot_path!r}: installed value is {_type_tag(old_val)}, "
                    f"got {_type_tag(new_val)}"
                )
            if _strict_equal(old_val, new_val):
                raise ValueError(f"unchanged value at {dot_path!r}: value is already {old_val!r}")
            parent[leaf] = new_val
            return True
        if not allow_create_leaf:
            raise ValueError(f"cannot create unknown or disallowed key {dot_path!r}")
        parent[leaf] = new_val
        return True

    if op == "delete":
        if leaf not in parent:
            raise ValueError(f"cannot delete missing path {dot_path!r}")
        del parent[leaf]
        return True

    if op == "add_unique":
        val = copy.deepcopy(op_entry["value"])
        if leaf not in parent:
            if not allow_create_list:
                raise ValueError(f"path {dot_path!r} does not exist for add_unique")
            parent[leaf] = [val]
            return True
        target = parent[leaf]
        if _type_tag(target) != "list":
            raise ValueError(f"add_unique target {dot_path!r} is {_type_tag(target)}, expected list")
        if target and _type_tag(target[0]) != _type_tag(val):
            raise ValueError(
                f"type mismatch in add_unique at {dot_path!r}: list holds {_type_tag(target[0])}, got {_type_tag(val)}"
            )
        if any(_strict_equal(item, val) for item in target):
            return False  # no-op; falls through to "nothing to draft" if nothing else changed
        target.append(val)
        return True

    if op == "remove":
        if leaf not in parent:
            raise ValueError(f"path {dot_path!r} does not exist for remove")
        target = parent[leaf]
        if _type_tag(target) != "list":
            raise ValueError(f"remove target {dot_path!r} is {_type_tag(target)}, expected list")
        if "value" in op_entry:
            needle = op_entry["value"]
            kept = [item for item in target if not _strict_equal(item, needle)]
            if len(kept) == len(target):
                raise ValueError(f"value {needle!r} not present in {dot_path!r}")
            parent[leaf] = kept
            return True
        match = op_entry["match"]
        kept = [
            item
            for item in target
            if not (isinstance(item, dict) and all(k in item and _strict_equal(item[k], v) for k, v in match.items()))
        ]
        if len(kept) == len(target):
            raise ValueError(f"no entry matching {match!r} found in {dot_path!r}")
        parent[leaf] = kept
        return True

    raise ValueError(f"unsupported op {op!r}")


def _validate_kill_switch_doc(
    ks_doc: Any,
    *,
    env: str,
    kit_doc: dict[str, Any],
    defined_services: dict[str, str],
    rel_cac: types.ModuleType,
) -> None:
    """Validate `kill-switch.json` against anchored `bundles/core` services and edited `kit.yaml` via `coding_agent_config`."""
    if _type_tag(ks_doc) != "dict" or set(ks_doc.keys()) != {"killed_model_services"}:
        raise ValueError("kill-switch.json must be a JSON object with only key 'killed_model_services'")
    killed = ks_doc["killed_model_services"]
    _check_str_list(killed, "kill-switch.json killed_model_services")
    if len(killed) != len(set(killed)):
        raise ValueError("kill-switch.json killed_model_services must not contain duplicate entries")

    extra = list((kit_doc.get("terraform") or {}).get("extra_model_services") or [])
    errors = rel_cac.validate_kill_switch_services(
        killed,
        env=env,
        extra_model_services=extra,
        defined_model_services=set(defined_services.keys()),
    )
    if errors:
        raise ValueError("; ".join(errors))


def _read_plain_kit_yaml(kit_path: Path, rel_changes: types.ModuleType) -> tuple[str, dict[str, Any]]:
    _ensure_harbor_path()
    import yaml

    from cap_harbor import plain_yaml

    raw = kit_path.read_text(encoding="utf-8")
    if problems := rel_changes.check_plain_yaml(raw):
        raise ValueError(f"installed kit.yaml is not plain YAML: {'; '.join(problems[:5])}")
    if problems := plain_yaml.problems(raw):
        raise ValueError(f"installed kit.yaml failed plain_yaml check: {'; '.join(problems[:5])}")
    doc = yaml.safe_load(raw)
    if not isinstance(doc, dict):
        raise ValueError("installed kit.yaml must parse as a YAML mapping")
    return raw, doc


def _coding_agent_config_gateway_services(cfg: dict[str, Any]) -> set[str]:
    """Return short names of `.cap_gateway.<svc>` services referenced in coding-agent-config.json."""
    refs: list[Any] = []
    enabled_agents = cfg.get("enabled_agents")
    if isinstance(enabled_agents, list):
        for entry in enabled_agents:
            if not isinstance(entry, dict):
                continue
            ec = entry.get("config")
            if not isinstance(ec, dict):
                continue
            models = ec.get("models")
            if isinstance(models, dict) and isinstance(models.get("model_services"), list):
                refs.extend(models["model_services"])
            dm = ec.get("default_models")
            if isinstance(dm, dict):
                refs.extend(dm.values())
    sd = cfg.get("smart_defaults")
    if isinstance(sd, dict) and isinstance(sd.get("tiers"), list):
        for tier in sd["tiers"]:
            if isinstance(tier, dict) and "recommended_model" in tier:
                refs.append(tier.get("recommended_model"))
    out: set[str] = set()
    for ref in refs:
        if not isinstance(ref, str):
            continue
        cleaned = ref.strip()
        if cleaned.endswith("[1m]"):
            cleaned = cleaned[:-4]
        parts = cleaned.split(".cap_gateway.")
        if len(parts) == 2 and parts[1]:
            out.add(parts[1])
    return out


def _run_edit_inputs(
    *,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str,
    note: str,
    ops: list[dict[str, Any]],
) -> dict[str, Any]:
    _ensure_harbor_path()
    import yaml

    from cap_harbor import plain_yaml

    rel_changes = _load_verified_changes_module(release)
    listing = (installed / "INPUTS").read_bytes() if (installed / "INPUTS").is_file() else None
    old_tree = rel_changes.read_tree(installed, env, listing)
    if listing is not None and rel_changes.manifest(old_tree) != listing:
        raise ValueError("installed inputs directory does not match its INPUTS manifest")
    if rel_changes.digest(old_tree) != installed_digest:
        raise ValueError(
            f"installed inputs digest mismatch: expected {installed_digest[:12]}, got {rel_changes.digest(old_tree)[:12]}"
        )

    with tempfile.TemporaryDirectory(prefix="cap-edit-inputs-") as tmp:
        edited = Path(tmp) / "edited"
        _copy_no_symlinks(installed, edited, skip_root_names={"INPUTS"})

        kit_path = edited / "config" / env / "kit.yaml"
        ks_path = edited / "config" / env / "kill-switch.json"
        if not kit_path.is_file():
            raise ValueError(f"installed inputs missing config/{env}/kit.yaml")
        _, old_kit = _read_plain_kit_yaml(kit_path, rel_changes)
        new_kit = copy.deepcopy(old_kit)

        old_ks_text: str | None = None
        old_ks: dict[str, Any] | None = None
        new_ks: dict[str, Any] | None = None
        ks_touched = False
        kit_touched = False

        for op_entry in ops:
            target_file = op_entry["file"]
            if target_file == "kit.yaml":
                kit_touched = True
                allow_leaf, allow_list = _validate_kit_yaml_op(new_kit, op_entry)
                allow_parents = op_entry["path"][0] in ("model_labels", "bundles") or (
                    len(op_entry["path"]) == 3 and op_entry["path"][:2] == ["terraform", "grant_policies"]
                )
                _apply_document_op(
                    new_kit,
                    op_entry,
                    allow_create_leaf=allow_leaf,
                    allow_create_list=allow_list,
                    allow_create_parents=allow_parents,
                )
            elif target_file == "kill-switch.json":
                if not ks_touched:
                    if not ks_path.is_file():
                        raise ValueError(f"installed inputs missing config/{env}/kill-switch.json")
                    old_ks_text = ks_path.read_text(encoding="utf-8")
                    parsed_ks = _json_loads_strict(old_ks_text, f"config/{env}/kill-switch.json")
                    if not isinstance(parsed_ks, dict):
                        raise ValueError(f"installed config/{env}/kill-switch.json must be a JSON object")
                    old_ks = parsed_ks
                    new_ks = copy.deepcopy(old_ks)
                    ks_touched = True
                _validate_kill_switch_op(op_entry)
                assert new_ks is not None
                _apply_document_op(new_ks, op_entry)

        # Defense-in-depth invariant: terraform.trace_table may never change via edit_inputs.
        old_tf = old_kit["terraform"] if isinstance(old_kit.get("terraform"), dict) else {}
        new_tf = new_kit["terraform"] if isinstance(new_kit.get("terraform"), dict) else {}
        if not _strict_equal(old_tf.get("trace_table"), new_tf.get("trace_table")):
            raise ValueError("kit.yaml terraform.trace_table cannot be edited via edit_inputs (never auto-filled)")

        # Verify changes to service grants against anchored bundles/core and the installed overlay.
        old_extra, new_extra = old_tf.get("extra_model_services"), new_tf.get("extra_model_services")
        defined_services: dict[str, str] | None = None
        if not _strict_equal(old_extra, new_extra):
            if isinstance(new_extra, list):
                if len(new_extra) != len(set(new_extra)):
                    raise ValueError("terraform.extra_model_services must not contain duplicate entries")
                if "cap_assistant" in new_extra:
                    raise ValueError("cap_assistant is admin-only and cannot be added to terraform.extra_model_services")
                defined_services = _load_anchored_model_services(release, env, installed_dir=installed)
                for svc in new_extra:
                    if svc not in defined_services:
                        raise ValueError(
                            f"terraform.extra_model_services lists {svc!r}, which is not defined in bundles/core"
                        )

        readers = new_tf.get("study_reader_model_services")
        if isinstance(readers, list) and readers and not _strict_equal(old_tf.get("study_reader_model_services"), readers):
            if defined_services is None:
                defined_services = _load_anchored_model_services(release, env, installed_dir=installed)
            for svc in readers:
                if not isinstance(svc, str) or svc not in defined_services:
                    raise ValueError(f"terraform.study_reader_model_services lists {svc!r}, which is not defined in bundles/core")

        old_pilot, new_pilot = old_tf.get("pilot_model_service_users"), new_tf.get("pilot_model_service_users")
        if not _strict_equal(old_pilot, new_pilot) and isinstance(new_pilot, dict):
            if defined_services is None:
                defined_services = _load_anchored_model_services(release, env, installed_dir=installed)
            for svc in new_pilot:
                if svc == "cap_assistant":
                    raise ValueError("cap_assistant is admin-only and cannot be added to terraform.pilot_model_service_users")
                if svc not in defined_services:
                    raise ValueError(
                        f"terraform.pilot_model_service_users lists {svc!r}, which is not defined in bundles/core"
                    )
            if new_pilot:
                cfg_path = edited / "config" / env / "coding-agent-config.json"
                if cfg_path.is_file():
                    cfg_doc = _json_loads_strict(
                        cfg_path.read_text(encoding="utf-8"), f"config/{env}/coding-agent-config.json"
                    )
                    if isinstance(cfg_doc, dict):
                        cac_services = _coding_agent_config_gateway_services(cfg_doc)
                        conflict = sorted(set(new_pilot.keys()) & cac_services)
                        if conflict:
                            raise ValueError(
                                f"terraform.pilot_model_service_users cannot name a model service listed in "
                                f"coding-agent-config.json (every non-pilot developer would get 403; remove it from "
                                f"coding-agent-config.json and let pilot users select it by name): {', '.join(conflict)}"
                            )

        if ks_touched:
            assert new_ks is not None
            if defined_services is None:
                defined_services = _load_anchored_model_services(release, env, installed_dir=installed)
            rel_cac = _load_verified_coding_agent_config_module(release)
            _validate_kill_switch_doc(
                new_ks,
                env=env,
                kit_doc=new_kit,
                defined_services=defined_services,
                rel_cac=rel_cac,
            )

        # Only re-serialize a file when its parsed content actually changed so a duplicate add_unique
        # no-op never strips comments or bytes and cleanly falls through to "nothing to draft".
        if kit_touched and not _strict_equal(new_kit, old_kit):
            rendered_kit = dump_plain_yaml(new_kit)
            if problems := rel_changes.check_plain_yaml(rendered_kit):
                raise ValueError(f"rendered kit.yaml failed changes.check_plain_yaml: {'; '.join(problems[:5])}")
            if problems := plain_yaml.problems(rendered_kit):
                raise ValueError(f"rendered kit.yaml failed plain_yaml.problems: {'; '.join(problems[:5])}")
            reparsed = yaml.safe_load(rendered_kit)
            if not _strict_equal(reparsed, new_kit):
                raise ValueError("rendered kit.yaml failed round-trip equality check")
            kit_path.write_text(rendered_kit, encoding="utf-8")

        if ks_touched and old_ks is not None and new_ks is not None and old_ks_text is not None:
            if not _strict_equal(new_ks, old_ks):
                rendered_ks = _dump_json_preserving_format(new_ks, old_ks_text)
                ks_path.write_text(rendered_ks, encoding="utf-8")

        # Validate the full edited tree with the verified installed release's own changes.py rules
        # (same check_kit_yaml + check_inputs pair that deploy.py runs at plan time).
        new_tree = rel_changes.read_tree(edited, env, listing)
        release_paths = rel_changes.release_paths_of(release)
        evals_cfg = (new_kit.get("bundles") or {}).get("evals") if isinstance(new_kit.get("bundles"), dict) else None
        eval_suite = (evals_cfg or {}).get("eval_suite") if isinstance(evals_cfg, dict) else None

        problems = rel_changes.check_kit_yaml(old_kit, new_kit)
        problems += rel_changes.check_inputs(new_tree, env, release_paths, yaml.safe_load, eval_suite=eval_suite)
        if problems:
            raise ValueError("; ".join(problems))

        _check_tree_no_symlinks_and_bounds(edited, "edited_tree")

        return _invoke_changes_draft(
            release=release,
            installed=installed,
            edited=edited,
            out=out,
            env=env,
            change_id=change_id,
            base_release=base_release,
            installed_digest=installed_digest,
            note=note,
        )


def _parse_set_harness_models_payload(edits_json: str) -> dict[str, Any]:
    """Parse and structurally validate `edits_json` for `action='set_harness_models'`."""
    _check_edits_json_size(edits_json)
    parsed = _json_loads_strict(edits_json, "edits_json")
    if not isinstance(parsed, dict):
        raise ValueError("edits_json for set_harness_models must be a JSON object")

    allowed_keys = {"agent", "model_services", "default_models"}
    extra = sorted(set(parsed) - allowed_keys)
    if extra:
        raise ValueError(f"edits_json for set_harness_models has unknown keys: {', '.join(extra)}")
    for req in ("agent", "model_services"):
        if req not in parsed:
            raise ValueError(f"edits_json for set_harness_models is missing required key {req!r}")

    agent = parsed["agent"]
    if not isinstance(agent, str) or not AGENT_NAME_RE.fullmatch(agent):
        raise ValueError(f"invalid agent {agent!r}: expected {AGENT_NAME_RE.pattern}")

    model_services = parsed["model_services"]
    _check_str_list(model_services, "edits_json.model_services")
    if not model_services:
        raise ValueError("edits_json.model_services must be a non-empty list")
    if len(model_services) > MAX_EDITS_OPS:
        raise ValueError(f"edits_json.model_services has {len(model_services)} entries; max is {MAX_EDITS_OPS}")
    if len(model_services) != len(set(model_services)):
        raise ValueError("edits_json.model_services must not contain duplicate entries")

    default_models: dict[str, str] | None = None
    if "default_models" in parsed:
        dm = parsed["default_models"]
        if _type_tag(dm) != "dict" or not dm:
            raise ValueError("edits_json.default_models must be a non-empty object mapping default key -> model service")
        for k, v in dm.items():
            if not isinstance(k, str) or not DEFAULT_MODEL_KEY_RE.fullmatch(k):
                raise ValueError(f"invalid default_models key {k!r}")
            _check_non_blank_str(v, f"edits_json.default_models.{k}")
        default_models = dm

    return {
        "agent": agent,
        "model_services": model_services,
        "default_models": default_models,
    }


def _collect_direct_system_ai_entries(cfg: dict[str, Any]) -> set[tuple[str, str]]:
    """Collect (slot, model) pairs for direct `system.ai.*` entries across agents and smart_defaults tiers."""
    found: set[tuple[str, str]] = set()
    for entry in cfg.get("enabled_agents") or []:
        if not isinstance(entry, dict):
            continue
        agent = str(entry.get("agent") or "<unknown>")
        ec = entry.get("config")
        if not isinstance(ec, dict):
            continue
        models = (ec.get("models") or {}).get("model_services")
        if isinstance(models, list):
            for m in models:
                if isinstance(m, str) and m.strip().startswith("system.ai."):
                    found.add((f"agent:{agent}:model_services", m.strip()))
        defaults = ec.get("default_models")
        if isinstance(defaults, dict):
            for dk, dv in defaults.items():
                if isinstance(dv, str) and dv.strip().startswith("system.ai."):
                    found.add((f"agent:{agent}:default_models:{dk}", dv.strip()))
    sd = cfg.get("smart_defaults")
    if isinstance(sd, dict):
        tiers = sd.get("tiers")
        if isinstance(tiers, list):
            for tier in tiers:
                if not isinstance(tier, dict):
                    continue
                rec_agent = str(tier.get("recommended_agent") or "<unknown>")
                rec_model = tier.get("recommended_model")
                if isinstance(rec_model, str) and rec_model.strip().startswith("system.ai."):
                    found.add((f"smart_defaults:{rec_agent}:recommended_model", rec_model.strip()))
    return found


def _refuse_direct_system_ai_models(cfg: dict[str, Any], old_cfg: dict[str, Any] | None = None) -> None:
    """Refuse NEW direct `system.ai.*` models in `models.model_services`, `default_models`, or `smart_defaults.tiers`.

    Entries already present at the same slot in `old_cfg` (for example created via `offer_system_ai_model`)
    are preserved so unrelated edits to `coding-agent-config.json` are not blocked.
    """
    existing = _collect_direct_system_ai_entries(old_cfg) if isinstance(old_cfg, dict) else set()
    for entry in cfg.get("enabled_agents") or []:
        if not isinstance(entry, dict):
            continue
        agent = str(entry.get("agent") or "<unknown>")
        ec = entry.get("config")
        if not isinstance(ec, dict):
            continue
        models = (ec.get("models") or {}).get("model_services")
        if isinstance(models, list):
            for idx, m in enumerate(models):
                if (
                    isinstance(m, str)
                    and m.strip().startswith("system.ai.")
                    and (f"agent:{agent}:model_services", m.strip()) not in existing
                ):
                    raise ValueError(
                        f"{agent} models.model_services[{idx}] ({m!r}) uses a direct system.ai.* model, "
                        "which is refused by cap-draft-change (see change.md 'Offer a system.ai model directly': "
                        "no kill switch, no kit rate limit, every account user can call it, untested; default is no)"
                    )
        defaults = ec.get("default_models")
        if isinstance(defaults, dict):
            for dk, dv in defaults.items():
                if (
                    isinstance(dv, str)
                    and dv.strip().startswith("system.ai.")
                    and (f"agent:{agent}:default_models:{dk}", dv.strip()) not in existing
                    and (f"agent:{agent}:model_services", dv.strip()) not in existing
                ):
                    raise ValueError(
                        f"{agent} default_models.{dk} ({dv!r}) uses a direct system.ai.* model, "
                        "which is refused by cap-draft-change (see change.md 'Offer a system.ai model directly': "
                        "no kill switch, no kit rate limit, every account user can call it, untested; default is no)"
                    )
    sd = cfg.get("smart_defaults")
    if isinstance(sd, dict):
        tiers = sd.get("tiers")
        if isinstance(tiers, list):
            for tidx, tier in enumerate(tiers):
                if not isinstance(tier, dict):
                    continue
                rec_agent = str(tier.get("recommended_agent") or "<unknown>")
                rec_model = tier.get("recommended_model")
                if (
                    isinstance(rec_model, str)
                    and rec_model.strip().startswith("system.ai.")
                    and (f"smart_defaults:{rec_agent}:recommended_model", rec_model.strip()) not in existing
                ):
                    raise ValueError(
                        f"smart_defaults.tiers[{tidx}].recommended_model ({rec_model!r}) uses a direct system.ai.* model, "
                        "which is refused by cap-draft-change (see change.md 'Offer a system.ai model directly': "
                        "no kill switch, no kit rate limit, every account user can call it, untested; default is no)"
                    )


def _run_set_harness_models(
    *,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str,
    note: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    _ensure_harbor_path()
    import yaml


    rel_changes = _load_verified_changes_module(release)
    rel_cac = _load_verified_coding_agent_config_module(release)
    listing = (installed / "INPUTS").read_bytes() if (installed / "INPUTS").is_file() else None
    old_tree = rel_changes.read_tree(installed, env, listing)
    if listing is not None and rel_changes.manifest(old_tree) != listing:
        raise ValueError("installed inputs directory does not match its INPUTS manifest")
    if rel_changes.digest(old_tree) != installed_digest:
        raise ValueError(
            f"installed inputs digest mismatch: expected {installed_digest[:12]}, got {rel_changes.digest(old_tree)[:12]}"
        )

    defined_services = _load_anchored_model_services(release, env, installed_dir=installed)
    release_paths = rel_changes.release_paths_of(release)

    with tempfile.TemporaryDirectory(prefix="cap-set-harness-models-") as tmp:
        edited = Path(tmp) / "edited"
        _copy_no_symlinks(installed, edited, skip_root_names={"INPUTS"})

        kit_path = edited / "config" / env / "kit.yaml"
        cfg_path = edited / "config" / env / "coding-agent-config.json"
        if not kit_path.is_file():
            raise ValueError(f"installed inputs missing config/{env}/kit.yaml")
        if not cfg_path.is_file():
            raise ValueError(f"installed inputs missing config/{env}/coding-agent-config.json")

        old_kit_raw, old_kit = _read_plain_kit_yaml(kit_path, rel_changes)
        catalog = old_kit.get("catalog")
        if not isinstance(catalog, str) or not catalog.strip():
            raise ValueError("installed kit.yaml is missing a valid catalog")
        tf_section = old_kit.get("terraform") if isinstance(old_kit.get("terraform"), dict) else {}
        extra_services = set(tf_section.get("extra_model_services") or [])
        pilot_raw = tf_section.get("pilot_model_service_users")
        pilot_services = [str(k) for k in pilot_raw.keys()] if isinstance(pilot_raw, dict) else []

        old_cfg_text = cfg_path.read_text(encoding="utf-8")
        old_cfg = _json_loads_strict(old_cfg_text, f"config/{env}/coding-agent-config.json")
        if not isinstance(old_cfg, dict):
            raise ValueError(f"config/{env}/coding-agent-config.json must be a JSON object")

        new_cfg = copy.deepcopy(old_cfg)
        enabled_agents = new_cfg.get("enabled_agents")
        if not isinstance(enabled_agents, list) or not enabled_agents:
            raise ValueError("coding-agent-config.json enabled_agents must be a non-empty list")

        agent = payload["agent"]
        matches = [
            idx for idx, entry in enumerate(enabled_agents)
            if isinstance(entry, dict) and entry.get("agent") == agent
        ]
        if len(matches) != 1:
            raise ValueError(
                f"expected exactly 1 enabled_agents entry for {agent!r} in coding-agent-config.json, found {len(matches)}"
            )

        agent_entry = enabled_agents[matches[0]]
        agent_config = agent_entry.get("config")
        if not isinstance(agent_config, dict):
            agent_config = {}
            agent_entry["config"] = agent_config
        models_section = agent_config.get("models")
        if not isinstance(models_section, dict):
            models_section = {}
            agent_config["models"] = models_section

        new_model_services: list[str] = list(payload["model_services"])
        if payload["default_models"] is not None:
            new_default_models: dict[str, str] = dict(payload["default_models"])
        else:
            existing_defaults = agent_config.get("default_models")
            new_default_models = dict(existing_defaults) if isinstance(existing_defaults, dict) else {}

        models_section["model_services"] = new_model_services
        if payload["default_models"] is not None:
            agent_config["default_models"] = new_default_models

        _refuse_direct_system_ai_models(new_cfg, old_cfg)

        cac_warnings: list[str] = []
        cac_errors = rel_cac.validate_coding_agent_config(
            new_cfg,
            env=env,
            catalog=catalog,
            extra_model_services=extra_services,
            defined_model_services=set(defined_services.keys()),
            pilot_model_services=pilot_services,
            codex_requirements_text=_read_codex_requirements_text(release),
            available_skills=_collect_available_skills(release_paths, edited),
            warnings=cac_warnings,
        )
        if cac_errors:
            raise ValueError("; ".join(cac_errors))
        for w in cac_warnings:
            print(f"warning: {w}", file=sys.stderr)

        if agent == "CODING_AGENT_CODEX":
            expected_prefix = f"{catalog}.cap_gateway."
            for where_label, model in (
                [(f"model_services[{i}]", m) for i, m in enumerate(new_model_services)]
                + [(f"default_models.{k}", v) for k, v in new_default_models.items()]
            ):
                if isinstance(model, str) and model.startswith(expected_prefix):
                    svc_short = model[len(expected_prefix):]
                    backing = defined_services.get(svc_short, "")
                    template_path = f"{CODEX_MODEL_TEMPLATE_PREFIX}{backing}{CODEX_MODEL_TEMPLATE_SUFFIX}"
                    if not backing or template_path not in release_paths:
                        raise ValueError(
                            f"{where_label}: Codex model service {svc_short!r} "
                            f"(backed by {backing or 'unknown model'}) has no codex-models template in release MANIFEST"
                        )

        # Only overwrite when changed so unchanged edits cleanly refuse as "nothing to draft".
        if not _strict_equal(new_cfg, old_cfg):
            rendered_cfg = _dump_json_preserving_format(new_cfg, old_cfg_text)
            cfg_path.write_text(rendered_cfg, encoding="utf-8")

        edited_kit_raw, edited_kit = _read_plain_kit_yaml(kit_path, rel_changes)
        if edited_kit_raw != old_kit_raw or not _strict_equal(old_kit, edited_kit):
            raise ValueError("set_harness_models must not modify kit.yaml")
        new_tree = rel_changes.read_tree(edited, env, listing)
        evals_cfg = (edited_kit.get("bundles") or {}).get("evals") if isinstance(edited_kit.get("bundles"), dict) else None
        eval_suite = (evals_cfg or {}).get("eval_suite") if isinstance(evals_cfg, dict) else None
        problems = rel_changes.check_kit_yaml(old_kit, edited_kit)
        problems += rel_changes.check_inputs(new_tree, env, release_paths, yaml.safe_load, eval_suite=eval_suite)
        if problems:
            raise ValueError("; ".join(problems))

        _check_tree_no_symlinks_and_bounds(edited, "edited_tree")

        summary = _invoke_changes_draft(
            release=release,
            installed=installed,
            edited=edited,
            out=out,
            env=env,
            change_id=change_id,
            base_release=base_release,
            installed_digest=installed_digest,
            note=note,
        )
        if cac_warnings:
            summary["warnings"] = cac_warnings
        return summary


def _parse_edit_coding_agent_config_payload(edits_json: str) -> list[dict[str, Any]]:
    """Parse and structurally validate `edits_json` (`{"ops": [...]}`) for `action='edit_coding_agent_config'`."""
    _check_edits_json_size(edits_json)
    parsed = _json_loads_strict(edits_json, "edits_json")
    if not isinstance(parsed, dict) or set(parsed.keys()) != {"ops"}:
        raise ValueError("edits_json for edit_coding_agent_config must be a JSON object with only key 'ops'")
    ops = parsed["ops"]
    if not isinstance(ops, list) or not ops:
        raise ValueError("edits_json.ops must be a non-empty list of operations")
    if len(ops) > MAX_EDITS_OPS:
        raise ValueError(f"edits_json.ops has {len(ops)} operations; at most {MAX_EDITS_OPS} operations are allowed")

    validated: list[dict[str, Any]] = []
    for idx, entry in enumerate(ops):
        where = f"edits_json.ops[{idx}]"
        if not isinstance(entry, dict):
            raise ValueError(f"{where} must be a JSON object")
        op = entry.get("op")
        if not isinstance(op, str):
            raise ValueError(f"{where}: missing or non-string 'op'")
        keys = set(entry.keys())

        if op in ("set_default_agent", "disable_agent"):
            if keys != {"op", "agent"}:
                raise ValueError(f"{where}: {op!r} requires exact keys op, agent")
            if not isinstance(entry["agent"], str) or not AGENT_NAME_RE.fullmatch(entry["agent"]):
                raise ValueError(f"{where}: invalid agent {entry['agent']!r}")
        elif op == "enable_agent":
            if not ({"op", "agent", "models"} <= keys <= {"op", "agent", "models", "default_models"}):
                raise ValueError(
                    f"{where}: 'enable_agent' requires keys op, agent, models (and optional default_models)"
                )
            if not isinstance(entry["agent"], str) or not AGENT_NAME_RE.fullmatch(entry["agent"]):
                raise ValueError(f"{where}: invalid agent {entry['agent']!r}")
            _check_str_list(entry["models"], f"{where}.models")
            if not entry["models"]:
                raise ValueError(f"{where}.models must be a non-empty list")
            if "default_models" in entry:
                dm = entry["default_models"]
                if _type_tag(dm) != "dict":
                    raise ValueError(f"{where}.default_models must be a JSON object")
                for k, v in dm.items():
                    if not isinstance(k, str) or not DEFAULT_MODEL_KEY_RE.fullmatch(k):
                        raise ValueError(f"{where}.default_models: invalid key {k!r}")
                    _check_non_blank_str(v, f"{where}.default_models.{k}")
        elif op == "set_harness_models":
            if not ({"op", "agent", "model_services"} <= keys <= {"op", "agent", "model_services", "default_models"}):
                raise ValueError(
                    f"{where}: 'set_harness_models' requires keys op, agent, model_services (and optional default_models)"
                )
            if not isinstance(entry["agent"], str) or not AGENT_NAME_RE.fullmatch(entry["agent"]):
                raise ValueError(f"{where}: invalid agent {entry['agent']!r}")
            _check_str_list(entry["model_services"], f"{where}.model_services")
            if not entry["model_services"]:
                raise ValueError(f"{where}.model_services must be a non-empty list")
            if "default_models" in entry:
                dm = entry["default_models"]
                if _type_tag(dm) != "dict":
                    raise ValueError(f"{where}.default_models must be a JSON object")
                for k, v in dm.items():
                    if not isinstance(k, str) or not DEFAULT_MODEL_KEY_RE.fullmatch(k):
                        raise ValueError(f"{where}.default_models: invalid key {k!r}")
                    _check_non_blank_str(v, f"{where}.default_models.{k}")
        elif op == "set_harness_setting":
            if keys != {"op", "agent", "key", "value"}:
                raise ValueError(f"{where}: 'set_harness_setting' requires exact keys op, agent, key, value")
            if not isinstance(entry["agent"], str) or not AGENT_NAME_RE.fullmatch(entry["agent"]):
                raise ValueError(f"{where}: invalid agent {entry['agent']!r}")
            if entry["key"] == LEGACY_AGENT_NATIVE_KEY:
                raise ValueError(f"{where}: {_legacy_agent_native_message()}")
            if entry["key"] not in HARNESS_SETTING_KEYS:
                raise ValueError(f"{where}: invalid setting key {entry['key']!r}; expected {sorted(HARNESS_SETTING_KEYS)}")
            if _type_tag(entry["value"]) != "dict":
                raise ValueError(f"{where}.value must be a JSON object")
            _check_finite_values(entry["value"], f"{where}.value")
        elif op == "clear_harness_setting":
            if keys != {"op", "agent", "key"}:
                raise ValueError(f"{where}: 'clear_harness_setting' requires exact keys op, agent, key")
            if not isinstance(entry["agent"], str) or not AGENT_NAME_RE.fullmatch(entry["agent"]):
                raise ValueError(f"{where}: invalid agent {entry['agent']!r}")
            if entry["key"] == LEGACY_AGENT_NATIVE_KEY:
                raise ValueError(f"{where}: {_legacy_agent_native_message()}")
            if entry["key"] not in HARNESS_SETTING_KEYS:
                raise ValueError(f"{where}: invalid setting key {entry['key']!r}; expected {sorted(HARNESS_SETTING_KEYS)}")
        elif op in ("add_mcp_server", "remove_mcp_server", "add_skill", "remove_skill"):
            if keys != {"op", "name"}:
                raise ValueError(f"{where}: {op!r} requires exact keys op, name")
            _check_non_blank_str(entry["name"], f"{where}.name")
            if op == "add_mcp_server" and len(entry["name"]) > MAX_MCP_SERVER_FQN_LEN:
                raise ValueError(
                    f"{where}.name ({entry['name']!r}) exceeds {MAX_MCP_SERVER_FQN_LEN} characters ({len(entry['name'])})"
                )
        elif op in ("set_mcp_servers", "set_skills"):
            if keys != {"op", "names"}:
                raise ValueError(f"{where}: {op!r} requires exact keys op, names")
            _check_str_list(entry["names"], f"{where}.names")
            if op == "set_mcp_servers":
                for nidx, nval in enumerate(entry["names"]):
                    if len(nval) > MAX_MCP_SERVER_FQN_LEN:
                        raise ValueError(
                            f"{where}.names[{nidx}] ({nval!r}) exceeds {MAX_MCP_SERVER_FQN_LEN} characters ({len(nval)})"
                        )
        elif op == "set_smart_defaults":
            if keys != {"op", "budget_id", "tiers"}:
                raise ValueError(f"{where}: 'set_smart_defaults' requires exact keys op, budget_id, tiers")
            _check_non_blank_str(entry["budget_id"], f"{where}.budget_id")
            if _type_tag(entry["tiers"]) != "list" or not entry["tiers"]:
                raise ValueError(f"{where}.tiers must be a non-empty list")
            _check_finite_values(entry["tiers"], f"{where}.tiers")
        elif op == "clear_smart_defaults":
            if keys != {"op"}:
                raise ValueError(f"{where}: 'clear_smart_defaults' allows only key op")
        else:
            raise ValueError(f"{where}: unsupported op {op!r}")

        validated.append(entry)
    return validated


def _find_enabled_agent_idx(cfg: dict[str, Any], agent: str) -> int | None:
    enabled = cfg.get("enabled_agents")
    if not isinstance(enabled, list):
        raise ValueError("coding-agent-config.json enabled_agents must be a list")
    matches = [i for i, e in enumerate(enabled) if isinstance(e, dict) and e.get("agent") == agent]
    if len(matches) > 1:
        raise ValueError(f"coding-agent-config.json has duplicate enabled_agents entries for {agent!r}")
    return matches[0] if matches else None


def _apply_coding_agent_config_op(cfg: dict[str, Any], op_entry: dict[str, Any]) -> None:
    op = op_entry["op"]
    if op == "set_default_agent":
        cfg["default_agent"] = op_entry["agent"]
        return

    if op == "enable_agent":
        agent = op_entry["agent"]
        if _find_enabled_agent_idx(cfg, agent) is not None:
            raise ValueError(f"agent {agent!r} is already enabled")
        agent_cfg: dict[str, Any] = {"models": {"model_services": list(op_entry["models"])}}
        if "default_models" in op_entry:
            agent_cfg["default_models"] = dict(op_entry["default_models"])
        cfg["enabled_agents"].append({"agent": agent, "config": agent_cfg})
        return

    if op == "disable_agent":
        agent = op_entry["agent"]
        idx = _find_enabled_agent_idx(cfg, agent)
        if idx is None:
            raise ValueError(f"agent {agent!r} is not enabled")
        del cfg["enabled_agents"][idx]
        return

    if op == "set_harness_models":
        agent = op_entry["agent"]
        idx = _find_enabled_agent_idx(cfg, agent)
        if idx is None:
            raise ValueError(f"agent {agent!r} is not enabled")
        agent_cfg = cfg["enabled_agents"][idx].setdefault("config", {})
        if not isinstance(agent_cfg, dict):
            raise ValueError(f"enabled_agents[{agent}].config must be a JSON object")
        models_obj = agent_cfg.setdefault("models", {})
        if not isinstance(models_obj, dict):
            raise ValueError(f"enabled_agents[{agent}].config.models must be a JSON object")
        models_obj["model_services"] = list(op_entry["model_services"])
        if "default_models" in op_entry:
            agent_cfg["default_models"] = dict(op_entry["default_models"])
        return

    if op == "set_harness_setting":
        agent = op_entry["agent"]
        idx = _find_enabled_agent_idx(cfg, agent)
        if idx is None:
            raise ValueError(f"agent {agent!r} is not enabled")
        agent_cfg = cfg["enabled_agents"][idx].setdefault("config", {})
        if not isinstance(agent_cfg, dict):
            raise ValueError(f"enabled_agents[{agent}].config must be a JSON object")
        agent_cfg[op_entry["key"]] = copy.deepcopy(op_entry["value"])
        return

    if op == "clear_harness_setting":
        agent = op_entry["agent"]
        idx = _find_enabled_agent_idx(cfg, agent)
        if idx is None:
            raise ValueError(f"agent {agent!r} is not enabled")
        agent_cfg = cfg["enabled_agents"][idx].get("config")
        key = op_entry["key"]
        if not isinstance(agent_cfg, dict) or key not in agent_cfg:
            raise ValueError(f"setting {key!r} is not present on {agent!r}")
        del agent_cfg[key]
        return

    if op == "add_mcp_server":
        mcp = cfg.setdefault("mcp_servers", {"names": []})
        if not isinstance(mcp, dict):
            raise ValueError("coding-agent-config.json mcp_servers must be a JSON object")
        names = mcp.setdefault("names", [])
        if not isinstance(names, list):
            raise ValueError("coding-agent-config.json mcp_servers.names must be a list")
        if op_entry["name"] not in names:
            names.append(op_entry["name"])
        return

    if op == "remove_mcp_server":
        mcp = cfg.get("mcp_servers")
        names = mcp.get("names") if isinstance(mcp, dict) else None
        if not isinstance(names, list) or op_entry["name"] not in names:
            raise ValueError(f"MCP server {op_entry['name']!r} is not present in mcp_servers.names")
        names.remove(op_entry["name"])
        return

    if op == "set_mcp_servers":
        cfg["mcp_servers"] = {"names": list(op_entry["names"])}
        return

    if op == "add_skill":
        skills = cfg.setdefault("skills", {"names": []})
        if not isinstance(skills, dict):
            raise ValueError("coding-agent-config.json skills must be a JSON object")
        names = skills.setdefault("names", [])
        if not isinstance(names, list):
            raise ValueError("coding-agent-config.json skills.names must be a list")
        if op_entry["name"] not in names:
            names.append(op_entry["name"])
        return

    if op == "remove_skill":
        skills = cfg.get("skills")
        names = skills.get("names") if isinstance(skills, dict) else None
        if not isinstance(names, list) or op_entry["name"] not in names:
            raise ValueError(f"skill {op_entry['name']!r} is not present in skills.names")
        names.remove(op_entry["name"])
        return

    if op == "set_skills":
        cfg["skills"] = {"names": list(op_entry["names"])}
        return

    if op == "set_smart_defaults":
        cfg["smart_defaults"] = {
            "budget_id": op_entry["budget_id"],
            "tiers": copy.deepcopy(op_entry["tiers"]),
        }
        return

    if op == "clear_smart_defaults":
        if "smart_defaults" not in cfg:
            raise ValueError("smart_defaults is not present in coding-agent-config.json")
        del cfg["smart_defaults"]
        return

    raise ValueError(f"unsupported op {op!r}")


def _run_edit_coding_agent_config(
    *,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str,
    note: str,
    ops: list[dict[str, Any]],
) -> dict[str, Any]:
    _ensure_harbor_path()
    import yaml

    rel_changes = _load_verified_changes_module(release)
    rel_cac = _load_verified_coding_agent_config_module(release)
    listing = (installed / "INPUTS").read_bytes() if (installed / "INPUTS").is_file() else None
    old_tree = rel_changes.read_tree(installed, env, listing)
    if listing is not None and rel_changes.manifest(old_tree) != listing:
        raise ValueError("installed inputs directory does not match its INPUTS manifest")
    if rel_changes.digest(old_tree) != installed_digest:
        raise ValueError(
            f"installed inputs digest mismatch: expected {installed_digest[:12]}, got {rel_changes.digest(old_tree)[:12]}"
        )

    defined_services = _load_anchored_model_services(release, env, installed_dir=installed)
    release_paths = rel_changes.release_paths_of(release)

    with tempfile.TemporaryDirectory(prefix="cap-edit-cac-") as tmp:
        edited = Path(tmp) / "edited"
        _copy_no_symlinks(installed, edited, skip_root_names={"INPUTS"})

        kit_path = edited / "config" / env / "kit.yaml"
        cfg_path = edited / "config" / env / "coding-agent-config.json"
        ks_path = edited / "config" / env / "kill-switch.json"
        if not kit_path.is_file():
            raise ValueError(f"installed inputs missing config/{env}/kit.yaml")
        if not cfg_path.is_file():
            raise ValueError(f"installed inputs missing config/{env}/coding-agent-config.json")

        old_kit_raw, old_kit = _read_plain_kit_yaml(kit_path, rel_changes)
        catalog = old_kit.get("catalog")
        if not isinstance(catalog, str) or not catalog.strip():
            raise ValueError("installed kit.yaml is missing a valid catalog")
        tf_section = old_kit.get("terraform") if isinstance(old_kit.get("terraform"), dict) else {}
        extra_services = [str(s) for s in (tf_section.get("extra_model_services") or [])]
        pilot_raw = tf_section.get("pilot_model_service_users")
        pilot_services = [str(k) for k in pilot_raw.keys()] if isinstance(pilot_raw, dict) else []

        ks_services: list[str] | None = None
        if ks_path.is_file():
            ks_doc = _json_loads_strict(ks_path.read_text(encoding="utf-8"), f"config/{env}/kill-switch.json")
            if isinstance(ks_doc, dict) and isinstance(ks_doc.get("killed_model_services"), list):
                ks_services = [str(x) for x in ks_doc["killed_model_services"]]

        old_cfg_text = cfg_path.read_text(encoding="utf-8")
        old_cfg = rel_cac.load_json_no_duplicates(old_cfg_text, label=f"config/{env}/coding-agent-config.json")
        if not isinstance(old_cfg, dict):
            raise ValueError(f"config/{env}/coding-agent-config.json must be a JSON object")

        new_cfg = copy.deepcopy(old_cfg)
        for op_entry in ops:
            _apply_coding_agent_config_op(new_cfg, op_entry)

        _refuse_direct_system_ai_models(new_cfg, old_cfg)

        # Validate the resulting config with the MANIFEST-verified release's coding_agent_config.py.
        cac_warnings: list[str] = []
        cac_errors = rel_cac.validate_coding_agent_config(
            new_cfg,
            env=env,
            catalog=catalog,
            extra_model_services=extra_services,
            defined_model_services=set(defined_services.keys()),
            pilot_model_services=pilot_services,
            codex_requirements_text=_read_codex_requirements_text(release),
            available_skills=_collect_available_skills(release_paths, edited),
            kill_switch_services=ks_services,
            warnings=cac_warnings,
        )
        if cac_errors:
            raise ValueError("; ".join(cac_errors))
        for w in cac_warnings:
            print(f"warning: {w}", file=sys.stderr)

        # Also check Codex backing templates for any Codex org model services.
        for entry in new_cfg.get("enabled_agents") or []:
            if not isinstance(entry, dict) or entry.get("agent") != "CODING_AGENT_CODEX":
                continue
            ec = entry.get("config") or {}
            codex_models = list((ec.get("models") or {}).get("model_services") or [])
            codex_models.extend((ec.get("default_models") or {}).values())
            expected_prefix = f"{catalog}.cap_gateway."
            for model in codex_models:
                if isinstance(model, str) and model.startswith(expected_prefix):
                    svc_short = model[len(expected_prefix):]
                    backing = defined_services.get(svc_short, "")
                    template_path = f"{CODEX_MODEL_TEMPLATE_PREFIX}{backing}{CODEX_MODEL_TEMPLATE_SUFFIX}"
                    if not backing or template_path not in release_paths:
                        raise ValueError(
                            f"Codex model service {svc_short!r} (backed by {backing or 'unknown model'}) "
                            "has no codex-models template in release MANIFEST"
                        )

        if not _strict_equal(new_cfg, old_cfg):
            rendered_cfg = _dump_json_preserving_format(new_cfg, old_cfg_text)
            cfg_path.write_text(rendered_cfg, encoding="utf-8")

        edited_kit_raw, edited_kit = _read_plain_kit_yaml(kit_path, rel_changes)
        if edited_kit_raw != old_kit_raw or not _strict_equal(old_kit, edited_kit):
            raise ValueError("edit_coding_agent_config must not modify kit.yaml")
        new_tree = rel_changes.read_tree(edited, env, listing)
        evals_cfg = (edited_kit.get("bundles") or {}).get("evals") if isinstance(edited_kit.get("bundles"), dict) else None
        eval_suite = (evals_cfg or {}).get("eval_suite") if isinstance(evals_cfg, dict) else None
        problems = rel_changes.check_kit_yaml(old_kit, edited_kit)
        problems += rel_changes.check_inputs(new_tree, env, release_paths, yaml.safe_load, eval_suite=eval_suite)
        if problems:
            raise ValueError("; ".join(problems))

        _check_tree_no_symlinks_and_bounds(edited, "edited_tree")

        summary = _invoke_changes_draft(
            release=release,
            installed=installed,
            edited=edited,
            out=out,
            env=env,
            change_id=change_id,
            base_release=base_release,
            installed_digest=installed_digest,
            note=note,
        )
        if cac_warnings:
            summary["warnings"] = cac_warnings
        return summary


def _is_cap_assistant_model(model: str) -> bool:
    """Return True if `model` references admin-only `cap_assistant` (with or without `[1m]`)."""
    base = model[:-4] if model.endswith("[1m]") else model
    short = base.split(".")[-1]
    return base == "cap_assistant" or base.endswith(".cap_gateway.cap_assistant") or short == "cap_assistant"


def _parse_offer_system_ai_model_payload(edits_json: str) -> dict[str, Any]:
    """Parse and strictly validate `edits_json` for `action='offer_system_ai_model'`."""
    _check_edits_json_size(edits_json)
    parsed = _json_loads_strict(edits_json, "edits_json")
    if not isinstance(parsed, dict):
        raise ValueError("edits_json for offer_system_ai_model must be a JSON object")

    allowed_keys = {"agent", "model", "acknowledged_risks"}
    if extra := sorted(set(parsed) - allowed_keys):
        raise ValueError(f"edits_json for offer_system_ai_model has unknown keys: {', '.join(extra)}")
    for req in ("agent", "model", "acknowledged_risks"):
        if req not in parsed:
            raise ValueError(f"edits_json for offer_system_ai_model is missing required key {req!r}")

    ack = parsed["acknowledged_risks"]
    if type(ack) is not bool or ack is not True:
        raise ValueError(
            "offer_system_ai_model requires acknowledged_risks=True (strict boolean True; default is no)"
        )

    agent = parsed["agent"]
    if (
        type(agent) is not str
        or _has_forbidden_config_chars(agent)
        or not AGENT_NAME_RE.fullmatch(agent)
        or agent not in ALLOWED_OFFER_AGENTS
    ):
        raise ValueError(f"invalid agent {agent!r}: expected one of {sorted(ALLOWED_OFFER_AGENTS)}")

    model = parsed["model"]
    if type(model) is not str:
        raise ValueError(f"invalid model: expected string, got {type(model).__name__}")
    if bad_cp := find_forbidden_config_unicode(model):
        raise ValueError(f"invalid model {model!r}: contains forbidden control or invisible character ({bad_cp})")
    _reject_path_meta(model, "model")
    if _is_cap_assistant_model(model):
        raise ValueError(
            f"invalid model {model!r}: cap_assistant is admin-only and forbidden in coding-agent-config.json"
        )
    if not OFFER_SYSTEM_AI_MODEL_RE.fullmatch(model):
        raise ValueError(f"invalid model {model!r}: expected ^system\\.ai\\.[A-Za-z0-9][A-Za-z0-9._-]{{0,127}}$")

    return {
        "agent": agent,
        "model": model,
        "acknowledged_risks": True,
    }


def _run_offer_system_ai_model(
    *,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str,
    note: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    if type(payload.get("acknowledged_risks")) is not bool or payload.get("acknowledged_risks") is not True:
        raise ValueError(
            "offer_system_ai_model requires acknowledged_risks=True (strict boolean True; default is no)"
        )
    _ensure_harbor_path()
    import yaml

    rel_changes = _load_verified_changes_module(release)
    rel_cac = _load_verified_coding_agent_config_module(release)
    listing = (installed / "INPUTS").read_bytes() if (installed / "INPUTS").is_file() else None
    old_tree = rel_changes.read_tree(installed, env, listing)
    if listing is not None and rel_changes.manifest(old_tree) != listing:
        raise ValueError("installed inputs directory does not match its INPUTS manifest")
    if rel_changes.digest(old_tree) != installed_digest:
        raise ValueError(
            f"installed inputs digest mismatch: expected {installed_digest[:12]}, got {rel_changes.digest(old_tree)[:12]}"
        )

    defined_services = _load_anchored_model_services(release, env, installed_dir=installed)
    release_paths = rel_changes.release_paths_of(release)

    with tempfile.TemporaryDirectory(prefix="cap-offer-sysai-") as tmp:
        edited = Path(tmp) / "edited"
        _copy_no_symlinks(installed, edited, skip_root_names={"INPUTS"})

        kit_path = edited / "config" / env / "kit.yaml"
        cfg_path = edited / "config" / env / "coding-agent-config.json"
        ks_path = edited / "config" / env / "kill-switch.json"
        if not kit_path.is_file():
            raise ValueError(f"installed inputs missing config/{env}/kit.yaml")
        if not cfg_path.is_file():
            raise ValueError(f"installed inputs missing config/{env}/coding-agent-config.json")

        old_kit_raw, old_kit = _read_plain_kit_yaml(kit_path, rel_changes)
        catalog = old_kit.get("catalog")
        if not isinstance(catalog, str) or not catalog.strip():
            raise ValueError("installed kit.yaml is missing a valid catalog")
        tf_section = old_kit.get("terraform") if isinstance(old_kit.get("terraform"), dict) else {}
        extra_services = [str(s) for s in (tf_section.get("extra_model_services") or [])]

        ks_services: list[str] | None = None
        if ks_path.is_file():
            ks_doc = _json_loads_strict(ks_path.read_text(encoding="utf-8"), f"config/{env}/kill-switch.json")
            if isinstance(ks_doc, dict) and isinstance(ks_doc.get("killed_model_services"), list):
                ks_services = [str(x) for x in ks_doc["killed_model_services"]]

        old_cfg_text = cfg_path.read_text(encoding="utf-8")
        old_cfg = rel_cac.load_json_no_duplicates(old_cfg_text, label=f"config/{env}/coding-agent-config.json")
        if not isinstance(old_cfg, dict):
            raise ValueError(f"config/{env}/coding-agent-config.json must be a JSON object")

        new_cfg = copy.deepcopy(old_cfg)
        agent = payload["agent"]
        model = payload["model"]

        idx = _find_enabled_agent_idx(new_cfg, agent)
        if idx is None:
            raise ValueError(f"agent {agent!r} is not enabled in coding-agent-config.json")

        agent_entry = new_cfg["enabled_agents"][idx]
        agent_cfg = agent_entry.setdefault("config", {})
        if not isinstance(agent_cfg, dict):
            raise ValueError(f"enabled_agents[{agent}].config must be a JSON object")
        models_obj = agent_cfg.setdefault("models", {})
        if not isinstance(models_obj, dict):
            raise ValueError(f"enabled_agents[{agent}].config.models must be a JSON object")
        raw_existing_services = models_obj.get("model_services")
        if raw_existing_services is None:
            existing_services: list[str] = []
        else:
            _check_str_list(raw_existing_services, f"enabled_agents[{agent}].config.models.model_services")
            existing_services = list(raw_existing_services)

        if model in existing_services:
            raise ValueError(f"{model!r} is already listed; nothing to draft")
        new_model_services = [*existing_services, model]
        if len(new_model_services) > MAX_EDITS_OPS:
            raise ValueError(
                f"enabled_agents[{agent}].config.models.model_services has {len(new_model_services)} entries; max is {MAX_EDITS_OPS}"
            )
        models_obj["model_services"] = new_model_services

        cac_warnings: list[str] = []
        cac_errors = rel_cac.validate_coding_agent_config(
            new_cfg,
            env=env,
            catalog=catalog,
            extra_model_services=extra_services,
            defined_model_services=set(defined_services.keys()),
            codex_requirements_text=_read_codex_requirements_text(release),
            available_skills=_collect_available_skills(release_paths, edited),
            kill_switch_services=ks_services,
            warnings=cac_warnings,
        )
        if cac_errors:
            raise ValueError("; ".join(cac_errors))

        # Static checks skip direct system.ai.* entries (change.md:251) and check org-service Codex templates only.
        for entry in new_cfg.get("enabled_agents") or []:
            if not isinstance(entry, dict) or entry.get("agent") != "CODING_AGENT_CODEX":
                continue
            ec = entry.get("config") or {}
            codex_models = list((ec.get("models") or {}).get("model_services") or [])
            codex_models.extend((ec.get("default_models") or {}).values())
            expected_prefix = f"{catalog}.cap_gateway."
            for m in codex_models:
                if isinstance(m, str) and m.startswith(expected_prefix):
                    svc_short = m[len(expected_prefix):]
                    backing = defined_services.get(svc_short, "")
                    template_path = f"{CODEX_MODEL_TEMPLATE_PREFIX}{backing}{CODEX_MODEL_TEMPLATE_SUFFIX}"
                    if not backing or template_path not in release_paths:
                        raise ValueError(
                            f"Codex model service {svc_short!r} (backed by {backing or 'unknown model'}) "
                            "has no codex-models template in release MANIFEST"
                        )

        if not _strict_equal(new_cfg, old_cfg):
            rendered_cfg = _dump_json_preserving_format(new_cfg, old_cfg_text)
            cfg_path.write_text(rendered_cfg, encoding="utf-8")

        edited_kit_raw, edited_kit = _read_plain_kit_yaml(kit_path, rel_changes)
        if edited_kit_raw != old_kit_raw or not _strict_equal(old_kit, edited_kit):
            raise ValueError("offer_system_ai_model must not modify kit.yaml")
        new_tree = rel_changes.read_tree(edited, env, listing)
        evals_cfg = (
            (edited_kit.get("bundles") or {}).get("evals")
            if isinstance(edited_kit.get("bundles"), dict)
            else None
        )
        eval_suite = (evals_cfg or {}).get("eval_suite") if isinstance(evals_cfg, dict) else None
        problems = rel_changes.check_kit_yaml(old_kit, edited_kit)
        problems += rel_changes.check_inputs(new_tree, env, release_paths, yaml.safe_load, eval_suite=eval_suite)
        if problems:
            raise ValueError("; ".join(problems))

        _check_tree_no_symlinks_and_bounds(edited, "edited_tree")

        summary = _invoke_changes_draft(
            release=release,
            installed=installed,
            edited=edited,
            out=out,
            env=env,
            change_id=change_id,
            base_release=base_release,
            installed_digest=installed_digest,
            note=note,
        )
        combined_warnings = [
            *OFFER_SYSTEM_AI_WARNINGS,
            *(w for w in cac_warnings if w not in OFFER_SYSTEM_AI_WARNINGS),
        ]
        for w in combined_warnings:
            print(f"warning: {w}", file=sys.stderr)
        summary["warnings"] = combined_warnings
        return summary


def _check_no_invisible_or_control(value: str, label: str, *, allow_newline: bool = False) -> None:
    """Refuse C0/C1 control characters, Unicode Cf/Co (all planes), Tag U+E0000..U+E007F, U+2028/U+2029, and BOM."""
    for ch in value:
        code = ord(ch)
        if allow_newline and ch == "\n":
            continue
        cat = unicodedata.category(ch)
        if cat in ("Cc", "Cf", "Co") or (0xE0000 <= code <= 0xE007F) or code in (0x2028, 0x2029, 0xFEFF):
            raise ValueError(f"{label} contains forbidden control or invisible Unicode character U+{code:04X}")


def _check_finite_number(value: Any, label: str, *, positive: bool = False) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{label} must be a finite number")
    num = float(value)
    if positive and num <= 0:
        raise ValueError(f"{label} must be a positive number (> 0)")
    if not positive and num < 0:
        raise ValueError(f"{label} must be a non-negative number (>= 0)")
    return num


def _check_price_model_key(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value:
        raise ValueError(f"{label} must be a non-empty string")
    _check_no_invisible_or_control(value, label)
    if ".." in value or not PRICE_MODEL_KEY_RE.fullmatch(value) or YAML_UNSAFE_KEY_RE.fullmatch(value):
        raise ValueError(f"{label} {value!r} is not a valid model/service key")
    return value


def _parse_edit_prices_payload(edits_json: str) -> list[dict[str, Any]]:
    _check_edits_json_size(edits_json)
    raw = _json_loads_strict(edits_json, "edits_json")
    if not isinstance(raw, list) or not raw:
        raise ValueError("edits_json for edit_prices must be a non-empty JSON array of operations")
    if len(raw) > MAX_EDITS_OPS:
        raise ValueError(f"edits_json exceeds {MAX_EDITS_OPS} operations ({len(raw)})")

    ops: list[dict[str, Any]] = []
    for idx, item in enumerate(raw):
        where = f"edits[{idx}]"
        if not isinstance(item, dict):
            raise ValueError(f"{where} must be a JSON object")
        op = item.get("op")
        if op == "set_price":
            unknown = sorted(set(item) - PRICE_SET_ALLOWED_KEYS)
            if unknown:
                raise ValueError(f"{where} has unknown keys: {', '.join(unknown)}")
            model = _check_price_model_key(item.get("model"), f"{where}.model")
            inp = _check_finite_number(item.get("input_per_1m_usd"), f"{where}.input_per_1m_usd", positive=True)
            out = _check_finite_number(item.get("output_per_1m_usd"), f"{where}.output_per_1m_usd", positive=True)
            raw_cache = item.get("cache_read_per_1m_usd", 0.0)
            cache_read = 0.0 if raw_cache is None else _check_finite_number(raw_cache, f"{where}.cache_read_per_1m_usd", positive=False)
            kind = item.get("kind")
            if not isinstance(kind, str) or kind not in PRICE_KINDS:
                raise ValueError(f"{where}.kind is required and must be 'list' or 'fitted'")
            source = item.get("source")
            if not isinstance(source, str) or not source.strip():
                raise ValueError(f"{where}.source must be a non-empty string")
            _check_no_invisible_or_control(source, f"{where}.source")
            if len(source) > MAX_PRICE_SOURCE_LEN:
                raise ValueError(f"{where}.source exceeds {MAX_PRICE_SOURCE_LEN} characters")
            ops.append({
                "op": "set_price",
                "model": model,
                "input_per_1m_usd": inp,
                "output_per_1m_usd": out,
                "cache_read_per_1m_usd": cache_read,
                "kind": kind,
                "source": source.strip(),
            })
        elif op == "remove_price":
            unknown = sorted(set(item) - PRICE_REMOVE_ALLOWED_KEYS)
            if unknown:
                raise ValueError(f"{where} has unknown keys: {', '.join(unknown)}")
            model = _check_price_model_key(item.get("model"), f"{where}.model")
            ops.append({"op": "remove_price", "model": model})
        else:
            raise ValueError(f"{where}.op must be 'set_price' or 'remove_price'")
    return ops


def _run_edit_prices(
    *,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str,
    note: str,
    ops: list[dict[str, Any]],
) -> dict[str, Any]:
    _ensure_harbor_path()
    import yaml
    import gate
    from cap_harbor import plain_yaml

    with tempfile.TemporaryDirectory(prefix="cap-draft-prices-") as tmp:
        edited = Path(tmp) / "edited"
        _copy_no_symlinks(installed, edited)

        envs_dir = edited / "evals" / "harbor" / "envs" / env
        envs_dir.mkdir(parents=True, exist_ok=True)
        prices_path = _check_contained(envs_dir, envs_dir / "prices.yaml", "prices_path")

        if prices_path.exists():
            raw_text = prices_path.read_text(encoding="utf-8")
            if problems := plain_yaml.problems(raw_text):
                raise ValueError(f"installed prices.yaml is not plain YAML: {'; '.join(problems)}")
            _check_no_invisible_or_control(raw_text, "installed prices.yaml", allow_newline=True)
            loaded = yaml.safe_load(raw_text)
            if loaded is None:
                doc: dict[str, Any] = {}
            elif isinstance(loaded, dict):
                doc = dict(loaded)
            else:
                raise ValueError("installed prices.yaml must be a YAML mapping")
        else:
            doc = {}

        for op_entry in ops:
            model = op_entry["model"]
            if op_entry["op"] == "set_price":
                doc[model] = {
                    "input": op_entry["input_per_1m_usd"],
                    "cache_read": op_entry["cache_read_per_1m_usd"],
                    "output": op_entry["output_per_1m_usd"],
                    "kind": op_entry["kind"],
                    "source": op_entry["source"],
                }
            else:
                if model not in doc:
                    raise ValueError(f"cannot remove_price: {model!r} is not in prices.yaml")
                del doc[model]

        sorted_doc: dict[str, dict[str, Any]] = {}
        for k in sorted(doc):
            if not isinstance(k, str):
                raise ValueError(f"installed prices.yaml has non-string model key {k!r}")
            entry = doc[k]
            if not isinstance(entry, dict):
                raise ValueError(f"installed prices.yaml entry {k!r} must be a mapping")
            missing_keys = [
                req for req in ("input", "cache_read", "output", "kind", "source") if req not in entry
            ]
            if missing_keys:
                raise ValueError(
                    f"installed prices.yaml entry {k!r} is missing required keys: {', '.join(missing_keys)}"
                )
            entry_kind = entry["kind"]
            if not isinstance(entry_kind, str) or entry_kind not in PRICE_KINDS:
                raise ValueError(f"installed prices.yaml entry {k!r} has invalid kind {entry_kind!r}")
            entry_source = entry["source"]
            if not isinstance(entry_source, str) or not entry_source.strip():
                raise ValueError(f"installed prices.yaml entry {k!r} has empty or invalid source")
            sorted_doc[k] = {
                "input": _check_finite_number(entry["input"], f"prices.yaml[{k!r}].input", positive=True),
                "cache_read": _check_finite_number(entry["cache_read"], f"prices.yaml[{k!r}].cache_read", positive=False),
                "output": _check_finite_number(entry["output"], f"prices.yaml[{k!r}].output", positive=True),
                "kind": entry_kind,
                "source": entry_source,
            }
        rendered = dump_plain_yaml(sorted_doc) if sorted_doc else "{}\n"
        if problems := plain_yaml.problems(rendered):
            raise ValueError(f"rendered prices.yaml is not plain YAML: {'; '.join(problems)}")
        prices_path.write_text(rendered, encoding="utf-8")
        gate.load_prices(prices_path)

        return _invoke_changes_draft(
            release=release,
            installed=installed,
            edited=edited,
            out=out,
            env=env,
            change_id=change_id,
            base_release=base_release,
            installed_digest=installed_digest or None,
            note=note,
        )


def _check_safe_text(value: Any, label: str, *, max_len: int = 256) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{label} must be a non-empty string")
    _check_no_invisible_or_control(value, label)
    if len(value) > max_len:
        raise ValueError(f"{label} exceeds {max_len} characters")
    return value


def _check_suite_task_path(raw: Any, label: str) -> str:
    if not isinstance(raw, str) or not raw:
        raise ValueError(f"{label} must be a non-empty string")
    _check_no_invisible_or_control(raw, label)
    if ":" in raw or raw.startswith("/") or "\\" in raw:
        raise ValueError(f"{label} {raw!r} must be a relative path from {EVAL_CODE_DIR} with no scheme or backslashes")
    resolved = posixpath.normpath(posixpath.join(EVAL_CODE_DIR, raw))
    plain = posixpath.relpath(resolved, EVAL_CODE_DIR)
    if raw != plain:
        raise ValueError(f"{label} {raw!r} must be written as shortest relative path {plain!r}")
    if not any(resolved.startswith(r) for r in EVAL_TASK_ROOTS):
        raise ValueError(f"{label} {raw!r} resolves to {resolved}, outside allowed task folders")
    return raw


def _parse_edit_eval_suite_payload(edits_json: str) -> dict[str, Any]:
    _check_edits_json_size(edits_json)
    raw = _json_loads_strict(edits_json, "edits_json")
    if not isinstance(raw, dict):
        raise ValueError("edits_json for edit_eval_suite must be a JSON object")
    unknown = sorted(set(raw) - EDIT_EVAL_SUITE_ALLOWED_KEYS)
    if unknown:
        raise ValueError(f"edits_json for edit_eval_suite has unknown keys: {', '.join(unknown)}")

    suite_name = raw.get("suite_name")
    if not isinstance(suite_name, str):
        raise ValueError("suite_name is required and must be a string")
    _check_no_invisible_or_control(suite_name, "suite_name")
    _check_regex(SUITE_NAME_RE, suite_name, "suite_name")

    suite_raw = raw.get("suite")
    profile_raw = raw.get("profile")
    if suite_raw is None and profile_raw is None:
        raise ValueError("edit_eval_suite requires at least one of 'suite' or 'profile'")

    clean_suite: dict[str, Any] | None = None
    if suite_raw is not None:
        if not isinstance(suite_raw, dict):
            raise ValueError("suite must be a JSON object")
        bad_suite_keys = sorted(set(suite_raw) - EVAL_SUITE_KEYS)
        if bad_suite_keys:
            raise ValueError(f"suite has disallowed keys: {', '.join(bad_suite_keys)}")

        clean_suite = {}
        tasks_raw = suite_raw.get("tasks")
        datasets_raw = suite_raw.get("datasets")
        if tasks_raw is not None:
            if not isinstance(tasks_raw, list):
                raise ValueError("suite.tasks must be a list")
            if len(tasks_raw) > MAX_SUITE_TASKS:
                raise ValueError(f"suite.tasks exceeds {MAX_SUITE_TASKS} entries")
            clean_tasks: list[dict[str, str]] = []
            for i, t in enumerate(tasks_raw):
                where = f"suite.tasks[{i}]"
                if not isinstance(t, dict) or set(t) - EVAL_TASK_KEYS or len(set(t) & EVAL_TASK_KEYS) != 1:
                    raise ValueError(f"{where} must have exactly one of 'path' or 'name' and no other keys")
                if "name" in t:
                    name = _check_safe_text(t["name"], f"{where}.name")
                    if ".." in name or not EVAL_HUB_NAME_RE.fullmatch(name):
                        raise ValueError(f"{where}.name {name!r} must match <org>/<name>")
                    clean_tasks.append({"name": name})
                else:
                    clean_tasks.append({"path": _check_suite_task_path(t["path"], f"{where}.path")})
            clean_suite["tasks"] = clean_tasks

        if datasets_raw is not None:
            if not isinstance(datasets_raw, list):
                raise ValueError("suite.datasets must be a list")
            if len(datasets_raw) > MAX_SUITE_DATASETS:
                raise ValueError(f"suite.datasets exceeds {MAX_SUITE_DATASETS} entries")
            clean_datasets: list[dict[str, Any]] = []
            for i, d in enumerate(datasets_raw):
                where = f"suite.datasets[{i}]"
                if not isinstance(d, dict) or set(d) - EVAL_DATASET_KEYS:
                    raise ValueError(f"{where} has unknown keys (allowed: name, version, task_names)")
                ds_name = _check_safe_text(d.get("name"), f"{where}.name")
                if ".." in ds_name or not (EVAL_REGISTRY_NAME_RE.fullmatch(ds_name) or EVAL_HUB_NAME_RE.fullmatch(ds_name)):
                    raise ValueError(f"{where}.name {ds_name!r} is not a valid registry or <org>/<name> dataset")
                entry: dict[str, Any] = {"name": ds_name}
                if "version" in d and d["version"] is not None:
                    entry["version"] = _check_safe_text(d["version"], f"{where}.version", max_len=64)
                if "task_names" in d and d["task_names"] is not None:
                    tn = d["task_names"]
                    if not isinstance(tn, list) or not tn:
                        raise ValueError(f"{where}.task_names must be a non-empty list of strings")
                    entry["task_names"] = [_check_safe_text(n, f"{where}.task_names[{j}]") for j, n in enumerate(tn)]
                clean_datasets.append(entry)
            clean_suite["datasets"] = clean_datasets

        if not clean_suite.get("tasks") and not clean_suite.get("datasets"):
            raise ValueError("suite must include at least one task or dataset")

        if "environment" in suite_raw and suite_raw["environment"] is not None:
            env_cfg = suite_raw["environment"]
            if not isinstance(env_cfg, dict) or set(env_cfg) - EVAL_ENVIRONMENT_KEYS:
                raise ValueError("suite.environment may only contain 'force_build'")
            fb = env_cfg.get("force_build", False)
            if type(fb) is not bool:
                raise ValueError("suite.environment.force_build must be a boolean")
            clean_suite["environment"] = {"force_build": fb}

    clean_profile: dict[str, Any] | None = None
    if profile_raw is not None:
        if not isinstance(profile_raw, dict):
            raise ValueError("profile must be a JSON object")
        bad_profile_keys = sorted(set(profile_raw) - EVAL_PROFILE_KEYS)
        if bad_profile_keys:
            raise ValueError(f"profile has disallowed keys: {', '.join(bad_profile_keys)}")

        clean_profile = {}
        if "work_types" in profile_raw and profile_raw["work_types"] is not None:
            wt_raw = profile_raw["work_types"]
            if not isinstance(wt_raw, dict):
                raise ValueError("profile.work_types must be a JSON object")
            clean_wt: dict[str, Any] = {}
            for wt_name, wt_spec in wt_raw.items():
                if not isinstance(wt_name, str) or not wt_name.strip():
                    raise ValueError("profile.work_types keys must be non-empty strings")
                _check_no_invisible_or_control(wt_name, f"profile.work_types[{wt_name!r}]")
                if wt_name == "unassigned":
                    raise ValueError("'unassigned' is reserved by the gate; pick another work_type name")
                if YAML_UNSAFE_KEY_RE.fullmatch(wt_name):
                    raise ValueError(f"work_type name {wt_name!r} is a reserved YAML keyword")
                if not isinstance(wt_spec, dict) or set(wt_spec) - EVAL_WORK_TYPE_KEYS:
                    raise ValueError(f"profile.work_types.{wt_name} may only contain 'weight' and 'tasks'")
                raw_w = wt_spec.get("weight", 1)
                weight = 1.0 if raw_w is None else _check_finite_number(raw_w, f"profile.work_types.{wt_name}.weight", positive=True)
                raw_tasks = wt_spec.get("tasks", [])
                if not isinstance(raw_tasks, list):
                    raise ValueError(f"profile.work_types.{wt_name}.tasks must be a list of strings")
                wt_tasks = [_check_safe_text(p, f"profile.work_types.{wt_name}.tasks[{j}]") for j, p in enumerate(raw_tasks)]
                clean_wt[wt_name] = {"weight": weight, "tasks": wt_tasks}
            clean_profile["work_types"] = clean_wt

        for list_key in ("anchors", "canaries"):
            if list_key in profile_raw and profile_raw[list_key] is not None:
                items = profile_raw[list_key]
                if not isinstance(items, list):
                    raise ValueError(f"profile.{list_key} must be a list of strings")
                clean_profile[list_key] = [_check_safe_text(p, f"profile.{list_key}[{j}]") for j, p in enumerate(items)]
        clean_profile.setdefault("anchors", [])

        if "mcp_read_only_tools" in profile_raw and profile_raw["mcp_read_only_tools"] is not None:
            raw_mcp_tools = profile_raw["mcp_read_only_tools"]
            if not isinstance(raw_mcp_tools, list):
                raise ValueError("profile.mcp_read_only_tools must be a list of '<service-slug>.<tool>' strings")
            from cap_harbor.mcp_extract import parse_read_only_tools

            cleaned_tools = [_check_safe_text(p, f"profile.mcp_read_only_tools[{j}]") for j, p in enumerate(raw_mcp_tools)]
            parse_read_only_tools(cleaned_tools)
            clean_profile["mcp_read_only_tools"] = cleaned_tools

        for num_key in ("max_context_increase", "max_initial_context_increase"):
            if num_key in profile_raw and profile_raw[num_key] is not None:
                clean_profile[num_key] = _check_finite_number(profile_raw[num_key], f"profile.{num_key}", positive=False)

        if "margin" in profile_raw and profile_raw["margin"] is not None:
            m = _check_finite_number(profile_raw["margin"], "profile.margin", positive=True)
            if not (MIN_PROFILE_MARGIN <= m < 1.0):
                raise ValueError("profile.margin must be between 0.001 (inclusive) and 1 (exclusive)")
            clean_profile["margin"] = m

        if "margin_rationale" in profile_raw and profile_raw["margin_rationale"] is not None:
            mr = _check_safe_text(profile_raw["margin_rationale"], "profile.margin_rationale", max_len=300)
            if not mr.strip():
                raise ValueError("profile.margin_rationale must be a non-empty string (<= 300 chars)")
            clean_profile["margin_rationale"] = mr.strip()

        for unit_key in ("target_gain", "power"):
            if unit_key in profile_raw and profile_raw[unit_key] is not None:
                v = _check_finite_number(profile_raw[unit_key], f"profile.{unit_key}", positive=True)
                if not (0.0 < v < 1.0):
                    raise ValueError(f"profile.{unit_key} must be between 0 (exclusive) and 1 (exclusive)")
                clean_profile[unit_key] = v

        if "pre_registration_digest" in profile_raw and profile_raw["pre_registration_digest"] is not None:
            prd = profile_raw["pre_registration_digest"]
            if _type_tag(prd) != "str" or not SHA256_RE.fullmatch(prd):
                raise ValueError("profile.pre_registration_digest must be a 64-character lowercase hex SHA-256")
            clean_profile["pre_registration_digest"] = prd

        if "suite_role" in profile_raw and profile_raw["suite_role"] is not None:
            sr = profile_raw["suite_role"]
            if not isinstance(sr, str) or sr not in EVAL_SUITE_ROLES:
                raise ValueError("profile.suite_role must be value, guard, diagnostic, or targeted")
            clean_profile["suite_role"] = sr

        if "sample_manifest" in profile_raw and profile_raw["sample_manifest"] is not None:
            sm = profile_raw["sample_manifest"]
            if not isinstance(sm, dict):
                raise ValueError("profile.sample_manifest must be a mapping")
            clean_profile["sample_manifest"] = sm

        if "kind" in profile_raw:
            k = profile_raw["kind"]
            if not isinstance(k, str) or k not in EVAL_PROFILE_KINDS:
                raise ValueError("profile.kind must be 'capability' or 'regression'")
            clean_profile["kind"] = k

    return {
        "suite_name": suite_name,
        "suite": clean_suite,
        "profile": clean_profile,
    }


GATE_WEAKENING_PREFIX = "This weakens the gate:"
GATE_WEAKENING_REGRESSION_NOTE = "Safe and Better can't be shown; regression suites only catch Worse and Broken"


def _format_gate_number(val: float) -> str:
    formatted = f"{val:.12f}".rstrip("0").rstrip(".")
    return formatted or "0"


def detect_gate_weakening_warnings(
    old_profile: dict[str, Any] | None,
    new_profile: dict[str, Any] | None,
) -> list[str]:
    """Detect profile edits that skip or loosen quality gating in gate.py:43 (raising/removing margin or setting kind to regression)."""
    old_doc = old_profile if isinstance(old_profile, dict) else {}
    raw_old_margin = old_doc.get("margin")
    old_margin = (
        float(raw_old_margin)
        if not isinstance(raw_old_margin, bool)
        and isinstance(raw_old_margin, (int, float))
        and math.isfinite(raw_old_margin)
        else None
    )
    raw_new_margin = new_profile.get("margin") if isinstance(new_profile, dict) else None
    new_margin = (
        float(raw_new_margin)
        if not isinstance(raw_new_margin, bool)
        and isinstance(raw_new_margin, (int, float))
        and math.isfinite(raw_new_margin)
        else None
    )

    raw_old_kind = old_doc.get("kind")
    old_kind = raw_old_kind.strip() if isinstance(raw_old_kind, str) and raw_old_kind.strip() else "capability"
    raw_new_kind = new_profile.get("kind") if isinstance(new_profile, dict) else None
    new_kind = raw_new_kind.strip() if isinstance(raw_new_kind, str) and raw_new_kind.strip() else "capability"

    warnings: list[str] = []
    if old_margin is not None and new_margin is None:
        warnings.append(f"{GATE_WEAKENING_PREFIX} margin {_format_gate_number(old_margin)} → none")
    elif old_margin is not None and new_margin is not None and new_margin > old_margin:
        warnings.append(
            f"{GATE_WEAKENING_PREFIX} margin {_format_gate_number(old_margin)} → {_format_gate_number(new_margin)}"
        )
    if new_kind == "regression" and old_kind != "regression":
        warnings.append(f"{GATE_WEAKENING_PREFIX} kind {old_kind} → regression — {GATE_WEAKENING_REGRESSION_NOTE}")
    return warnings


def _unproven_tasks_in_suite(edited: Path, suite_path: Path) -> list[str]:
    """Return task paths listed in `suite_path` whose `task.toml` marks `[metadata].proof_status == 'not_proven'`."""
    import tomllib
    import yaml

    if not suite_path.is_file():
        return []
    doc = yaml.safe_load(suite_path.read_text(encoding="utf-8"))
    if not isinstance(doc, dict) or not isinstance(doc.get("tasks"), list):
        return []
    harbor_root = edited / "evals" / "harbor"
    unproven: list[str] = []
    for item in doc["tasks"]:
        rel = item.get("path") if isinstance(item, dict) else None
        if not isinstance(rel, str) or not rel.strip():
            continue
        toml_path = harbor_root / rel / "task.toml"
        if not toml_path.is_file() or toml_path.is_symlink():
            continue
        try:
            cfg = tomllib.loads(toml_path.read_text(encoding="utf-8"))
        except Exception:
            continue
        meta = cfg.get("metadata")
        if isinstance(meta, dict) and str(meta.get("proof_status") or "").strip().lower() == "not_proven":
            unproven.append(rel)
    return unproven


def _run_edit_eval_suite(
    *,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str,
    note: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    _ensure_harbor_path()
    import gate
    import yaml
    from cap_harbor import plain_yaml

    suite_name = payload["suite_name"]
    gate_weakening_warnings: list[str] = []
    with tempfile.TemporaryDirectory(prefix="cap-draft-suite-") as tmp:
        edited = Path(tmp) / "edited"
        _copy_no_symlinks(installed, edited)

        suites_dir = edited / "evals" / "harbor" / "envs" / env / "suites"
        suites_dir.mkdir(parents=True, exist_ok=True)

        if payload["suite"] is not None:
            suite_path = _check_contained(suites_dir, suites_dir / f"{suite_name}.yaml", "suite_path")
            rendered_suite = dump_plain_yaml(payload["suite"])
            if problems := plain_yaml.problems(rendered_suite):
                raise ValueError(f"rendered {suite_path.name} is not plain YAML: {'; '.join(problems)}")
            suite_path.write_text(rendered_suite, encoding="utf-8")

        profile_path = _check_contained(suites_dir, suites_dir / f"{suite_name}.profile.yaml", "profile_path")
        from cap_harbor import adopt_benchmark

        if payload["profile"] is not None:
            old_profile: dict[str, Any] | None = None
            if profile_path.is_file():
                old_raw_text = profile_path.read_text(encoding="utf-8")
                if problems := plain_yaml.problems(old_raw_text):
                    raise ValueError(f"installed {profile_path.name} is not plain YAML: {'; '.join(problems)}")
                loaded_old = yaml.safe_load(old_raw_text)
                if isinstance(loaded_old, dict):
                    old_profile = loaded_old
            profile_to_write = dict(payload["profile"])
            profile_to_write.setdefault("anchors", [])
            if old_profile is None and "margin" not in profile_to_write and profile_to_write.get("kind") != "regression":
                profile_to_write["margin"] = adopt_benchmark.DEFAULT_MARGIN
            if "margin" in profile_to_write and "margin_rationale" not in profile_to_write:
                profile_to_write["margin_rationale"] = adopt_benchmark.default_margin_rationale(float(profile_to_write["margin"]))
            gate_weakening_warnings = detect_gate_weakening_warnings(old_profile, profile_to_write)
            rendered_profile = dump_plain_yaml(profile_to_write) if profile_to_write else "{}\n"
            if problems := plain_yaml.problems(rendered_profile):
                raise ValueError(f"rendered {profile_path.name} is not plain YAML: {'; '.join(problems)}")
            profile_path.write_text(rendered_profile, encoding="utf-8")
            gate.load_profile(profile_path)
        elif payload["suite"] is not None and not profile_path.is_file():
            default_profile = {
                "anchors": [],
                "margin": adopt_benchmark.DEFAULT_MARGIN,
                "margin_rationale": adopt_benchmark.default_margin_rationale(adopt_benchmark.DEFAULT_MARGIN),
            }
            rendered_profile = dump_plain_yaml(default_profile)
            if problems := plain_yaml.problems(rendered_profile):
                raise ValueError(f"rendered {profile_path.name} is not plain YAML: {'; '.join(problems)}")
            profile_path.write_text(rendered_profile, encoding="utf-8")
            gate.load_profile(profile_path)

        final_suite_path = _check_contained(suites_dir, suites_dir / f"{suite_name}.yaml", "suite_path")
        if unproven_paths := _unproven_tasks_in_suite(edited, final_suite_path):
            kit_path = edited / "config" / env / "kit.yaml"
            active_eval_suite = "suites/calibrated.yaml"
            if kit_path.is_file():
                kit_doc = yaml.safe_load(kit_path.read_text(encoding="utf-8")) or {}
                ev_cfg = (kit_doc.get("bundles") or {}).get("evals") if isinstance(kit_doc.get("bundles"), dict) else None
                if isinstance(ev_cfg, dict) and isinstance(ev_cfg.get("eval_suite"), str) and ev_cfg["eval_suite"].strip():
                    active_eval_suite = ev_cfg["eval_suite"].strip()
            norm_active = active_eval_suite.lstrip("./")
            if norm_active in (f"envs/{env}/suites/{suite_name}.yaml", f"suites/{suite_name}.yaml"):
                raise ValueError(
                    f"cannot keep unproven uploaded task(s) {', '.join(unproven_paths)} in active eval_suite {active_eval_suite!r} "
                    f"({adopt_benchmark.PROVE_UPLOADED_GUIDANCE})"
                )
            if not profile_path.is_file():
                raise ValueError(
                    f"suite {suite_name!r} with unproven uploaded task(s) {', '.join(unproven_paths)} requires a non-gating diagnostic profile "
                    f"({adopt_benchmark.PROVE_UPLOADED_GUIDANCE})"
                )
            final_prof = yaml.safe_load(profile_path.read_text(encoding="utf-8")) or {}
            adopt_benchmark.assert_unproven_suite_allowed(final_prof, suite_name=suite_name)

        drafted = _invoke_changes_draft(
            release=release,
            installed=installed,
            edited=edited,
            out=out,
            env=env,
            change_id=change_id,
            base_release=base_release,
            installed_digest=installed_digest or None,
            note=note,
        )
        return {**drafted, "gate_weakening_warnings": gate_weakening_warnings}


def _parse_draft_environment_image_payload(edits_json: str) -> dict[str, Any]:
    """Validate and normalize edits_json for action='draft_environment_image'."""
    if not isinstance(edits_json, str) or not edits_json.strip():
        raise ValueError("edits_json is required for action='draft_environment_image'")
    if len(edits_json.encode("utf-8")) > MAX_EDITS_BYTES:
        raise ValueError(f"edits_json exceeds {MAX_EDITS_BYTES} byte limit for draft_environment_image")
    try:
        raw = json.loads(edits_json)
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid edits_json for draft_environment_image: {exc.msg}") from None
    if not isinstance(raw, dict):
        raise ValueError("edits_json for draft_environment_image must be a JSON object")

    mode = raw.get("mode")
    if mode not in ("set_image", "remove_image"):
        raise ValueError("draft_environment_image mode must be 'set_image' or 'remove_image'")

    slug = raw.get("slug")
    if not isinstance(slug, str) or not SAFE_ID_RE.fullmatch(slug):
        raise ValueError("draft_environment_image slug must match ^[a-z0-9][a-z0-9_-]{0,63}$")

    if mode == "remove_image":
        allowed_rm = {"mode", "slug"}
        extra = sorted(k for k in raw if k not in allowed_rm)
        if extra:
            raise ValueError(f"unexpected key(s) for remove_image: {', '.join(extra)}")
        return {"mode": "remove_image", "slug": slug}

    allowed_set = {
        "mode",
        "slug",
        "base_image",
        "uc_volume_wheels",
        "apt_packages",
        "allowed_cli_executables",
        "artifact_registry_tag",
        "description",
    }
    extra = sorted(k for k in raw if k not in allowed_set)
    if extra:
        raise ValueError(f"unexpected key(s) for set_image: {', '.join(extra)}")

    doc: dict[str, Any] = {
        "schema_version": "1",
        "slug": slug,
        "base_image": raw.get("base_image"),
        "uc_volume_wheels": raw.get("uc_volume_wheels", []),
        "apt_packages": raw.get("apt_packages", []),
        "allowed_cli_executables": raw.get("allowed_cli_executables", []),
        "artifact_registry_tag": raw.get("artifact_registry_tag"),
    }
    if "description" in raw and raw["description"] is not None:
        doc["description"] = raw["description"]

    _reject_forbidden_config_unicode_recursive(doc, "draft_environment_image")
    return {"mode": "set_image", "slug": slug, "doc": doc}


def _yaml_quote_plain(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def _render_image_pin_plain_yaml(doc: dict[str, Any]) -> str:
    lines: list[str] = [
        f'schema_version: {_yaml_quote_plain("1")}',
        f'slug: {_yaml_quote_plain(str(doc["slug"]))}',
        f'base_image: {_yaml_quote_plain(str(doc["base_image"]))}',
    ]
    wheels = doc.get("uc_volume_wheels") or []
    if wheels:
        lines.append("uc_volume_wheels:")
        for w in wheels:
            lines.append(f'  - path: {_yaml_quote_plain(str(w["path"]))}')
            lines.append(f'    sha256: {_yaml_quote_plain(str(w["sha256"]))}')
    else:
        lines.append("uc_volume_wheels: []")

    apt = doc.get("apt_packages") or []
    if apt:
        lines.append("apt_packages:")
        for pkg in apt:
            lines.append(f"  - {_yaml_quote_plain(str(pkg))}")
    else:
        lines.append("apt_packages: []")

    clis = doc.get("allowed_cli_executables") or []
    if clis:
        lines.append("allowed_cli_executables:")
        for exe in clis:
            lines.append(f"  - {_yaml_quote_plain(str(exe))}")
    else:
        lines.append("allowed_cli_executables: []")

    lines.append(f'artifact_registry_tag: {_yaml_quote_plain(str(doc["artifact_registry_tag"]))}')
    if "description" in doc and doc["description"] is not None:
        lines.append(f'description: {_yaml_quote_plain(str(doc["description"]))}')
    return "\n".join(lines) + "\n"


def _run_draft_environment_image(
    *,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str,
    note: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    _ensure_harbor_path()
    import yaml
    from cap_harbor import plain_yaml

    changes_mod = _load_verified_changes_module(release)
    slug = payload["slug"]
    with tempfile.TemporaryDirectory(prefix="cap-draft-image-") as tmp:
        edited = Path(tmp) / "edited"
        _copy_no_symlinks(installed, edited)
        images_dir = edited / "evals" / "harbor" / "envs" / env / "images"
        target = _check_contained(edited, images_dir / f"{slug}.yaml", "image_pin_path")

        if payload["mode"] == "remove_image":
            if not target.is_file():
                raise ValueError(f"environment image pin {slug!r} does not exist in installed inputs")
            target.unlink()
        else:
            doc = payload["doc"]
            errs = changes_mod.check_image_pin(doc, expected_slug=slug)
            if errs:
                raise ValueError("invalid environment image pin: " + "; ".join(errs))
            rendered = _render_image_pin_plain_yaml(doc)
            py_errs = plain_yaml.problems(rendered)
            if py_errs:
                raise ValueError("rendered image pin YAML isn't plain: " + "; ".join(py_errs))
            # Round-trip check through PyYAML
            parsed = yaml.safe_load(rendered)
            rt_errs = changes_mod.check_image_pin(parsed, expected_slug=slug)
            if rt_errs:
                raise ValueError("round-trip image pin validation failed: " + "; ".join(rt_errs))
            images_dir.mkdir(parents=True, exist_ok=True)
            target.write_text(rendered, encoding="utf-8")

        return _invoke_changes_draft(
            release=release,
            installed=installed,
            edited=edited,
            out=out,
            env=env,
            change_id=change_id,
            base_release=base_release,
            installed_digest=installed_digest or None,
            note=note,
        )


def _validate_skill_extra_rel_path(rel_path: str, where: str) -> str:
    """Validate a relative companion file path under `skills/<name>/v<N>/<name>/` (no traversal, symlinks, or SKILL.md)."""
    if _type_tag(rel_path) != "str" or not rel_path:
        raise ValueError(f"{where}: relative file path must be a non-empty string")
    if rel_path.startswith("/") or rel_path.endswith("/") or "\\" in rel_path:
        raise ValueError(f"{where}: invalid relative path {rel_path!r}")
    parts = rel_path.split("/")
    if not (1 <= len(parts) <= 4):
        raise ValueError(f"{where}: relative path {rel_path!r} must have 1..4 path segments")
    for seg in parts:
        if not seg or seg in (".", "..") or seg.startswith("-") or seg.lower() == ".git":
            raise ValueError(f"{where}: forbidden path segment {seg!r} in {rel_path!r}")
        if not SKILL_FILE_SEGMENT_RE.fullmatch(seg):
            raise ValueError(f"{where}: invalid path segment {seg!r} in {rel_path!r}")
    if len(parts) == 1 and parts[0].lower() == "skill.md":
        raise ValueError(f"{where}: extra_files cannot overwrite SKILL.md ({rel_path!r})")
    return rel_path


def _is_variation_selector(cp: int) -> bool:
    return (
        0xFE00 <= cp <= 0xFE0F
        or 0xE0100 <= cp <= 0xE01EF
        or 0x180B <= cp <= 0x180D
        or cp == 0x180F
    )


def _find_forbidden_skill_char(text: str, *, allow_newlines_and_tabs: bool = True) -> tuple[str, int] | None:
    """Return `(U+XXXX, 1_based_line)` for the first forbidden control/invisible/PUA char, or `None`.

    Two-tier skill-text invisible-character rule:
    - REFUSE: Unicode Tag characters (U+E0000..U+E007F), bidi embedding/override/isolate controls
      (U+202A..U+202E, U+2066..U+2069), Private-Use (Co) across all planes (U+E000..U+F8FF,
      U+F0000..U+FFFFD, U+100000..U+10FFFD), C0 (except tab/LF when allowed), DEL (U+007F),
      C1 (U+0080..U+009F, incl. NEL U+0085), U+2028, U+2029, BOM (U+FEFF), and variation-selector
      runs (>= 2 consecutive or > 4 per line across U+FE00..U+FE0F, U+E0100..U+E01EF,
      U+180B..U+180D, U+180F).
    - ALLOW: Other Cf/default-ignorable characters (ZWJ U+200D, ZWNJ U+200C, LRM U+200E, RLM U+200F,
      ZWSP U+200B, word joiner U+2060, soft hyphen U+00AD, single VS16 U+FE0F, CGJ U+034F, Hangul
      fillers U+3164/U+FFA0) needed for multilingual text & standard emoji.
    """
    line = 1
    consecutive_vs = 0
    line_vs_count = 0
    for ch in text:
        cp = ord(ch)
        if cp == 0x0A:
            if not allow_newlines_and_tabs:
                return f"U+{cp:04X}", line
            line += 1
            consecutive_vs = 0
            line_vs_count = 0
            continue
        if cp == 0x09 and allow_newlines_and_tabs:
            consecutive_vs = 0
            continue
        if (
            cp <= 0x001F
            or cp == 0x007F
            or 0x0080 <= cp <= 0x009F
            or cp in (0x2028, 0x2029, 0xFEFF)
            or 0x202A <= cp <= 0x202E
            or 0x2066 <= cp <= 0x2069
            or 0xE0000 <= cp <= 0xE007F
            or 0xE000 <= cp <= 0xF8FF
            or 0xF0000 <= cp <= 0xFFFFD
            or 0x100000 <= cp <= 0x10FFFD
        ):
            return f"U+{cp:04X}", line
        if _is_variation_selector(cp):
            consecutive_vs += 1
            line_vs_count += 1
            if consecutive_vs >= 2 or line_vs_count > 4:
                return f"U+{cp:04X}", line
        else:
            consecutive_vs = 0
    return None


def _decode_strict_utf8_skill_bytes(raw_bytes: bytes, label: str) -> str:
    """Decode `raw_bytes` as strict UTF-8 text, refusing binary NUL, non-UTF-8, controls, tag/bidi/PUA chars."""
    if len(raw_bytes) == 0:
        raise ValueError(f"invalid {label}: skill overlay file cannot be empty")
    if len(raw_bytes) > MAX_SKILL_FILE_BYTES:
        raise ValueError(
            f"invalid {label}: file size ({len(raw_bytes)} bytes) exceeds maximum allowed size of {MAX_SKILL_FILE_BYTES} bytes"
        )
    if b"\x00" in raw_bytes:
        raise ValueError(f"invalid {label}: binary NUL bytes are forbidden in skill overlay files")
    try:
        text = raw_bytes.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise ValueError(
            f"invalid {label}: binary or non-UTF-8 content is forbidden in skill overlay files ({exc})"
        ) from None
    bad_char = _find_forbidden_skill_char(text, allow_newlines_and_tabs=True)
    if bad_char is not None:
        codepoint, line_num = bad_char
        raise ValueError(
            f"invalid {label}: forbidden invisible or control character {codepoint} on line {line_num}"
        )
    if not text.strip():
        raise ValueError(f"invalid {label}: skill overlay file cannot be whitespace-only")
    return text


def validate_skill_markdown_bytes(
    raw_bytes: bytes,
    *,
    expected_skill_name: str | None = None,
) -> dict[str, str]:
    """Validate an uploaded `SKILL.md` file's UTF-8 bytes, plain-YAML frontmatter (`name`, `description`), and body."""
    text = _decode_strict_utf8_skill_bytes(raw_bytes, "SKILL.md")
    if not text.startswith("---\n"):
        raise ValueError("invalid SKILL.md: must start with '---\\n' YAML frontmatter")
    close_idx = text.find("\n---\n", 4)
    if close_idx == -1:
        raise ValueError("invalid SKILL.md: missing closing '\\n---\\n' frontmatter delimiter before markdown body")
    frontmatter_text = text[4:close_idx + 1]
    body_text = text[close_idx + 5:]
    if not body_text.strip():
        raise ValueError("invalid SKILL.md: markdown body after frontmatter cannot be empty")

    _ensure_harbor_path()
    import yaml
    from cap_harbor import plain_yaml

    if problems := plain_yaml.problems(frontmatter_text):
        raise ValueError(f"invalid SKILL.md frontmatter (not plain YAML): {'; '.join(problems)}")
    fm_doc = yaml.safe_load(frontmatter_text)
    if _type_tag(fm_doc) != "dict":
        raise ValueError("invalid SKILL.md frontmatter: expected YAML mapping")
    allowed_fm = {"name", "description"}
    if missing := sorted(allowed_fm - set(fm_doc)):
        raise ValueError(f"invalid SKILL.md frontmatter: missing required field(s): {', '.join(missing)}")
    if extra := sorted(set(fm_doc) - allowed_fm):
        raise ValueError(f"invalid SKILL.md frontmatter: unknown field(s): {', '.join(extra)}")

    fm_name = fm_doc["name"]
    if _type_tag(fm_name) != "str":
        raise ValueError(f"invalid SKILL.md frontmatter name: expected string, got {_type_tag(fm_name)}")
    _check_regex(SKILL_NAME_RE, fm_name, "SKILL.md frontmatter name")
    if expected_skill_name is not None and fm_name != expected_skill_name:
        raise ValueError(
            f"SKILL.md frontmatter name {fm_name!r} does not match skill_name {expected_skill_name!r}"
        )

    fm_desc = fm_doc["description"]
    if _type_tag(fm_desc) != "str":
        raise ValueError(f"invalid SKILL.md frontmatter description: expected string, got {_type_tag(fm_desc)}")
    bad_desc_char = _find_forbidden_skill_char(fm_desc, allow_newlines_and_tabs=False)
    if bad_desc_char is not None:
        codepoint, line_num = bad_desc_char
        raise ValueError(
            f"invalid SKILL.md frontmatter description: forbidden invisible or control character {codepoint} on line {line_num}"
        )
    if len(fm_desc) > MAX_SKILL_DESCRIPTION_CHARS:
        raise ValueError(
            f"invalid SKILL.md frontmatter description: length {len(fm_desc)} exceeds maximum of "
            f"{MAX_SKILL_DESCRIPTION_CHARS} characters"
        )
    if not fm_desc.strip():
        raise ValueError("invalid SKILL.md frontmatter description: cannot be empty")

    return {"name": fm_name, "description": fm_desc.strip()}


def _validate_skill_fqn(
    fqn: Any,
    where: str,
    *,
    expected_catalog: str | None = None,
) -> tuple[str, str, str, int]:
    """Validate `<catalog>.<skills_schema>.<skill_name>-v<version>` and return `(catalog, schema, name, version)`."""
    if _type_tag(fqn) != "str" or not fqn.strip() or _find_forbidden_skill_char(fqn, allow_newlines_and_tabs=False) is not None:
        raise ValueError(f"{where} must be a non-empty plain string")
    parts = fqn.split(".")
    if len(parts) != 3 or any(not p for p in parts):
        raise ValueError(f"{where}: {fqn!r} must match '<catalog>.<schema>.<name>-v<version>'")
    cat, schema, skill_id = parts
    if expected_catalog is not None and cat != expected_catalog:
        raise ValueError(f"{where}: {fqn!r} is not in installed catalog {expected_catalog!r}")
    if schema not in SKILL_SCHEMAS:
        raise ValueError(f"{where}: schema {schema!r} in {fqn!r} must be one of {sorted(SKILL_SCHEMAS)}")
    m = SKILL_ID_RE.fullmatch(skill_id)
    if m is None:
        raise ValueError(
            f"{where}: skill identifier {skill_id!r} in {fqn!r} must match '<name>-v<1..{SKILL_VERSION_MAX}>'"
        )
    s_name, v_str = m.group(1), m.group(2)
    v_num = int(v_str)
    if not (SKILL_VERSION_MIN <= v_num <= SKILL_VERSION_MAX):
        raise ValueError(
            f"{where}: version {v_num} in {fqn!r} must be between {SKILL_VERSION_MIN} and {SKILL_VERSION_MAX}"
        )
    return cat, schema, s_name, v_num


def _parse_draft_skill_version_payload(edits_json: str) -> dict[str, Any]:
    """Parse and validate `edits_json` for `action='draft_skill_version'` (`<= MAX_SKILL_EDITS_BYTES` UTF-8 bytes)."""
    if not isinstance(edits_json, str) or not edits_json.strip():
        raise ValueError("edits_json is required and cannot be empty")
    try:
        raw_bytes = edits_json.encode("utf-8", errors="strict")
    except UnicodeEncodeError as exc:
        raise ValueError(f"edits_json contains non-UTF-8 content: {exc}") from None
    if len(raw_bytes) > MAX_SKILL_EDITS_BYTES:
        raise ValueError(
            f"edits_json ({len(raw_bytes)} bytes) exceeds maximum allowed size of {MAX_SKILL_EDITS_BYTES} bytes"
        )
    parsed = _json_loads_strict(edits_json, "edits_json")
    if not isinstance(parsed, dict):
        raise ValueError("edits_json for draft_skill_version must be a JSON object")

    mode = parsed.get("mode", "stage_version")
    if _type_tag(mode) != "str" or mode not in SKILL_MODES:
        raise ValueError(f"invalid mode {mode!r}: expected one of {SKILL_MODES}")

    if mode == "set_enabled_skills":
        allowed_keys = {"mode", "names"}
        if extra := sorted(set(parsed) - allowed_keys):
            raise ValueError(f"edits_json for set_enabled_skills has unknown keys: {', '.join(extra)}")
        if "names" not in parsed:
            raise ValueError("edits_json for set_enabled_skills is missing required key 'names'")
        names = parsed["names"]
        if _type_tag(names) != "list":
            raise ValueError(f"edits_json.names must be a list of strings, got {_type_tag(names)}")
        if len(names) > MAX_EDITS_OPS:
            raise ValueError(f"edits_json.names has {len(names)} entries; max is {MAX_EDITS_OPS}")
        clean_names: list[str] = []
        for idx, item in enumerate(names):
            _validate_skill_fqn(item, f"edits_json.names[{idx}]")
            clean_names.append(item)
        if len(clean_names) != len(set(clean_names)):
            raise ValueError("edits_json.names must not contain duplicate entries")
        return {
            "mode": "set_enabled_skills",
            "names": clean_names,
        }

    # mode == "stage_version" (overlay built strictly from OBO-staged files in staging_volume/_skills_staging/)
    allowed_keys = {
        "mode",
        "staging_user_hash",
        "staging_id",
        "skill_name",
        "version",
        "files_manifest",
        "register_in_config",
        "skills_schema",
    }
    if extra := sorted(set(parsed) - allowed_keys):
        raise ValueError(f"edits_json for draft_skill_version has unknown keys: {', '.join(extra)}")
    for req in ("staging_user_hash", "staging_id", "skill_name", "version", "files_manifest"):
        if req not in parsed:
            raise ValueError(f"edits_json for draft_skill_version is missing required key {req!r}")

    staging_user_hash = _check_regex(STAGING_USER_HASH_RE, parsed["staging_user_hash"], "staging_user_hash")
    staging_id = _check_regex(STAGING_ID_RE, parsed["staging_id"], "staging_id")
    skill_name = _check_regex(SKILL_NAME_RE, parsed["skill_name"], "skill_name")
    version = parsed["version"]
    if _type_tag(version) != "int" or not (SKILL_VERSION_MIN <= version <= SKILL_VERSION_MAX):
        raise ValueError(
            f"invalid version {version!r}: expected integer between {SKILL_VERSION_MIN} and {SKILL_VERSION_MAX}"
        )

    register_in_config = parsed.get("register_in_config", False)
    if _type_tag(register_in_config) != "bool":
        raise ValueError(f"invalid register_in_config: expected bool, got {_type_tag(register_in_config)}")

    skills_schema = parsed.get("skills_schema", "cap_skills_stable")
    if _type_tag(skills_schema) != "str" or skills_schema not in SKILL_SCHEMAS:
        raise ValueError(f"invalid skills_schema {skills_schema!r}: expected one of {sorted(SKILL_SCHEMAS)}")

    raw_manifest = parsed["files_manifest"]
    if _type_tag(raw_manifest) != "dict" or not raw_manifest:
        raise ValueError("edits_json.files_manifest must be a non-empty mapping of relative_path -> sha256")
    if "SKILL.md" not in raw_manifest:
        raise ValueError("edits_json.files_manifest must include 'SKILL.md'")
    if len(raw_manifest) > 1 + MAX_SKILL_EXTRA_FILES:
        raise ValueError(
            f"edits_json.files_manifest has {len(raw_manifest)} files; at most {1 + MAX_SKILL_EXTRA_FILES} are allowed"
        )

    clean_manifest: dict[str, str] = {}
    seen_lower: set[str] = set()
    seen_dirs: set[str] = set()
    seen_files: set[str] = set()
    for rel_key, raw_sha in sorted(raw_manifest.items()):
        if rel_key == "SKILL.md":
            checked_rel = "SKILL.md"
        else:
            checked_rel = _validate_skill_extra_rel_path(rel_key, "files_manifest")
        lower_rel = checked_rel.lower()
        if lower_rel in seen_lower:
            raise ValueError(f"files_manifest contains case-colliding path {checked_rel!r}")
        seen_lower.add(lower_rel)
        parts = checked_rel.split("/")
        for depth in range(1, len(parts)):
            prefix_dir = "/".join(parts[:depth])
            if prefix_dir in seen_files:
                raise ValueError(f"files_manifest path {checked_rel!r} conflicts with file {prefix_dir!r}")
            seen_dirs.add(prefix_dir)
        if checked_rel in seen_dirs:
            raise ValueError(f"files_manifest file {checked_rel!r} conflicts with directory path")
        seen_files.add(checked_rel)
        checked_sha = _check_regex(SHA256_RE, raw_sha, f"files_manifest[{checked_rel!r}]")
        clean_manifest[checked_rel] = checked_sha

    return {
        "mode": "stage_version",
        "staging_user_hash": staging_user_hash,
        "staging_id": staging_id,
        "skill_name": skill_name,
        "version": version,
        "files_manifest": clean_manifest,
        "register_in_config": register_in_config,
        "skills_schema": skills_schema,
    }


def _extract_existing_skill_names(cfg: dict[str, Any], env: str) -> list[str]:
    if "skills" not in cfg:
        return []
    skills_obj = cfg["skills"]
    if _type_tag(skills_obj) != "dict":
        raise ValueError(f"config/{env}/coding-agent-config.json skills must be a JSON object")
    if "names" not in skills_obj:
        return []
    names = skills_obj["names"]
    _check_str_list(names, f"config/{env}/coding-agent-config.json skills.names")
    return list(names)


def _run_draft_skill_version(
    *,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str,
    note: str,
    payload: dict[str, Any],
    sessions_volume: Path | None = None,
    staging_volume: Path | None = None,
) -> dict[str, Any]:
    _ensure_harbor_path()
    import yaml

    rel_changes = _load_verified_changes_module(release)
    rel_cac = _load_verified_coding_agent_config_module(release)
    listing = (installed / "INPUTS").read_bytes() if (installed / "INPUTS").is_file() else None
    old_tree = rel_changes.read_tree(installed, env, listing)
    if listing is not None and rel_changes.manifest(old_tree) != listing:
        raise ValueError("installed inputs directory does not match its INPUTS manifest")
    if rel_changes.digest(old_tree) != installed_digest:
        raise ValueError(
            f"installed inputs digest mismatch: expected {installed_digest[:12]}, got {rel_changes.digest(old_tree)[:12]}"
        )

    defined_services = _load_anchored_model_services(release, env, installed_dir=installed)
    release_paths = rel_changes.release_paths_of(release)

    with tempfile.TemporaryDirectory(prefix="cap-draft-skill-") as tmp:
        edited = Path(tmp) / "edited"
        _copy_no_symlinks(installed, edited, skip_root_names={"INPUTS"})

        kit_path = edited / "config" / env / "kit.yaml"
        cfg_path = edited / "config" / env / "coding-agent-config.json"
        ks_path = edited / "config" / env / "kill-switch.json"
        if not kit_path.is_file():
            raise ValueError(f"installed inputs missing config/{env}/kit.yaml")
        if not cfg_path.is_file():
            raise ValueError(f"installed inputs missing config/{env}/coding-agent-config.json")

        old_kit_raw, old_kit = _read_plain_kit_yaml(kit_path, rel_changes)
        catalog = old_kit.get("catalog")
        if not isinstance(catalog, str) or not catalog.strip():
            raise ValueError("installed kit.yaml is missing a valid catalog")
        tf_section = old_kit.get("terraform") if isinstance(old_kit.get("terraform"), dict) else {}
        extra_services = [str(s) for s in (tf_section.get("extra_model_services") or [])]

        ks_services: list[str] | None = None
        if ks_path.is_file():
            ks_doc = _json_loads_strict(ks_path.read_text(encoding="utf-8"), f"config/{env}/kill-switch.json")
            if isinstance(ks_doc, dict) and isinstance(ks_doc.get("killed_model_services"), list):
                ks_services = [str(x) for x in ks_doc["killed_model_services"]]

        old_cfg_text = cfg_path.read_text(encoding="utf-8")
        old_cfg = rel_cac.load_json_no_duplicates(old_cfg_text, label=f"config/{env}/coding-agent-config.json")
        if not isinstance(old_cfg, dict):
            raise ValueError(f"config/{env}/coding-agent-config.json must be a JSON object")

        mode = payload["mode"]
        if mode == "stage_version":
            staging_root = staging_volume if staging_volume is not None else sessions_volume
            if staging_root is None or staging_root.is_symlink() or not staging_root.is_dir():
                raise ValueError("staging_volume is required as a non-symlink directory for draft_skill_version stage_version")
            staged_dir = _check_contained(
                staging_root,
                staging_root / "_skills_staging" / payload["staging_user_hash"] / payload["staging_id"],
                "staged_skill_dir",
            )
            try:
                _check_tree_no_symlinks_and_bounds(staged_dir, "staged_skill_dir")

                files_manifest: dict[str, str] = payload["files_manifest"]
                present_rels: set[str] = set()
                for walk_top, _dirs, walk_files in os.walk(staged_dir, followlinks=False, onerror=_raise_walk_error):
                    top_p = Path(walk_top)
                    for fname in walk_files:
                        present_rels.add((top_p / fname).relative_to(staged_dir).as_posix())
                if missing_staged := sorted(set(files_manifest) - present_rels):
                    raise ValueError(f"staged skill folder missing expected file(s): {', '.join(missing_staged)}")
                if extra_staged := sorted(present_rels - set(files_manifest)):
                    raise ValueError(f"staged skill folder contains unexpected file(s): {', '.join(extra_staged)}")

                skill_name: str = payload["skill_name"]
                version: int = payload["version"]
                version_prefix = f"skills/{skill_name}/v{version}/"
                target_rel = f"{version_prefix}{skill_name}/SKILL.md"

                if any(p == target_rel or p.startswith(version_prefix) for p in release_paths):
                    raise ValueError(
                        f"cannot draft {target_rel}: release MANIFEST already ships {version_prefix} "
                        f"(bump to a new version instead of shadowing a release skill version)"
                    )
                if any(p == target_rel or p.startswith(version_prefix) for p in old_tree):
                    raise ValueError(
                        f"cannot mutate existing applied skill version {version_prefix}: bump to v{version + 1} instead"
                    )

                staged_contents: dict[str, bytes] = {}
                total_overlay_bytes = 0
                for rel_key, expected_sha in sorted(files_manifest.items()):
                    src_file = _check_contained(staged_dir, staged_dir / rel_key, f"staged:{rel_key}")
                    raw_bytes = src_file.read_bytes()
                    actual_sha = hashlib.sha256(raw_bytes).hexdigest()
                    if actual_sha != expected_sha:
                        raise ValueError(
                            f"staged skill file {rel_key!r} SHA-256 mismatch: expected {expected_sha[:12]}, got {actual_sha[:12]}"
                        )
                    if rel_key == "SKILL.md":
                        fm = validate_skill_markdown_bytes(raw_bytes, expected_skill_name=skill_name)
                        if problems := rel_changes.check_plain_yaml(
                            f"name: {fm['name']}\ndescription: {json.dumps(fm['description'], ensure_ascii=False)}\n"
                        ):
                            raise ValueError(f"invalid SKILL.md frontmatter: {'; '.join(problems)}")
                    else:
                        _decode_strict_utf8_skill_bytes(raw_bytes, rel_key)
                    total_overlay_bytes += len(raw_bytes)
                    if total_overlay_bytes > MAX_SKILL_TOTAL_BYTES:
                        raise ValueError(
                            f"skill overlay total size ({total_overlay_bytes} bytes) exceeds maximum allowed size "
                            f"of {MAX_SKILL_TOTAL_BYTES} bytes"
                        )
                    staged_contents[rel_key] = raw_bytes

                for rel_key, raw_bytes in sorted(staged_contents.items()):
                    out_rel = f"{version_prefix}{skill_name}/{rel_key}"
                    dst_file = _check_contained(edited, edited / out_rel, f"skill_out:{rel_key}")
                    dst_file.parent.mkdir(parents=True, exist_ok=True)
                    dst_file.write_bytes(raw_bytes)

                if payload["register_in_config"]:
                    skills_schema: str = payload["skills_schema"]
                    skill_fqn = f"{catalog}.{skills_schema}.{skill_name}-v{version}"
                    new_cfg = copy.deepcopy(old_cfg)
                    existing_names = _extract_existing_skill_names(new_cfg, env)
                    updated_names = list(existing_names)
                    if skill_fqn not in updated_names:
                        updated_names.append(skill_fqn)
                    skills_section = new_cfg.get("skills")
                    if not isinstance(skills_section, dict):
                        skills_section = {}
                        new_cfg["skills"] = skills_section
                    skills_section["names"] = updated_names
                    cac_errors = rel_cac.validate_coding_agent_config(
                        new_cfg,
                        env=env,
                        catalog=catalog,
                        extra_model_services=extra_services,
                        defined_model_services=set(defined_services.keys()),
                        codex_requirements_text=_read_codex_requirements_text(release),
                        available_skills=_collect_available_skills(release_paths, edited),
                        kill_switch_services=ks_services,
                    )
                    if cac_errors:
                        raise ValueError("; ".join(cac_errors))
                    if not _strict_equal(new_cfg, old_cfg):
                        rendered_cfg = _dump_json_preserving_format(new_cfg, old_cfg_text)
                        cfg_path.write_text(rendered_cfg, encoding="utf-8")
            finally:
                raw_staged = staging_root / "_skills_staging" / payload["staging_user_hash"] / payload["staging_id"]
                if not raw_staged.is_symlink() and raw_staged.exists():
                    safe_staged = _check_contained(staging_root, raw_staged, "staged_skill_dir")
                    if safe_staged.is_dir():
                        shutil.rmtree(safe_staged)
        else:
            # mode == "set_enabled_skills"
            requested_names: list[str] = payload["names"]
            available_skill_paths = set(release_paths) | set(old_tree.keys())
            for idx, fqn in enumerate(requested_names):
                _, _, s_name, v_num = _validate_skill_fqn(
                    fqn,
                    f"skills.names[{idx}]",
                    expected_catalog=catalog,
                )
                expected_md = f"skills/{s_name}/v{v_num}/{s_name}/SKILL.md"
                if expected_md not in available_skill_paths:
                    raise ValueError(
                        f"skills.names[{idx}]: {fqn!r} has no {expected_md} in the installed release or applied inputs"
                    )

            existing_names = _extract_existing_skill_names(old_cfg, env)
            if not _strict_equal(existing_names, requested_names):
                new_cfg = copy.deepcopy(old_cfg)
                skills_section = new_cfg.get("skills")
                if not isinstance(skills_section, dict):
                    skills_section = {}
                    new_cfg["skills"] = skills_section
                skills_section["names"] = list(requested_names)
                cac_errors = rel_cac.validate_coding_agent_config(
                    new_cfg,
                    env=env,
                    catalog=catalog,
                    extra_model_services=extra_services,
                    defined_model_services=set(defined_services.keys()),
                    codex_requirements_text=_read_codex_requirements_text(release),
                    available_skills=_collect_available_skills(release_paths, edited),
                    kill_switch_services=ks_services,
                )
                if cac_errors:
                    raise ValueError("; ".join(cac_errors))
                if not _strict_equal(new_cfg, old_cfg):
                    rendered_cfg = _dump_json_preserving_format(new_cfg, old_cfg_text)
                    cfg_path.write_text(rendered_cfg, encoding="utf-8")

        edited_kit_raw, edited_kit = _read_plain_kit_yaml(kit_path, rel_changes)
        if edited_kit_raw != old_kit_raw or not _strict_equal(old_kit, edited_kit):
            raise ValueError("draft_skill_version must not modify kit.yaml")
        new_tree = rel_changes.read_tree(edited, env, listing)
        evals_cfg = (edited_kit.get("bundles") or {}).get("evals") if isinstance(edited_kit.get("bundles"), dict) else None
        eval_suite = (evals_cfg or {}).get("eval_suite") if isinstance(edited_kit.get("bundles"), dict) and isinstance(evals_cfg, dict) else None
        problems = rel_changes.check_kit_yaml(old_kit, edited_kit)
        problems += rel_changes.check_inputs(new_tree, env, release_paths, yaml.safe_load, eval_suite=eval_suite)
        if problems:
            raise ValueError("; ".join(problems))

        _check_tree_no_symlinks_and_bounds(edited, "edited_tree")

        return _invoke_changes_draft(
            release=release,
            installed=installed,
            edited=edited,
            out=out,
            env=env,
            change_id=change_id,
            base_release=base_release,
            installed_digest=installed_digest,
            note=note,
        )


def _validate_task_rel_path(rel_path: str, where: str) -> str:
    """Validate a relative file path inside an uploaded benchmark task directory."""
    if _type_tag(rel_path) != "str" or not rel_path:
        raise ValueError(f"{where}: relative file path must be a non-empty string")
    if rel_path.startswith("/") or "\\" in rel_path or "\x00" in rel_path:
        raise ValueError(f"{where}: invalid relative file path {rel_path!r}")
    if _find_forbidden_skill_char(rel_path, allow_newlines_and_tabs=False) is not None:
        raise ValueError(f"{where}: relative file path {rel_path!r} contains forbidden characters")
    parts = rel_path.split("/")
    if len(parts) > 10:
        raise ValueError(f"{where}: relative file path {rel_path!r} exceeds maximum directory depth (10)")
    for seg in parts:
        if (
            not seg
            or seg in (".", "..")
            or seg.startswith("-")
            or seg.lower() == ".git"
            or not TASK_REL_SEG_RE.fullmatch(seg)
        ):
            raise ValueError(f"{where}: invalid path segment {seg!r} in {rel_path!r}")
    norm = "/".join(parts)
    if norm == "tests/hidden/tests" or norm.startswith("tests/hidden/tests/"):
        raise ValueError(
            f"{where}: {norm!r} uses 'tests/hidden/tests/' which collides with Databricks Sandbox "
            "site-packages 'tests' package; use a distinct package name"
        )
    return norm


def _canonical_manifest_digest(files_manifest: dict[str, str]) -> str:
    """Canonical SHA-256 digest over a validated `{rel_path: sha256}` files_manifest."""
    canon = json.dumps(dict(sorted(files_manifest.items())), sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(canon).hexdigest()


def _validate_files_manifest_mapping(raw_manifest: Any, label: str = "files_manifest") -> dict[str, str]:
    if not isinstance(raw_manifest, dict) or not raw_manifest:
        raise ValueError(f"{label} must be a non-empty JSON object mapping relative paths to SHA-256 digests")
    if len(raw_manifest) > MAX_TASK_FILES:
        raise ValueError(f"{label} exceeds maximum of {MAX_TASK_FILES} files (got {len(raw_manifest)})")
    files_manifest: dict[str, str] = {}
    for rel_key, digest_val in sorted(raw_manifest.items()):
        norm_rel = _validate_task_rel_path(rel_key, label)
        if norm_rel in files_manifest:
            raise ValueError(f"duplicate normalized path in {label}: {norm_rel!r}")
        if _type_tag(digest_val) != "str" or not SHA256_RE.fullmatch(digest_val):
            raise ValueError(f"{label}[{norm_rel!r}] must be a 64-character lowercase hex SHA-256")
        files_manifest[norm_rel] = digest_val
    return files_manifest


def _parse_import_task_item(
    parsed: dict[str, Any],
    *,
    default_user_hash: str | None = None,
    allow_mode_key: bool = False,
    label: str = "edits_json for draft_benchmark_task import_task",
) -> dict[str, Any]:
    _ensure_harbor_path()
    from cap_harbor import adopt_benchmark

    allowed_keys = {
        "staging_user_hash",
        "staging_id",
        "task_repo",
        "task_slug",
        "files_manifest",
        "manifest_digest",
        "overwrite_task",
        "suite_name",
        "work_type",
        "margin",
        "margin_rationale",
        "proof_id",
        "covers_skills",
        "covers_mcp_servers",
        "covers_harnesses",
    }
    if allow_mode_key:
        allowed_keys.add("mode")
    if extra := sorted(set(parsed) - allowed_keys):
        raise ValueError(f"{label} has unknown keys: {', '.join(extra)}")
    for req in ("staging_id", "task_repo", "task_slug"):
        if req not in parsed:
            raise ValueError(f"{label} is missing required key {req!r}")

    user_hash = parsed.get("staging_user_hash", default_user_hash)
    if user_hash is None:
        raise ValueError(f"{label} is missing required key 'staging_user_hash'")
    staging_id = parsed["staging_id"]
    task_repo = parsed["task_repo"]
    task_slug = parsed["task_slug"]
    _check_regex(STAGING_USER_HASH_RE, user_hash if _type_tag(user_hash) == "str" else "", "staging_user_hash")
    _check_regex(STAGING_ID_RE, staging_id if _type_tag(staging_id) == "str" else "", "staging_id")
    _check_regex(SAFE_ID_RE, task_repo if _type_tag(task_repo) == "str" else "", "task_repo")
    _check_regex(SAFE_ID_RE, task_slug if _type_tag(task_slug) == "str" else "", "task_slug")

    proof_id: str | None = None
    if "proof_id" in parsed and parsed["proof_id"] is not None and parsed["proof_id"] != "":
        raw_pid = parsed["proof_id"]
        _check_regex(SAFE_ID_RE, raw_pid if _type_tag(raw_pid) == "str" else "", "proof_id")
        proof_id = raw_pid

    has_manifest = "files_manifest" in parsed and parsed["files_manifest"] is not None
    has_digest = "manifest_digest" in parsed and parsed["manifest_digest"] is not None and parsed["manifest_digest"] != ""
    files_manifest: dict[str, str] | None = None
    manifest_digest: str | None = None

    if has_manifest:
        files_manifest = _validate_files_manifest_mapping(parsed["files_manifest"], "files_manifest")
    if has_digest:
        raw_md = parsed["manifest_digest"]
        if _type_tag(raw_md) != "str" or not SHA256_RE.fullmatch(raw_md):
            raise ValueError(f"{label}: manifest_digest must be a 64-character lowercase hex SHA-256")
        manifest_digest = raw_md
    if files_manifest is None and manifest_digest is None:
        raise ValueError(f"{label} is missing required key 'files_manifest'")
    if files_manifest is None and proof_id is None:
        raise ValueError(f"{label}: manifest_digest without inline files_manifest requires proof_id")
    if files_manifest is not None and manifest_digest is not None:
        actual_digest = _canonical_manifest_digest(files_manifest)
        if actual_digest != manifest_digest:
            raise ValueError(
                f"{label}: manifest_digest ({manifest_digest[:12]}) does not match files_manifest ({actual_digest[:12]})"
            )

    overwrite_task = parsed.get("overwrite_task", False)
    if _type_tag(overwrite_task) != "bool":
        raise ValueError("overwrite_task must be a boolean")

    suite_name_raw = parsed.get("suite_name")
    suite_name: str | None = None
    work_type = "general"
    margin = 0.10
    margin_explicit = False
    margin_rationale: str | None = None
    if suite_name_raw is not None and suite_name_raw != "":
        if _type_tag(suite_name_raw) != "str":
            raise ValueError("suite_name must be a string or null")
        _check_regex(SAFE_ID_RE, suite_name_raw, "suite_name")
        suite_name = suite_name_raw
        wt_raw = parsed.get("work_type", "general")
        if _type_tag(wt_raw) != "str" or not wt_raw.strip():
            raise ValueError("work_type must be a non-empty string when suite_name is set")
        _check_regex(WORK_TYPE_RE, wt_raw.strip(), "work_type")
        work_type = wt_raw.strip()
        if "margin" in parsed and parsed["margin"] is not None:
            raw_margin = parsed["margin"]
            if _type_tag(raw_margin) in ("int", "float"):
                margin = _check_margin(str(raw_margin))
            elif _type_tag(raw_margin) == "str":
                margin = _check_margin(raw_margin)
            else:
                raise ValueError(f"invalid margin {raw_margin!r}: expected float in (0.0, 1.0)")
            margin_explicit = True
        if "margin_rationale" in parsed and parsed["margin_rationale"] is not None:
            raw_mr = _check_safe_text(parsed["margin_rationale"], "margin_rationale", max_len=300)
            if not raw_mr.strip():
                raise ValueError("margin_rationale must be a non-empty string (<= 300 chars)")
            margin_rationale = raw_mr.strip()

    clean_skills, clean_mcps, clean_harnesses = adopt_benchmark.validate_covers_metadata(
        covers_skills=parsed.get("covers_skills"),
        covers_mcp_servers=parsed.get("covers_mcp_servers"),
        covers_harnesses=parsed.get("covers_harnesses"),
    )

    return {
        "mode": "import_task",
        "staging_user_hash": user_hash,
        "staging_id": staging_id,
        "task_repo": task_repo,
        "task_slug": task_slug,
        "files_manifest": files_manifest,
        "manifest_digest": manifest_digest,
        "overwrite_task": overwrite_task,
        "suite_name": suite_name,
        "work_type": work_type,
        "margin": margin,
        "margin_explicit": margin_explicit,
        "margin_rationale": margin_rationale,
        "proof_id": proof_id,
        "covers_skills": clean_skills,
        "covers_mcp_servers": clean_mcps,
        "covers_harnesses": clean_harnesses,
    }


def _parse_draft_benchmark_task_payload(edits_json: str) -> dict[str, Any]:
    """Parse and validate `edits_json` for `action='draft_benchmark_task'` (`import_task` single/batch | `remove_task`)."""
    if _type_tag(edits_json) != "str" or not edits_json.strip():
        raise ValueError("edits_json is required for action='draft_benchmark_task'")
    if len(edits_json.encode("utf-8")) > MAX_TASK_EDITS_BYTES:
        raise ValueError(f"edits_json exceeds maximum allowed size ({MAX_TASK_EDITS_BYTES} bytes)")
    parsed = _json_loads_strict(edits_json, "edits_json")
    if not isinstance(parsed, dict):
        raise ValueError("edits_json for draft_benchmark_task must be a JSON object")

    mode = parsed.get("mode")
    if _type_tag(mode) != "str" or mode not in TASK_MODES:
        raise ValueError(f"draft_benchmark_task mode must be one of {list(TASK_MODES)}, got {mode!r}")

    if mode == "remove_task":
        allowed_keys = {"mode", "task_repo", "task_slug", "detach_from_suites"}
        if extra := sorted(set(parsed) - allowed_keys):
            raise ValueError(f"edits_json for draft_benchmark_task remove_task has unknown keys: {', '.join(extra)}")
        task_repo = parsed.get("task_repo")
        task_slug = parsed.get("task_slug")
        _check_regex(SAFE_ID_RE, task_repo if _type_tag(task_repo) == "str" else "", "task_repo")
        _check_regex(SAFE_ID_RE, task_slug if _type_tag(task_slug) == "str" else "", "task_slug")
        raw_detach = parsed.get("detach_from_suites", "all")
        if raw_detach == "all":
            detach_from_suites: str | list[str] = "all"
        elif isinstance(raw_detach, list) and all(_type_tag(x) == "str" for x in raw_detach):
            cleaned_suites: list[str] = []
            for idx, s in enumerate(raw_detach):
                _check_regex(SAFE_ID_RE, s, f"detach_from_suites[{idx}]")
                if s not in cleaned_suites:
                    cleaned_suites.append(s)
            detach_from_suites = cleaned_suites
        else:
            raise ValueError("detach_from_suites must be 'all' or a list of suite names")
        return {
            "mode": "remove_task",
            "task_repo": task_repo,
            "task_slug": task_slug,
            "detach_from_suites": detach_from_suites,
        }

    # mode == "import_task" (batch list OR backwards-compatible single-task object)
    if "tasks" in parsed:
        batch_top_keys = {"mode", "tasks", "staging_user_hash"}
        if extra := sorted(set(parsed) - batch_top_keys):
            raise ValueError(f"edits_json for draft_benchmark_task import_task batch has unknown keys: {', '.join(extra)}")
        default_uh: str | None = None
        if "staging_user_hash" in parsed and parsed["staging_user_hash"] is not None:
            raw_uh = parsed["staging_user_hash"]
            _check_regex(STAGING_USER_HASH_RE, raw_uh if _type_tag(raw_uh) == "str" else "", "staging_user_hash")
            default_uh = raw_uh
        raw_tasks = parsed["tasks"]
        if not isinstance(raw_tasks, list) or not raw_tasks:
            raise ValueError("edits_json for draft_benchmark_task import_task 'tasks' must be a non-empty list")
        if len(raw_tasks) > MAX_BATCH_IMPORT_TASKS:
            raise ValueError(
                f"edits_json for draft_benchmark_task import_task exceeds maximum of {MAX_BATCH_IMPORT_TASKS} tasks (got {len(raw_tasks)})"
            )
        items: list[dict[str, Any]] = []
        seen_targets: set[tuple[str, str]] = set()
        seen_staged: set[tuple[str, str]] = set()
        seen_proofs: set[str] = set()
        for idx, raw_item in enumerate(raw_tasks):
            if not isinstance(raw_item, dict):
                raise ValueError(f"tasks[{idx}] must be a JSON object")
            item = _parse_import_task_item(
                raw_item,
                default_user_hash=default_uh,
                allow_mode_key=False,
                label=f"edits_json for draft_benchmark_task import_task tasks[{idx}]",
            )
            target_key = (item["task_repo"], item["task_slug"])
            if target_key in seen_targets:
                raise ValueError(f"duplicate task target in batch import_task: {item['task_repo']}/{item['task_slug']}")
            seen_targets.add(target_key)
            staged_key = (item["staging_user_hash"], item["staging_id"])
            if staged_key in seen_staged:
                raise ValueError(f"duplicate staging_id in batch import_task: {item['staging_id']}")
            seen_staged.add(staged_key)
            if item["proof_id"] is not None:
                if item["proof_id"] in seen_proofs:
                    raise ValueError(f"duplicate proof_id in batch import_task: {item['proof_id']}")
                seen_proofs.add(item["proof_id"])
            items.append(item)
        return {
            "mode": "import_task",
            "batch": True,
            "tasks": items,
        }

    single = _parse_import_task_item(
        parsed,
        default_user_hash=None,
        allow_mode_key=True,
        label="edits_json for draft_benchmark_task import_task",
    )
    single["batch"] = False
    return single


def _detach_task_from_suites(
    edited: Path,
    *,
    env: str,
    task_rel_path: str,
    task_name: str | None,
    detach_from_suites: str | list[str],
    active_eval_suite: str,
) -> tuple[list[str], list[str]]:
    """Remove `task_rel_path` (and `task_name` from its profile) across environment suites.

    Returns `(detached_suites, removed_suites)`. Refuses if detaching leaves the active `eval_suite` empty.
    """
    _ensure_harbor_path()
    import gate
    from cap_harbor import adopt_benchmark

    suites_dir = edited / "evals" / "harbor" / "envs" / env / "suites"
    if not suites_dir.is_dir():
        return [], []

    candidate_names: list[str]
    if detach_from_suites == "all":
        candidate_names = sorted(
            p.name.removesuffix(".yaml")
            for p in suites_dir.iterdir()
            if p.is_file() and p.name.endswith(".yaml") and not p.name.endswith(".profile.yaml")
        )
    else:
        candidate_names = list(detach_from_suites)

    detached_suites: list[str] = []
    removed_suites: list[str] = []
    norm_active = (active_eval_suite or "suites/calibrated.yaml").strip().lstrip("./")
    for s_name in candidate_names:
        suite_path = _check_contained(suites_dir, suites_dir / f"{s_name}.yaml", f"suite:{s_name}")
        if not suite_path.is_file():
            continue
        suite_cfg = adopt_benchmark._load_plain_yaml_dict(suite_path, {})
        raw_tasks = suite_cfg.get("tasks")
        if not isinstance(raw_tasks, list):
            continue
        remaining = [t for t in raw_tasks if not (isinstance(t, dict) and t.get("path") == task_rel_path)]
        if len(remaining) == len(raw_tasks):
            continue

        suite_rel = f"envs/{env}/suites/{s_name}.yaml"
        profile_path = _check_contained(suites_dir, suites_dir / f"{s_name}.profile.yaml", f"profile:{s_name}")
        if not remaining:
            if suite_rel == norm_active:
                raise ValueError(
                    f"cannot remove the last task from active eval_suite {suite_rel!r}: "
                    "switch bundles.evals.eval_suite in kit.yaml to another suite first"
                )
            suite_path.unlink()
            if profile_path.is_file():
                profile_path.unlink()
            removed_suites.append(s_name)
            detached_suites.append(s_name)
            continue

        suite_cfg["tasks"] = remaining
        suite_path.write_text(adopt_benchmark._dump_plain_yaml(suite_cfg, suite_path.name), encoding="utf-8")
        if task_name and profile_path.is_file():
            prof_cfg = adopt_benchmark._load_plain_yaml_dict(profile_path, {})
            wt_map = prof_cfg.get("work_types")
            if isinstance(wt_map, dict):
                new_wt: dict[str, Any] = {}
                for wt_key, wt_val in wt_map.items():
                    if isinstance(wt_val, dict) and isinstance(wt_val.get("tasks"), list):
                        kept_wt_tasks = [t for t in wt_val["tasks"] if t != task_name]
                        if kept_wt_tasks:
                            new_wt[wt_key] = {**wt_val, "tasks": kept_wt_tasks}
                    else:
                        new_wt[wt_key] = wt_val
                prof_cfg["work_types"] = new_wt
            if isinstance(prof_cfg.get("anchors"), list):
                prof_cfg["anchors"] = [a for a in prof_cfg["anchors"] if a != task_name]
            if isinstance(prof_cfg.get("canaries"), list):
                prof_cfg["canaries"] = [c for c in prof_cfg["canaries"] if c != task_name]
            profile_path.write_text(adopt_benchmark._dump_plain_yaml(prof_cfg, profile_path.name), encoding="utf-8")
            gate.load_profile(profile_path)
        detached_suites.append(s_name)

    return detached_suites, removed_suites


class _StagedSecurityViolation(ValueError):
    """Internal ValueError subclass flagging a per-folder staged security/tamper violation.

    Caught by `_run_draft_benchmark_task` to delete ONLY the offending staged folder while
    preserving non-tampered staged folders on failure (re-raised transparently as ValueError).
    """


_SECURITY_STATIC_ISSUE_MARKERS: tuple[str, ...] = (
    ": must be valid UTF-8 text",
    ": contains disallowed NUL or control character",
    "symlink not allowed:",
)


def _resolve_manifest_from_proof(
    *,
    sessions_volume: Path | None,
    proof_id: str,
    expected_manifest_digest: str,
) -> dict[str, str]:
    """Read `<sessions_volume>/_uploaded_proofs/<proof_id>/report.json`, validate its `files_manifest`,
    and assert its canonical SHA-256 equals `expected_manifest_digest` (fail closed)."""
    if sessions_volume is None or sessions_volume.is_symlink() or not sessions_volume.is_dir():
        raise ValueError(
            "sessions_volume is required as a non-symlink directory to verify uploaded proof reports"
        )
    proof_dir = _check_contained(
        sessions_volume,
        sessions_volume / "_uploaded_proofs" / proof_id,
        "uploaded_proof_dir",
    )
    report_path = proof_dir / "report.json"
    if report_path.is_symlink() or not report_path.is_file():
        raise ValueError(f"uploaded proof report not found: {report_path}")
    try:
        report = json.loads(report_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"invalid uploaded proof report {report_path}: {exc}") from None
    if not isinstance(report, dict) or not isinstance(report.get("files_manifest"), dict):
        raise ValueError(f"uploaded proof report missing valid files_manifest: {report_path}")
    proven_manifest = _validate_files_manifest_mapping(report["files_manifest"], f"proof({proof_id}).files_manifest")
    actual_digest = _canonical_manifest_digest(proven_manifest)
    if actual_digest != expected_manifest_digest:
        raise _StagedSecurityViolation(
            f"uploaded proof {proof_id!r} files_manifest digest mismatch: "
            f"expected {expected_manifest_digest[:12]}, got {actual_digest[:12]}"
        )
    return proven_manifest


def compute_harbor_task_checksum(task_dir: Path) -> str:
    """Exact Harbor v0.26.0 `Task.checksum` (`dirhash.dirhash_impl(dir, 'sha256')` with default
    Protocol(entry_properties=('name', 'data'))), matching `tasks-staging.ts:computeHarborTaskChecksum`."""
    def _hash_dir(cur: Path) -> str:
        descriptors: list[str] = []
        for entry in cur.iterdir():
            if entry.is_symlink():
                raise ValueError(f"symlink not allowed in task directory: {entry}")
            if entry.is_file():
                digest = hashlib.sha256(entry.read_bytes()).hexdigest()
                descriptors.append(f"data:{digest}\0name:{entry.name}")
            elif entry.is_dir():
                sub = _hash_dir(entry)
                if sub is not None:
                    descriptors.append(f"dirhash:{sub}\0name:{entry.name}")
        if not descriptors and cur != task_dir:
            return None  # type: ignore[return-value]
        descriptors.sort()
        return hashlib.sha256("\0\0".join(descriptors).encode("utf-8")).hexdigest()

    return _hash_dir(task_dir)


def _format_receipt_proven_at(proof_report: dict[str, Any] | None) -> str:
    for key in ("proven_at", "finished_at", "completed_at"):
        raw = (proof_report or {}).get(key)
        if isinstance(raw, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z", raw.strip()):
            return raw.strip()
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _import_one_benchmark_task(
    *,
    item: dict[str, Any],
    idx: int,
    tmp_root: Path,
    edited: Path,
    env: str,
    active_eval_suite: str,
    release_paths: set[str],
    staging_root: Path | None,
    sessions_volume: Path | None,
    resolved_code_dir: Path,
    template_dir: Path,
) -> dict[str, Any]:
    _ensure_harbor_path()
    from cap_harbor import adopt_benchmark, benchmark_gen

    task_repo: str = item["task_repo"]
    task_slug: str = item["task_slug"]
    task_prefix = f"evals/harbor/tasks/{task_repo}/{task_slug}/"
    task_rel_path = f"tasks/{task_repo}/{task_slug}"
    if any(p.startswith(task_prefix) for p in release_paths):
        raise ValueError(
            f"cannot modify {task_prefix}: release MANIFEST already ships this task path"
        )
    if staging_root is None or staging_root.is_symlink() or not staging_root.is_dir():
        raise ValueError("staging_volume is required as a non-symlink directory for draft_benchmark_task import_task")

    staged_dir = _check_contained(
        staging_root,
        staging_root / "_tasks_staging" / item["staging_user_hash"] / item["staging_id"],
        "staged_task_dir",
    )
    try:
        _check_tree_no_symlinks_and_bounds(staged_dir, "staged_task_dir")
    except _DirectoryEnumerationError:
        raise
    except ValueError as exc:
        raise _StagedSecurityViolation(str(exc)) from None

    files_manifest: dict[str, str] | None = item["files_manifest"]
    if files_manifest is None:
        assert item.get("proof_id") and item.get("manifest_digest")
        files_manifest = _resolve_manifest_from_proof(
            sessions_volume=sessions_volume,
            proof_id=item["proof_id"],
            expected_manifest_digest=item["manifest_digest"],
        )

    present_rels: set[str] = set()
    for walk_top, _dirs, walk_files in os.walk(staged_dir, followlinks=False, onerror=_raise_walk_error):
        top_p = Path(walk_top)
        for fname in walk_files:
            entry = top_p / fname
            if not stat.S_ISREG(_walk_file_stat(entry).st_mode):
                raise _StagedSecurityViolation("symlink or non-regular file not allowed in staged_task_dir")
            present_rels.add(entry.relative_to(staged_dir).as_posix())
    if missing_staged := sorted(set(files_manifest) - present_rels):
        raise _StagedSecurityViolation(f"staged task folder missing expected file(s): {', '.join(missing_staged)}")
    if extra_staged := sorted(present_rels - set(files_manifest)):
        raise _StagedSecurityViolation(f"staged task folder contains unexpected file(s): {', '.join(extra_staged)}")

    staged_copy = tmp_root / f"task_src_{idx}"
    staged_copy.mkdir(parents=True, exist_ok=True)
    total_bytes = 0
    for rel_key, expected_sha in sorted(files_manifest.items()):
        if rel_key == "tests/hidden/tests" or rel_key.startswith("tests/hidden/tests/"):
            raise ValueError(
                f"{rel_key}: top-level hidden verifier package must not be named 'tests' "
                "(collides with Databricks Sandbox site-packages/tests; use a distinct package name)"
            )
        src_file = _check_contained(staged_dir, staged_dir / rel_key, f"staged:{rel_key}")
        raw_bytes = src_file.read_bytes()
        if len(raw_bytes) > MAX_TASK_FILE_BYTES:
            raise _StagedSecurityViolation(
                f"staged task file {rel_key!r} ({len(raw_bytes)} bytes) exceeds maximum file size "
                f"of {MAX_TASK_FILE_BYTES} bytes"
            )
        actual_sha = hashlib.sha256(raw_bytes).hexdigest()
        if actual_sha != expected_sha:
            raise _StagedSecurityViolation(
                f"staged task file {rel_key!r} SHA-256 mismatch: expected {expected_sha[:12]}, got {actual_sha[:12]}"
            )
        total_bytes += len(raw_bytes)
        if total_bytes > MAX_TASK_TOTAL_BYTES:
            raise _StagedSecurityViolation(
                f"staged task total size ({total_bytes} bytes) exceeds maximum allowed size "
                f"of {MAX_TASK_TOTAL_BYTES} bytes"
            )
        dst_tmp = _check_contained(staged_copy, staged_copy / rel_key, f"task_src:{rel_key}")
        dst_tmp.parent.mkdir(parents=True, exist_ok=True)
        dst_tmp.write_bytes(raw_bytes)

    static_issues = benchmark_gen.scan_uploaded_task(
        staged_copy,
        template_dir,
        code_dir=resolved_code_dir,
    )
    if static_issues:
        msg = "uploaded task failed static scan: " + "; ".join(static_issues)
        if any(
            marker in issue
            for issue in static_issues
            for marker in _SECURITY_STATIC_ISSUE_MARKERS
        ):
            raise _StagedSecurityViolation(msg)
        raise ValueError(msg)

    solvability_checked = False
    proof_status = "not_proven"
    proof_report: dict[str, Any] | None = None
    if item.get("proof_id"):
        if sessions_volume is None or sessions_volume.is_symlink() or not sessions_volume.is_dir():
            raise ValueError(
                "sessions_volume is required as a non-symlink directory to verify uploaded proof reports"
            )
        proof_dir = _check_contained(
            sessions_volume,
            sessions_volume / "_uploaded_proofs" / item["proof_id"],
            "uploaded_proof_dir",
        )
        try:
            proof_report = adopt_benchmark.verify_uploaded_proof_report(
                proof_dir,
                expected_files_manifest=files_manifest,
                task_dir=staged_copy,
                code_dir=resolved_code_dir,
            )
        except ValueError as exc:
            if "files_manifest does not match staged task files" in str(exc):
                raise _StagedSecurityViolation(str(exc)) from None
            raise
        solvability_checked = True
        proof_status = "proven"

    task_name = adopt_benchmark._read_task_name(staged_copy)
    task_dst = _check_contained(edited, edited / "evals" / "harbor" / "tasks" / task_repo / task_slug, "task_dst")
    if task_dst.exists():
        if not item["overwrite_task"]:
            raise ValueError(
                f"task already exists in installed inputs: {task_rel_path} "
                "(pass overwrite_task=true to replace it)"
            )
        shutil.rmtree(task_dst)
    _copy_no_symlinks(staged_copy, task_dst)
    adopt_benchmark._apply_covers_metadata_to_task_toml(
        task_dst / "task.toml",
        covers_skills=item["covers_skills"],
        covers_mcp_servers=item["covers_mcp_servers"],
        covers_harnesses=item["covers_harnesses"],
    )
    adopt_benchmark._apply_proof_status_to_task_toml(task_dst / "task.toml", proof_status)
    for rel in adopt_benchmark.EXEC_TASK_FILES:
        if (p := task_dst / rel).is_file():
            os.chmod(p, 0o755)
    receipt_path = _check_contained(
        edited,
        edited / "evals" / "harbor" / "envs" / env / "proofs" / task_repo / f"{task_slug}.json",
        "proof_receipt",
    )
    if solvability_checked:
        receipt_doc = {
            "schema_version": 1,
            "task_repo": task_repo,
            "task_slug": task_slug,
            "task_checksum": compute_harbor_task_checksum(task_dst),
            "proof_id": item["proof_id"],
            "oracle_passed": True,
            "nop_failed": True,
            "proven_at": _format_receipt_proven_at(proof_report),
        }
        receipt_path.parent.mkdir(parents=True, exist_ok=True)
        receipt_path.write_text(json.dumps(receipt_doc, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    elif receipt_path.exists() and not receipt_path.is_symlink():
        receipt_path.unlink()
        if receipt_path.parent.is_dir() and not any(receipt_path.parent.iterdir()):
            receipt_path.parent.rmdir()
    if item["suite_name"]:
        if not solvability_checked:
            norm_active = active_eval_suite.lstrip("./")
            if norm_active in (
                f"envs/{env}/suites/{item['suite_name']}.yaml",
                f"suites/{item['suite_name']}.yaml",
            ):
                raise ValueError(
                    f"cannot attach unproven uploaded task to active eval_suite {active_eval_suite!r}: "
                    f"{adopt_benchmark.PROVE_UPLOADED_GUIDANCE}, or target a non-gating diagnostic suite"
                )
            if item.get("margin_explicit"):
                raise ValueError(
                    f"cannot attach unproven uploaded task to suite {item['suite_name']!r} with a gating margin: "
                    f"omit margin for a non-gating diagnostic suite, or {adopt_benchmark.PROVE_UPLOADED_GUIDANCE}"
                )
        adopt_benchmark._update_suite_files(
            edited,
            env=env,
            suite_name=item["suite_name"],
            task_rel_path=task_rel_path,
            task_name=task_name,
            work_type=item["work_type"],
            margin=item["margin"],
            margin_rationale=item.get("margin_rationale"),
            diagnostic_unproven=not solvability_checked,
        )

    return {
        "task_repo": task_repo,
        "task_slug": task_slug,
        "task_name": task_name,
        "task_path": task_rel_path,
        "suite_name": item["suite_name"],
        "work_type": item["work_type"],
        "proof_id": item.get("proof_id"),
        "proof_status": proof_status,
        "solvability_checked": solvability_checked,
    }


def _run_draft_benchmark_task(
    *,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str,
    note: str,
    payload: dict[str, Any],
    sessions_volume: Path | None,
    staging_volume: Path | None = None,
    code_dir: str = "",
) -> dict[str, Any]:
    """Governed import (single or all-or-nothing batch) / remove of hand-authored Harbor task(s) under `evals/harbor/tasks/<repo>/<slug>/`."""
    _ensure_harbor_path()
    import yaml
    from cap_harbor import adopt_benchmark

    rel_changes = _load_verified_changes_module(release)
    listing = (installed / "INPUTS").read_bytes() if (installed / "INPUTS").is_file() else None
    old_tree = rel_changes.read_tree(installed, env, listing)
    if listing is not None and rel_changes.manifest(old_tree) != listing:
        raise ValueError("installed inputs directory does not match its INPUTS manifest")
    if rel_changes.digest(old_tree) != installed_digest:
        raise ValueError(
            f"installed inputs digest mismatch: expected {installed_digest[:12]}, got {rel_changes.digest(old_tree)[:12]}"
        )
    release_paths = rel_changes.release_paths_of(release)

    mode = payload["mode"]
    is_batch = mode == "import_task" and bool(payload.get("batch"))
    import_items: list[dict[str, Any]] = payload["tasks"] if is_batch else ([payload] if mode == "import_task" else [])

    staging_root = staging_volume if staging_volume is not None else sessions_volume
    succeeded = False
    quarantined_items: list[dict[str, Any]] = []

    def _cleanup_staged_dirs(items_to_delete: list[dict[str, Any]]) -> None:
        if mode != "import_task" or staging_root is None:
            return
        if staging_root.is_symlink() or not staging_root.is_dir():
            return
        for item in items_to_delete:
            raw_staged = staging_root / "_tasks_staging" / item["staging_user_hash"] / item["staging_id"]
            if not raw_staged.is_symlink() and raw_staged.exists():
                safe_staged = _check_contained(staging_root, raw_staged, "staged_task_dir")
                if safe_staged.is_dir():
                    shutil.rmtree(safe_staged)

    try:
        if mode == "remove_task":
            task_repo: str = payload["task_repo"]
            task_slug: str = payload["task_slug"]
            task_prefix = f"evals/harbor/tasks/{task_repo}/{task_slug}/"
            task_rel_path = f"tasks/{task_repo}/{task_slug}"
            if any(p.startswith(task_prefix) for p in release_paths):
                raise ValueError(
                    f"cannot modify {task_prefix}: release MANIFEST already ships this task path"
                )
        else:
            for item in import_items:
                task_prefix = f"evals/harbor/tasks/{item['task_repo']}/{item['task_slug']}/"
                if any(p.startswith(task_prefix) for p in release_paths):
                    raise ValueError(
                        f"cannot modify {task_prefix}: release MANIFEST already ships this task path"
                    )

        with tempfile.TemporaryDirectory(prefix="cap-draft-task-") as tmp:
            tmp_root = Path(tmp)
            edited = tmp_root / "edited"
            _copy_no_symlinks(installed, edited, skip_root_names={"INPUTS"})

            kit_path = edited / "config" / env / "kit.yaml"
            if not kit_path.is_file():
                raise ValueError(f"installed inputs missing config/{env}/kit.yaml")
            old_kit_raw, old_kit = _read_plain_kit_yaml(kit_path, rel_changes)
            evals_cfg = (old_kit.get("bundles") or {}).get("evals") if isinstance(old_kit.get("bundles"), dict) else None
            active_eval_suite = (
                str(evals_cfg.get("eval_suite"))
                if isinstance(evals_cfg, dict) and isinstance(evals_cfg.get("eval_suite"), str) and evals_cfg.get("eval_suite").strip()
                else "suites/calibrated.yaml"
            )

            detached_suites: list[str] = []
            removed_suites: list[str] = []
            imported_results: list[dict[str, Any]] = []
            task_name: str | None = None

            if mode == "import_task":
                resolved_code_dir = Path(code_dir) if code_dir else Path(__file__).resolve().parent.parent
                template_dir = resolved_code_dir / "task-template" / "from-session"
                if not template_dir.is_dir():
                    raise ValueError(f"task template directory not found: {template_dir}")
                for idx, item in enumerate(import_items):
                    try:
                        imported_results.append(
                            _import_one_benchmark_task(
                                item=item,
                                idx=idx,
                                tmp_root=tmp_root,
                                edited=edited,
                                env=env,
                                active_eval_suite=active_eval_suite,
                                release_paths=release_paths,
                                staging_root=staging_root,
                                sessions_volume=sessions_volume,
                                resolved_code_dir=resolved_code_dir,
                                template_dir=template_dir,
                            )
                        )
                    except _StagedSecurityViolation:
                        quarantined_items.append(item)
                        raise
            else:
                # mode == "remove_task"
                task_dst = _check_contained(edited, edited / "evals" / "harbor" / "tasks" / task_repo / task_slug, "task_dst")
                if not task_dst.is_dir():
                    raise ValueError(f"task does not exist in installed inputs: {task_rel_path}")
                if (task_dst / "task.toml").is_file():
                    try:
                        task_name = adopt_benchmark._read_task_name(task_dst)
                    except ValueError:
                        task_name = None
                shutil.rmtree(task_dst)
                repo_dir = task_dst.parent
                if repo_dir.is_dir() and not any(repo_dir.iterdir()):
                    repo_dir.rmdir()
                receipt_path = _check_contained(
                    edited,
                    edited / "evals" / "harbor" / "envs" / env / "proofs" / task_repo / f"{task_slug}.json",
                    "proof_receipt",
                )
                if receipt_path.is_file() and not receipt_path.is_symlink():
                    receipt_path.unlink()
                    if receipt_path.parent.is_dir() and not any(receipt_path.parent.iterdir()):
                        receipt_path.parent.rmdir()
                detached_suites, removed_suites = _detach_task_from_suites(
                    edited,
                    env=env,
                    task_rel_path=task_rel_path,
                    task_name=task_name,
                    detach_from_suites=payload["detach_from_suites"],
                    active_eval_suite=active_eval_suite,
                )

            edited_kit_raw, edited_kit = _read_plain_kit_yaml(kit_path, rel_changes)
            if edited_kit_raw != old_kit_raw or not _strict_equal(old_kit, edited_kit):
                raise ValueError("draft_benchmark_task must not modify kit.yaml")
            new_tree = rel_changes.read_tree(edited, env, listing)
            problems = rel_changes.check_kit_yaml(old_kit, edited_kit)
            problems += rel_changes.check_inputs(new_tree, env, release_paths, yaml.safe_load, eval_suite=active_eval_suite)
            if problems:
                raise ValueError("; ".join(problems))

            _check_tree_no_symlinks_and_bounds(edited, "edited_tree")

            drafted = _invoke_changes_draft(
                release=release,
                installed=installed,
                edited=edited,
                out=out,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest,
                note=note,
            )
            succeeded = True
            if is_batch:
                n_proven = sum(1 for r in imported_results if r["solvability_checked"])
                all_proven = n_proven == len(imported_results)
                batch_proof_status = "proven" if all_proven else ("not_proven" if n_proven == 0 else "mixed")
                return {
                    **drafted,
                    "source": "uploaded_task_batch",
                    "task_count": len(imported_results),
                    "solvability_checked": all_proven,
                    "proof_status": batch_proof_status,
                    "tasks": imported_results,
                    "detached_suites": detached_suites,
                    "removed_suites": removed_suites,
                }
            if mode == "import_task":
                only = imported_results[0]
                return {
                    **drafted,
                    "source": "uploaded_task",
                    "solvability_checked": only["solvability_checked"],
                    "proof_status": only["proof_status"],
                    "task_name": only["task_name"],
                    "task_path": only["task_path"],
                    "detached_suites": detached_suites,
                    "removed_suites": removed_suites,
                }
            return {
                **drafted,
                "source": "removed_task",
                "solvability_checked": False,
                "proof_status": None,
                "task_name": task_name,
                "task_path": task_rel_path,
                "detached_suites": detached_suites,
                "removed_suites": removed_suites,
            }
    finally:
        if succeeded:
            _cleanup_staged_dirs(import_items)
        elif quarantined_items:
            _cleanup_staged_dirs(quarantined_items)


def _parse_adopt_metadata_payload(
    *,
    edits_json: str,
    covers_skills: list[str] | tuple[str, ...] | None,
    covers_mcp_servers: list[str] | tuple[str, ...] | None,
    covers_harnesses: list[str] | tuple[str, ...] | None,
) -> tuple[list[str], list[str], list[str]]:
    """Parse optional `covers_*` metadata from explicit arguments or `edits_json` on `action='adopt'`."""
    _ensure_harbor_path()
    from cap_harbor import adopt_benchmark

    raw_skills: Any = covers_skills
    raw_mcps: Any = covers_mcp_servers
    raw_harnesses: Any = covers_harnesses

    if edits_json and edits_json.strip():
        _check_edits_json_size(edits_json)
        parsed = _json_loads_strict(edits_json, "edits_json")
        if not isinstance(parsed, dict):
            raise ValueError("edits_json for adopt must be a JSON object when provided")
        allowed_keys = {"covers_skills", "covers_mcp_servers", "covers_harnesses"}
        if unknown := sorted(set(parsed) - allowed_keys):
            raise ValueError(f"edits_json for adopt has unknown keys: {', '.join(unknown)}")
        if raw_skills is None and "covers_skills" in parsed:
            raw_skills = parsed["covers_skills"]
        if raw_mcps is None and "covers_mcp_servers" in parsed:
            raw_mcps = parsed["covers_mcp_servers"]
        if raw_harnesses is None and "covers_harnesses" in parsed:
            raw_harnesses = parsed["covers_harnesses"]

    return adopt_benchmark.validate_covers_metadata(
        covers_skills=raw_skills,
        covers_mcp_servers=raw_mcps,
        covers_harnesses=raw_harnesses,
    )


def _parse_rollback_part_payload(
    *,
    edits_json: str,
    target_digest: str = "",
    part_kind: str = "",
    part_name: str = "",
) -> dict[str, str]:
    """Validate `rollback_part` inputs (enforcing Refusal #5: unsupported `part_kind` & path traversal)."""
    raw_digest: Any = target_digest
    raw_kind: Any = part_kind
    raw_name: Any = part_name

    if edits_json and edits_json.strip():
        _check_edits_json_size(edits_json)
        parsed = _json_loads_strict(edits_json, "edits_json")
        if not isinstance(parsed, dict):
            raise ValueError("edits_json for rollback_part must be a JSON object")
        allowed_keys = {"target_digest", "part_kind", "part_name"}
        if unknown := sorted(set(parsed) - allowed_keys):
            raise ValueError(f"edits_json for rollback_part has unknown keys: {', '.join(unknown)}")
        if not raw_digest and "target_digest" in parsed:
            raw_digest = parsed["target_digest"]
        if not raw_kind and "part_kind" in parsed:
            raw_kind = parsed["part_kind"]
        if not raw_name and "part_name" in parsed:
            raw_name = parsed["part_name"]

    if not isinstance(raw_digest, str) or not raw_digest:
        raise ValueError("rollback_part requires target_digest (64-char hex SHA-256)")
    _reject_path_meta(raw_digest, "target_digest")
    if not SHA256_RE.fullmatch(raw_digest):
        raise ValueError(f"invalid target_digest {raw_digest!r}: expected 64-character lowercase hex SHA-256")

    if not isinstance(raw_kind, str) or raw_kind not in ROLLBACK_PART_KINDS:
        raise ValueError(
            f"unsupported rollback part_kind {raw_kind!r}: expected one of {ROLLBACK_PART_KINDS}"
        )

    if raw_name is None:
        raw_name = ""
    if not isinstance(raw_name, str):
        raise ValueError("part_name must be a string")
    if bad_cp := find_forbidden_config_unicode(raw_name):
        raise ValueError(f"part_name must not contain forbidden Unicode character {bad_cp}")
    if raw_name:
        _reject_path_meta(raw_name, "part_name")

    clean_name = raw_name.strip()
    if clean_name:
        _reject_path_meta(clean_name, "part_name")

    if raw_kind == "model_service":
        if not clean_name or not SERVICE_SHORT_NAME_RE.fullmatch(clean_name):
            raise ValueError(
                f"invalid part_name {clean_name!r} for part_kind='model_service': expected short service name"
            )
    elif raw_kind == "mcp_servers":
        if clean_name:
            if not MCP_SERVER_FQN_RE.fullmatch(clean_name) or clean_name.count(".") != 2:
                raise ValueError(
                    f"invalid part_name {clean_name!r} for part_kind='mcp_servers': expected '<catalog>.<schema>.<name>'"
                )
    elif raw_kind == "skills":
        if clean_name and not SKILL_SHORT_NAME_RE.fullmatch(clean_name):
            raise ValueError(
                f"invalid part_name {clean_name!r} for part_kind='skills': expected skill short name"
            )
    elif raw_kind == "coding_agent_config":
        if clean_name and not AGENT_NAME_RE.fullmatch(clean_name):
            raise ValueError(
                f"invalid part_name {clean_name!r} for part_kind='coding_agent_config': expected {AGENT_NAME_RE.pattern}"
            )
    elif raw_kind == "client_pins":
        if clean_name and clean_name not in ("all", "policy_tiers"):
            raise ValueError(
                f"invalid part_name {clean_name!r} for part_kind='client_pins': expected '', 'all', or 'policy_tiers'"
            )
    elif raw_kind == "kill_switch":
        if clean_name and not SERVICE_SHORT_NAME_RE.fullmatch(clean_name):
            raise ValueError(
                f"invalid part_name {clean_name!r} for part_kind='kill_switch': expected short service name"
            )

    return {
        "target_digest": raw_digest,
        "part_kind": raw_kind,
        "part_name": clean_name,
    }


def _resolve_approvals_table_name(
    *,
    approvals_table: str,
    trials_table: str,
    catalog_from_kit: str,
) -> str:
    if approvals_table:
        parts = approvals_table.split(".")
        if len(parts) != 3 or not all(PLAIN_CATALOG_RE.fullmatch(p) for p in parts):
            raise ValueError(f"invalid approvals_table identifier {approvals_table!r}")
        return approvals_table
    if trials_table and "." in trials_table:
        cat = trials_table.split(".", 1)[0]
        if PLAIN_CATALOG_RE.fullmatch(cat):
            return f"{cat}.cap_obs.change_approvals_v1"
    if catalog_from_kit and PLAIN_CATALOG_RE.fullmatch(catalog_from_kit):
        return f"{catalog_from_kit}.cap_obs.change_approvals_v1"
    return ""


def _verify_rollback_digest_approved(
    target_digest: str,
    *,
    env: str,
    approvals_table: str = "",
    approved_digests: set[str] | frozenset[str] | Callable[[str, str], bool] | None = None,
) -> None:
    """Enforce Refusal #1: `target_digest` must exist in `cap_obs.change_approvals_v1` for `env`."""
    if approved_digests is not None:
        if callable(approved_digests):
            ok = bool(approved_digests(env, target_digest))
        else:
            ok = target_digest in approved_digests
        if not ok:
            raise ValueError(
                f"target_digest {target_digest} not found in cap_obs.change_approvals_v1 for env {env!r}"
            )
        return

    if not approvals_table:
        raise ValueError(
            "rollback_part requires --approvals-table (or --trials-table / approved_digests) "
            "to verify target_digest in cap_obs.change_approvals_v1"
        )
    parts = approvals_table.split(".")
    if len(parts) != 3 or not all(PLAIN_CATALOG_RE.fullmatch(p) for p in parts):
        raise ValueError(f"invalid approvals_table {approvals_table!r}")

    from pyspark.sql import SparkSession
    from pyspark.sql import functions as F

    spark = SparkSession.builder.getOrCreate()
    df = (
        spark.table(approvals_table)
        .filter(
            (F.col("env") == F.lit(env))
            & ((F.col("tree_inputs") == F.lit(target_digest)) | (F.col("base_inputs") == F.lit(target_digest)))
        )
        .limit(1)
    )
    if not df.collect():
        raise ValueError(
            f"target_digest {target_digest} not found in {approvals_table} for env {env!r}"
        )


def _load_effective_defined_services(release_dir: Path, edited_dir: Path, env: str) -> dict[str, str]:
    """Load anchored release `model_services*.yml` plus any overlaid `model_services_<env>.yml` in `edited_dir`."""
    import yaml

    services = _load_anchored_model_services(release_dir, env)
    overlay_yml = edited_dir / "bundles" / "core" / "resources" / f"model_services_{env}.yml"
    if overlay_yml.is_file() and not overlay_yml.is_symlink():
        doc = yaml.safe_load(overlay_yml.read_text(encoding="utf-8")) or {}
        if isinstance(doc, dict):
            for scope_svcs in (
                (doc.get("resources") or {}).get("model_services") or {},
                (((doc.get("targets") or {}).get("kit") or {}).get("resources") or {}).get("model_services") or {},
                (((doc.get("targets") or {}).get(env) or {}).get("resources") or {}).get("model_services") or {},
            ):
                if isinstance(scope_svcs, dict):
                    for key, s in scope_svcs.items():
                        if not isinstance(s, dict):
                            continue
                        short_name = str(s.get("model_service_id") or key)
                        dests = ((s.get("config") or {}).get("routing") or {}).get("destinations") or []
                        backing = ""
                        if isinstance(dests, list) and dests and isinstance(dests[0], dict):
                            ppt = dests[0].get("pay_per_token_config") or {}
                            raw_model = ppt.get("model") if isinstance(ppt, dict) else ""
                            if isinstance(raw_model, str) and raw_model.startswith("models/system.ai."):
                                cand = raw_model.removeprefix("models/system.ai.")
                                if CODEX_BACKING_RE.fullmatch(cand):
                                    backing = cand
                        services[short_name] = backing
    return services


def _extract_cfg_system_ai_pairs(
    cfg_doc: dict[str, Any] | None,
    *,
    only_agent: str | None = None,
    include_smart_defaults: bool = True,
) -> set[tuple[str, str]]:
    out: set[tuple[str, str]] = set()
    if not isinstance(cfg_doc, dict):
        return out
    for entry in cfg_doc.get("enabled_agents") or []:
        if not isinstance(entry, dict) or not isinstance(entry.get("agent"), str):
            continue
        ag = entry["agent"]
        if only_agent is not None and ag != only_agent:
            continue
        ec = entry.get("config") or {}
        if not isinstance(ec, dict):
            continue
        ms_list = ((ec.get("models") or {}).get("model_services")) if isinstance(ec.get("models"), dict) else None
        for m in ms_list or []:
            if isinstance(m, str) and m.startswith("system.ai."):
                out.add((f"agent:{ag}", m))
        dm_map = ec.get("default_models") if isinstance(ec.get("default_models"), dict) else {}
        for v in dm_map.values():
            if isinstance(v, str) and v.startswith("system.ai."):
                out.add((f"agent:{ag}", v))
    if include_smart_defaults:
        smart = cfg_doc.get("smart_defaults")
        if isinstance(smart, dict):
            for tier in smart.get("tiers") or []:
                if isinstance(tier, dict) and isinstance(tier.get("recommended_model"), str):
                    rm = tier["recommended_model"]
                    if rm.startswith("system.ai."):
                        out.add(("smart_defaults", rm))
    return out


def _collect_rollback_allowed_system_ai_refs(
    *,
    old_cfg: dict[str, Any] | None,
    hist_cfg: dict[str, Any] | None,
    part_kind: str,
    part_name: str,
) -> frozenset[tuple[str, str]]:
    allowed = _extract_cfg_system_ai_pairs(old_cfg)
    if part_kind == "coding_agent_config":
        if part_name:
            allowed |= _extract_cfg_system_ai_pairs(
                hist_cfg, only_agent=part_name, include_smart_defaults=False
            )
        else:
            allowed |= _extract_cfg_system_ai_pairs(
                hist_cfg, only_agent=None, include_smart_defaults=True
            )
    return frozenset(allowed)


def _validate_merged_rollback_tree(
    *,
    edited: Path,
    env: str,
    old_kit: dict[str, Any],
    new_kit: dict[str, Any],
    new_ks: dict[str, Any],
    new_cfg: dict[str, Any],
    new_client: dict[str, Any],
    defined_services: dict[str, str],
    release_paths: set[str],
    new_tree_paths: set[str],
    rel_changes: types.ModuleType,
    rel_cac: types.ModuleType,
    allowed_system_ai_refs: set[tuple[str, str]] | frozenset[tuple[str, str]] | None = None,
) -> None:
    """Enforce Refusal #4: re-validate the merged rollback tree against all current live config & schema rules."""
    import yaml

    allowed_sys_ai = frozenset(allowed_system_ai_refs or ())

    # 0. Full Family A v5 Unicode guard across all rolled-back config trees (Cc, Cf, Co, U+2028/2029, Tag).
    _reject_forbidden_config_unicode_recursive(new_kit, "kit.yaml")
    _reject_forbidden_config_unicode_recursive(new_ks, "kill-switch.json")
    _reject_forbidden_config_unicode_recursive(new_cfg, "coding-agent-config.json")
    _reject_forbidden_config_unicode_recursive(new_client, "client.json")

    catalog = new_kit.get("catalog")
    if not isinstance(catalog, str) or not catalog.strip():
        raise ValueError("kit.yaml is missing a valid catalog")

    # 1. Validate kit.yaml immutables and extra_model_services.
    old_trace = (old_kit.get("terraform") or {}).get("trace_table") if isinstance(old_kit.get("terraform"), dict) else None
    new_trace = (new_kit.get("terraform") or {}).get("trace_table") if isinstance(new_kit.get("terraform"), dict) else None
    if not _strict_equal(old_trace, new_trace):
        raise ValueError("rollback cannot modify kit.yaml terraform.trace_table")

    tf_sec = new_kit.get("terraform") if isinstance(new_kit.get("terraform"), dict) else {}
    extra_list = tf_sec.get("extra_model_services") or []
    if not isinstance(extra_list, list):
        raise ValueError("kit.yaml terraform.extra_model_services must be a list")
    if len(extra_list) != len(set(extra_list)):
        raise ValueError("kit.yaml terraform.extra_model_services must not contain duplicates")
    if "cap_assistant" in extra_list:
        raise ValueError("cap_assistant cannot appear in terraform.extra_model_services")
    for svc in extra_list:
        if not isinstance(svc, str) or svc not in defined_services:
            raise ValueError(
                f"invalid rollback config: extra_model_services entry {svc!r} is not defined in bundles/core"
            )

    # 2. Validate kill-switch.json against defined & granted services.
    _validate_kill_switch_doc(new_ks, env=env, kit_doc=new_kit, defined_services=defined_services, rel_cac=rel_cac)
    killed_set = set(new_ks.get("killed_model_services") or [])
    granted_services = KIT_DEFAULT_MODEL_SERVICES | set(extra_list)

    # 3. Validate coding-agent-config.json (if it uses update_mask schema).
    if new_cfg and set(new_cfg.keys()) <= CODING_AGENT_UPDATE_MASK_KEYS:
        expected_prefix = f"{catalog}.cap_gateway."
        enabled_agents = new_cfg.get("enabled_agents")
        if enabled_agents is not None:
            if not isinstance(enabled_agents, list) or not enabled_agents:
                raise ValueError("invalid rollback config: coding-agent-config.json enabled_agents must be non-empty")
            seen_agents: set[str] = set()
            for entry in enabled_agents:
                if not isinstance(entry, dict) or not isinstance(entry.get("agent"), str):
                    raise ValueError("invalid rollback config: enabled_agents entry is missing string 'agent'")
                ag = entry["agent"]
                if ag in seen_agents:
                    raise ValueError(f"invalid rollback config: duplicate enabled_agents entry {ag!r}")
                seen_agents.add(ag)
                ec = entry.get("config") or {}
                if not isinstance(ec, dict):
                    raise ValueError(f"invalid rollback config: {ag} config must be an object")
                ms_list = ((ec.get("models") or {}).get("model_services")) if isinstance(ec.get("models"), dict) else None
                dm_map = ec.get("default_models") if isinstance(ec.get("default_models"), dict) else {}
                if ms_list is not None:
                    if not isinstance(ms_list, list) or not ms_list:
                        raise ValueError(f"invalid rollback config: {ag} model_services must be a non-empty list")
                    for where_lbl, model_ref in (
                        [(f"{ag}.model_services[{i}]", m) for i, m in enumerate(ms_list)]
                        + [(f"{ag}.default_models.{k}", v) for k, v in dm_map.items()]
                    ):
                        if not isinstance(model_ref, str):
                            raise ValueError(f"invalid rollback config: {where_lbl} must be a string")
                        _check_not_cap_assistant(model_ref, where_lbl)
                        if model_ref.startswith("system.ai."):
                            if not DIRECT_SYSTEM_AI_MODEL_RE.fullmatch(model_ref):
                                raise ValueError(
                                    f"invalid rollback config: {where_lbl} ({model_ref!r}) is not a valid system.ai.<model> FQN"
                                )
                            if (f"agent:{ag}", model_ref) not in allowed_sys_ai:
                                raise ValueError(
                                    f"invalid rollback config: {where_lbl} introduces unapproved direct system.ai model {model_ref!r}"
                                )
                            continue
                        if not model_ref.startswith(expected_prefix):
                            raise ValueError(
                                f"invalid rollback config: {where_lbl} ({model_ref!r}) does not belong to {expected_prefix}*"
                            )
                        svc_short = model_ref[len(expected_prefix) :]
                        if svc_short not in defined_services:
                            raise ValueError(
                                f"invalid rollback config: {where_lbl} references undefined model service {svc_short!r}"
                            )
                        if svc_short not in granted_services:
                            raise ValueError(
                                f"invalid rollback config: {where_lbl} references {svc_short!r} which was removed from extra_model_services"
                            )
                        if svc_short in killed_set:
                            raise ValueError(
                                f"invalid rollback config: {where_lbl} references model service {svc_short!r} which is currently killed in kill-switch.json"
                            )
                        if ag == "CODING_AGENT_CODEX":
                            backing = defined_services.get(svc_short, "")
                            tpl = f"{CODEX_MODEL_TEMPLATE_PREFIX}{backing}{CODEX_MODEL_TEMPLATE_SUFFIX}"
                            if not backing or tpl not in release_paths:
                                raise ValueError(
                                    f"invalid rollback config: Codex model service {svc_short!r} lacks codex-models template"
                                )
                    ms_set = set(ms_list)
                    for k, v in dm_map.items():
                        if v not in ms_set:
                            raise ValueError(
                                f"invalid rollback config: {ag}.default_models.{k} ({v!r}) is not in model_services"
                            )
            default_agent = new_cfg.get("default_agent")
            if isinstance(default_agent, str) and default_agent and default_agent not in seen_agents:
                raise ValueError(
                    f"invalid rollback config: default_agent {default_agent!r} is not in enabled_agents"
                )

        smart_obj = new_cfg.get("smart_defaults")
        if isinstance(smart_obj, dict):
            for idx, tier in enumerate(smart_obj.get("tiers") or []):
                if isinstance(tier, dict) and isinstance(tier.get("recommended_model"), str):
                    rm = tier["recommended_model"]
                    where_rm = f"smart_defaults.tiers[{idx}].recommended_model"
                    _check_not_cap_assistant(rm, where_rm)
                    if rm.startswith("system.ai."):
                        if not DIRECT_SYSTEM_AI_MODEL_RE.fullmatch(rm):
                            raise ValueError(
                                f"invalid rollback config: {where_rm} ({rm!r}) is not a valid system.ai.<model> FQN"
                            )
                        if ("smart_defaults", rm) not in allowed_sys_ai:
                            raise ValueError(
                                f"invalid rollback config: {where_rm} introduces unapproved direct system.ai model {rm!r}"
                            )

        mcp_obj = new_cfg.get("mcp_servers")
        if mcp_obj is not None:
            if not isinstance(mcp_obj, dict):
                raise ValueError("invalid rollback config: mcp_servers must be an object")
            mcp_names = mcp_obj.get("names") or []
            _check_str_list(mcp_names, "coding-agent-config.json mcp_servers.names")
            normalized_mcp: set[str] = set()
            for name in mcp_names:
                if not MCP_SERVER_FQN_RE.fullmatch(name) or name.count(".") != 2:
                    raise ValueError(f"invalid rollback config: malformed MCP server FQN {name!r}")
                dashed = name.replace(".", "-")
                if dashed in normalized_mcp:
                    raise ValueError(f"invalid rollback config: MCP server dashed-name collision on {name!r}")
                normalized_mcp.add(dashed)

        skills_obj = new_cfg.get("skills")
        if skills_obj is not None:
            if not isinstance(skills_obj, dict):
                raise ValueError("invalid rollback config: skills must be an object")
            skill_names = skills_obj.get("names") or []
            _check_str_list(skill_names, "coding-agent-config.json skills.names")
            all_known_paths = release_paths | new_tree_paths
            for fqn in skill_names:
                parts = fqn.split(".")
                if len(parts) != 3 or parts[0] != catalog or parts[1] not in ("cap_skills_stable", "cap_skills_beta"):
                    raise ValueError(
                        f"invalid rollback config: skill {fqn!r} must be in {catalog}.cap_skills_{{stable,beta}}"
                    )
                m = SKILL_FQN_SUFFIX_RE.fullmatch(parts[2])
                if not m:
                    raise ValueError(f"invalid rollback config: skill {fqn!r} must end with -v<N>")
                sname, sver = m.group(1), m.group(2)
                expected_skill_md = f"skills/{sname}/{sver}/{sname}/SKILL.md"
                if expected_skill_md not in all_known_paths:
                    raise ValueError(
                        f"invalid rollback config: skill {fqn!r} is missing {expected_skill_md} in release and inputs"
                    )

    elif new_cfg and "version" not in new_cfg:
        bad_keys = sorted(set(new_cfg.keys()) - CODING_AGENT_UPDATE_MASK_KEYS)
        if bad_keys:
            raise ValueError(f"invalid rollback config: coding-agent-config.json has disallowed keys {bad_keys}")

    # 4. Validate client.json (must keep 'standard' policy tier if policy_tiers is present).
    if not isinstance(new_client, dict):
        raise ValueError("invalid rollback config: client.json must be a JSON object")
    if "policy_tiers" in new_client:
        tiers = new_client["policy_tiers"]
        _check_str_list(tiers, "client.json policy_tiers")
        if "standard" not in tiers:
            raise ValueError("invalid rollback config: client.json policy_tiers must include 'standard'")

    # 5. Run verified release's changes.py checks across the entire edited tree.
    listing = None
    new_tree = rel_changes.read_tree(edited, env, listing)
    evals_cfg = (new_kit.get("bundles") or {}).get("evals") if isinstance(new_kit.get("bundles"), dict) else None
    eval_suite = (evals_cfg or {}).get("eval_suite") if isinstance(evals_cfg, dict) else None
    problems = rel_changes.check_kit_yaml(old_kit, new_kit)
    problems += rel_changes.check_inputs(new_tree, env, release_paths, yaml.safe_load, eval_suite=eval_suite)
    if problems:
        raise ValueError("; ".join(problems))


def _extract_skill_name_from_fqn(fqn: str) -> str | None:
    parts = fqn.split(".")
    if len(parts) != 3:
        return None
    m = SKILL_FQN_SUFFIX_RE.fullmatch(parts[2])
    return m.group(1) if m else None


def _run_rollback_part(
    *,
    installed: Path,
    inputs_volume: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str,
    note: str,
    payload: dict[str, str],
    approvals_table: str = "",
    trials_table: str = "",
    approved_digests: set[str] | frozenset[str] | Callable[[str, str], bool] | None = None,
) -> dict[str, Any]:
    """Extract a single historical part slice from an approved `cap_ops/inputs/<env>/<digest>/` snapshot and draft a change set."""
    _ensure_harbor_path()
    from cap_harbor import plain_yaml

    target_digest = payload["target_digest"]
    part_kind = payload["part_kind"]
    part_name = payload["part_name"]

    # Refusal #2: same digest as currently applied inputs_digest is an immediate no-op refusal.
    if target_digest == installed_digest:
        raise ValueError(
            f"no-op rollback refused: target_digest {target_digest[:12]} equals currently applied inputs_digest"
        )

    rel_changes = _load_verified_changes_module(release)
    listing = (installed / "INPUTS").read_bytes() if (installed / "INPUTS").is_file() else None
    old_tree = rel_changes.read_tree(installed, env, listing)
    if listing is not None and rel_changes.manifest(old_tree) != listing:
        raise ValueError("installed inputs directory does not match its INPUTS manifest")
    if rel_changes.digest(old_tree) != installed_digest:
        raise ValueError(
            f"installed inputs digest mismatch: expected {installed_digest[:12]}, got {rel_changes.digest(old_tree)[:12]}"
        )

    _, old_kit_for_cat = _read_plain_kit_yaml(installed / "config" / env / "kit.yaml", rel_changes)
    catalog_str = str(old_kit_for_cat.get("catalog") or "")
    resolved_approvals_tbl = _resolve_approvals_table_name(
        approvals_table=approvals_table,
        trials_table=trials_table,
        catalog_from_kit=catalog_str,
    )

    # Refusal #1: target_digest must exist in cap_obs.change_approvals_v1 for this env.
    _verify_rollback_digest_approved(
        target_digest,
        env=env,
        approvals_table=resolved_approvals_tbl,
        approved_digests=approved_digests,
    )

    # Refusal #3: target_digest's immutable /Volumes/.../cap_ops/inputs/<env>/<digest>/ snapshot must exist & verify.
    if inputs_volume.is_symlink() or not inputs_volume.is_dir():
        raise ValueError(f"inputs_volume must be a non-symlink directory: {inputs_volume}")
    target_dir = _check_contained(inputs_volume, inputs_volume / env / target_digest, "target_inputs_dir")
    if not target_dir.is_dir():
        raise ValueError(
            f"immutable inputs snapshot missing or unreadable: {target_dir}"
        )
    _check_tree_no_symlinks_and_bounds(target_dir, "target_inputs_dir")
    target_manifest_path = target_dir / "INPUTS"
    if target_manifest_path.is_symlink() or not target_manifest_path.is_file():
        raise ValueError(
            f"immutable inputs snapshot missing INPUTS manifest: {target_manifest_path}"
        )
    target_listing = target_manifest_path.read_bytes()
    target_tree = rel_changes.read_tree(target_dir, env, target_listing)
    if rel_changes.manifest(target_tree) != target_listing or rel_changes.digest(target_tree) != target_digest:
        raise ValueError(
            f"immutable inputs snapshot {target_digest[:12]} failed SHA-256 manifest verification"
        )

    with tempfile.TemporaryDirectory(prefix="cap-rollback-part-") as tmp:
        edited = Path(tmp) / "edited"
        _copy_no_symlinks(installed, edited, skip_root_names={"INPUTS"})

        kit_path = edited / "config" / env / "kit.yaml"
        cfg_path = edited / "config" / env / "coding-agent-config.json"
        ks_path = edited / "config" / env / "kill-switch.json"
        client_path = edited / "config" / env / "client.json"

        _, old_kit = _read_plain_kit_yaml(kit_path, rel_changes)
        _, hist_kit = _read_plain_kit_yaml(target_dir / "config" / env / "kit.yaml", rel_changes)
        old_cfg_text = cfg_path.read_text(encoding="utf-8")
        old_cfg = _json_loads_strict(old_cfg_text, f"config/{env}/coding-agent-config.json")
        hist_cfg = _json_loads_strict(
            (target_dir / "config" / env / "coding-agent-config.json").read_text(encoding="utf-8"),
            f"target config/{env}/coding-agent-config.json",
        )
        old_ks_text = ks_path.read_text(encoding="utf-8")
        old_ks = _json_loads_strict(old_ks_text, f"config/{env}/kill-switch.json")
        hist_ks = _json_loads_strict(
            (target_dir / "config" / env / "kill-switch.json").read_text(encoding="utf-8"),
            f"target config/{env}/kill-switch.json",
        )
        old_client_text = client_path.read_text(encoding="utf-8")
        old_client = _json_loads_strict(old_client_text, f"config/{env}/client.json")
        hist_client = _json_loads_strict(
            (target_dir / "config" / env / "client.json").read_text(encoding="utf-8"),
            f"target config/{env}/client.json",
        )

        if not all(isinstance(d, dict) for d in (old_cfg, hist_cfg, old_ks, hist_ks, old_client, hist_client)):
            raise ValueError("config JSON files must parse as JSON objects")

        new_kit = copy.deepcopy(old_kit)
        new_cfg = copy.deepcopy(old_cfg)
        new_ks = copy.deepcopy(old_ks)
        new_client = copy.deepcopy(old_client)

        catalog = str(new_kit.get("catalog") or "")

        if part_kind == "kill_switch":
            cur_killed = list(new_ks.get("killed_model_services") or [])
            hist_killed = list(hist_ks.get("killed_model_services") or [])
            if part_name:
                in_hist = part_name in hist_killed
                if in_hist and part_name not in cur_killed:
                    cur_killed.append(part_name)
                elif not in_hist and part_name in cur_killed:
                    cur_killed = [s for s in cur_killed if s != part_name]
                new_ks["killed_model_services"] = cur_killed
            else:
                new_ks["killed_model_services"] = hist_killed

        elif part_kind == "model_service":
            svc = part_name
            # 1. Restore kill-switch membership for `svc`
            cur_killed = list(new_ks.get("killed_model_services") or [])
            hist_killed = list(hist_ks.get("killed_model_services") or [])
            if svc in hist_killed and svc not in cur_killed:
                cur_killed.append(svc)
            elif svc not in hist_killed and svc in cur_killed:
                cur_killed = [s for s in cur_killed if s != svc]
            new_ks["killed_model_services"] = cur_killed

            # 2. Restore terraform.extra_model_services and model_labels.<svc> in kit.yaml
            hist_tf = hist_kit.get("terraform") if isinstance(hist_kit.get("terraform"), dict) else {}
            hist_extra = list(hist_tf.get("extra_model_services") or [])
            cur_tf = new_kit.setdefault("terraform", {})
            if isinstance(cur_tf, dict):
                cur_extra = list(cur_tf.get("extra_model_services") or [])
                if svc in hist_extra and svc not in cur_extra:
                    cur_extra.append(svc)
                elif svc not in hist_extra and svc in cur_extra:
                    cur_extra = [s for s in cur_extra if s != svc]
                if "extra_model_services" in cur_tf or cur_extra:
                    cur_tf["extra_model_services"] = cur_extra

            hist_labels = hist_kit.get("model_labels") if isinstance(hist_kit.get("model_labels"), dict) else {}
            cur_labels = new_kit.get("model_labels") if isinstance(new_kit.get("model_labels"), dict) else {}
            if svc in hist_labels:
                updated_labels = dict(cur_labels)
                updated_labels[svc] = hist_labels[svc]
                new_kit["model_labels"] = updated_labels
            elif svc in cur_labels:
                updated_labels = {k: v for k, v in cur_labels.items() if k != svc}
                if updated_labels:
                    new_kit["model_labels"] = updated_labels
                else:
                    new_kit.pop("model_labels", None)

            # 3. Restore `<catalog>.cap_gateway.<svc>` presence in enabled_agents model_services
            fq_svc = f"{catalog}.cap_gateway.{svc}"
            hist_agents = {
                e["agent"]: e
                for e in (hist_cfg.get("enabled_agents") or [])
                if isinstance(e, dict) and isinstance(e.get("agent"), str)
            }
            for entry in new_cfg.get("enabled_agents") or []:
                if not isinstance(entry, dict) or not isinstance(entry.get("agent"), str):
                    continue
                ag = entry["agent"]
                hist_entry = hist_agents.get(ag)
                if not isinstance(hist_entry, dict):
                    continue
                cur_ms = (((entry.get("config") or {}).get("models") or {}).get("model_services"))
                hist_ms = (((hist_entry.get("config") or {}).get("models") or {}).get("model_services"))
                if isinstance(cur_ms, list) and isinstance(hist_ms, list):
                    if fq_svc in hist_ms and fq_svc not in cur_ms:
                        cur_ms.append(fq_svc)
                    elif fq_svc not in hist_ms and fq_svc in cur_ms:
                        entry["config"]["models"]["model_services"] = [m for m in cur_ms if m != fq_svc]

        elif part_kind == "mcp_servers":
            hist_mcp = hist_cfg.get("mcp_servers")
            if part_name:
                hist_names = list((hist_mcp.get("names") if isinstance(hist_mcp, dict) else None) or [])
                cur_mcp = new_cfg.get("mcp_servers")
                cur_names = list((cur_mcp.get("names") if isinstance(cur_mcp, dict) else None) or [])
                if part_name in hist_names and part_name not in cur_names:
                    cur_names.append(part_name)
                elif part_name not in hist_names and part_name in cur_names:
                    cur_names = [n for n in cur_names if n != part_name]
                if cur_names or isinstance(cur_mcp, dict):
                    new_cfg["mcp_servers"] = {"names": cur_names}
            else:
                if hist_mcp is None:
                    new_cfg.pop("mcp_servers", None)
                else:
                    new_cfg["mcp_servers"] = copy.deepcopy(hist_mcp)

        elif part_kind == "skills":
            hist_skills = hist_cfg.get("skills")
            hist_names = list((hist_skills.get("names") if isinstance(hist_skills, dict) else None) or [])
            cur_skills = new_cfg.get("skills")
            cur_names = list((cur_skills.get("names") if isinstance(cur_skills, dict) else None) or [])
            if part_name:
                kept = [n for n in cur_names if _extract_skill_name_from_fqn(n) != part_name]
                restored = [n for n in hist_names if _extract_skill_name_from_fqn(n) == part_name]
                merged_names = kept + [n for n in restored if n not in kept]
                if merged_names or isinstance(cur_skills, dict):
                    new_cfg["skills"] = {"names": merged_names}
                skill_prefix = f"skills/{part_name}/"
            else:
                if hist_skills is None:
                    new_cfg.pop("skills", None)
                else:
                    new_cfg["skills"] = copy.deepcopy(hist_skills)
                skill_prefix = "skills/"

            # Copy any missing immutable skill version files from target_dir (never deleting newer v<K> folders).
            # Symlinks in target_dir are already rejected up-front by _check_tree_no_symlinks_and_bounds.
            for rel_path in sorted(target_tree):
                if rel_path.startswith(skill_prefix):
                    src_file = target_dir / rel_path
                    raw_bytes = src_file.read_bytes()
                    if Path(rel_path).name == "SKILL.md":
                        validate_skill_markdown_bytes(raw_bytes)
                    else:
                        _decode_strict_utf8_skill_bytes(raw_bytes, rel_path)
                    dst_file = edited / rel_path
                    if not dst_file.exists():
                        dst_file.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(src_file, dst_file)

        elif part_kind == "coding_agent_config":
            if part_name:
                hist_agents = [
                    e for e in (hist_cfg.get("enabled_agents") or [])
                    if isinstance(e, dict) and e.get("agent") == part_name
                ]
                cur_agents = list(new_cfg.get("enabled_agents") or [])
                idx_matches = [
                    idx for idx, e in enumerate(cur_agents)
                    if isinstance(e, dict) and e.get("agent") == part_name
                ]
                if hist_agents:
                    restored_agent = copy.deepcopy(hist_agents[0])
                    if idx_matches:
                        cur_agents[idx_matches[0]] = restored_agent
                    else:
                        cur_agents.append(restored_agent)
                else:
                    cur_agents = [
                        e for e in cur_agents
                        if not (isinstance(e, dict) and e.get("agent") == part_name)
                    ]
                new_cfg["enabled_agents"] = cur_agents
                if hist_cfg.get("default_agent") == part_name:
                    new_cfg["default_agent"] = part_name
            else:
                new_cfg = copy.deepcopy(hist_cfg)

        elif part_kind == "client_pins":
            if part_name == "policy_tiers":
                if "policy_tiers" in hist_client:
                    new_client["policy_tiers"] = copy.deepcopy(hist_client["policy_tiers"])
                else:
                    new_client.pop("policy_tiers", None)
            else:
                new_client = copy.deepcopy(hist_client)

        if not _strict_equal(new_kit, old_kit):
            rendered_kit = dump_plain_yaml(new_kit)
            if problems := rel_changes.check_plain_yaml(rendered_kit):
                raise ValueError(f"rendered kit.yaml failed check_plain_yaml: {'; '.join(problems[:5])}")
            if problems := plain_yaml.problems(rendered_kit):
                raise ValueError(f"rendered kit.yaml failed plain_yaml.problems: {'; '.join(problems[:5])}")
            kit_path.write_text(rendered_kit, encoding="utf-8")

        if not _strict_equal(new_cfg, old_cfg):
            cfg_path.write_text(_dump_json_preserving_format(new_cfg, old_cfg_text), encoding="utf-8")

        if not _strict_equal(new_ks, old_ks):
            ks_path.write_text(_dump_json_preserving_format(new_ks, old_ks_text), encoding="utf-8")

        if not _strict_equal(new_client, old_client):
            client_path.write_text(_dump_json_preserving_format(new_client, old_client_text), encoding="utf-8")

        new_tree = rel_changes.read_tree(edited, env, None)
        if rel_changes.digest(new_tree) == installed_digest:
            raise ValueError(
                f"no-op rollback refused: {part_kind}"
                + (f" ({part_name})" if part_name else "")
                + f" in {target_digest[:12]} already matches currently applied inputs"
            )

        defined_services = _load_effective_defined_services(release, edited, env)
        release_paths = rel_changes.release_paths_of(release)
        rel_cac = _load_verified_coding_agent_config_module(release)
        allowed_system_ai_refs = _collect_rollback_allowed_system_ai_refs(
            old_cfg=old_cfg,
            hist_cfg=hist_cfg,
            part_kind=part_kind,
            part_name=part_name,
        )
        _validate_merged_rollback_tree(
            edited=edited,
            env=env,
            old_kit=old_kit,
            new_kit=new_kit,
            new_ks=new_ks,
            new_cfg=new_cfg,
            new_client=new_client,
            defined_services=defined_services,
            release_paths=release_paths,
            new_tree_paths=set(new_tree),
            rel_changes=rel_changes,
            rel_cac=rel_cac,
            allowed_system_ai_refs=allowed_system_ai_refs,
        )

        _check_tree_no_symlinks_and_bounds(edited, "edited_tree")

        return _invoke_changes_draft(
            release=release,
            installed=installed,
            edited=edited,
            out=out,
            env=env,
            change_id=change_id,
            base_release=base_release,
            installed_digest=installed_digest,
            note=note,
        )


def _parse_add_model_service_payload(edits_json: str, env: str) -> dict[str, Any]:
    if env == "dev":
        raise ValueError("add_model_service is not allowed for env='dev' (use model_services_dev.yml in repo)")
    if not isinstance(edits_json, str) or not edits_json.strip():
        raise ValueError("edits_json is required for add_model_service")
    if len(edits_json.encode("utf-8")) > MAX_EDITS_BYTES:
        raise ValueError(f"edits_json exceeds {MAX_EDITS_BYTES} bytes")
    raw = _json_loads_strict(edits_json, "edits_json")
    if not isinstance(raw, dict):
        raise ValueError("edits_json for add_model_service must be a JSON object")

    allowed = {
        "service_name",
        "primary_model",
        "fallback_model",
        "comment",
        "add_to_extra_model_services",
        "add_to_claude_models",
        "add_to_codex_models",
        "model_label",
        "pilot_principals",
        "acknowledged_fallback_compatibility",
    }
    if extra := sorted(set(raw) - allowed):
        raise ValueError(f"edits_json for add_model_service has unknown keys: {', '.join(extra)}")
    for req in ("service_name", "primary_model"):
        if req not in raw:
            raise ValueError(f"edits_json for add_model_service is missing required key {req!r}")

    svc = raw["service_name"]
    if not isinstance(svc, str) or not re.fullmatch(r"^[a-z][a-z0-9_]{1,62}$", svc):
        raise ValueError(f"invalid service_name {svc!r}: must match ^[a-z][a-z0-9_]{{1,62}}$")
    if svc in KIT_DEFAULT_MODEL_SERVICES or svc in ADMIN_ONLY_MODEL_SERVICES:
        raise ValueError(f"cannot override base service {svc!r} (new services only)")

    embedding_re = re.compile(r"(?i)(?:^|[._-])(?:bge|gte|embed|embedding|embeddings|rerank|reranker)(?:[._-]|$)")

    primary = raw["primary_model"]
    if not isinstance(primary, str) or not re.fullmatch(r"^system\.ai\.[a-zA-Z0-9._-]+$", primary):
        raise ValueError(f"invalid primary_model {primary!r}: must be a pay-per-token system.ai.* model")
    if embedding_re.search(primary.removeprefix("system.ai.")):
        raise ValueError(f"invalid primary_model {primary!r}: embedding/rerank models are not supported by coding harnesses")

    fallback = raw.get("fallback_model")
    if fallback is not None and fallback != "":
        if not isinstance(fallback, str) or not re.fullmatch(r"^system\.ai\.[a-zA-Z0-9._-]+$", fallback):
            raise ValueError(f"invalid fallback_model {fallback!r}: must be a pay-per-token system.ai.* model")
        if embedding_re.search(fallback.removeprefix("system.ai.")):
            raise ValueError(f"invalid fallback_model {fallback!r}: embedding/rerank models are not supported by coding harnesses")
        ack = raw.get("acknowledged_fallback_compatibility")
        if type(ack) is not bool or ack is not True:
            raise ValueError(
                "edits_json.acknowledged_fallback_compatibility must be boolean true when fallback_model is set (Rule #204)"
            )
    else:
        fallback = None

    comment = ""
    if "comment" in raw and raw["comment"] is not None:
        comment = _sanitize_audit_text(raw["comment"], "comment")

    model_label = ""
    if "model_label" in raw and raw["model_label"] is not None:
        model_label = _sanitize_audit_text(raw["model_label"], "model_label", max_len=128, required=True)

    def _bool_opt(key: str, default: bool) -> bool:
        if key not in raw or raw[key] is None:
            return default
        val = raw[key]
        if type(val) is not bool:
            raise ValueError(f"edits_json.{key} must be a boolean")
        return val

    add_to_extra = _bool_opt("add_to_extra_model_services", True)
    add_to_claude = _bool_opt("add_to_claude_models", False)
    add_to_codex = _bool_opt("add_to_codex_models", False)

    pilot_principals: list[str] = []
    if "pilot_principals" in raw and raw["pilot_principals"] is not None:
        pp_raw = raw["pilot_principals"]
        if not isinstance(pp_raw, list):
            raise ValueError("edits_json.pilot_principals must be a list of strings")
        for idx, item in enumerate(pp_raw):
            _check_non_blank_str(item, f"edits_json.pilot_principals[{idx}]")
            if item not in pilot_principals:
                pilot_principals.append(item)

    if not add_to_extra and (add_to_claude or add_to_codex):
        raise ValueError(
            "add_to_claude_models / add_to_codex_models requires add_to_extra_model_services=true "
            "so developers receive EXECUTE grants (listed and granted)"
        )

    if pilot_principals:
        if add_to_claude or add_to_codex:
            raise ValueError(
                "pilot_principals cannot be combined with add_to_claude_models or add_to_codex_models "
                "(Terraform refuses piloted services in coding-agent-config.json; pilot users select them by name)"
            )
        if not add_to_extra:
            raise ValueError(
                "pilot_principals requires add_to_extra_model_services=true so Terraform creates the service grants"
            )

    return {
        "service_name": svc,
        "primary_model": primary,
        "fallback_model": fallback,
        "comment": comment,
        "add_to_extra_model_services": add_to_extra,
        "add_to_claude_models": add_to_claude,
        "add_to_codex_models": add_to_codex,
        "model_label": model_label,
        "pilot_principals": pilot_principals,
    }


def _run_add_model_service(
    *,
    installed: Path,
    release: Path,
    out: Path,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str,
    note: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    import yaml

    from cap_harbor import plain_yaml

    rel_changes = _load_verified_changes_module(release)
    rel_overlay = _load_verified_overlay_module(release)
    release_paths = rel_changes.release_paths_of(release)
    defined_services = _load_anchored_model_services(release, env, installed_dir=installed)
    listing = (installed / "INPUTS").read_bytes() if (installed / "INPUTS").is_file() else None

    svc_name = payload["service_name"]
    if svc_name in defined_services or svc_name in rel_overlay.BASE_SERVICES:
        raise ValueError(f"service {svc_name!r} already exists in release model_services (new services only)")

    with tempfile.TemporaryDirectory(prefix="cap-add-model-service-") as tmp:
        edited = Path(tmp) / "edited"
        _copy_no_symlinks(installed, edited, skip_root_names={"INPUTS"})

        kit_path = edited / "config" / env / "kit.yaml"
        cfg_path = edited / "config" / env / "coding-agent-config.json"
        if not kit_path.is_file():
            raise ValueError(f"installed inputs missing config/{env}/kit.yaml")
        if not cfg_path.is_file():
            raise ValueError(f"installed inputs missing config/{env}/coding-agent-config.json")

        overlay_rel = f"bundles/core/resources/model_services_{env}.yml"
        overlay_path = edited / overlay_rel
        existing_services: dict[str, dict[str, Any]] = {}
        if overlay_path.is_file():
            from cap_harbor import plain_yaml

            raw_overlay = overlay_path.read_text(encoding="utf-8")
            if plain_probs := rel_changes.check_plain_yaml(raw_overlay):
                raise ValueError(f"{overlay_rel}: " + "; ".join(plain_probs))
            if py_probs := plain_yaml.problems(raw_overlay):
                raise ValueError(f"{overlay_rel}: " + "; ".join(py_probs))
            existing_doc = yaml.safe_load(raw_overlay)
            if overlay_probs := rel_overlay.check_overlay(existing_doc, env):
                raise ValueError(f"{overlay_rel}: " + "; ".join(overlay_probs))
            svc_map = (((existing_doc.get("targets") or {}).get("kit") or {}).get("resources") or {}).get("model_services") or {}
            for existing_key, primary, fallback in rel_overlay.summarize_overlay(existing_doc):
                existing_comment = ""
                existing_lifecycle = None
                if isinstance(svc_map.get(existing_key), dict):
                    if isinstance(svc_map[existing_key].get("comment"), str):
                        existing_comment = svc_map[existing_key]["comment"]
                    if isinstance(svc_map[existing_key].get("lifecycle"), dict):
                        existing_lifecycle = svc_map[existing_key]["lifecycle"]
                spec_entry: dict[str, Any] = {
                    "primary_model": primary,
                    "fallback_model": fallback,
                    "comment": existing_comment,
                }
                if existing_lifecycle:
                    spec_entry["lifecycle"] = existing_lifecycle
                existing_services[existing_key] = spec_entry
            if svc_name in existing_services:
                raise ValueError(f"service {svc_name!r} already exists in {overlay_rel}")

        existing_services[svc_name] = {
            "primary_model": payload["primary_model"],
            "fallback_model": payload["fallback_model"],
            "comment": payload["comment"],
        }
        rendered_overlay = rel_overlay.render_model_services_overlay(env, existing_services)
        overlay_path.parent.mkdir(parents=True, exist_ok=True)
        overlay_path.write_text(rendered_overlay, encoding="utf-8")

        old_kit_raw, old_kit = _read_plain_kit_yaml(kit_path, rel_changes)
        catalog = old_kit.get("catalog")
        if not isinstance(catalog, str) or not catalog.strip():
            raise ValueError("installed kit.yaml is missing a valid catalog")

        new_kit = copy.deepcopy(old_kit)
        if payload["add_to_extra_model_services"]:
            tf_section = new_kit.setdefault("terraform", {})
            if not isinstance(tf_section, dict):
                raise ValueError("kit.yaml terraform must be a mapping")
            extra_list = tf_section.get("extra_model_services")
            if extra_list is None:
                extra_list = []
            if not isinstance(extra_list, list):
                raise ValueError("kit.yaml terraform.extra_model_services must be a list")
            if svc_name not in extra_list:
                extra_list.append(svc_name)
            tf_section["extra_model_services"] = extra_list

        if payload["pilot_principals"]:
            tf_section = new_kit.setdefault("terraform", {})
            if not isinstance(tf_section, dict):
                raise ValueError("kit.yaml terraform must be a mapping")
            pilot_map = tf_section.get("pilot_model_service_users")
            if pilot_map is None:
                pilot_map = {}
            if not isinstance(pilot_map, dict):
                raise ValueError("kit.yaml terraform.pilot_model_service_users must be a mapping")
            pilot_map[svc_name] = list(payload["pilot_principals"])
            tf_section["pilot_model_service_users"] = pilot_map

        if payload["model_label"]:
            labels_section = new_kit.get("model_labels")
            if labels_section is None:
                labels_section = {}
            if not isinstance(labels_section, dict):
                raise ValueError("kit.yaml model_labels must be a mapping")
            labels_section[svc_name] = payload["model_label"]
            new_kit["model_labels"] = labels_section

        if not _strict_equal(old_kit, new_kit):
            kit_path.write_text(dump_plain_yaml(new_kit), encoding="utf-8")

        if payload["add_to_claude_models"] or payload["add_to_codex_models"]:
            old_cfg_text = cfg_path.read_text(encoding="utf-8")
            old_cfg = _json_loads_strict(old_cfg_text, f"config/{env}/coding-agent-config.json")
            if not isinstance(old_cfg, dict):
                raise ValueError(f"config/{env}/coding-agent-config.json must be a JSON object")
            if bad_top := sorted(set(old_cfg.keys()) - CODING_AGENT_UPDATE_MASK_KEYS):
                raise ValueError(
                    f"coding-agent-config.json contains keys outside update_mask ({sorted(CODING_AGENT_UPDATE_MASK_KEYS)}): "
                    f"{', '.join(bad_top)}"
                )
            new_cfg = copy.deepcopy(old_cfg)
            enabled_agents = new_cfg.get("enabled_agents")
            if not isinstance(enabled_agents, list) or not enabled_agents:
                raise ValueError("coding-agent-config.json enabled_agents must be a non-empty list")

            targets_to_add: list[str] = []
            if payload["add_to_claude_models"]:
                targets_to_add.append("CODING_AGENT_CLAUDE_CODE")
            if payload["add_to_codex_models"]:
                targets_to_add.append("CODING_AGENT_CODEX")

            fq_service = f"{catalog}.cap_gateway.{svc_name}"
            for target_agent in targets_to_add:
                matches = [
                    idx for idx, entry in enumerate(enabled_agents)
                    if isinstance(entry, dict) and entry.get("agent") == target_agent
                ]
                if len(matches) != 1:
                    raise ValueError(
                        f"expected exactly 1 enabled_agents entry for {target_agent!r} in coding-agent-config.json, found {len(matches)}"
                    )
                agent_entry = enabled_agents[matches[0]]
                agent_config = agent_entry.setdefault("config", {})
                if not isinstance(agent_config, dict):
                    raise ValueError(f"{target_agent}.config must be a JSON object")
                models_section = agent_config.setdefault("models", {})
                if not isinstance(models_section, dict):
                    raise ValueError(f"{target_agent}.config.models must be a JSON object")
                svc_list = models_section.setdefault("model_services", [])
                if not isinstance(svc_list, list):
                    raise ValueError(f"{target_agent}.config.models.model_services must be a JSON array")
                if fq_service not in svc_list:
                    svc_list.append(fq_service)

            if not _strict_equal(old_cfg, new_cfg):
                cfg_path.write_text(_dump_json_preserving_format(new_cfg, old_cfg_text), encoding="utf-8")

        # Readback tripwire on kit.yaml and full check_inputs
        _, edited_kit = _read_plain_kit_yaml(kit_path, rel_changes)
        new_tree = rel_changes.read_tree(edited, env, listing)
        evals_cfg = (edited_kit.get("bundles") or {}).get("evals") if isinstance(edited_kit.get("bundles"), dict) else None
        eval_suite = (evals_cfg or {}).get("eval_suite") if isinstance(evals_cfg, dict) else None
        problems = rel_changes.check_kit_yaml(old_kit, edited_kit)
        problems += rel_changes.check_inputs(new_tree, env, release_paths, yaml.safe_load, eval_suite=eval_suite)
        if problems:
            raise ValueError("; ".join(problems))

        _check_tree_no_symlinks_and_bounds(edited, "edited_tree")

        summary = _invoke_changes_draft(
            release=release,
            installed=installed,
            edited=edited,
            out=out,
            env=env,
            change_id=change_id,
            base_release=base_release,
            installed_digest=installed_digest,
            note=note,
        )
        warnings: list[str] = []
        if not payload["pilot_principals"] and payload["add_to_extra_model_services"]:
            warnings.append("Every developer gets this model.")
        if payload["fallback_model"]:
            warnings.append(rel_overlay.RULE_204_FALLBACK_WARNING)
        warnings.append(rel_overlay.GAP_71_INSTALLER_NOTICE)
        summary["warnings"] = warnings
        return summary


def draft_change(
    *,
    action: str,
    env: str,
    change_id: str = "",
    base_release: str,
    target_release: str = "",
    installed_digest: str = "",
    note: str = "",
    edits_json: str = "",
    releases_volume: Path,
    inputs_volume: Path,
    changes_volume: Path,
    sessions_volume: Path | None = None,
    staging_volume: Path | None = None,
    primary_example_id: str = "",
    gen_id: str = "",
    task_repo: str = "custom",
    task_slug: str = "",
    suite_name: str = "own-work",
    work_type: str = "",
    margin: str = "0.10",
    margin_rationale: str = "",
    covers_skills: list[str] | tuple[str, ...] | None = None,
    covers_mcp_servers: list[str] | tuple[str, ...] | None = None,
    covers_harnesses: list[str] | tuple[str, ...] | None = None,
    target_digest: str = "",
    part_kind: str = "",
    part_name: str = "",
    approvals_table: str = "",
    approved_digests: set[str] | frozenset[str] | Callable[[str, str], bool] | None = None,
    run_id: str = "",
    accepted_on: str = "",
    reason: str = "",
    by: str = "",
    trials_table: str = "",
    integrity_table: str = "",
    gate_results_table: str = "",
    review_dataset: str = "",
    quarantine_table: str = "",
    examples_table: str = "",
    retention_spark: Any = None,
    code_dir: str = "",
    baseline_validator: Callable[[set[str]], None] | None = None,
    value_export_path: str = "",
    value_plan_path: str = "",
    overwrite_task: bool = False,
    external_name_api_get: Callable[[str, dict[str, Any] | None], Any] | None = None,
) -> dict[str, Any]:
    """Validate all parameters, verify release zip, enforce bounds/containment, and draft the change set."""
    global _ACTIVE_EXTERNAL_NAME_API_GET
    prev_api_get = _ACTIVE_EXTERNAL_NAME_API_GET
    _ACTIVE_EXTERNAL_NAME_API_GET = external_name_api_get
    try:
        return _draft_change_impl(
            action=action,
            env=env,
            change_id=change_id,
            base_release=base_release,
            target_release=target_release,
            installed_digest=installed_digest,
            note=note,
            edits_json=edits_json,
            releases_volume=releases_volume,
            inputs_volume=inputs_volume,
            changes_volume=changes_volume,
            sessions_volume=sessions_volume,
            staging_volume=staging_volume,
            primary_example_id=primary_example_id,
            gen_id=gen_id,
            task_repo=task_repo,
            task_slug=task_slug,
            suite_name=suite_name,
            work_type=work_type,
            margin=margin,
            margin_rationale=margin_rationale,
            covers_skills=covers_skills,
            covers_mcp_servers=covers_mcp_servers,
            covers_harnesses=covers_harnesses,
            target_digest=target_digest,
            part_kind=part_kind,
            part_name=part_name,
            approvals_table=approvals_table,
            approved_digests=approved_digests,
            run_id=run_id,
            accepted_on=accepted_on,
            reason=reason,
            by=by,
            trials_table=trials_table,
            integrity_table=integrity_table,
            gate_results_table=gate_results_table,
            review_dataset=review_dataset,
            quarantine_table=quarantine_table,
            examples_table=examples_table,
            retention_spark=retention_spark,
            code_dir=code_dir,
            baseline_validator=baseline_validator,
            value_export_path=value_export_path,
            value_plan_path=value_plan_path,
            overwrite_task=overwrite_task,
        )
    finally:
        _ACTIVE_EXTERNAL_NAME_API_GET = prev_api_get


def _draft_change_impl(
    *,
    action: str,
    env: str,
    change_id: str = "",
    base_release: str,
    target_release: str = "",
    installed_digest: str = "",
    note: str = "",
    edits_json: str = "",
    releases_volume: Path,
    inputs_volume: Path,
    changes_volume: Path,
    sessions_volume: Path | None = None,
    staging_volume: Path | None = None,
    primary_example_id: str = "",
    gen_id: str = "",
    task_repo: str = "custom",
    task_slug: str = "",
    suite_name: str = "own-work",
    work_type: str = "",
    margin: str = "0.10",
    margin_rationale: str = "",
    covers_skills: list[str] | tuple[str, ...] | None = None,
    covers_mcp_servers: list[str] | tuple[str, ...] | None = None,
    covers_harnesses: list[str] | tuple[str, ...] | None = None,
    target_digest: str = "",
    part_kind: str = "",
    part_name: str = "",
    approvals_table: str = "",
    approved_digests: set[str] | frozenset[str] | Callable[[str, str], bool] | None = None,
    run_id: str = "",
    accepted_on: str = "",
    reason: str = "",
    by: str = "",
    trials_table: str = "",
    integrity_table: str = "",
    gate_results_table: str = "",
    review_dataset: str = "",
    quarantine_table: str = "",
    examples_table: str = "",
    retention_spark: Any = None,
    code_dir: str = "",
    baseline_validator: Callable[[set[str]], None] | None = None,
    value_export_path: str = "",
    value_plan_path: str = "",
    overwrite_task: bool = False,
) -> dict[str, Any]:
    """Internal implementation of draft_change."""
    if action not in ACTIONS:
        raise ValueError(f"invalid action {action!r}: expected one of {ACTIONS}")
    _check_regex(ENV_RE, env, "env")
    _check_regex(SHA256_RE, base_release, "base_release")
    _check_regex(SHA256_RE, installed_digest, "installed_digest", allow_empty=True)
    if action != "upgrade" and target_release.strip():
        raise ValueError("target_release applies to action='upgrade' only")
    if action == "upgrade":
        _check_regex(SHA256_RE, target_release, "target_release")
        if target_release == base_release:
            raise ValueError(
                f"no-op upgrade refused: target_release {target_release[:12]} equals base_release"
            )
        expected_upgrade_id = f"up-{base_release[:12]}-{target_release[:12]}"
        if change_id == "":
            change_id = expected_upgrade_id
        elif change_id != expected_upgrade_id:
            raise ValueError(
                f"invalid change_id {change_id!r} for action='upgrade': expected {expected_upgrade_id!r}"
            )
    _check_regex(CHANGE_ID_RE, change_id, "change_id")
    clean_note = _sanitize_audit_text(note, "note")

    if (
        action in ("edit_inputs", "set_harness_models", "edit_coding_agent_config", "offer_system_ai_model")
        and not installed_digest
    ):
        label = (
            action
            if action in ("edit_coding_agent_config", "offer_system_ai_model")
            else "edit_inputs/set_harness_models"
        )
        raise ValueError(
            f"installed_digest is required for {label}: "
            "run bootstrap/upgrade before editing inputs"
        )
    if action == "draft_skill_version" and not installed_digest:
        raise ValueError(
            "installed_digest is required for draft_skill_version: "
            "run bootstrap/upgrade before drafting skill changes"
        )
    if action == "draft_benchmark_task" and not installed_digest:
        raise ValueError(
            "installed_digest is required for draft_benchmark_task: "
            "run bootstrap/upgrade before drafting benchmark task changes"
        )
    if action == "rollback_part" and not installed_digest:
        raise ValueError(
            "installed_digest is required for rollback_part: "
            "run bootstrap/upgrade before rolling back inputs"
        )
    if action == "add_model_service" and not installed_digest:
        raise ValueError(
            "installed_digest is required for add_model_service: "
            "run bootstrap/upgrade before editing inputs"
        )

    # Validate action-specific parameters before touching any volume/release on disk.
    checked_margin = 0.10
    checked_date = ""
    clean_reason = ""
    clean_by = ""
    clean_covers_skills: list[str] = []
    clean_covers_mcps: list[str] = []
    clean_covers_harnesses: list[str] = []
    parsed_ops: list[dict[str, Any]] = []
    parsed_harness_payload: dict[str, Any] = {}
    parsed_cac_ops: list[dict[str, Any]] = []
    parsed_offer_payload: dict[str, Any] = {}
    parsed_price_ops: list[dict[str, Any]] = []
    parsed_suite_payload: dict[str, Any] = {}
    parsed_skill_payload: dict[str, Any] = {}
    parsed_task_payload: dict[str, Any] = {}
    parsed_rollback_payload: dict[str, str] = {}
    value_export_file: Path | None = None
    value_plan_file: Path | None = None
    if action != "adopt" and (value_export_path.strip() or value_plan_path.strip() or overwrite_task):
        raise ValueError("value_export_path, value_plan_path and overwrite_task apply to action='adopt' only")
    if action == "adopt":
        if sessions_volume is None:
            raise ValueError("sessions_volume is required for action='adopt'")
        _check_regex(SAFE_ID_RE, primary_example_id, "primary_example_id")
        _check_regex(SAFE_ID_RE, gen_id, "gen_id")
        _check_regex(SAFE_ID_RE, task_repo, "task_repo")
        _check_regex(SAFE_ID_RE, task_slug, "task_slug")
        _check_regex(SAFE_ID_RE, suite_name, "suite_name")
        _check_regex(WORK_TYPE_RE, work_type, "work_type")
        checked_margin = _check_margin(margin)
        clean_covers_skills, clean_covers_mcps, clean_covers_harnesses = _parse_adopt_metadata_payload(
            edits_json=edits_json,
            covers_skills=covers_skills,
            covers_mcp_servers=covers_mcp_servers,
            covers_harnesses=covers_harnesses,
        )
        value_export_file = _check_value_input_path(value_export_path, sessions_volume, "value_export_path")
        value_plan_file = _check_value_input_path(value_plan_path, sessions_volume, "value_plan_path")
        if (value_export_file is None) != (value_plan_file is None):
            raise ValueError("value_export_path and value_plan_path must be given together: a value suite needs both")
    elif action == "promote_baseline":
        _check_regex(RUN_ID_RE, run_id, "run_id")
        checked_date = _check_date(accepted_on)
        clean_reason = _sanitize_audit_text(reason, "reason", required=True)
        clean_by = _sanitize_audit_text(by, "by")
    elif action == "edit_inputs":
        clean_by = _sanitize_audit_text(by, "by")
        parsed_ops = _parse_edit_inputs_payload(edits_json)
    elif action == "add_model_service":
        clean_by = _sanitize_audit_text(by, "by")
        parsed_harness_payload = _parse_add_model_service_payload(edits_json, env)
    elif action == "set_harness_models":
        clean_by = _sanitize_audit_text(by, "by")
        parsed_harness_payload = _parse_set_harness_models_payload(edits_json)
    elif action == "offer_system_ai_model":
        clean_by = _sanitize_audit_text(by, "by")
        parsed_offer_payload = _parse_offer_system_ai_model_payload(edits_json)
    elif action == "edit_coding_agent_config":
        clean_by = _sanitize_audit_text(by, "by")
        parsed_cac_ops = _parse_edit_coding_agent_config_payload(edits_json)
    elif action == "edit_prices":
        clean_by = _sanitize_audit_text(by, "by")
        parsed_price_ops = _parse_edit_prices_payload(edits_json)
    elif action == "edit_eval_suite":
        clean_by = _sanitize_audit_text(by, "by")
        parsed_suite_payload = _parse_edit_eval_suite_payload(edits_json)
    elif action == "draft_skill_version":
        clean_by = _sanitize_audit_text(by, "by")
        parsed_skill_payload = _parse_draft_skill_version_payload(edits_json)
        if parsed_skill_payload["mode"] == "stage_version" and staging_volume is None and sessions_volume is None:
            raise ValueError("staging_volume (or sessions_volume) is required for action='draft_skill_version' mode='stage_version'")
    elif action == "draft_benchmark_task":
        clean_by = _sanitize_audit_text(by, "by")
        parsed_task_payload = _parse_draft_benchmark_task_payload(edits_json)
        if parsed_task_payload["mode"] == "import_task" and staging_volume is None and sessions_volume is None:
            raise ValueError("staging_volume (or sessions_volume) is required for action='draft_benchmark_task' mode='import_task'")
    elif action == "draft_environment_image":
        clean_by = _sanitize_audit_text(by, "by")
        parsed_image_payload = _parse_draft_environment_image_payload(edits_json)
    elif action == "upgrade":
        clean_by = _sanitize_audit_text(by, "by")
    else:  # rollback_part
        clean_by = _sanitize_audit_text(by, "by")
        parsed_rollback_payload = _parse_rollback_part_payload(
            edits_json=edits_json,
            target_digest=target_digest,
            part_kind=part_kind,
            part_name=part_name,
        )
        if parsed_rollback_payload["target_digest"] == installed_digest:
            raise ValueError(
                f"no-op rollback refused: target_digest {installed_digest[:12]} equals currently applied inputs_digest"
            )

    # Fail closed if destination or partial folder already exists (never overwrite; upgrade allows identical idempotent draft).
    if changes_volume.is_symlink() or not changes_volume.is_dir():
        raise ValueError(f"changes_volume must be a non-symlink directory: {changes_volume}")
    out_dir = _check_contained(changes_volume, changes_volume / change_id, "out_dir")
    partial_dir = _check_contained(changes_volume, changes_volume / f"{change_id}.partial", "partial_dir")
    if action == "upgrade":
        others = _other_upgrade_changes(changes_volume, change_id, base_release, target_release)
        if others:
            raise ValueError(
                f"other change set(s) already move {base_release[:12]} to {target_release[:12]}: {', '.join(others)}"
            )
        if out_dir.is_symlink():
            raise ValueError(f"change destination must not be a symlink: {out_dir}")
    elif out_dir.exists() or out_dir.is_symlink():
        raise ValueError(f"change destination already exists: {out_dir}")
    if partial_dir.exists() or partial_dir.is_symlink():
        raise ValueError(f"partial change destination already exists: {partial_dir}")

    with tempfile.TemporaryDirectory(prefix="cap-draft-change-") as tmp:
        tmp_path = Path(tmp)
        require_cac = action in (
            "edit_coding_agent_config",
            "set_harness_models",
            "offer_system_ai_model",
            "draft_skill_version",
        ) or (
            action == "edit_inputs" and any(op.get("file") == "kill-switch.json" for op in parsed_ops)
        )
        release_anchor = target_release if action == "upgrade" else base_release
        release_dir = _extract_verified_release(
            releases_volume,
            release_anchor,
            tmp_path / "release",
            require_coding_agent_config=require_cac,
        )
        installed_dir = _resolve_installed_dir(
            releases_volume=releases_volume,
            inputs_volume=inputs_volume,
            env=env,
            installed_digest=installed_digest,
            tmp_root=tmp_path,
        )

        if action == "adopt":
            assert sessions_volume is not None
            if sessions_volume.is_symlink() or not sessions_volume.is_dir():
                raise ValueError(f"sessions_volume must be a non-symlink directory: {sessions_volume}")
            gen_dir = _check_contained(
                sessions_volume,
                sessions_volume / primary_example_id / "generated" / gen_id,
                "gen_dir",
            )
            _check_tree_no_symlinks_and_bounds(gen_dir, "gen_dir")

            _ensure_harbor_path()
            from cap_harbor import adopt_benchmark

            summary = adopt_benchmark.adopt_benchmark(
                gen_dir=gen_dir,
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                task_repo=task_repo,
                task_slug=task_slug,
                suite_name=suite_name,
                work_type=work_type,
                margin=checked_margin,
                margin_rationale=margin_rationale or None,
                installed_digest=installed_digest or None,
                note=clean_note,
                covers_skills=clean_covers_skills,
                covers_mcp_servers=clean_covers_mcps,
                covers_harnesses=clean_covers_harnesses,
                examples_table=examples_table.strip() or None,
                sessions_volume=sessions_volume,
                spark=retention_spark,
                value_export=value_export_file,
                value_plan=value_plan_file,
                overwrite_task=overwrite_task,
            )
        elif action == "promote_baseline":
            summary = _run_promote_baseline(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest or None,
                note=clean_note,
                run_id=run_id,
                accepted_on=checked_date,
                reason=clean_reason,
                by=clean_by,
                trials_table=trials_table,
                integrity_table=integrity_table,
                gate_results_table=gate_results_table,
                review_dataset=review_dataset,
                quarantine_table=quarantine_table,
                code_dir=code_dir,
                baseline_validator=baseline_validator,
            )
        elif action == "edit_inputs":
            summary = _run_edit_inputs(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest,
                note=_format_change_note(clean_note, clean_by),
                ops=parsed_ops,
            )
        elif action == "add_model_service":
            summary = _run_add_model_service(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest,
                note=_format_change_note(clean_note, clean_by),
                payload=parsed_harness_payload,
            )
        elif action == "set_harness_models":
            summary = _run_set_harness_models(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest,
                note=_format_change_note(clean_note, clean_by),
                payload=parsed_harness_payload,
            )
        elif action == "offer_system_ai_model":
            summary = _run_offer_system_ai_model(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest,
                note=_format_change_note(clean_note, clean_by),
                payload=parsed_offer_payload,
            )
        elif action == "edit_coding_agent_config":
            summary = _run_edit_coding_agent_config(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest,
                note=_format_change_note(clean_note, clean_by),
                ops=parsed_cac_ops,
            )
        elif action == "edit_prices":
            summary = _run_edit_prices(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest,
                note=_format_change_note(clean_note, clean_by),
                ops=parsed_price_ops,
            )
        elif action == "edit_eval_suite":
            summary = _run_edit_eval_suite(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest,
                note=_format_change_note(clean_note, clean_by),
                payload=parsed_suite_payload,
            )
        elif action == "draft_skill_version":
            summary = _run_draft_skill_version(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest,
                note=_format_change_note(clean_note, clean_by),
                payload=parsed_skill_payload,
                sessions_volume=sessions_volume,
                staging_volume=staging_volume,
            )
        elif action == "draft_benchmark_task":
            summary = _run_draft_benchmark_task(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest,
                note=_format_change_note(clean_note, clean_by),
                payload=parsed_task_payload,
                sessions_volume=sessions_volume,
                staging_volume=staging_volume,
                code_dir=code_dir,
            )
        elif action == "draft_environment_image":
            summary = _run_draft_environment_image(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest,
                note=_format_change_note(clean_note, clean_by),
                payload=parsed_image_payload,
            )
        elif action == "upgrade":
            summary = _run_upgrade(
                installed=installed_dir,
                release=release_dir,
                out=out_dir,
                partial_dir=partial_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                target_release=target_release,
                installed_digest=installed_digest,
                note=_format_change_note(clean_note, clean_by),
                tmp_root=tmp_path,
            )
        else:  # rollback_part
            summary = _run_rollback_part(
                installed=installed_dir,
                inputs_volume=inputs_volume,
                release=release_dir,
                out=out_dir,
                env=env,
                change_id=change_id,
                base_release=base_release,
                installed_digest=installed_digest,
                note=_format_change_note(clean_note, clean_by),
                payload=parsed_rollback_payload,
                approvals_table=approvals_table,
                trials_table=trials_table,
                approved_digests=approved_digests,
            )

    result: dict[str, Any] = {
        "step": "draft",
        "ok": True,
        "action": action,
        "id": summary["id"],
        "env": summary["env"],
        "base": summary["base"],
        "tree": summary["tree"],
        "files": summary["files"],
        "change_url": f"/change-sets/{summary['id']}",
        **({"warnings": summary["warnings"]} if summary.get("warnings") else {}),
    }
    if summary.get("warnings"):
        result["warnings"] = summary["warnings"]
    if "gate_weakening_warnings" in summary:
        result["gate_weakening_warnings"] = summary["gate_weakening_warnings"]
    for extra_key in (
        "source",
        "solvability_checked",
        "proof_status",
        "task_count",
        "tasks",
        "retention_marked_example_ids",
        "retention_purge_date",
        "retention_notice",
        "task_name",
        "task_path",
        "detached_suites",
        "removed_suites",
        "status",
        "upgrade_only",
    ):
        if extra_key in summary and summary[extra_key] is not None:
            result[extra_key] = summary[extra_key]
    return result


def _split_csv_arg(raw: str) -> list[str] | None:
    if not raw or not raw.strip():
        return None
    return [part.strip() for part in raw.split(",") if part.strip()]


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Deterministic change-set drafter for cap-draft-change.")
    p.add_argument("--env", required=True)
    p.add_argument("--releases-volume", required=True, type=Path)
    p.add_argument("--inputs-volume", required=True, type=Path)
    p.add_argument("--changes-volume", required=True, type=Path)
    p.add_argument("--sessions-volume", type=Path, default=None)
    p.add_argument("--staging-volume", type=Path, default=None)
    p.add_argument("--action", required=True)
    p.add_argument("--change-id", default="")
    p.add_argument("--base-release", required=True)
    p.add_argument("--target-release", default="")
    p.add_argument("--installed-digest", default="")
    p.add_argument("--note", default="")
    p.add_argument("--edits-json", default="")
    # adopt parameters
    p.add_argument("--primary-example-id", default="")
    p.add_argument("--gen-id", default="")
    p.add_argument("--task-repo", default="custom")
    p.add_argument("--task-slug", default="")
    p.add_argument("--suite-name", default="own-work")
    p.add_argument("--work-type", default="")
    p.add_argument("--margin", default="0.10")
    p.add_argument("--margin-rationale", default="")
    p.add_argument("--covers-skills", default="")
    p.add_argument("--covers-mcp-servers", default="")
    p.add_argument("--covers-harnesses", default="")
    # rollback_part parameters
    p.add_argument("--target-digest", default="")
    p.add_argument("--part-kind", default="")
    p.add_argument("--part-name", default="")
    p.add_argument("--approvals-table", default="")
    # promote_baseline parameters
    p.add_argument("--run-id", default="")
    p.add_argument("--accepted-on", default="")
    p.add_argument("--reason", default="")
    p.add_argument("--by", default="")
    p.add_argument("--trials-table", default="")
    p.add_argument("--integrity-table", default="")
    p.add_argument("--gate-results-table", default="")
    p.add_argument("--review-dataset", default="")
    p.add_argument("--quarantine-table", default="")
    p.add_argument("--examples-table", default="")
    p.add_argument("--code-dir", default="")
    p.add_argument("--value-export-path", default="")
    p.add_argument("--value-plan-path", default="")
    p.add_argument("--overwrite-task", default="", help="'true' replaces an adopted task already in the installed inputs (adopt only)")
    return p


def _parse_overwrite_task(raw: str) -> bool:
    if raw in ("", "true"):
        return raw == "true"
    raise ValueError(f"overwrite_task must be 'true' or empty, got {raw!r}")


def main(argv: list[str] | None = None) -> None:
    # cap-draft-change runs this file through cap_kit_evals.run, which puts only this file's folder on sys.path.
    _ensure_harbor_path()
    a = build_parser().parse_args(argv)
    try:
        result = draft_change(
            action=a.action,
            env=a.env,
            change_id=a.change_id,
            base_release=a.base_release,
            target_release=a.target_release,
            installed_digest=a.installed_digest,
            note=a.note,
            edits_json=a.edits_json,
            releases_volume=a.releases_volume,
            inputs_volume=a.inputs_volume,
            changes_volume=a.changes_volume,
            sessions_volume=a.sessions_volume,
            staging_volume=a.staging_volume,
            primary_example_id=a.primary_example_id,
            gen_id=a.gen_id,
            task_repo=a.task_repo,
            task_slug=a.task_slug,
            suite_name=a.suite_name,
            work_type=a.work_type,
            margin=a.margin,
            margin_rationale=a.margin_rationale,
            covers_skills=_split_csv_arg(a.covers_skills),
            covers_mcp_servers=_split_csv_arg(a.covers_mcp_servers),
            covers_harnesses=_split_csv_arg(a.covers_harnesses),
            target_digest=a.target_digest,
            part_kind=a.part_kind,
            part_name=a.part_name,
            approvals_table=a.approvals_table,
            run_id=a.run_id,
            accepted_on=a.accepted_on,
            reason=a.reason,
            by=a.by,
            trials_table=a.trials_table,
            integrity_table=a.integrity_table,
            gate_results_table=a.gate_results_table,
            review_dataset=a.review_dataset,
            quarantine_table=a.quarantine_table,
            examples_table=a.examples_table,
            code_dir=a.code_dir,
            value_export_path=a.value_export_path,
            value_plan_path=a.value_plan_path,
            overwrite_task=_parse_overwrite_task(a.overwrite_task),
            external_name_api_get=_default_workspace_api_get(),
        )
    except Exception as exc:
        print(json.dumps({"step": "refused", "ok": False, "reason": str(exc)}, sort_keys=True))
        raise
    if result.get("retention_notice"):
        print(result["retention_notice"])
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
