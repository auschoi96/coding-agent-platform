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
   then invokes the verified release's `changes.py draft`.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import types
import unicodedata
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

ACTIONS = ("adopt", "promote_baseline", "edit_inputs", "set_harness_models", "rollback_part")
ROLLBACK_PART_KINDS = (
    "model_service",
    "mcp_servers",
    "skills",
    "coding_agent_config",
    "client_pins",
    "kill_switch",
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


def find_forbidden_config_unicode(value: str) -> str | None:
    """Return U+XXXX for the first forbidden control (Cc: C0/DEL/C1), Cf, Co, U+2028/2029, or Tag character, else None."""
    for ch in value:
        cp = ord(ch)
        if (
            cp <= 0x1F
            or 0x7F <= cp <= 0x9F
            or cp in (0x2028, 0x2029)
            or 0xE0000 <= cp <= 0xE007F
            or unicodedata.category(ch) in ("Cc", "Cf", "Co")
        ):
            return f"U+{cp:04X}"
    return None


def _has_forbidden_config_chars(value: str) -> bool:
    return find_forbidden_config_unicode(value) is not None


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
    return {"name": fm_name, "description": fm_desc}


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

# Bounds for edit_inputs and set_harness_models (Databricks Jobs API job_parameters cap is ~10 KB).
MAX_EDITS_BYTES = 8192
MAX_EDITS_OPS = 50
MAX_PATH_DEPTH = 8

EDIT_INPUTS_FILES = ("kit.yaml", "kill-switch.json")
EDIT_INPUTS_OPS = ("set", "delete", "add_unique", "remove")

# Derived from infra/terraform/workspace/coding_agent_config.tf:41 update_mask.
CODING_AGENT_UPDATE_MASK_KEYS = frozenset({
    "default_agent",
    "enabled_agents",
    "mcp_servers",
    "skills",
    "smart_defaults",
})
KIT_DEFAULT_MODEL_SERVICES = frozenset({"coding_default", "coding_fast", "coding_codex"})
ADMIN_ONLY_MODEL_SERVICES = frozenset({"cap_assistant"})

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
KIT_TOP_OPTIONAL = frozenset({"image_publisher_client_id", "provisioning_client_id"})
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
    "trace_writers",
    "trace_row_filter_function",
    "trace_readers",
    "trace_view_days",
    "sensitive_tool_pattern",
    "transcript_readers",
    "grant_policies",
    "admin_app_name",
    "secret_recorders",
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
    "trace_writers",
    "trace_readers",
    "transcript_readers",
    "secret_recorders",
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
MODEL_SERVICES_MEMBER_RE = re.compile(r"^bundles/core/resources/model_services[^/]*\.yml$")
CODEX_MODEL_TEMPLATE_PREFIX = "infra/terraform/workspace/modules/client-files/templates/codex-models/"
CODEX_MODEL_TEMPLATE_SUFFIX = ".json.tftpl"

# Safe unquoted YAML mapping keys (matching kit.tf:88 and excluding YAML_BOOLISH / YAML_NOT_TEXT_KEY / NUMBERISH).
PLAIN_YAML_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]*$")
YAML_UNSAFE_KEY_RE = re.compile(r"(?i)^(y|n|yes|no|on|off|true|false|null|~)$")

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


def _sanitize_audit_text(value: str, label: str, *, max_len: int = 512, required: bool = False) -> str:
    if not isinstance(value, str):
        raise ValueError(f"invalid {label}: expected string")
    cleaned = value.replace("\r", " ").replace("\n", " ").replace("\t", " ")
    cleaned = "".join(ch for ch in cleaned if find_forbidden_config_unicode(ch) is None).strip()
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip()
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


def _raise_walk_error(err: OSError) -> None:
    raise ValueError(f"unreadable directory during tree check: {err.filename or err}") from None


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
            if f.is_symlink() or not f.is_file():
                raise ValueError(f"symlink or non-regular file not allowed in {label}: {f}")
            size = f.stat(follow_symlinks=False).st_size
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


def _extract_verified_release(releases_volume: Path, base_release: str, dest: Path) -> Path:
    """Verify `sha256(MANIFEST) == base_release`, `ops/cap_kit_ops/changes.py`, and anchored model_services*.yml before extracting."""
    release_dir = _check_contained(releases_volume, releases_volume / base_release, "release_dir")
    if not release_dir.is_dir():
        raise ValueError(f"release directory not found: {release_dir}")
    zips = sorted(p for p in release_dir.glob("cap-kit-*.zip") if not p.is_symlink() and p.is_file())
    if len(zips) != 1:
        raise ValueError(f"expected exactly 1 cap-kit-*.zip in {release_dir}, found {len(zips)}")
    zip_path = _check_contained(release_dir, zips[0], "release_zip")

    required_members = ("MANIFEST", "ops/cap_kit_ops/changes.py")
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

        # Also verify and stage every anchored bundles/core/resources/model_services*.yml listed in MANIFEST.
        model_service_members: list[str] = []
        for line in manifest_bytes.decode("utf-8", errors="replace").splitlines():
            fields = line.split(" ", 2)
            if len(fields) == 3 and MODEL_SERVICES_MEMBER_RE.fullmatch(fields[2]):
                if fields[2] not in model_service_members:
                    model_service_members.append(fields[2])
        for member in sorted(model_service_members):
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
    sys.modules[name] = module  # dataclasses in changes.py look up their own module during class creation
    try:
        exec(compile(source, str(changes_py), "exec"), module.__dict__)
    finally:
        sys.modules.pop(name, None)
    return module


def _load_anchored_model_services(release_dir: Path, env: str) -> dict[str, str]:
    """Return `{service_short_name: backing_model_name}` from verified `bundles/core/resources/model_services*.yml`."""
    import yaml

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
) -> dict[str, Any]:
    changes_py = release / "ops" / "cap_kit_ops" / "changes.py"
    cmd = [
        sys.executable, "-I", str(changes_py), "draft",
        "--env", env, "--id", change_id,
        "--installed", str(installed), "--edited", str(edited),
        "--base-release", base_release, "--release", str(release),
        "--out", str(out),
    ]
    if installed_digest:
        cmd += ["--installed-digest", installed_digest]
    if note:
        cmd.append(f"--note={note}")
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"changes.py draft failed (rc={proc.returncode}): {(proc.stderr or proc.stdout).strip()}")
    return json.loads(proc.stdout)


def _verify_baseline_eligibility(
    run_ids: set[str],
    *,
    trials_table: str = "",
    integrity_table: str = "",
    gate_results_table: str = "",
    review_dataset: str = "",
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
            if not isinstance(seg, str) or not seg or CONTROL_CHARS_RE.search(seg):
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
            if not BUNDLE_VAR_NAME_RE.fullmatch(var_name):
                raise ValueError(f"kit.yaml {dot_path}: invalid bundle variable name {var_name!r}")
            if op == "delete":
                return False, False
            if op != "set":
                raise ValueError(f"kit.yaml {dot_path}: op {op!r} is only valid on lists")
            _check_non_blank_str(op_entry["value"], f"kit.yaml {dot_path}")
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
    kit_doc: dict[str, Any],
    defined_services: dict[str, str],
) -> None:
    """Validate `kill-switch.json` against anchored `bundles/core` services and edited `kit.yaml`."""
    if _type_tag(ks_doc) != "dict" or set(ks_doc.keys()) != {"killed_model_services"}:
        raise ValueError("kill-switch.json must be a JSON object with only key 'killed_model_services'")
    killed = ks_doc["killed_model_services"]
    _check_str_list(killed, "kill-switch.json killed_model_services")
    if len(killed) != len(set(killed)):
        raise ValueError("kill-switch.json killed_model_services must not contain duplicate entries")

    extra = set((kit_doc.get("terraform") or {}).get("extra_model_services") or [])
    killable = (KIT_DEFAULT_MODEL_SERVICES | ADMIN_ONLY_MODEL_SERVICES | extra)
    for svc in killed:
        if svc not in defined_services:
            raise ValueError(
                f"kill-switch.json lists {svc!r}, which is not a defined model service in bundles/core"
            )
        if svc not in killable:
            raise ValueError(
                f"kill-switch.json lists {svc!r}, which is not in kit services, cap_assistant, or extra_model_services"
            )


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
        old_trace_table = (old_kit.get("terraform") or {}).get("trace_table") if isinstance(old_kit.get("terraform"), dict) else None
        new_trace_table = (new_kit.get("terraform") or {}).get("trace_table") if isinstance(new_kit.get("terraform"), dict) else None
        if not _strict_equal(old_trace_table, new_trace_table):
            raise ValueError("kit.yaml terraform.trace_table cannot be edited via edit_inputs (never auto-filled)")

        # If extra_model_services changed, verify against anchored bundles/core and refuse cap_assistant.
        old_extra = (old_kit.get("terraform") or {}).get("extra_model_services") if isinstance(old_kit.get("terraform"), dict) else None
        new_extra = (new_kit.get("terraform") or {}).get("extra_model_services") if isinstance(new_kit.get("terraform"), dict) else None
        defined_services: dict[str, str] | None = None
        if not _strict_equal(old_extra, new_extra):
            if isinstance(new_extra, list):
                if len(new_extra) != len(set(new_extra)):
                    raise ValueError("terraform.extra_model_services must not contain duplicate entries")
                if "cap_assistant" in new_extra:
                    raise ValueError("cap_assistant is admin-only and cannot be added to terraform.extra_model_services")
                defined_services = _load_anchored_model_services(release, env)
                for svc in new_extra:
                    if svc not in defined_services:
                        raise ValueError(
                            f"terraform.extra_model_services lists {svc!r}, which is not defined in bundles/core"
                        )

        if ks_touched:
            assert new_ks is not None
            if defined_services is None:
                defined_services = _load_anchored_model_services(release, env)
            _validate_kill_switch_doc(new_ks, kit_doc=new_kit, defined_services=defined_services)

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


def _check_not_cap_assistant(model: str, where: str) -> None:
    base = model[:-4] if model.endswith("[1m]") else model
    short = base.split(".")[-1]
    if base == "cap_assistant" or base.endswith(".cap_gateway.cap_assistant") or short == "cap_assistant":
        raise ValueError(
            f"{where}: {model!r} references admin-only cap_assistant, which is forbidden in coding-agent-config.json"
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
    for idx, model in enumerate(model_services):
        _check_not_cap_assistant(model, f"edits_json.model_services[{idx}]")

    default_models: dict[str, str] | None = None
    if "default_models" in parsed:
        dm = parsed["default_models"]
        if _type_tag(dm) != "dict" or not dm:
            raise ValueError("edits_json.default_models must be a non-empty object mapping default key -> model service")
        for k, v in dm.items():
            if not isinstance(k, str) or not DEFAULT_MODEL_KEY_RE.fullmatch(k):
                raise ValueError(f"invalid default_models key {k!r}")
            _check_non_blank_str(v, f"edits_json.default_models.{k}")
            _check_not_cap_assistant(v, f"edits_json.default_models.{k}")
        default_models = dm

    return {
        "agent": agent,
        "model_services": model_services,
        "default_models": default_models,
    }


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
    listing = (installed / "INPUTS").read_bytes() if (installed / "INPUTS").is_file() else None
    old_tree = rel_changes.read_tree(installed, env, listing)
    if listing is not None and rel_changes.manifest(old_tree) != listing:
        raise ValueError("installed inputs directory does not match its INPUTS manifest")
    if rel_changes.digest(old_tree) != installed_digest:
        raise ValueError(
            f"installed inputs digest mismatch: expected {installed_digest[:12]}, got {rel_changes.digest(old_tree)[:12]}"
        )

    defined_services = _load_anchored_model_services(release, env)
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
        granted_services = KIT_DEFAULT_MODEL_SERVICES | extra_services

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

        # Validate every model service and default model against catalog, anchored bundles/core, grants, and Codex templates.
        expected_prefix = f"{catalog}.cap_gateway."
        for where_label, model in (
            [(f"model_services[{i}]", m) for i, m in enumerate(new_model_services)]
            + [(f"default_models.{k}", v) for k, v in new_default_models.items()]
        ):
            if not isinstance(model, str):
                raise ValueError(f"{where_label} must be a string")
            _check_not_cap_assistant(model, where_label)
            if ".cap_gateway." not in model:
                raise ValueError(
                    f"{where_label}: {model!r} must be an org model service '{catalog}.cap_gateway.<service>'"
                )
            if not model.startswith(expected_prefix):
                raise ValueError(
                    f"{where_label}: {model!r} is not in installed catalog {catalog!r}"
                )
            svc_short = model[len(expected_prefix):]
            if not svc_short or "." in svc_short:
                raise ValueError(f"{where_label}: invalid org model service name {model!r}")
            if svc_short not in defined_services:
                raise ValueError(
                    f"{where_label}: {model!r} is not a defined model service in bundles/core for {env}"
                )
            if svc_short not in granted_services:
                raise ValueError(
                    f"{where_label}: {model!r} is not in granted org services ({sorted(granted_services)})"
                )
            if agent == "CODING_AGENT_CODEX":
                backing = defined_services.get(svc_short, "")
                template_path = f"{CODEX_MODEL_TEMPLATE_PREFIX}{backing}{CODEX_MODEL_TEMPLATE_SUFFIX}"
                if not backing or template_path not in release_paths:
                    raise ValueError(
                        f"{where_label}: Codex model service {svc_short!r} "
                        f"(backed by {backing or 'unknown model'}) has no codex-models template in release MANIFEST"
                    )

        # Every default_models.* value must be in this agent's models.model_services.
        model_set = set(new_model_services)
        for k, v in new_default_models.items():
            if v not in model_set:
                raise ValueError(
                    f"default_models.{k} ({v!r}) is not in {agent}'s model_services ({new_model_services!r})"
                )

        models_section["model_services"] = new_model_services
        if payload["default_models"] is not None:
            agent_config["default_models"] = new_default_models

        # Defense in depth: confirm top-level update_mask keys and zero cap_assistant references across the entire config.
        if bad_top := sorted(set(new_cfg.keys()) - CODING_AGENT_UPDATE_MASK_KEYS):
            raise ValueError(f"coding-agent-config.json contains keys outside update_mask: {', '.join(bad_top)}")
        for entry in new_cfg.get("enabled_agents") or []:
            if not isinstance(entry, dict):
                continue
            ec = entry.get("config") or {}
            if not isinstance(ec, dict):
                continue
            for m in (ec.get("models") or {}).get("model_services") or []:
                if isinstance(m, str):
                    _check_not_cap_assistant(m, f"enabled_agents[{entry.get('agent')}].models.model_services")
            for k, v in (ec.get("default_models") or {}).items():
                if isinstance(v, str):
                    _check_not_cap_assistant(v, f"enabled_agents[{entry.get('agent')}].default_models.{k}")
        smart = new_cfg.get("smart_defaults")
        if isinstance(smart, dict):
            for idx, tier in enumerate(smart.get("tiers") or []):
                if isinstance(tier, dict) and isinstance(tier.get("recommended_model"), str):
                    _check_not_cap_assistant(tier["recommended_model"], f"smart_defaults.tiers[{idx}].recommended_model")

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
    _validate_kill_switch_doc(new_ks, kit_doc=new_kit, defined_services=defined_services)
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
            for rel_path in sorted(target_tree):
                if rel_path.startswith(skill_prefix):
                    src_file = target_dir / rel_path
                    if src_file.is_symlink():
                        raise ValueError(f"invalid skill rollback file {rel_path!r}: symlinks are forbidden")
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


def draft_change(
    *,
    action: str,
    env: str,
    change_id: str,
    base_release: str,
    installed_digest: str = "",
    note: str = "",
    edits_json: str = "",
    releases_volume: Path,
    inputs_volume: Path,
    changes_volume: Path,
    sessions_volume: Path | None = None,
    primary_example_id: str = "",
    gen_id: str = "",
    task_repo: str = "custom",
    task_slug: str = "",
    suite_name: str = "own-work",
    work_type: str = "",
    margin: str = "0.10",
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
    code_dir: str = "",
    baseline_validator: Callable[[set[str]], None] | None = None,
) -> dict[str, Any]:
    """Validate all parameters, verify release zip, enforce bounds/containment, and draft the change set."""
    if action not in ACTIONS:
        raise ValueError(f"invalid action {action!r}: expected one of {ACTIONS}")
    _check_regex(ENV_RE, env, "env")
    _check_regex(CHANGE_ID_RE, change_id, "change_id")
    _check_regex(SHA256_RE, base_release, "base_release")
    _check_regex(SHA256_RE, installed_digest, "installed_digest", allow_empty=True)
    clean_note = _sanitize_audit_text(note, "note")

    if action in ("edit_inputs", "set_harness_models") and not installed_digest:
        raise ValueError(
            "installed_digest is required for edit_inputs/set_harness_models: "
            "run bootstrap/upgrade before editing inputs"
        )
    if action == "rollback_part" and not installed_digest:
        raise ValueError(
            "installed_digest is required for rollback_part: "
            "run bootstrap/upgrade before rolling back inputs"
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
    parsed_rollback_payload: dict[str, str] = {}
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
    elif action == "promote_baseline":
        _check_regex(RUN_ID_RE, run_id, "run_id")
        checked_date = _check_date(accepted_on)
        clean_reason = _sanitize_audit_text(reason, "reason", required=True)
        clean_by = _sanitize_audit_text(by, "by")
    elif action == "edit_inputs":
        clean_by = _sanitize_audit_text(by, "by")
        parsed_ops = _parse_edit_inputs_payload(edits_json)
    elif action == "set_harness_models":
        clean_by = _sanitize_audit_text(by, "by")
        parsed_harness_payload = _parse_set_harness_models_payload(edits_json)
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

    # Fail closed if destination or partial folder already exists (never overwrite).
    if changes_volume.is_symlink() or not changes_volume.is_dir():
        raise ValueError(f"changes_volume must be a non-symlink directory: {changes_volume}")
    out_dir = _check_contained(changes_volume, changes_volume / change_id, "out_dir")
    partial_dir = _check_contained(changes_volume, changes_volume / f"{change_id}.partial", "partial_dir")
    if out_dir.exists() or out_dir.is_symlink():
        raise ValueError(f"change destination already exists: {out_dir}")
    if partial_dir.exists() or partial_dir.is_symlink():
        raise ValueError(f"partial change destination already exists: {partial_dir}")

    with tempfile.TemporaryDirectory(prefix="cap-draft-change-") as tmp:
        tmp_path = Path(tmp)
        release_dir = _extract_verified_release(releases_volume, base_release, tmp_path / "release")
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
                installed_digest=installed_digest or None,
                note=clean_note,
                covers_skills=clean_covers_skills,
                covers_mcp_servers=clean_covers_mcps,
                covers_harnesses=clean_covers_harnesses,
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
        else:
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

    return {
        "step": "draft",
        "ok": True,
        "action": action,
        "id": summary["id"],
        "env": summary["env"],
        "base": summary["base"],
        "tree": summary["tree"],
        "files": summary["files"],
        "change_url": f"/change-sets/{summary['id']}",
    }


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
    p.add_argument("--action", required=True)
    p.add_argument("--change-id", required=True)
    p.add_argument("--base-release", required=True)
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
    p.add_argument("--code-dir", default="")
    return p


def main(argv: list[str] | None = None) -> None:
    a = build_parser().parse_args(argv)
    try:
        result = draft_change(
            action=a.action,
            env=a.env,
            change_id=a.change_id,
            base_release=a.base_release,
            installed_digest=a.installed_digest,
            note=a.note,
            edits_json=a.edits_json,
            releases_volume=a.releases_volume,
            inputs_volume=a.inputs_volume,
            changes_volume=a.changes_volume,
            sessions_volume=a.sessions_volume,
            primary_example_id=a.primary_example_id,
            gen_id=a.gen_id,
            task_repo=a.task_repo,
            task_slug=a.task_slug,
            suite_name=a.suite_name,
            work_type=a.work_type,
            margin=a.margin,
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
            code_dir=a.code_dir,
        )
    except Exception as exc:
        print(json.dumps({"step": "refused", "ok": False, "reason": str(exc)}, sort_keys=True))
        raise
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
