"""Change sets, PR-10's format (docs/plan.md M17 Phase 3; the owner's go, 2026-11-27).

An environment's inputs are one tree of allowlisted paths, laid out as in the repo. A change set moves that tree from `base` to `tree`,
each a (release anchor, inputs digest) pair, where the digest is the SHA-256 of the tree's manifest in build_wheel.py's MANIFEST format.
These are pure functions: nothing here reads a workspace or a volume, and nothing they're given is run or imported. Overlay files are
data (the consumer list in plan.md): text is decoded, TOML parsed with tomllib, and anything else only hashed. The one command at the
end, `draft`, runs on the admin's machine from the release's own copy of this file (`python3 -I <release>/ops/cap_kit_ops/changes.py
draft ...`): it reads two local folders and writes one, and never touches a workspace.

The allowlisted paths, for environment <env>:
- `config/<env>/`: exactly the four inputs (cap-deploy's INPUTS); never `identities.json`, the bootstrap's, or anything else;
- `evals/harbor/envs/<env>/`: exactly the gate's inputs `accepted.yaml` and `prices.yaml` (which `load_accepted` and `load_prices`
  read as data), and own-work suites `suites/<name>.yaml` with their profiles `suites/<name>.profile.yaml`;
- `evals/harbor/tasks/<repo>/**`: own-work tasks;
- `skills/<name>/v<N>/**`.

Never `bundles/`, `infra/`, `ops/` or any other release path: code that runs as cap-ci comes from the release only.
"""
from __future__ import annotations

import bisect
import difflib
import hashlib
import json
import os
import posixpath
import re
import shutil
import sys
import unicodedata
from dataclasses import dataclass
from pathlib import Path

FORMAT = 1
SHA256 = re.compile(r"[0-9a-f]{64}")
CHANGE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
NAME = re.compile(r"[a-z0-9][a-z0-9._-]*")
SKILL_VERSION = re.compile(r"v[0-9]+")
SEGMENT = re.compile(r"[A-Za-z0-9._@+-]+")
REQUIRED = ("kit.yaml", "coding-agent-config.json", "kill-switch.json", "client.json")  # deploy.INPUTS, kept equal by tests/ops
SUITE_NAME = re.compile(r"[a-z0-9][a-z0-9_-]*")  # no dot, so <name>.profile.yaml is always a profile (gate.py suite_profile)
GATE_INPUTS = ("accepted.yaml", "prices.yaml")
PROOF_RECEIPT_MAX = 4096
PROOF_RECEIPT_KEYS = frozenset({
    "schema_version", "task_repo", "task_slug", "task_checksum",
    "proof_id", "oracle_passed", "nop_failed", "proven_at",
})
ISO_UTC_RE = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z")
MODES = {"100644", "100755"}
FILE_MAX, CHANGE_MAX = 1 << 20, 20 << 20
OPS = {"add", "modify", "delete"}
# kit.yaml keys a change can't move: they name the install itself. Moving one would orphan or recreate everything (the owner's rule).
IMMUTABLE = ("catalog", "workspace_host", "workspace_id", "account_id", "kit_folder", "ci_client_id", "probe_client_id",
             "eval_client_id", "trial_client_id", "image_publisher_client_id", "provisioning_client_id")
# bundles.<bundle>.<key> overrides a shared key for one bundle (modules/bundle-vars), so these can't move there either: an override of
# eval_application_id would make the eval Jobs run as another SP (the verifier, #242). environment, kit_commit and trial_secret are
# derived, never kit.yaml's.
BUNDLE_IMMUTABLE = ("catalog", "workspace_id", "kit_folder", "ci_application_id", "probe_application_id", "eval_application_id",
                    "trial_application_id", "trial_secret", "reviewers_group", "environment", "kit_commit")
# Allowed schema keys in kit.yaml (infra/terraform/workspace/kit.tf and modules/bundle-vars/main.tf, kept equal by tests/ops):
# unknown top-level, terraform.*, grant_policies.* or bundles.* keys are refused before report() runs.
KIT_TOP_KEYS = frozenset({
    "catalog", "workspace_host", "workspace_id", "account_id", "warehouse_id", "kit_folder",
    "ci_client_id", "probe_client_id", "eval_client_id", "trial_client_id",
    "image_publisher_client_id", "provisioning_client_id",
    "command_center_group",
    "terraform", "model_labels", "bundles",
})
KIT_TF_KEYS = frozenset({
    "eval_job_deployers", "obs_readers", "model_service_users", "pilot_model_service_users", "beta_skill_users",
    "eval_readers", "trace_table", "study_reader_model_services",
    "extra_model_services", "developer_owned_model_services", "trace_writers", "trace_row_filter_function",
    "trace_readers", "trace_view_days", "sensitive_tool_pattern", "transcript_readers", "grant_policies",
    "admin_app_name", "secret_recorders",
})
KIT_POLICY_KEYS = frozenset({"schema", "for_securable_type", "to_principals", "when_condition", "comment"})
KIT_BUNDLE_NAMES = frozenset({"core", "admin", "telemetry", "evals"})
# kit.yaml keys that decide who can read or call what: the approver's diff calls them out. admin_app_name gives that app's SP the
# catalog and cap_gateway (command_center.tf); the model-service lists decide who gets EXECUTE (main.tf); admin_user gets CAN_USE on the
# command center (bundles/admin).
ACCESS_KEYS = ("terraform.eval_job_deployers", "terraform.obs_readers", "terraform.eval_readers", "terraform.transcript_readers",
               "terraform.trace_readers", "terraform.trace_writers", "terraform.model_service_users", "terraform.pilot_model_service_users",
               "terraform.study_reader_model_services", "terraform.beta_skill_users", "terraform.secret_recorders",
               "terraform.grant_policies", "terraform.trace_table", "terraform.trace_row_filter_function", "terraform.admin_app_name",
               "terraform.extra_model_services", "terraform.developer_owned_model_services", "bundles.admin.admin_user",
               "bundles.admin.allow_eval_launch", "bundles.admin.eval_daily_usd_cap", "bundles.admin.max_launch_usd",
               "command_center_group",
               "bundles.evals.session_reviewers", "bundles.evals.integrity_reviewers")
SPEND_KEYS = ("bundles.admin.allow_eval_launch", "bundles.admin.eval_daily_usd_cap", "bundles.admin.max_launch_usd")
# What the review queues' reviewers see, said in the flag so an approver knows what they grant (the owner's ask; session_review.py and
# review.py).
ACCESS_SEES = {
    "terraform.study_reader_model_services": "each live service grants its dedicated cap-study-model group EXECUTE on that service "
                                            "and CAN_USE on the cap-evals SQL warehouse",
    "bundles.evals.session_reviewers": "sees the transcripts (developers' prompts, tool calls and the agents' replies, redacted and cut) "
                                       "of the sessions the online review flags or samples",
    "bundles.evals.integrity_reviewers": "sees the passed eval trials with a suspicious integrity finding other than network, and the "
                                         "tool calls around each",
}
CHANGE_JSON_MAX = 1 << 20
# Overlaid Harbor YAML (the owner's allowlist): what the kit's shipped suites use, minus `user_agent`, which only release suites may
# carry (a stated limit: an own-work suite can't have a simulated user yet). No `agents`, `import_path` or `kwargs` anywhere, since
# Harbor imports code named by an import_path (harbor/models/trial/config.py).
SUITE_KEYS = {"tasks", "datasets", "environment"}
TASK_KEYS = {"path", "name"}  # one of them: Harbor refuses both ("Cannot set both 'path' and 'name'")
HUB_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*")  # a Harbor Hub package, <org>/<name>
REGISTRY_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")  # a dataset in Harbor's registry (no '/': harbor/models/job/config.py)
DATASET_KEYS = {"name", "version", "task_names"}
ENVIRONMENT_KEYS = {"force_build"}
# gate.py load_profile's keys, kept equal by tests/ops.
PROFILE_KEYS = {
    "work_types", "anchors", "canaries", "max_context_increase", "max_initial_context_increase",
    "margin", "margin_rationale", "target_gain", "power", "pre_registration_digest",
    "suite_role", "sample_manifest", "plan_record", "kind", "mcp_read_only_tools",
}
# Where a suite's task paths may lead, from evals/harbor (the code folder the eval Jobs run in): the release's task folders, and the
# overlay's own.
TASK_ROOTS = ("evals/harbor/tasks/", "evals/kit-tests/tasks/")
SUITE_ROOTS = ("evals/harbor/suites/", "evals/kit-tests/suites/")
CODE_DIR = "evals/harbor"
# Plain scalars Terraform's yamldecode and PyYAML read differently (measured, Terraform 1.17.1 and PyYAML 6.0.3): `y`/`n` are
# booleans to Terraform and text to PyYAML, `on`/`off`/`yes`/`no` booleans to both but a key of one is "true" to Terraform and True
# to PyYAML, and `0777`, `0o17`, `1:30`, `1_000` and dates are numbers or dates to one and text or another number to the other.
YAML_BOOLISH = re.compile(r"(?i)y|n|yes|no|on|off")
PLAIN_NUMBER = re.compile(r"-?(0|[1-9][0-9]*)([.][0-9]+)?")
NUMBERISH = re.compile(r"[-+]?[.]?[0-9]")
# Every C0 control but tab and newline, DEL, NEL, the Unicode line and paragraph separators, and a byte-order mark: PyYAML breaks lines
# on \r, NEL and the separators where Terraform doesn't, and reads a BOM's key differently (the verifier, #247).
# Two-tier invisible-Unicode rule (Co-owner + M17, 2026-12-01; kept in step with evals/harbor/cap_harbor/plain_yaml.py and
# bundles/admin/app/server/input-edits.ts via tests/harbor/fixtures/plain-yaml-cases.json):
# 1. YAML config values (kit.yaml, envs/) refuse ALL Unicode Format (Cf, including ZWJ/ZWNJ/bidi), Private-Use (Co, all planes),
#    and Tag (U+E0000..U+E007F) characters, both raw and backslash-escaped in double-quoted scalars, naming 1-based line and U+XXXX.
# 2. Skill text (checked in cap-deploy) refuses Tag, bidi, and Co while allowing other Cf (e.g. ZWNJ/ZWJ), and approval surfaces
#    (report() below and ChangeSet.tsx) visibly escape EVERY Cf/Co/Tag character as <U+XXXX> with an explicit warning.
YAML_BAD_CHARS = re.compile("[\x00-\x08\x0b-\x1f\x7f\x85\u2028\u2029\ufeff]")
HEX_DIGITS = frozenset("0123456789abcdefABCDEF")

# Pinned Unicode 15.1.0 (Cf ∪ Default_Ignorable_Code_Point) inclusive code-point ranges (4,206 code points across 25 disjoint ranges,
# generated with unicodedata.unidata_version == '15.1.0' + DerivedCoreProperties Default_Ignorable_Code_Point). Keeps Python 3.10
# (unidata_version 13.0.0) and Python 3.12 (15.0.0) identical to Unicode 15.1+ for U+0890..U+0891, U+13430..U+1343F, and U+E0000..U+E0FFF.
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


def is_pinned_unicode_15_1_cf_or_default_ignorable(cp: int) -> bool:
    """True when `cp` belongs to the pinned Unicode 15.1.0 (Cf ∪ Default_Ignorable_Code_Point) table."""
    idx = bisect.bisect_right(_PINNED_UNICODE_15_1_STARTS, cp) - 1
    if idx < 0:
        return False
    lo, hi = UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES[idx]
    return lo <= cp <= hi


def _is_default_ignorable(cp: int) -> bool:
    """Backwards-compatible alias for the pinned Unicode 15.1.0 (Cf ∪ Default_Ignorable_Code_Point) check."""
    return is_pinned_unicode_15_1_cf_or_default_ignorable(cp)


def _is_invisible_unicode(ch: str) -> bool:
    """Format (Cf), Default_Ignorable_Code_Point (incl. Tags U+E0000..U+E0FFF), and Private-Use (Co, all planes) under Unicode 15.1+."""
    return unicodedata.category(ch) in {"Cf", "Co"} or is_pinned_unicode_15_1_cf_or_default_ignorable(ord(ch))


def is_invisible_unicode_codepoint(cp: int, *, multiline: bool = True) -> bool:
    """Shared escape predicate across approval and skill surfaces: Cc, Cf, Co, or pinned Unicode 15.1 (Cf ∪ Default_Ignorable)."""
    if not (0 <= cp <= 0x10FFFF) or (0xD800 <= cp <= 0xDFFF):
        return False
    ch = chr(cp)
    if multiline and ch in ("\t", "\n", "\r"):
        return False
    return unicodedata.category(ch) in {"Cc", "Cf", "Co"} or is_pinned_unicode_15_1_cf_or_default_ignorable(cp)


def _is_display_escaped(ch: str, *, multiline: bool = True) -> bool:
    """Characters escaped as <U+XXXX> on approval surfaces: Default_Ignorable, Cf, Co, Tags, and Cc (keeping \\t/\\n/\\r in multiline)."""
    if multiline and ch in ("\t", "\n", "\r"):
        return False
    return unicodedata.category(ch) in {"Cc", "Cf", "Co"} or is_pinned_unicode_15_1_cf_or_default_ignorable(ord(ch))


def _escaped_invisible_codepoints(qtext: str) -> list[int]:
    """Code points from \\xXX, \\uXXXX (including UTF-16 surrogate pairs) and \\UXXXXXXXX escapes that decode to Cf/Default_Ignorable/Co."""
    found: list[int] = []
    idx = 0
    while idx < len(qtext):
        if qtext[idx] != "\\":
            idx += 1
            continue
        esc = qtext[idx + 1:idx + 2]
        width = {"x": 2, "u": 4, "U": 8}.get(esc, 0)
        if width and len(qtext) >= idx + 2 + width and all(c in HEX_DIGITS for c in qtext[idx + 2:idx + 2 + width]):
            cp = int(qtext[idx + 2:idx + 2 + width], 16)
            step = 2 + width
            if esc == "u" and 0xD800 <= cp <= 0xDBFF and qtext[idx + 6:idx + 8] == "\\u" \
                    and len(qtext) >= idx + 12 and all(c in HEX_DIGITS for c in qtext[idx + 8:idx + 12]):
                lo = int(qtext[idx + 8:idx + 12], 16)
                if 0xDC00 <= lo <= 0xDFFF:
                    cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00)
                    step = 12
            if 0 <= cp <= 0x10FFFF and not (0xD800 <= cp <= 0xDFFF) and _is_invisible_unicode(chr(cp)):
                found.append(cp)
            idx += step
            continue
        idx += 2
    return found


def check_config_invisible_unicode(text: str) -> list[str]:
    """Refuse every Cf, Default_Ignorable (incl. Tags U+E0000..U+E0FFF) and Co (all planes) character (raw or escaped) in JSON configs."""
    for pos, ch in enumerate(text):
        if _is_invisible_unicode(ch):
            return [f"line {text.count(chr(10), 0, pos) + 1}: character U+{ord(ch):04X} (an invisible format, tag or private-use "
                    "character), which hides text from approvers: leave it out"]
    problems: list[str] = []
    for n, line in enumerate(text.split("\n"), 1):
        for cp in _escaped_invisible_codepoints(line):
            problems.append(f"line {n}: character U+{cp:04X} (an invisible format, tag or private-use character), "
                            "which hides text from approvers: leave it out")
    return problems
YAML_NOT_TEXT_KEY = re.compile(r"(?i)true|false|null|~")  # keys PyYAML reads as a boolean or null, Terraform as text
BLOCK_PARENT = re.compile(r"(?:[ ]*-(?:[ ]+|$))*[ ]*")  # a line's indent past any sequence entries: the column its key starts at
YAML_PROPERTY = re.compile(r"[&*!][^\s,\[\]{}]*")  # an anchor, alias or tag, up to flow punctuation


class ChangeError(ValueError):
    """A change set that can't be applied, with the reason."""


Tree = dict[str, tuple[str, bytes]]  # path -> (git mode, bytes)


def _load_overlay_validator():
    try:
        from . import model_services_overlay
        return model_services_overlay
    except ImportError:
        import importlib.util

        path = Path(__file__).resolve().with_name("model_services_overlay.py")
        spec = importlib.util.spec_from_file_location("model_services_overlay", path)
        if spec is None or spec.loader is None:
            raise ImportError(f"cannot load {path}") from None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod


def root_of(path: str, env: str) -> str | None:
    """Which allowlisted root a path is under (config, envs, tasks, skills or bundles), or None. Plain relative segments only: no `.`,
    `..`, a leading `-` (read as a flag by a tool), or a `.git` folder."""
    parts = path.split("/")
    if path.startswith("/") or any(not SEGMENT.fullmatch(p) or p in (".", "..") or p.startswith("-") or p.lower() == ".git"
                                   for p in parts):
        return None
    if parts[:2] == ["config", env] and len(parts) == 3 and parts[2] in REQUIRED:
        return "config"
    if parts[:4] == ["evals", "harbor", "envs", env] and (
        parts[4:] in [[g] for g in GATE_INPUTS]
        or _own_suite(parts[4:])
        or _proof_receipt(parts[4:])
        or _image_pin(parts[4:])
    ):
        return "envs"
    if parts[:3] == ["evals", "harbor", "tasks"] and len(parts) >= 5 and NAME.fullmatch(parts[3]):
        return "tasks"
    if parts[0] == "skills" and len(parts) >= 4 and NAME.fullmatch(parts[1]) and SKILL_VERSION.fullmatch(parts[2]):
        return "skills"
    if env and env != "dev" and NAME.fullmatch(env) and parts == ["bundles", "core", "resources", f"model_services_{env}.yml"]:
        return "bundles"
    return None


IMAGE_PIN_KEYS = frozenset({
    "schema_version",
    "slug",
    "base_image",
    "uc_volume_wheels",
    "apt_packages",
    "allowed_cli_executables",
    "artifact_registry_tag",
    "description",
})
IMAGE_PIN_REQUIRED_KEYS = frozenset({
    "schema_version",
    "slug",
    "base_image",
    "uc_volume_wheels",
    "apt_packages",
    "allowed_cli_executables",
    "artifact_registry_tag",
})
IMAGE_WHEEL_KEYS = frozenset({"path", "sha256"})
IMAGE_DIGEST_RE = re.compile(r"^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$")
IMAGE_TAG_RE = re.compile(r"^[a-z0-9][a-z0-9._/-]*:([a-z0-9][a-z0-9._-]{0,127})$")
MUTABLE_IMAGE_TAGS = frozenset({"latest", "main", "master", "dev", "staging", "prod", "edge", "nightly", "canary"})
IMAGE_CLI_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
ALLOWED_APT_PACKAGES = frozenset({
    "build-essential",
    "bzip2",
    "ca-certificates",
    "cmake",
    "curl",
    "diffutils",
    "file",
    "g++",
    "gcc",
    "git",
    "graphviz",
    "gzip",
    "jq",
    "less",
    "libffi-dev",
    "libpq-dev",
    "libsqlite3-dev",
    "libssl-dev",
    "locales",
    "make",
    "openjdk-17-jre-headless",
    "patch",
    "pkg-config",
    "python3",
    "python3-dev",
    "python3-pip",
    "python3-venv",
    "ripgrep",
    "sqlite3",
    "tar",
    "tree",
    "tzdata",
    "unzip",
    "xz-utils",
    "zip",
})
# Exact superset of bundles/admin/app/shared/study-types.ts::BANNED_SHELL_EXECUTABLES
# (all 67 G3 banned shells/exec-wrappers/runtimes + ash, node, nsenter, python3).
BANNED_CLI_EXECUTABLES = frozenset({
    "ash",
    "awk",
    "bash",
    "bun",
    "chroot",
    "cmake",
    "conda",
    "csh",
    "curl",
    "dash",
    "deno",
    "docker",
    "env",
    "eval",
    "exec",
    "find",
    "fish",
    "gawk",
    "julia",
    "ksh",
    "kubectl",
    "ltrace",
    "lua",
    "luajit",
    "make",
    "mamba",
    "mawk",
    "nawk",
    "nc",
    "ncat",
    "nice",
    "node",
    "nodejs",
    "nohup",
    "npx",
    "nsenter",
    "perl",
    "php",
    "pip",
    "pip3",
    "pipx",
    "podman",
    "poetry",
    "pypy",
    "pypy3",
    "python",
    "python2",
    "python3",
    "rscript",
    "rsync",
    "ruby",
    "scp",
    "sed",
    "sh",
    "socat",
    "ssh",
    "stdbuf",
    "strace",
    "su",
    "sudo",
    "tclsh",
    "tcsh",
    "time",
    "timeout",
    "uv",
    "uvx",
    "watch",
    "wget",
    "wish",
    "xargs",
    "zsh",
})
BANNED_INTERPRETER_ALIAS_PATTERNS = (
    re.compile(r"^python[0-9.]*$"),
    re.compile(r"^pypy[0-9.]*$"),
    re.compile(r"^node(?:js)?[0-9.]*$"),
    re.compile(r"^pip[0-9.]*$"),
    re.compile(r"^perl[0-9.]*$"),
    re.compile(r"^ruby[0-9.]*$"),
    re.compile(r"^php[0-9.]*$"),
    re.compile(r"^lua(?:jit)?[0-9.]*$"),
)


def _image_pin(rest: list[str]) -> str | None:
    """slug for envs/<env>/images/<slug>.yaml, else None."""
    if len(rest) != 2 or rest[0] != "images" or not rest[1].endswith(".yaml"):
        return None
    slug = rest[1][:-len(".yaml")]
    if 1 <= len(slug) <= 64 and SUITE_NAME.fullmatch(slug):
        return slug
    return None


def check_image_pin(doc, *, expected_slug: str) -> list[str]:
    """Validate an environment image pin YAML under evals/harbor/envs/<env>/images/<slug>.yaml."""
    if not isinstance(doc, dict):
        return ["environment image pin must be a YAML mapping"]
    problems: list[str] = []
    extra = sorted(k for k in doc if k not in IMAGE_PIN_KEYS)
    if extra:
        problems.append(f"unknown key(s) in environment image pin: {', '.join(str(k) for k in extra)}")
    missing = sorted(k for k in IMAGE_PIN_REQUIRED_KEYS if k not in doc)
    if missing:
        problems.append(f"missing required key(s) in environment image pin: {', '.join(missing)}")

    sv = doc.get("schema_version")
    if not (sv == "1" or (isinstance(sv, int) and not isinstance(sv, bool) and sv == 1)):
        problems.append("schema_version must be '1'")

    slug = doc.get("slug")
    if not isinstance(slug, str) or not SUITE_NAME.fullmatch(slug) or len(slug) > 64:
        problems.append("slug must match ^[a-z0-9][a-z0-9_-]*$ (max 64 chars)")
    elif slug != expected_slug:
        problems.append(f"slug {slug!r} doesn't match path slug {expected_slug!r}")

    base_image = doc.get("base_image")
    if not isinstance(base_image, str) or not IMAGE_DIGEST_RE.fullmatch(base_image):
        problems.append("base_image must be digest-pinned with @sha256:<64 hex chars>")

    wheels = doc.get("uc_volume_wheels")
    if not isinstance(wheels, list) or len(wheels) > 32:
        problems.append("uc_volume_wheels must be a list of at most 32 entries")
    else:
        seen_paths: set[str] = set()
        seen_basenames: set[str] = set()
        for idx, entry in enumerate(wheels):
            if not isinstance(entry, dict):
                problems.append(f"uc_volume_wheels[{idx}] must be a mapping with path and sha256")
                continue
            w_extra = sorted(k for k in entry if k not in IMAGE_WHEEL_KEYS)
            if w_extra:
                problems.append(f"uc_volume_wheels[{idx}] has unknown key(s): {', '.join(str(k) for k in w_extra)}")
            w_path = entry.get("path")
            w_sha = entry.get("sha256")
            if not isinstance(w_path, str) or not w_path.startswith("/Volumes/") or not w_path.endswith(".whl"):
                problems.append(f"uc_volume_wheels[{idx}].path must be a /Volumes/<catalog>/<schema>/<volume>/.../*.whl path")
            elif ".." in w_path.split("/") or "\\" in w_path or len(w_path) > 256:
                problems.append(f"uc_volume_wheels[{idx}].path contains traversal or exceeds 256 chars")
            else:
                segs = w_path.split("/")[1:]
                fname = segs[-1] if segs else ""
                if len(segs) < 5 or any(not SEGMENT.fullmatch(s) or s in (".", "..") or s.startswith("-") for s in segs):
                    problems.append(f"uc_volume_wheels[{idx}].path has invalid path segments")
                elif w_path in seen_paths:
                    problems.append(f"uc_volume_wheels[{idx}].path is duplicated: {w_path}")
                elif fname in seen_basenames:
                    problems.append(f"uc_volume_wheels[{idx}].path duplicates wheel filename: {fname}")
                else:
                    seen_paths.add(w_path)
                    seen_basenames.add(fname)
            if not isinstance(w_sha, str) or not SHA256.fullmatch(w_sha):
                problems.append(f"uc_volume_wheels[{idx}].sha256 must be 64 lowercase hex chars")

    apt = doc.get("apt_packages")
    if not isinstance(apt, list) or len(apt) > 32:
        problems.append("apt_packages must be a list of at most 32 allowlisted package names")
    else:
        for idx, pkg in enumerate(apt):
            if not isinstance(pkg, str) or pkg not in ALLOWED_APT_PACKAGES:
                problems.append(f"apt_packages[{idx}] ({pkg!r}) is not in the allowlisted apt_packages set")

    clis = doc.get("allowed_cli_executables")
    if not isinstance(clis, list) or len(clis) > 32:
        problems.append("allowed_cli_executables must be a list of at most 32 executable names")
    else:
        for idx, exe in enumerate(clis):
            if not isinstance(exe, str) or not IMAGE_CLI_RE.fullmatch(exe):
                problems.append(f"allowed_cli_executables[{idx}] ({exe!r}) must be a plain lowercase executable name")
            elif exe in BANNED_CLI_EXECUTABLES or any(p.fullmatch(exe) for p in BANNED_INTERPRETER_ALIAS_PATTERNS):
                problems.append(f"allowed_cli_executables[{idx}] ({exe!r}) is banned (shell, interpreter, or exec-wrapper)")

    tag = doc.get("artifact_registry_tag")
    m_tag = IMAGE_TAG_RE.fullmatch(tag) if isinstance(tag, str) else None
    if not m_tag:
        problems.append("artifact_registry_tag must be an immutable <registry>/<repo>:<tag> reference")
    elif m_tag.group(1) in MUTABLE_IMAGE_TAGS:
        problems.append(f"artifact_registry_tag tag {m_tag.group(1)!r} must be immutable (never latest/main/dev/prod)")

    if "description" in doc:
        desc = doc["description"]
        if not isinstance(desc, str) or len(desc) > 512:
            problems.append("description must be a string of at most 512 chars")

    return problems


def _own_suite(rest: list[str]) -> str | None:
    """"suite" or "profile" for envs/<env>/suites/<name>.yaml or <name>.profile.yaml, else None."""
    if len(rest) != 2 or rest[0] != "suites":
        return None
    for kind, suffix in (("profile", ".profile.yaml"), ("suite", ".yaml")):
        if rest[1].endswith(suffix) and SUITE_NAME.fullmatch(rest[1][:-len(suffix)]):
            return kind
    return None


def _proof_receipt(rest: list[str]) -> tuple[str, str] | None:
    """(task_repo, task_slug) for envs/<env>/proofs/<repo>/<slug>.json, else None."""
    if len(rest) != 3 or rest[0] != "proofs" or not rest[2].endswith(".json"):
        return None
    repo, slug = rest[1], rest[2][:-len(".json")]
    if SUITE_NAME.fullmatch(repo) and SUITE_NAME.fullmatch(slug):
        return repo, slug
    return None


def check_proof_receipt(data: bytes, *, expected_repo: str, expected_slug: str) -> list[str]:
    """Validate a metadata-only proof receipt JSON under evals/harbor/envs/<env>/proofs/<repo>/<slug>.json."""
    if len(data) > PROOF_RECEIPT_MAX:
        return [f"proof receipt exceeds {PROOF_RECEIPT_MAX} bytes (must be metadata-only)"]
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return ["proof receipt isn't UTF-8"]
    inv = check_config_invisible_unicode(text)
    if inv:
        return inv

    def _no_dups(pairs: list[tuple[str, object]]) -> dict[str, object]:
        out: dict[str, object] = {}
        for k, v in pairs:
            if k in out:
                raise ValueError(f"duplicate JSON key {k!r}")
            out[k] = v
        return out

    def _no_const(tok: str) -> object:
        raise ValueError(f"non-standard JSON constant {tok!r}")

    try:
        doc = json.loads(text, object_pairs_hook=_no_dups, parse_constant=_no_const)
    except (ValueError, json.JSONDecodeError) as e:
        return [f"invalid proof receipt JSON ({e})"]
    if not isinstance(doc, dict):
        return ["proof receipt must be a JSON object"]
    missing = sorted(PROOF_RECEIPT_KEYS - set(doc))
    extra = sorted(set(doc) - PROOF_RECEIPT_KEYS)
    problems: list[str] = []
    if missing:
        problems.append(f"missing keys: {', '.join(missing)}")
    if extra:
        problems.append(f"unexpected keys (receipt must be metadata-only): {', '.join(extra)}")
    if problems:
        return problems
    sv = doc["schema_version"]
    if type(sv) is not int or sv != 1:
        problems.append(f"schema_version must be integer 1, got {sv!r}")
    if doc["task_repo"] != expected_repo:
        problems.append(f"task_repo {doc['task_repo']!r} doesn't match path repo {expected_repo!r}")
    if doc["task_slug"] != expected_slug:
        problems.append(f"task_slug {doc['task_slug']!r} doesn't match path slug {expected_slug!r}")
    ck = doc["task_checksum"]
    if not isinstance(ck, str) or not SHA256.fullmatch(ck):
        problems.append("task_checksum must be a 64-hex lowercase SHA-256")
    pid = doc["proof_id"]
    if not isinstance(pid, str) or not CHANGE_ID.fullmatch(pid):
        problems.append(f"proof_id {pid!r} isn't a valid identifier")
    if doc["oracle_passed"] is not True:
        problems.append("oracle_passed must be boolean true")
    if doc["nop_failed"] is not True:
        problems.append("nop_failed must be boolean true")
    pat = doc["proven_at"]
    if not isinstance(pat, str) or not ISO_UTC_RE.fullmatch(pat):
        problems.append("proven_at must be an ISO-8601 UTC timestamp (YYYY-MM-DDTHH:MM:SSZ)")
    return problems


def manifest(tree: Tree) -> bytes:
    """build_wheel.py's MANIFEST lines for a tree: `<git mode> <sha256> <path>`, sorted by path."""
    return "".join(f"{mode} {hashlib.sha256(data).hexdigest()} {path}\n" for path, (mode, data) in sorted(tree.items())).encode()


def digest(tree: Tree) -> str:
    return hashlib.sha256(manifest(tree)).hexdigest()


@dataclass(frozen=True)
class FileChange:
    path: str
    op: str
    mode: str | None = None
    data: bytes | None = None


@dataclass(frozen=True)
class Change:
    id: str
    env: str
    base: tuple[str, str]  # (release anchor, inputs digest)
    tree: tuple[str, str]
    files: tuple[FileChange, ...]
    note: str = ""


def _exact(obj, required: set[str], optional: set[str], where: str) -> dict:
    if not isinstance(obj, dict):
        raise ChangeError(f"{where} isn't a mapping")
    if missing := sorted(required - set(obj)):
        raise ChangeError(f"{where} is missing {', '.join(missing)}")
    if extra := sorted(set(obj) - required - optional):
        raise ChangeError(f"{where} has keys it can't have: {', '.join(extra)}")
    return obj


def _pair(obj, where: str) -> tuple[str, str]:
    p = _exact(obj, {"release", "inputs"}, set(), where)
    if not all(isinstance(p[k], str) and SHA256.fullmatch(p[k]) for k in ("release", "inputs")):
        raise ChangeError(f"{where}: release and inputs are each a lowercase hex SHA-256")
    return p["release"], p["inputs"]


def _regular(path: Path, top: Path) -> None:
    """A regular file, with no symlink anywhere from top down to it."""
    for p in [path, *path.parents]:
        if p == top:
            break
        if p.is_symlink():
            raise ChangeError(f"{p.relative_to(top)} is a symlink")
    if not path.is_file():
        raise ChangeError(f"{path.relative_to(top)} isn't a regular file")


def load_change(folder: Path, env: str) -> Change:
    """A change set's change.json and files/, every byte checked. cap-deploy calls this on its own private copy of the folder, never on
    the volume (copy, then verify: the owner's rule), so what's checked is what's applied."""
    def no_duplicates(pairs):
        keys = [k for k, _ in pairs]
        if len(keys) != len(set(keys)):
            raise ChangeError(f"change.json repeats a key: {sorted({k for k in keys if keys.count(k) > 1})}")
        return dict(pairs)

    try:
        _regular(folder / "change.json", folder)
        if (folder / "change.json").stat().st_size > CHANGE_JSON_MAX:
            raise ChangeError(f"change.json is larger than {CHANGE_JSON_MAX} bytes")
        raw = json.loads((folder / "change.json").read_text(encoding="utf-8"), object_pairs_hook=no_duplicates)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ChangeError(f"change.json can't be read ({type(error).__name__})") from None
    top = _exact(raw, {"format", "id", "env", "base", "tree", "files"}, {"note", "author"}, "change.json")
    if type(top["format"]) is not int or top["format"] != FORMAT:
        raise ChangeError(f"change.json is format {top['format']!r}; this cap-deploy reads format {FORMAT}")
    if not isinstance(top["id"], str) or not CHANGE_ID.fullmatch(top["id"]):
        raise ChangeError(f"change.json id {top['id']!r} isn't letters, digits, '.', '_' or '-' (at most 64)")
    if top["env"] != env:
        raise ChangeError(f"change.json is for environment {top['env']!r}, and this run is {env!r}")
    if not isinstance(top["files"], list):
        raise ChangeError("change.json lists no files")
    base, tree = _pair(top["base"], "change.json base"), _pair(top["tree"], "change.json tree")
    if not top["files"] and (base[0] == tree[0] or base[1] != tree[1]):  # an upgrade alone: another release, the same inputs
        raise ChangeError("change.json lists no files" + (" and keeps the release: there's nothing to apply" if base[0] == tree[0]
                                                          else ", so its tree's inputs must be its base's"))
    if not all(isinstance(top.get(k, ""), str) for k in ("note", "author")):
        raise ChangeError("change.json's note and author are text")
    files_dir, seen, total, changes = folder / "files", set(), 0, []
    for i, entry in enumerate(top["files"]):
        where = f"change.json files[{i}]"
        op = entry.get("op") if isinstance(entry, dict) else None
        if not isinstance(op, str) or op not in OPS:
            raise ChangeError(f"{where}: op is add, modify or delete")
        f = _exact(entry, {"path", "op"} | ({"mode", "sha256"} if op != "delete" else set()), set(), where)
        path = f["path"]
        if not isinstance(path, str) or root_of(path, env) is None:
            raise ChangeError(f"{where}: {path!r} isn't a path a change set may touch for {env} (config/{env}/, evals/harbor/envs/{env}/, "
                              "evals/harbor/tasks/<repo>/ or skills/<name>/v<N>/)")
        if path in seen:
            raise ChangeError(f"{where}: {path} is listed twice")
        seen.add(path)
        if op == "delete":
            if path in {f"config/{env}/{r}" for r in REQUIRED}:
                raise ChangeError(f"{where}: {path} is a required input; a change can edit it, not delete it")
            changes.append(FileChange(path, op))
            continue
        if not isinstance(f["mode"], str) or f["mode"] not in MODES or (f["mode"] == "100755" and root_of(path, env) != "tasks"):
            raise ChangeError(f"{where}: mode {f['mode']!r}: 100644, or 100755 for a task's own scripts")
        if not isinstance(f["sha256"], str) or not SHA256.fullmatch(f["sha256"]):
            raise ChangeError(f"{where}: sha256 is a lowercase hex SHA-256")
        source = files_dir / path
        _regular(source, folder)
        size = source.stat().st_size
        if size > FILE_MAX:
            raise ChangeError(f"{path} is {size} bytes; a change set's file is at most {FILE_MAX}")
        total += size
        if total > CHANGE_MAX:
            raise ChangeError(f"the change set's files are more than {CHANGE_MAX} bytes; a change set is at most {CHANGE_MAX}")
        with source.open("rb") as handle:
            data = handle.read(size + 1)
        if len(data) != size:
            raise ChangeError(f"{path} changed while it was read")
        if hashlib.sha256(data).hexdigest() != f["sha256"]:
            raise ChangeError(f"files/{path} isn't the file change.json lists (its SHA-256 differs)")
        if root_of(path, env) in ("config", "envs", "bundles"):
            try:
                data.decode("utf-8")
            except UnicodeDecodeError:
                raise ChangeError(f"{path} isn't UTF-8 text, which every file under config/, envs/ and bundles/ is") from None
        changes.append(FileChange(path, op, f["mode"], data))
    listed = {c.path for c in changes if c.op != "delete"}
    if files_dir.is_symlink():  # rglob would follow the folder it starts from (the verifier, #247)
        raise ChangeError("files is a symlink")
    present = {p.relative_to(files_dir).as_posix() for p in files_dir.rglob("*") if not p.is_dir() or p.is_symlink()} \
        if files_dir.exists() else set()
    if extra := sorted(present - listed):
        raise ChangeError(f"files/ holds what change.json doesn't list for adding or modifying: {', '.join(map(repr, extra[:5]))}")
    return Change(top["id"], env, base, tree, tuple(changes), top.get("note", ""))


def apply_change(applied: Tree, applied_release: str, change: Change, release: str, release_paths: set[str], *, env: str) -> Tree:
    """The inputs tree after the change, refused unless it's for environment `env` and starts from exactly what's applied and ends at
    exactly its `tree`, for `release`, the release being deployed, whose own files are release_paths: an overlay path may never shadow
    one, nor add into a task or skill folder the release already has (the release's own tasks and skills stay the release's). Every
    path, op and mode is checked again here, so a Change built without load_change gets the same rules."""
    if change.env != env:
        raise ChangeError(f"the change is for environment {change.env!r}, and this run is {env!r}")
    if change.tree[0] != release:
        raise ChangeError(f"the change is for release {change.tree[0][:12]}, and this run deploys {release[:12]}")
    if bad := sorted(f.path for f in change.files if root_of(f.path, env) is None):
        raise ChangeError(f"paths a change set may not touch: {', '.join(bad[:5])}")
    for f in change.files:
        if not isinstance(f.op, str) or f.op not in OPS or f.op != "delete" and (f.mode not in MODES or (f.mode == "100755" and root_of(f.path, env) != "tasks")
                                                    or not isinstance(f.data, bytes)):
            raise ChangeError(f"{f.path}: op {f.op!r}, mode {f.mode!r}: add, modify or delete; 100644, or 100755 for a task's scripts")
    if change.base[0] != applied_release:
        raise ChangeError(f"rebase: the change was drafted on release {change.base[0][:12]}, and this environment runs "
                          f"{applied_release[:12]}")
    if change.base[1] != digest(applied):
        raise ChangeError("rebase: this environment's inputs have changed since the change was drafted (another change applied first)")
    new = dict(applied)
    for f in change.files:
        if f.op == "add" and f.path in new:
            raise ChangeError(f"{f.path}: add, but it's already an input (modify it)")
        if f.op in ("modify", "delete") and f.path not in new:
            raise ChangeError(f"{f.path}: {f.op}, but it isn't an input")
        if f.op == "delete":
            del new[f.path]
        else:
            new[f.path] = (f.mode, f.data)
    missing = [r for r in REQUIRED if f"config/{env}/{r}" not in new]
    if missing:
        raise ChangeError(f"the change leaves out required inputs: {', '.join(missing)}")
    folders = {"/".join(p.split("/")[:i]) for p in new for i in range(1, p.count("/") + 1)}
    if both := sorted(set(new) & folders):
        raise ChangeError(f"a file where the inputs need a folder: {', '.join(both[:5])}")
    if clash := overlay_clashes(set(new), release_paths, env):
        raise ChangeError(f"the inputs would shadow the release's own files: {', '.join(clash[:5])}")
    if digest(new) != change.tree[1]:
        raise ChangeError("the change's files don't give its tree digest: change.json and files/ disagree")
    return new


def overlay_clashes(paths: set[str], release_paths: set[str], env: str) -> list[str]:
    """Overlay paths that are release files, or that add into a task or skill folder the release has."""
    folders = set()
    for p in release_paths:
        parts = p.split("/")
        if parts[:3] == ["evals", "harbor", "tasks"] and len(parts) >= 5:
            folders.add("/".join(parts[:4]) + "/")
        if parts[0] == "skills" and len(parts) >= 4:
            folders.add("/".join(parts[:3]) + "/")
    return sorted(p for p in paths if p in release_paths or any(p.startswith(f) for f in folders))


_STUDY_MODEL_GROUP = re.compile(r"(?:groups/)?cap-study-model-[0-9]+-[a-z][a-z0-9-]*-coding_(?:astra|default)", re.I)


def _study_reader_access_problems(doc: dict) -> list[str]:
    """Mirror the workspace grant filters. A killed service may stay configured so the kill itself is never blocked."""
    tf = doc.get("terraform") if isinstance(doc.get("terraform"), dict) else {}
    services = tf.get("study_reader_model_services", [])
    pilots = tf.get("pilot_model_service_users", {})
    extra = tf.get("extra_model_services", [])
    developer = tf.get("developer_owned_model_services", [])
    key = "kit.yaml terraform.study_reader_model_services"
    problems = []
    if not isinstance(services, list) or any(s not in ("coding_astra", "coding_default") for s in services):
        problems.append(f"{key} must be a list containing only coding_astra or coding_default")
    elif len(set(services)) != len(services):
        problems.append(f"{key} cannot contain duplicate services")
    else:
        for svc in services:
            if svc == "coding_astra" and (not isinstance(extra, list) or svc not in extra):
                problems.append(f"{key} requires coding_astra in terraform.extra_model_services")
            if not isinstance(developer, list) or svc in developer or not isinstance(pilots, dict) or svc in pilots:
                problems.append(f"{key} cannot include a developer-owned or piloted service ({svc})")

    # Reserve the groups even when disabled. An eval Job deployer uses the groups/<name> form.
    roles = {f"terraform.{k}": tf.get(k) for k in _EXTERNAL_PRINCIPAL_KEYS}
    if isinstance(pilots, dict):
        roles.update({f"terraform.pilot_model_service_users.{k}": v for k, v in pilots.items()})
    policies = tf.get("grant_policies")
    if isinstance(policies, dict):
        roles.update({f"terraform.grant_policies.{k}.to_principals": v.get("to_principals")
                      for k, v in policies.items() if isinstance(v, dict)})
    for path, value in _flat(doc).items():
        if path in ("command_center_group", "bundles.admin.admin_user", "bundles.evals.session_reviewers",
                    "bundles.evals.integrity_reviewers") and isinstance(value, str):
            roles[path] = value.split(",") if path.endswith("_reviewers") else [value]
    for path, principals in roles.items():
        if isinstance(principals, list) and any(isinstance(p, str) and _STUDY_MODEL_GROUP.fullmatch(p.strip()) for p in principals):
            problems.append(f"kit.yaml {path} cannot include a dedicated cap-study-model group")
    return problems


def check_kit_yaml(old: dict, new: dict) -> list[str]:
    """kit.yaml keys a change can't move or invent (parsed, as Terraform's yamldecode gives them), at the top level, under terraform:,
    and as a bundle's override: each a refusal naming the key before report() runs."""
    problems = [f"kit.yaml {key} can't change after install ({old.get(key)!r} to {new.get(key)!r}): remove the install and reinstall"
                for key in IMMUTABLE if old.get(key) != new.get(key)]
    if isinstance(new, dict):
        problems += _study_reader_access_problems(new)
        for key in sorted(set(new) - KIT_TOP_KEYS, key=repr):
            problems.append(f"kit.yaml key {key!r} isn't a kit.yaml key")
        tf = new.get("terraform")
        if tf is not None and not isinstance(tf, dict):
            problems.append("kit.yaml terraform isn't a mapping")
        elif isinstance(tf, dict):
            for key in sorted(set(tf) - KIT_TF_KEYS, key=repr):
                problems.append(f"kit.yaml terraform.{key} isn't a kit.yaml key")
            gp = tf.get("grant_policies")
            if gp is not None and not isinstance(gp, dict):
                problems.append("kit.yaml terraform.grant_policies isn't a mapping")
            elif isinstance(gp, dict):
                for pname, pbody in sorted(gp.items(), key=lambda kv: str(kv[0])):
                    if not isinstance(pbody, dict):
                        problems.append(f"kit.yaml terraform.grant_policies.{pname} isn't a mapping")
                    else:
                        for attr in sorted(set(pbody) - KIT_POLICY_KEYS, key=repr):
                            problems.append(f"kit.yaml terraform.grant_policies.{pname}.{attr} isn't a kit.yaml key")
        b_top = new.get("bundles")
        if b_top is not None and not isinstance(b_top, dict):
            problems.append("kit.yaml bundles isn't a mapping")
        elif isinstance(b_top, dict):
            for b_name in sorted(set(b_top) - KIT_BUNDLE_NAMES, key=repr):
                problems.append(f"kit.yaml bundles.{b_name}: no such bundle ({', '.join(sorted(KIT_BUNDLE_NAMES))})")

    def bundles(doc):
        b = doc.get("bundles") if isinstance(doc, dict) else None
        return b if isinstance(b, dict) else {}
    ob, nb = bundles(old), bundles(new)
    for b in sorted(set(ob) | set(nb)):
        o, n = ob.get(b) if isinstance(ob.get(b), dict) else {}, nb.get(b) if isinstance(nb.get(b), dict) else {}
        problems += [f"kit.yaml bundles.{b}.{key} can't be set or changed by a change ({o.get(key)!r} to {n.get(key)!r}): it names the "
                     "install or is derived" for key in BUNDLE_IMMUTABLE if o.get(key) != n.get(key)]
        if "command_center_group" in n:  # bundle-vars refuses it too (a per-bundle value would skip the group checks)
            problems.append(f"kit.yaml bundles.{b}.command_center_group: set it once at kit.yaml's top level, where the users and group checks read it")
    group = new.get("command_center_group") if isinstance(new, dict) else None
    if isinstance(group, str) and group.strip().lower() == "account users":
        problems.append("kit.yaml command_center_group: \"account users\" is every user in the account: it would open the command center to "
                        "everyone. Name a group of the people who run the kit")
    if isinstance(group, str) and group.strip().lower() == "users":  # bundle-vars' own refusal, earlier: a draft never gets it
        problems.append("kit.yaml command_center_group: \"users\" is every workspace user: it would give them all CAN_USE on cap-evals and open "
                        "the command center to everyone. Name a group of the people who run the kit")
    return problems


def check_task_toml(data: bytes) -> list[str]:
    """An overlaid task.toml: TOML, and no `${` in any value. Harbor fills ${VAR} in a task's env from the orchestrator's environment,
    which holds cap-trial's secret and, for some agents, cap-eval's token (the verifier, #242), and the provider passes it into the
    Sandbox."""
    try:
        doc = _toml_loads(data)
    except ValueError as error:
        return [f"task.toml isn't TOML ({error})"]
    found = []
    def walk(v, where):
        if isinstance(v, str) and "${" in v:
            found.append(where)
        elif isinstance(v, dict):
            for k, x in v.items():
                walk(x, f"{where}.{k}" if where else k)
        elif isinstance(v, list):
            for i, x in enumerate(v):
                walk(x, f"{where}[{i}]")
    walk(doc, "")
    return [f"task.toml {w} holds '${{': Harbor would fill it from the orchestrator's environment" for w in found]


def _task_path(raw, overlay: set[str], release_paths: set[str]) -> str | None:
    """Why a suite's task path isn't allowed, or None."""
    if not isinstance(raw, str) or not raw or "://" in raw or ":" in raw or raw.startswith("/") or "\\" in raw:
        return f"{raw!r} isn't a relative path"
    resolved = posixpath.normpath(posixpath.join(CODE_DIR, raw))
    if not any(resolved.startswith(r) for r in TASK_ROOTS):
        return f"{raw!r} resolves to {resolved}, outside the task folders"
    prefix = resolved + "/"
    if not any(p.startswith(prefix) for p in overlay | release_paths):
        return f"{raw!r} names no task in the release or the inputs"
    return None


def check_suite(doc, overlay: set[str], release_paths: set[str]) -> list[str]:
    """An overlaid Harbor suite against the allowlist (parsed as data, never given to Harbor here)."""
    if not isinstance(doc, dict):
        return ["a suite is a mapping"]
    problems = [f"key {k!r} isn't allowed in an overlaid suite" + (" (only the release's own suites may have a simulated user)"
                                                                     if k == "user_agent" else "")
                for k in sorted(set(doc) - SUITE_KEYS, key=repr)]
    tasks, datasets = doc.get("tasks") or [], doc.get("datasets") or []
    if not isinstance(tasks, list):
        problems.append("tasks is a list")
        tasks = []
    if not isinstance(datasets, list):
        problems.append("datasets is a list")
        datasets = []
    for i, t in enumerate(tasks):
        if not isinstance(t, dict) or set(t) - TASK_KEYS or len(set(t) & TASK_KEYS) != 1:
            problems.append(f"tasks[{i}] has a path or a name (a Harbor Hub package, <org>/<name>), not both, and nothing else")
            continue
        if "name" in t and not (isinstance(t["name"], str) and HUB_NAME.fullmatch(t["name"])):
            problems.append(f"tasks[{i}].name {t['name']!r} isn't <org>/<name>")
        if "path" in t and (why := _task_path(t["path"], overlay, release_paths)):
            problems.append(f"tasks[{i}].path {why}")
    for i, d in enumerate(datasets):
        if not isinstance(d, dict) or set(d) - DATASET_KEYS or not isinstance(d.get("name"), str) \
                or not isinstance(d.get("version", ""), str) \
                or not (isinstance(d.get("task_names", []), list) and all(isinstance(n, str) for n in d.get("task_names", []))):
            problems.append(f"datasets[{i}] has only a name, a version and a list of task_names, all text")
        elif not (REGISTRY_NAME.fullmatch(d["name"]) or HUB_NAME.fullmatch(d["name"])):
            problems.append(f"datasets[{i}].name {d['name']!r} isn't a registry dataset or <org>/<name>")
    env = doc.get("environment")
    if env is not None and (not isinstance(env, dict) or set(env) - ENVIRONMENT_KEYS
                            or not isinstance(env.get("force_build", False), bool)):
        problems.append("environment has only force_build, true or false")
    return problems


MCP_SERVICE_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
MCP_TOOL_NAME_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_-]*$")


def check_profile(doc) -> list[str]:
    """An overlaid suite profile: only gate.py load_profile's keys, plus draft-time validation of mcp_read_only_tools."""
    if not isinstance(doc, dict):
        return ["a profile is a mapping"]
    problems = [f"key {k!r} isn't a profile key" for k in sorted(set(doc) - PROFILE_KEYS, key=repr)]
    if "mcp_read_only_tools" in doc and doc["mcp_read_only_tools"] is not None:
        raw_tools = doc["mcp_read_only_tools"]
        if not isinstance(raw_tools, list):
            problems.append("mcp_read_only_tools must be a list of '<service-slug>.<tool>' strings")
        else:
            seen: set[tuple[str, str]] = set()
            for idx, entry in enumerate(raw_tools):
                if not isinstance(entry, str) or not entry.strip():
                    problems.append(f"mcp_read_only_tools[{idx}]: must be '<service-slug>.<tool>', got {entry!r}")
                    continue
                if entry != entry.strip() or any(ch.isspace() for ch in entry):
                    problems.append(f"mcp_read_only_tools[{idx}]: must not contain whitespace, got {entry!r}")
                    continue
                if len(entry) > 256:
                    problems.append(f"mcp_read_only_tools[{idx}]: exceeds 256 characters")
                    continue
                if "." not in entry:
                    problems.append(f"mcp_read_only_tools[{idx}]: must be '<service-slug>.<tool>', got {entry!r}")
                    continue
                srv_raw, tool = entry.rsplit(".", 1)
                if (
                    ".." in srv_raw
                    or srv_raw.endswith(".")
                    or not MCP_SERVICE_SLUG_RE.fullmatch(srv_raw)
                    or not MCP_TOOL_NAME_RE.fullmatch(tool)
                ):
                    problems.append(
                        f"mcp_read_only_tools[{idx}]: must be '<service-slug>.<tool>' using plain ASCII identifiers, got {entry!r}"
                    )
                    continue
                srv = srv_raw.replace(".", "-")
                key = (srv, tool)
                if key in seen:
                    problems.append(f"mcp_read_only_tools[{idx}]: duplicate entry '{srv}.{tool}'")
                else:
                    seen.add(key)
    return problems


def check_eval_suite(value, env: str, overlay: set[str], release_paths: set[str]) -> list[str]:
    """bundles.evals.eval_suite: a relative path from evals/harbor, no scheme (Harbor's -c fetches a URL), with no escape, to one of
    two kinds of suite: a release suite, or an own-work suite evals/harbor/envs/<env>/suites/<name>.yaml (the owner's rule: never a
    profile, accepted.yaml or prices.yaml, which Harbor would read as a job config). check_inputs checks an own-work suite itself."""
    if not isinstance(value, str) or not value or ":" in value or value.startswith("/") or "\\" in value:
        return [f"eval_suite {value!r} is a relative path from evals/harbor, with no scheme"]
    resolved = posixpath.normpath(posixpath.join(CODE_DIR, value))
    if value != (plain := posixpath.relpath(resolved, CODE_DIR)):
        # The gate's slot (gate.py) matches the suite string exactly, so `./suites/x.yaml` or `../harbor/suites/x.yaml` would start a
        # slot with no baseline: only the shortest path from evals/harbor names a suite.
        return [f"eval_suite {value!r} isn't written plainly: write {plain!r}, the form the gate's slot matches"]
    parts = resolved.split("/")
    release_suite = any(resolved.startswith(r) for r in SUITE_ROOTS) and resolved.endswith(".yaml") \
        and not resolved.endswith(".profile.yaml")
    own_suite = parts[:4] == ["evals", "harbor", "envs", env] and _own_suite(parts[4:]) == "suite"
    if not (release_suite or own_suite):
        return [f"eval_suite {value!r} resolves to {resolved}, which is neither a release suite ({', '.join(SUITE_ROOTS)}) nor "
                f"evals/harbor/envs/{env}/suites/<name>.yaml"]
    if resolved not in (overlay | release_paths if own_suite else release_paths):
        return [f"eval_suite {value!r} names no suite in the {'release or the inputs' if own_suite else 'release'}"]
    return []


def check_plain_yaml(text: str) -> list[str]:
    """YAML that Terraform's yamldecode (cap-deploy) and PyYAML (Harbor, the gate) read alike, the owner's rule for every overlaid
    YAML file. Refused: a control character, a byte-order mark or a line break other than \\n (YAML_BAD_CHARS); a directive or a
    document marker; an anchor, an alias, a tag, an explicit key (`?`) or a merge key; an unquoted YAML_BOOLISH scalar, or a
    number-like one that isn't a plain decimal; `=` or `<<` as a value; and a plain key PyYAML reads as anything but text.

    A text scan, since cap-deploy has no YAML library, run before Terraform reads the file. It tracks quotes, comments, flow
    collections (where any colon ends a key, stricter than either parser) and block scalars (whose text runs while lines are indented past the key's column), and where it can't tell it
    refuses: `key: a &b`, plain text to both parsers, is refused too. A block scalar's own text isn't scanned, since both read it as
    text. Each problem names its line."""
    bad = YAML_BAD_CHARS.search(text)
    if bad:
        return [f"line {text.count(chr(10), 0, bad.start()) + 1}: character U+{ord(bad.group()):04X} (a control character, a byte-order "
                "mark or a line break other than \\n), which the two parsers split or read differently: leave it out"]
    for pos, ch in enumerate(text):
        if _is_invisible_unicode(ch):
            return [f"line {text.count(chr(10), 0, pos) + 1}: character U+{ord(ch):04X} (an invisible format, tag or private-use "
                    "character), which hides text from approvers: leave it out"]
    problems, quote, block, depth = [], None, None, 0  # an open quoted scalar's quote; a block scalar's key column; flow nesting
    qline, qtext = 1, ""  # starting line and accumulated text of an open quoted scalar
    block_maps: list[tuple[int, set[str]]] = []  # (key_col, seen_keys) for active block mappings
    flow_stack: list[tuple[str, set[str]]] = []  # ('{' or '[', seen_keys) for active flow collections
    for n, line in enumerate(text.split("\n"), 1):
        indent = len(line) - len(line.lstrip(" "))
        if block is not None:
            if not line.strip() or indent > block:
                continue
            block = None
        if quote is None and line.startswith("%"):
            problems.append(f"line {n}: a directive ({line.split()[0]}): leave it out")
            continue
        if quote is None and line[:3] in ("---", "...") and line[3:4] in ("", " ", "\t"):
            problems.append(f"line {n}: a document marker ({line[:3]}): one document a file, with no marker")
            continue
        if quote is None and depth == 0 and line.strip() and not line.lstrip(" ").startswith("#"):
            while block_maps and block_maps[-1][0] > indent:
                block_maps.pop()
            if line.lstrip(" ").startswith("-") and (len(line.lstrip(" ")) == 1 or line.lstrip(" ")[1] in (" ", "\t")):
                # A sequence item starts a fresh inner mapping; pop any mapping at or deeper than the '-' item's content.
                while block_maps and block_maps[-1][0] > indent:
                    block_maps.pop()
        plain, tokens, j = "", [], 0
        if quote is None:
            qtext = ""
        quoted = None  # the last quoted scalar closed, while only blanks follow it
        key_start_col: int | None = None

        def end(key: bool = False):
            if plain.strip():
                tokens.append((plain.strip(), key))
        while j < len(line):
            c = line[j]
            if quote == "'":
                if c == "'" and line[j + 1:j + 2] == "'":
                    qtext += "'"
                    j += 2
                    continue
                if c == "'":
                    quote, quoted = None, qtext
                else:
                    qtext += c
                j += 1
                continue
            if quote == '"':
                if c == '"':
                    for cp in _escaped_invisible_codepoints(qtext):
                        problems.append(f"line {qline}: character U+{cp:04X} (an invisible format, tag or private-use character), "
                                        "which hides text from approvers: leave it out")
                    quote, quoted = None, qtext
                else:
                    qtext += line[j:j + 2] if c == "\\" else c
                j += 2 if c == "\\" else 1
                continue
            was_quoted = quoted
            if c not in " \t":
                quoted = None
            if c == "#" and (j == 0 or line[j - 1] in " \t"):
                break
            at_start = not plain.strip()
            if at_start and c in "'\"":
                if key_start_col is None:
                    key_start_col = j
                quote, qtext, qline = c, "", n
            elif at_start and c in "&*!":
                what = {"&": "an anchor", "*": "an alias", "!": "a tag"}[c]
                problems.append(f"line {n}: {what} ({YAML_PROPERTY.match(line, j).group()}): write the value out, quoted if it's text")
                plain = "x"  # the rest of the token is that construct's
            elif at_start and c == "?" and line[j + 1:j + 2] in ("", " ", "\t"):
                problems.append(f"line {n}: an explicit key (?): write the key plainly")
            elif at_start and c in "|>":
                block = BLOCK_PARENT.match(line).end()  # the key's column, past any sequence entries
                break
            elif c in "[{":
                end()
                plain, depth = "", depth + 1
                key_start_col = None
                flow_stack.append((c, set()))
            elif c in "]}":
                end()
                plain, depth = "", max(depth - 1, 0)
                key_start_col = None
                if flow_stack:
                    flow_stack.pop()
            elif c == ",":
                end()
                plain = ""
                key_start_col = None
            elif c == ":" and (line[j + 1:j + 2] in ("", " ", "\t") or depth):  # in flow, any colon ends a key: stricter than both
                if plain.strip() == "<<":
                    problems.append(f"line {n}: a merge key (<<): write the keys out")
                if not plain.strip() and was_quoted is not None and ("<<" in was_quoted or "\\" in was_quoted):
                    # Terraform merges a quoted or escaped "<<" key (it overrides the keys before it); PyYAML keeps it as text
                    problems.append(f"line {n}: a quoted key holding << or an escape (Terraform merges a quoted <<): write the key "
                                    "plainly")
                k_name = plain.strip() if plain.strip() else (was_quoted if was_quoted is not None else "")
                if k_name:
                    if depth > 0:
                        if flow_stack and flow_stack[-1][0] == "{":
                            if k_name in flow_stack[-1][1]:
                                problems.append(f"line {n}: duplicate key {k_name!r}")
                            else:
                                flow_stack[-1][1].add(k_name)
                    elif key_start_col is not None:
                        while block_maps and block_maps[-1][0] > key_start_col:
                            block_maps.pop()
                        if block_maps and block_maps[-1][0] == key_start_col:
                            if k_name in block_maps[-1][1]:
                                problems.append(f"line {n}: duplicate key {k_name!r}")
                            else:
                                block_maps[-1][1].add(k_name)
                        else:
                            block_maps.append((key_start_col, {k_name}))
                end(key=True)
                plain = ""
                key_start_col = None
            elif c == "-" and at_start and line[j + 1:j + 2] in ("", " ", "\t"):
                if depth == 0:
                    while block_maps and block_maps[-1][0] > j:
                        block_maps.pop()
                key_start_col = None
            else:
                if key_start_col is None and c not in " \t":
                    key_start_col = j
                plain += c
            j += 1
        end()
        for t, key in tokens:
            if YAML_BOOLISH.fullmatch(t):
                problems.append(f"line {n}: {t!r} unquoted, which Terraform and PyYAML read differently: quote it, or write true or false")
            elif NUMBERISH.match(t) and not PLAIN_NUMBER.fullmatch(t):
                problems.append(f"line {n}: {t!r} unquoted, which Terraform and PyYAML read differently: quote it, or write a plain "
                                "number such as 42 or 0.5")
            elif key and t != "<<" and (YAML_NOT_TEXT_KEY.fullmatch(t) or PLAIN_NUMBER.fullmatch(t)):
                problems.append(f"line {n}: the key {t!r} unquoted, which PyYAML reads as a boolean, a number or null and Terraform as "
                                "text: quote it")
            elif not key and t in ("=", "<<"):
                problems.append(f"line {n}: {t!r} unquoted, which PyYAML refuses as a value: quote it")
    if quote is not None:
        problems.append("a quoted scalar isn't closed")
    return problems


def check_inputs(new: Tree, env: str, release_paths: set[str], load_yaml, eval_suite=None) -> list[str]:
    """The data checks on an applied inputs tree, each a refusal: every YAML file under config and envs plain (check_plain_yaml),
    every own-work suite against the Harbor-YAML allowlist and every profile against the gate's keys, every task.toml for `${`, and eval_suite (bundles.evals.eval_suite from the new kit.yaml, parsed
    by the caller; None when it isn't set) by check_eval_suite. load_yaml is the YAML parser (yaml.safe_load), given so this module
    imports no third-party code."""
    problems, overlay = [], set(new)
    for path, (_, data) in sorted(new.items()):
        parts = path.split("/")
        root = root_of(path, env)
        if root in ("config", "envs", "bundles") and (path.endswith(".yaml") or path.endswith(".yml")):
            plain_problems = check_plain_yaml(data.decode("utf-8"))
            if plain_problems:
                problems += [f"{path}: {p}" for p in plain_problems]
                continue
        elif root == "config" and path.endswith(".json"):
            problems += [f"{path}: {p}" for p in check_config_invisible_unicode(data.decode("utf-8"))]
        kind = _own_suite(parts[4:]) if root == "envs" else None
        receipt_target = _proof_receipt(parts[4:]) if root == "envs" else None
        image_slug = _image_pin(parts[4:]) if root == "envs" else None
        if kind:
            try:
                doc = load_yaml(data.decode("utf-8"))
            except Exception as error:  # the parser's own errors, whatever its library
                problems.append(f"{path} isn't YAML ({type(error).__name__})")
                continue
            found = check_suite(doc, overlay, release_paths) if kind == "suite" else check_profile(doc)
            problems += [f"{path}: {p}" for p in found]
        elif image_slug is not None:
            try:
                doc = load_yaml(data.decode("utf-8"))
            except Exception as error:
                problems.append(f"{path} isn't YAML ({type(error).__name__})")
                continue
            problems += [f"{path}: {p}" for p in check_image_pin(doc, expected_slug=image_slug)]
        elif receipt_target is not None:
            problems += [
                f"{path}: {p}"
                for p in check_proof_receipt(data, expected_repo=receipt_target[0], expected_slug=receipt_target[1])
            ]
        elif root == "bundles":
            try:
                doc = load_yaml(data.decode("utf-8"))
            except Exception as error:
                problems.append(f"{path} isn't YAML ({type(error).__name__})")
                continue
            problems += [f"{path}: {p}" for p in _load_overlay_validator().check_overlay(doc, env)]
        elif root == "tasks" and parts[-1] == "task.toml":
            problems += [f"{path}: {p}" for p in check_task_toml(data)]
    if eval_suite is not None:
        problems += check_eval_suite(eval_suite, env, overlay, release_paths)
    return problems


def _toml_loads(data: bytes) -> dict:
    """TOML, parsed with tomllib, imported here so this module stays importable on 3.10 (the notebook's Python)."""
    import tomllib

    try:
        return tomllib.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError) as error:
        raise ValueError(type(error).__name__) from None


def _toml(data: bytes | None) -> dict:
    try:
        return _toml_loads(data) if data is not None else {}
    except ValueError:
        return {}


def _flat(doc, prefix: str = "") -> dict:
    """kit.yaml's keys, two levels deep (top, terraform.<k>, bundles.<b>.<k>), each to its value."""
    out = {}
    for k, v in (doc.items() if isinstance(doc, dict) else []):
        key = f"{prefix}{k}"
        if isinstance(v, dict) and key in ("terraform", "bundles") or (prefix == "bundles." and isinstance(v, dict)):
            out.update(_flat(v, key + "."))
        else:
            out[key] = v
    return out


def _remote(doc) -> list[str]:
    """A suite's tasks and datasets that Harbor downloads, which the change set doesn't hold: `<name> (<version>)`, or `(latest)`."""
    if not isinstance(doc, dict):
        return []
    out = [f"task {t['name']} (latest)" for t in doc.get("tasks") or [] if isinstance(t, dict) and isinstance(t.get("name"), str)]
    out += [f"dataset {d['name']} ({d.get('version') or 'latest'})" for d in doc.get("datasets") or []
            if isinstance(d, dict) and isinstance(d.get("name"), str)]
    return out


UPGRADE_ONLY = "upgrade only: no input changes"
GATE_WEAKENING_PREFIX = "This weakens the gate:"
GATE_WEAKENING_REGRESSION_NOTE = "Safe and Better can't be shown; regression suites only catch Worse and Broken"


def _format_gate_num(val: float) -> str:
    formatted = f"{val:.12f}".rstrip("0").rstrip(".")
    return formatted or "0"


def _unquote_yaml_scalar(token: str) -> str | None:
    """Unquote a YAML scalar token (double-quoted via JSON escapes, single-quoted via '' escapes, or plain with no stray quotes)."""
    s = token.strip()
    if not s:
        return None
    if s[0] == '"':
        if len(s) < 2 or s[-1] != '"':
            return None
        escaped = False
        for idx in range(1, len(s) - 1):
            ch = s[idx]
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                return None
        if escaped:
            return None
        try:
            val = json.loads(s)
            return val if isinstance(val, str) else None
        except ValueError:
            return None
    if s[0] == "'":
        if len(s) < 2 or s[-1] != "'":
            return None
        inner = s[1:-1]
        idx = 0
        while idx < len(inner):
            if inner[idx] == "'":
                if idx + 1 < len(inner) and inner[idx + 1] == "'":
                    idx += 2
                    continue
                return None
            idx += 1
        return inner.replace("''", "'")
    if '"' in s or "'" in s:
        return None
    return s


def _split_yaml_key_value(clean: str) -> tuple[str, str] | None:
    """Split a top-level YAML `key: value` line, supporting unquoted, single-quoted, and double-quoted keys."""
    if clean[0] == '"':
        escaped = False
        end_idx = -1
        for idx in range(1, len(clean)):
            ch = clean[idx]
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                end_idx = idx
                break
        if end_idx < 0:
            return None
        tail = clean[end_idx + 1 :].lstrip(" \t")
        if not tail.startswith(":"):
            return None
        k = _unquote_yaml_scalar(clean[: end_idx + 1])
        return (k, tail[1:].strip()) if k is not None else None
    if clean[0] == "'":
        idx = 1
        end_idx = -1
        while idx < len(clean):
            if clean[idx] == "'":
                if idx + 1 < len(clean) and clean[idx + 1] == "'":
                    idx += 2
                    continue
                end_idx = idx
                break
            idx += 1
        if end_idx < 0:
            return None
        tail = clean[end_idx + 1 :].lstrip(" \t")
        if not tail.startswith(":"):
            return None
        k = _unquote_yaml_scalar(clean[: end_idx + 1])
        return (k, tail[1:].strip()) if k is not None else None
    key, sep, rest = clean.partition(":")
    if not sep:
        return None
    k = _unquote_yaml_scalar(key)
    return (k, rest.strip()) if k is not None else None


def _parse_profile_gate_fields(data: bytes | None, load_yaml=None) -> dict | None:
    """Extract top-level `margin` and `kind` from a plain `.profile.yaml` (stdlib-safe when `load_yaml` is None)."""
    if data is None:
        return None
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return None
    if load_yaml is not None:
        try:
            loaded = load_yaml(text)
            return loaded if isinstance(loaded, dict) else {}
        except Exception:
            return None
    out: dict = {}
    for line in text.splitlines():
        clean = _strip_yaml_comment(line).rstrip()
        if not clean.strip():
            continue
        if clean.strip() == "{}":
            return {}
        if clean[0] in (" ", "\t", "-"):
            continue
        kv = _split_yaml_key_value(clean)
        if kv is None:
            continue
        k, v = kv
        if not v:
            continue
        if k == "margin":
            try:
                num = float(v)
                if num == num and num not in (float("inf"), float("-inf")):
                    out["margin"] = num
            except ValueError:
                pass
        elif k == "kind":
            unquoted_v = _unquote_yaml_scalar(v)
            if unquoted_v is not None:
                out["kind"] = unquoted_v
    return out


def profile_gate_weakening_flags(old_bytes: bytes | None, cur_bytes: bytes | None, load_yaml=None) -> list[str]:
    """Flag profile edits that weaken quality gating (`gate.py:43`): raising/removing `margin` or setting `kind: regression`."""
    old_doc = _parse_profile_gate_fields(old_bytes, load_yaml) or {}
    cur_doc = _parse_profile_gate_fields(cur_bytes, load_yaml)

    raw_old_margin = old_doc.get("margin")
    old_margin = (
        float(raw_old_margin)
        if not isinstance(raw_old_margin, bool)
        and isinstance(raw_old_margin, (int, float))
        and raw_old_margin == raw_old_margin
        and raw_old_margin not in (float("inf"), float("-inf"))
        else None
    )
    raw_new_margin = cur_doc.get("margin") if isinstance(cur_doc, dict) else None
    new_margin = (
        float(raw_new_margin)
        if not isinstance(raw_new_margin, bool)
        and isinstance(raw_new_margin, (int, float))
        and raw_new_margin == raw_new_margin
        and raw_new_margin not in (float("inf"), float("-inf"))
        else None
    )

    raw_old_kind = old_doc.get("kind")
    old_kind = raw_old_kind.strip() if isinstance(raw_old_kind, str) and raw_old_kind.strip() else "capability"
    raw_new_kind = cur_doc.get("kind") if isinstance(cur_doc, dict) else None
    new_kind = raw_new_kind.strip() if isinstance(raw_new_kind, str) and raw_new_kind.strip() else "capability"

    flags: list[str] = []
    if old_margin is not None and new_margin is None:
        flags.append(f"{GATE_WEAKENING_PREFIX} margin {_format_gate_num(old_margin)} → none")
    elif old_margin is not None and new_margin is not None and new_margin > old_margin:
        flags.append(f"{GATE_WEAKENING_PREFIX} margin {_format_gate_num(old_margin)} → {_format_gate_num(new_margin)}")
    if new_kind == "regression" and old_kind != "regression":
        flags.append(f"{GATE_WEAKENING_PREFIX} kind {old_kind} → regression — {GATE_WEAKENING_REGRESSION_NOTE}")
    return flags


SKILL_FULL_TEXT_NOTE = "full verbatim text is shown in 'Files in this change set' on the approval page"
MODEL_SERVICES_FILE = re.compile(r"bundles/core/resources/model_services[^/]*\.yml")
INLINE_WHITESPACE = re.compile(r"[\t\n\r\u2028\u2029]+")
_ESCAPE_TOKEN_RE = re.compile(r"<U\+[0-9A-F]{4,6}>")
SECRET_KEY_HINT = re.compile(
    r"(?:secret|token|password|passwd|passphrase|api_key|apikey|access_key|private_key|signing_key|session_token|auth_key|"
    r"authorization|authentication|cookie|credential|bearer|header|"
    r"(?:^|_)(?:auth|pw|pwd|jwt)(?:$|_))"
)
FREEFORM_SECRET_MAP_KEYS = frozenset({"http_headers", "agent_native_config", "agent_native_settings", "env", "headers"})
SECRET_VALUE_RE = re.compile(
    r"\bdapi[A-Za-z0-9_-]{6,}"
    r"|\bsk-[A-Za-z0-9_-]{4,}"
    r"|\bAKIA[0-9A-Z]{6,}"
    r"|\bgh[pousr]_[A-Za-z0-9_]{6,}"
    r"|\bxox[a-z]-[A-Za-z0-9-]{6,}"
    r"|\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)*"
    r"|(?i:\bBearer\s+[A-Za-z0-9._~+/-]+=*)"
)
EXEMPT_ACCESS_LIST_KEYS = frozenset({
    "secret_recorders", "obs_readers", "eval_readers", "transcript_readers",
    "trace_readers", "trace_writers", "model_service_users", "eval_job_deployers",
    "approvers", "beta_skill_users", "pilot_model_service_users",
    "session_reviewers", "integrity_reviewers",
})
NUMERIC_TOKEN_KEYS = frozenset({"tokens", "max_tokens", "max_output_tokens", "max_input_tokens"})
_COMMENT_KV_RE = re.compile(r"^(\s*#+\s*(?:-\s+)?[\"']?([A-Za-z0-9_.-]+)[\"']?\s*[:=]\s*)(.+)$")
_PLAIN_KV_RE = re.compile(r"^(\s*(?:-\s+|export\s+)?[\"']?([A-Za-z0-9_.-]+)[\"']?\s*[:=]\s*)(.*)$")


def _normalize_secret_key(key: str) -> str:
    leaf = key.rsplit(".", 1)[-1].strip()
    snake = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", leaf)
    snake = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1_\2", snake)
    return re.sub(r"[-\s]+", "_", snake).lower()


def _is_freeform_secret_map_key(key: str) -> bool:
    return _normalize_secret_key(key) in FREEFORM_SECRET_MAP_KEYS


def _is_access_list_key(key: str) -> bool:
    return _normalize_secret_key(key) in EXEMPT_ACCESS_LIST_KEYS


def _is_numeric_scalar(value: object) -> bool:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return True
    if isinstance(value, str):
        return bool(PLAIN_NUMBER.fullmatch(value.strip()))
    return False


def _is_secret_key(key: str, value: object = None) -> bool:
    norm = _normalize_secret_key(key)
    if norm in EXEMPT_ACCESS_LIST_KEYS or norm == "pay_per_token_config":
        return False
    if norm in NUMERIC_TOKEN_KEYS and _is_numeric_scalar(value):
        return False
    return bool(SECRET_KEY_HINT.search(norm))


def _mask_pem_blocks(text: str) -> str:
    """Linear O(N) redaction of PEM blocks (`-----BEGIN ...-----` through `-----END ...-----`, or to EOL if unclosed)."""
    if "-----BEGIN" not in text:
        return text
    out: list[str] = []
    pos = 0
    n = len(text)
    while pos < n:
        idx = text.find("-----BEGIN", pos)
        if idx == -1:
            out.append(text[pos:])
            break
        out.append(text[pos:idx])
        out.append("<redacted>")
        end_idx = text.find("-----END", idx + 10)
        if end_idx != -1:
            nl = text.find("\n", end_idx)
            close_dashes = text.find("-----", end_idx + 8)
            if close_dashes != -1 and (nl == -1 or close_dashes < nl):
                pos = close_dashes + 5
                continue
        nl = text.find("\n", idx)
        pos = n if nl == -1 else nl
    return "".join(out)


def _has_secret_value_pattern(text: str) -> bool:
    return "-----BEGIN" in text or bool(SECRET_VALUE_RE.search(text))


def _mask_secret_values(text: str) -> str:
    return SECRET_VALUE_RE.sub("<redacted>", _mask_pem_blocks(text))


def _unquote_simple_scalar(raw: str) -> str:
    s = raw.strip()
    if len(s) >= 2 and ((s[0] == '"' and s[-1] == '"') or (s[0] == "'" and s[-1] == "'")):
        return s[1:-1]
    return s


def _redact_inline_flow_map(raw: str) -> str:
    s = raw.strip()
    if not (s.startswith("{") and s.endswith("}")):
        return "<redacted>"
    inner = s[1:-1].strip()
    if not inner:
        return "{}"
    parts: list[str] = []
    for item in _split_flow_items(inner):
        sep = ":" if ":" in item else ("=" if "=" in item else None)
        if sep is None:
            parts.append("<redacted>")
            continue
        k_raw, v_raw = item.split(sep, 1)
        k_clean = k_raw.strip()
        v_trim = v_raw.strip()
        joiner = ": " if sep == ":" else " = "
        if v_trim.startswith("{") and v_trim.endswith("}"):
            parts.append(f"{k_clean}{joiner}{_redact_inline_flow_map(v_trim)}")
        else:
            parts.append(f"{k_clean}{joiner}<redacted>")
    return "{" + ", ".join(parts) + "}"


def _redact_comment_key_only(line: str) -> str:
    m = _COMMENT_KV_RE.match(line)
    if m:
        prefix, key, val_raw = m.group(1), m.group(2), m.group(3)
        val_trim = val_raw.strip()
        if _is_freeform_secret_map_key(key) or _is_secret_key(key, _unquote_simple_scalar(val_trim)):
            if val_trim.startswith("{") and val_trim.endswith("}"):
                return f"{prefix}{_redact_inline_flow_map(val_trim)}"
            return f"{prefix}<redacted>"
    return line


def redact_yaml_comment_line(line: str) -> str:
    """Mask `# key: value` YAML/skill comment lines when key matches (d) or free-form map keys, plus value patterns (c)."""
    return _mask_secret_values(_redact_comment_key_only(line))


def _redact_skill_or_comment_line(line: str) -> str:
    stripped = line.lstrip()
    if stripped.startswith("#"):
        return _redact_comment_key_only(line)
    m = _PLAIN_KV_RE.match(line)
    if m:
        prefix, key, rest = m.group(1), m.group(2), m.group(3)
        rest_trim = rest.strip()
        if rest_trim:
            uncommented = _strip_yaml_comment(rest).strip()
            comment_suffix = rest[len(_strip_yaml_comment(rest)):]
            if _is_freeform_secret_map_key(key):
                if uncommented.startswith("{") and uncommented.endswith("}"):
                    body = _redact_inline_flow_map(uncommented)
                elif uncommented in ("", "{", "["):
                    body = uncommented
                else:
                    body = "<redacted>"
                tail = _redact_comment_key_only(comment_suffix) if comment_suffix.strip() else comment_suffix
                return f"{prefix}{body}{tail}"
            if uncommented and uncommented not in ("{", "[") and _is_secret_key(key, _unquote_simple_scalar(uncommented)):
                tail = _redact_comment_key_only(comment_suffix) if comment_suffix.strip() else ""
                return f"{prefix}<redacted>{tail}"
            if comment_suffix.strip():
                return f"{prefix}{_strip_yaml_comment(rest)}{_redact_comment_key_only(comment_suffix)}"
    return line


def _truncate_without_splitting_escape(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    cut = limit
    for m in _ESCAPE_TOKEN_RE.finditer(text):
        if m.start() < limit < m.end():
            cut = m.start()
            break
    return text[:cut]


def escape_invisible_unicode(text: str, *, multiline: bool = True) -> str:
    """Render every Default_Ignorable, Cf, Co, Tag, and Cc (except \\t/\\n/\\r in multiline) character visibly as <U+XXXX>."""
    if not any(_is_display_escaped(ch, multiline=multiline) for ch in text):
        return text
    return "".join(f"<U+{ord(ch):04X}>" if _is_display_escaped(ch, multiline=multiline) else ch for ch in text)


_escape_invisible = escape_invisible_unicode


def _invisible_summary(data: bytes) -> tuple[list[str], list[int]]:
    """Unique U+XXXX codes and 1-based line numbers for any Default_Ignorable/Cf/Co/Tag/Cc (excluding \\t/\\n/\\r) in a UTF-8 file."""
    if b"\x00" in data:
        return [], []
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return [], []
    codes: list[str] = []
    seen_codes: set[str] = set()
    line_nums: list[int] = []
    for line_no, raw_line in enumerate(text.split("\n"), 1):
        line_hit = False
        for ch in raw_line:
            if _is_display_escaped(ch, multiline=True):
                code = f"U+{ord(ch):04X}"
                if code not in seen_codes:
                    seen_codes.add(code)
                    codes.append(code)
                line_hit = True
        if line_hit:
            line_nums.append(line_no)
    return codes, line_nums


def _clean_inline(value: object, limit: int = 160) -> str:
    """Plain one-line text for report() flags: Default_Ignorable/Cf/Co/Tag/Cc escaped as <U+XXXX>, newlines/tabs collapsed, brackets softened, secrets masked."""
    if value is None:
        raw = "none"
    elif isinstance(value, bool):
        raw = "true" if value else "false"
    else:
        raw = str(value)
    collapsed = INLINE_WHITESPACE.sub(" ", raw)
    cleaned = _mask_secret_values(_escape_invisible(collapsed, multiline=False)).replace("[", "(").replace("]", ")").strip()
    if not cleaned:
        return "empty" if isinstance(value, str) else "none"
    if len(cleaned) <= limit:
        return cleaned
    return _truncate_without_splitting_escape(cleaned, limit) + "... (full value in Files)"


def _strip_yaml_comment(line: str) -> str:
    quote: str | None = None
    i = 0
    while i < len(line):
        c = line[i]
        if quote == "'":
            if c == "'" and line[i + 1:i + 2] == "'":
                i += 2
                continue
            if c == "'":
                quote = None
        elif quote == '"':
            if c == "\\":
                i += 2
                continue
            if c == '"':
                quote = None
        else:
            if c in "'\"":
                quote = c
            elif c == "#" and (i == 0 or line[i - 1] in " \t"):
                return line[:i].rstrip(" \t")
        i += 1
    return line.rstrip(" \t")


def _split_yaml_kv(stripped: str) -> tuple[str, str] | None:
    if not stripped or stripped == "-" or stripped.startswith(("- ", "-\t")):
        return None
    quote: str | None = None
    depth = 0
    i = 0
    while i < len(stripped):
        c = stripped[i]
        if quote == "'":
            if c == "'" and stripped[i + 1:i + 2] == "'":
                i += 2
                continue
            if c == "'":
                quote = None
        elif quote == '"':
            if c == "\\":
                i += 2
                continue
            if c == '"':
                quote = None
        else:
            if c in "'\"":
                quote = c
            elif c in "[{":
                depth += 1
            elif c in "]}":
                depth = max(depth - 1, 0)
            elif depth == 0 and c == ":" and stripped[i + 1:i + 2] in ("", " ", "\t"):
                key_raw = stripped[:i].strip()
                if not key_raw:
                    return None
                key_val = _parse_yaml_scalar(key_raw)
                return str(key_val if key_val is not None else key_raw), stripped[i + 1:].strip()
        i += 1
    return None


def _split_flow_items(inner: str) -> list[str]:
    if not inner.strip():
        return []
    items, cur, quote, depth, i = [], [], None, 0, 0
    while i < len(inner):
        c = inner[i]
        if quote == "'":
            if c == "'" and inner[i + 1:i + 2] == "'":
                cur.append("''")
                i += 2
                continue
            if c == "'":
                quote = None
            cur.append(c)
        elif quote == '"':
            if c == "\\":
                cur.append(inner[i:i + 2])
                i += 2
                continue
            if c == '"':
                quote = None
            cur.append(c)
        else:
            if c in "'\"":
                quote = c
                cur.append(c)
            elif c in "[{":
                depth += 1
                cur.append(c)
            elif c in "]}":
                depth = max(depth - 1, 0)
                cur.append(c)
            elif depth == 0 and c == ",":
                part = "".join(cur).strip()
                if part:
                    items.append(part)
                cur = []
            else:
                cur.append(c)
        i += 1
    tail = "".join(cur).strip()
    if tail:
        items.append(tail)
    return items


def _parse_yaml_scalar(raw: str) -> object:
    s = raw.strip()
    if not s or s.lower() in ("null", "~"):
        return None
    if s.lower() == "true":
        return True
    if s.lower() == "false":
        return False
    if len(s) >= 2 and s[0] == "'" and s[-1] == "'":
        return s[1:-1].replace("''", "'")
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            return json.loads(s)
        except json.JSONDecodeError:
            return s[1:-1]
    if s.startswith("[") and s.endswith("]"):
        return [_parse_yaml_scalar(item) for item in _split_flow_items(s[1:-1])]
    if s.startswith("{") and s.endswith("}"):
        out = {}
        for item in _split_flow_items(s[1:-1]):
            kv = _split_yaml_kv(item)
            if kv is None and ":" in item:
                k, v = item.split(":", 1)
                kv = (str(_parse_yaml_scalar(k.strip())), v.strip())
            if kv is None:
                raise ValueError("malformed flow mapping")
            out[kv[0]] = _parse_yaml_scalar(kv[1])
        return out
    if PLAIN_NUMBER.fullmatch(s):
        return float(s) if "." in s else int(s)
    return s


def _fold_block_scalar(header: str, block_lines: list[str], parent_indent: int) -> str:
    style = header[0]
    chomp = "-" if "-" in header else "+" if "+" in header else "clip"
    non_empty = [len(ln) - len(ln.lstrip(" ")) for ln in block_lines if ln.strip(" ")]
    if not non_empty:
        return ""
    content_indent = max(min(non_empty), parent_indent + 1)
    trimmed = [ln[content_indent:] if len(ln) >= content_indent else "" for ln in block_lines]
    if style == "|":
        body = "\n".join(trimmed)
    else:
        chunks: list[str] = []
        para: list[str] = []
        for ln in trimmed:
            if not ln.strip(" "):
                if para:
                    chunks.append(" ".join(para))
                    para = []
                chunks.append("")
            elif ln.startswith(" "):
                if para:
                    chunks.append(" ".join(para))
                    para = []
                chunks.append(ln)
            else:
                para.append(ln)
        if para:
            chunks.append(" ".join(para))
        body = "\n".join(chunks)
    stripped = body.rstrip("\n")
    if chomp == "-":
        return stripped
    if chomp == "+":
        return body + "\n"
    return (stripped + "\n") if stripped else ""


def _parse_plain_yaml(text: str) -> object:
    """Safe stdlib reader for plain YAML (checked first with check_plain_yaml so anchors, aliases, tags and control chars are refused)."""
    if len(text) > FILE_MAX or check_plain_yaml(text):
        raise ValueError("non-plain YAML")
    raw_lines = list(text.split("\n"))
    n = len(raw_lines)

    def next_significant(idx: int) -> int:
        while idx < n:
            if _strip_yaml_comment(raw_lines[idx]).strip(" "):
                return idx
            idx += 1
        return n

    def collect_block_scalar(start_idx: int, parent_indent: int, header: str) -> tuple[str, int]:
        collected: list[str] = []
        cur = start_idx
        while cur < n:
            ln = raw_lines[cur]
            if not ln.strip(" "):
                collected.append("")
                cur += 1
                continue
            ind = len(ln) - len(ln.lstrip(" "))
            if ind <= parent_indent:
                break
            collected.append(ln)
            cur += 1
        return _fold_block_scalar(header, collected, parent_indent), cur

    def parse_sequence(idx: int, seq_indent: int) -> tuple[list[object], int]:
        items: list[object] = []
        cur = idx
        while True:
            cur = next_significant(cur)
            if cur >= n:
                break
            ln = raw_lines[cur]
            ind = len(ln) - len(ln.lstrip(" "))
            if ind != seq_indent:
                break
            stripped = _strip_yaml_comment(ln[ind:])
            if not (stripped == "-" or stripped.startswith(("- ", "-\t"))):
                break
            after_raw = ln[ind + 1:]
            after_clean = _strip_yaml_comment(after_raw).strip()
            if not after_clean:
                item, cur = parse_node(cur + 1, seq_indent + 1)
                items.append(item)
            elif after_clean in ("|", "|-", "|+", ">", ">-", ">+"):
                val, cur = collect_block_scalar(cur + 1, seq_indent, after_clean)
                items.append(val)
            elif after_clean == "-" or after_clean.startswith(("- ", "-\t")) or _split_yaml_kv(after_clean) is not None:
                lead = len(after_raw) - len(after_raw.lstrip(" \t"))
                item_col = seq_indent + 1 + max(lead, 1)
                orig_cur = cur
                saved = raw_lines[orig_cur]
                raw_lines[orig_cur] = (" " * item_col) + after_raw.lstrip(" \t")
                try:
                    item, cur = parse_node(orig_cur, seq_indent + 1)
                finally:
                    raw_lines[orig_cur] = saved
                items.append(item)
            else:
                items.append(_parse_yaml_scalar(after_clean))
                cur += 1
        return items, cur

    def parse_node(idx: int, min_indent: int) -> tuple[object, int]:
        cur = next_significant(idx)
        if cur >= n:
            return None, cur
        ln = raw_lines[cur]
        base = len(ln) - len(ln.lstrip(" "))
        if base < min_indent:
            return None, cur
        stripped = _strip_yaml_comment(ln[base:])
        if stripped == "-" or stripped.startswith(("- ", "-\t")):
            return parse_sequence(cur, base)
        kv = _split_yaml_kv(stripped)
        if kv is None:
            return _parse_yaml_scalar(stripped), cur + 1
        mapping: dict[str, object] = {}
        while True:
            cur = next_significant(cur)
            if cur >= n:
                break
            ln = raw_lines[cur]
            ind = len(ln) - len(ln.lstrip(" "))
            if ind < base:
                break
            if ind > base:
                raise ValueError(f"unexpected indent at line {cur + 1}")
            st = _strip_yaml_comment(ln[ind:])
            if st == "-" or st.startswith(("- ", "-\t")):
                break
            entry = _split_yaml_kv(st)
            if entry is None:
                raise ValueError(f"expected mapping entry at line {cur + 1}")
            key, val_str = entry
            if not val_str:
                peek = next_significant(cur + 1)
                if peek < n:
                    p_ln = raw_lines[peek]
                    p_ind = len(p_ln) - len(p_ln.lstrip(" "))
                    p_st = _strip_yaml_comment(p_ln[p_ind:])
                    if p_ind > base:
                        val, cur = parse_node(peek, base + 1)
                    elif p_ind == base and (p_st == "-" or p_st.startswith(("- ", "-\t"))):
                        val, cur = parse_sequence(peek, base)
                    else:
                        val, cur = None, peek
                else:
                    val, cur = None, n
                mapping[key] = val
            elif val_str in ("|", "|-", "|+", ">", ">-", ">+"):
                val, cur = collect_block_scalar(cur + 1, base, val_str)
                mapping[key] = val
            else:
                mapping[key] = _parse_yaml_scalar(val_str)
                cur += 1
        return mapping, cur

    doc, end_idx = parse_node(0, 0)
    if next_significant(end_idx) < n:
        raise ValueError("trailing YAML content")
    return doc


def _load_plain_yaml_doc(data: bytes | None, load_yaml=None) -> tuple[bool, dict]:
    if data is None:
        return True, {}
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return False, {}
    if check_plain_yaml(text):
        return False, {}
    doc = None
    if load_yaml is not None:
        try:
            doc = load_yaml(text)
        except Exception:
            doc = None
    if doc is None:
        try:
            doc = _parse_plain_yaml(text)
        except ValueError:
            return False, {}
    if doc is None:
        return True, {}
    return (True, doc) if isinstance(doc, dict) else (False, {})


def _extract_provider_host(cfg: dict) -> str:
    for key in ("base_url", "endpoint", "host", "azure_endpoint", "aws_region", "region", "project_id"):
        if cfg.get(key):
            return _clean_inline(cfg[key], 100)
    for sub in cfg.values():
        if isinstance(sub, dict):
            for key in ("base_url", "endpoint", "host", "azure_endpoint", "aws_region", "region", "project_id"):
                if sub.get(key):
                    return _clean_inline(sub[key], 100)
    return "provider-default"


def _collect_model_services(doc: dict) -> tuple[dict[tuple[str, str], dict], dict[str, tuple[str, dict]]]:
    services: dict[tuple[str, str], dict] = {}
    providers: dict[str, tuple[str, dict]] = {}

    def scan_resources(scope: str, res: object) -> None:
        if not isinstance(res, dict):
            return
        ms = res.get("model_services")
        if isinstance(ms, dict):
            for name, body in sorted(ms.items(), key=lambda kv: str(kv[0])):
                if isinstance(body, dict):
                    services[(scope, str(name))] = body
        mp = res.get("model_provider_services")
        if isinstance(mp, dict):
            for name, body in sorted(mp.items(), key=lambda kv: str(kv[0])):
                if isinstance(body, dict):
                    providers[str(name)] = (scope, body)

    scan_resources("resources", doc.get("resources"))
    targets = doc.get("targets")
    if isinstance(targets, dict):
        for t_name, t_body in sorted(targets.items(), key=lambda kv: str(kv[0])):
            if isinstance(t_body, dict):
                scan_resources(f"targets.{t_name}", t_body.get("resources"))
    return services, providers


def _describe_destination(dest: object, providers: dict[str, tuple[str, dict]]) -> tuple[str, bool]:
    if not isinstance(dest, dict):
        return "invalid_destination", False
    dtype = _clean_inline(dest.get("destination_type") or "unspecified_type", 80)
    ppt = dest.get("pay_per_token_config")
    if isinstance(ppt, dict) and ppt.get("model"):
        raw_model = str(ppt["model"])
        bare = raw_model.removeprefix("models/")
        is_sys = dest.get("destination_type") == "DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL" and bare.startswith("system.ai.")
        return f"{dtype}:{_clean_inline(raw_model, 100)}", is_sys
    ext = dest.get("external_model_config")
    if isinstance(ext, dict):
        prov_ref = str(ext.get("model_provider_service") or "")
        prov_short = prov_ref.split(".")[-1].removeprefix("model-provider-services/") if prov_ref else ""
        target = ext.get("target") or ext.get("model") or "unspecified"
        ptype = ext.get("provider_type") or dest.get("provider_type")
        host = ext.get("base_url") or ext.get("host") or dest.get("base_url") or dest.get("host")
        if prov_short in providers:
            _, pbody = providers[prov_short]
            pcfg = pbody.get("config") if isinstance(pbody.get("config"), dict) else pbody
            ptype = ptype or (pcfg.get("provider_type") if isinstance(pcfg, dict) else None)
            host = host or (_extract_provider_host(pcfg) if isinstance(pcfg, dict) else None)
        extra = f",provider_type={_clean_inline(ptype, 60)},host={_clean_inline(host or 'provider-default', 100)}" if (ptype or host) else ""
        return f"{dtype}:provider={_clean_inline(prov_ref or 'unspecified', 100)},target={_clean_inline(target, 80)}{extra}", False
    pt = dest.get("provisioned_throughput_config")
    if isinstance(pt, dict):
        ep = pt.get("endpoint_name") or pt.get("model") or pt.get("serving_endpoint") or "unspecified"
        return f"{dtype}:{_clean_inline(ep, 100)}", False
    model = dest.get("model") or dest.get("endpoint") or dest.get("name")
    ptype = dest.get("provider_type")
    host = dest.get("base_url") or dest.get("host")
    if ptype or host:
        return f"{dtype}:provider_type={_clean_inline(ptype or 'unspecified', 60)},host={_clean_inline(host or 'unspecified', 100)}", False
    if model is not None:
        raw_model = str(model)
        bare = raw_model.removeprefix("models/")
        is_sys = dest.get("destination_type") == "DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL" and bare.startswith("system.ai.")
        return f"{dtype}:{_clean_inline(raw_model, 100)}", is_sys
    return f"{dtype}:unspecified", False


def _describe_rate_limits(rate_limits: object) -> str:
    if rate_limits is None or rate_limits == []:
        return "default"
    if not isinstance(rate_limits, list):
        return _clean_inline(rate_limits, 80)
    parts: list[str] = []
    for entry in rate_limits:
        if not isinstance(entry, dict):
            parts.append(_clean_inline(entry, 60))
            continue
        key = _clean_inline(str(entry.get("key") or "unspecified").removeprefix("RATE_LIMIT_KEY_"), 60)
        principal = entry.get("principal")
        who = f"{key}({_clean_inline(principal, 60)})" if principal else key
        period = _clean_inline(str(entry.get("renewal_period") or "unspecified").removeprefix("RATE_LIMIT_RENEWAL_PERIOD_"), 40)
        amounts: list[str] = []
        if entry.get("requests") is not None:
            amounts.append(f"{_clean_inline(entry['requests'], 40)} req")
        if entry.get("tokens") is not None:
            amounts.append(f"{_clean_inline(entry['tokens'], 40)} tok")
        amt = "+".join(amounts) or "unspecified"
        parts.append(f"{who}={amt}/{period}")
    return ", ".join(parts) if parts else "default"


def _report_model_services_flags(old: tuple[str, bytes] | None, cur: tuple[str, bytes] | None, load_yaml=None) -> list[str]:
    flags = ["model services changed: the gateway model services and routing developers' agents call"]
    ok_old, old_doc = _load_plain_yaml_doc(old[1] if old else None, load_yaml)
    ok_cur, cur_doc = _load_plain_yaml_doc(cur[1] if cur else None, load_yaml)
    if not ok_cur or not ok_old:
        flags.append("model services YAML isn't plain or parseable here: inspect verbatim file on the approval page")
        return flags
    old_svcs, old_provs = _collect_model_services(old_doc)
    cur_svcs, cur_provs = _collect_model_services(cur_doc)
    for prov_name, (scope, pbody) in sorted(cur_provs.items()):
        pcfg = pbody.get("config") if isinstance(pbody.get("config"), dict) else pbody
        ptype = pcfg.get("provider_type") if isinstance(pcfg, dict) else None
        host = _extract_provider_host(pcfg) if isinstance(pcfg, dict) else "provider-default"
        flags.append(
            f"model_provider_service {_clean_inline(prov_name, 60)} ({scope}): "
            f"provider_type={_clean_inline(ptype or 'unspecified', 60)}, host={host}"
        )
        flags.append(f"non-system.ai provider {_clean_inline(prov_name, 60)}: external provider ({_clean_inline(ptype or 'unspecified', 60)}, host={host})")
    for prov_name in sorted(set(old_provs) - set(cur_provs)):
        scope, _ = old_provs[prov_name]
        flags.append(f"model_provider_service removed: {_clean_inline(prov_name, 60)} ({scope})")
    for (scope, svc_name), sbody in sorted(cur_svcs.items()):
        cfg = sbody.get("config") if isinstance(sbody.get("config"), dict) else {}
        routing = cfg.get("routing") if isinstance(cfg.get("routing"), dict) else {}
        raw_dests = routing.get("destinations") if isinstance(routing.get("destinations"), list) else []
        fb_obj = routing.get("fallback") if isinstance(routing.get("fallback"), dict) else {}
        raw_fb = fb_obj.get("destinations") if isinstance(fb_obj.get("destinations"), list) else []
        prim = [_describe_destination(d, cur_provs) for d in raw_dests]
        fall = [_describe_destination(d, cur_provs) for d in raw_fb]
        prim_str = ", ".join(desc for desc, _ in prim) if prim else "none"
        fall_str = ", ".join(desc for desc, _ in fall) if fall else "none"
        rl_str = _describe_rate_limits(cfg.get("rate_limits"))
        flags.append(
            f"model_service {_clean_inline(svc_name, 60)} ({scope}): "
            f"destinations=({prim_str}); fallback=({fall_str}); rate_limits=({rl_str})"
        )
        non_sys = [desc for desc, is_sys in (*prim, *fall) if not is_sys]
        if not prim:
            flags.append(f"non-system.ai destination in {_clean_inline(svc_name, 60)}: no primary destination configured")
        elif non_sys:
            flags.append(f"non-system.ai destination in {_clean_inline(svc_name, 60)}: {', '.join(non_sys)}")
    for scope, svc_name in sorted(set(old_svcs) - set(cur_svcs)):
        flags.append(f"model_service removed: {_clean_inline(svc_name, 60)} ({scope})")
    return flags


def _skill_excerpt(data: bytes) -> str:
    if b"\x00" in data:
        return "<binary file (contains NUL byte)>"
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return "<binary file (invalid UTF-8)>"
    raw_lines = _mask_pem_blocks(text).splitlines()
    fm_end: int | None = None
    if len(raw_lines) >= 2 and raw_lines[0].strip() == "---":
        fm_end = next((idx for idx in range(1, len(raw_lines)) if raw_lines[idx].strip() in ("---", "...")), None)
    fm_scalar_indent: int | None = None
    excerpt_lines: list[str] = []
    for idx, orig_line in enumerate(raw_lines):
        if fm_end is not None and 0 < idx < fm_end:
            stripped = orig_line.strip()
            if not stripped:
                continue
            indent = len(orig_line) - len(orig_line.lstrip(" \t"))
            if stripped.startswith("#"):
                raw_line = redact_yaml_comment_line(orig_line)
            elif fm_scalar_indent is not None and indent > fm_scalar_indent:
                continue
            else:
                fm_scalar_indent = None
                m = _PLAIN_KV_RE.match(orig_line)
                if m and ":" in m.group(1):
                    prefix, rest = m.group(1), m.group(3)
                    uncommented = _strip_yaml_comment(rest).strip()
                    if not uncommented:
                        raw_line = prefix.rstrip()
                    elif uncommented.startswith("{") and uncommented.endswith("}"):
                        raw_line = f"{prefix}{_redact_inline_flow_map(uncommented)}"
                    else:
                        fm_scalar_indent = indent
                        raw_line = f"{prefix}<redacted>"
                elif stripped.startswith("-"):
                    raw_line = "- <redacted>"
                else:
                    raw_line = "<redacted>"
        else:
            raw_line = _redact_skill_or_comment_line(orig_line)
        cleaned = _mask_secret_values(_escape_invisible(INLINE_WHITESPACE.sub(" ", raw_line), multiline=False)).replace("[", "(").replace("]", ")").strip()
        if cleaned:
            line_trunc = _truncate_without_splitting_escape(cleaned, 120) + ("..." if len(cleaned) > 120 else "")
            excerpt_lines.append(line_trunc)
            if len(excerpt_lines) == 3:
                break
    if not excerpt_lines:
        return "<empty>"
    joined = " | ".join(excerpt_lines)
    return _truncate_without_splitting_escape(joined, 220) + ("..." if len(joined) > 220 else "")


def _report_skill_flags(path: str, old: tuple[str, bytes] | None, cur: tuple[str, bytes] | None) -> list[str]:
    flags = ["skill changed: developers' agents run it once it's published"]
    if cur is not None:
        data = cur[1]
        sha = hashlib.sha256(data).hexdigest()
        flags.append(f"file {path}: {len(data)} bytes, sha256={sha}")
        flags.append(f"excerpt: {_skill_excerpt(data)}")
        flags.append(SKILL_FULL_TEXT_NOTE)
    elif old is not None:
        data = old[1]
        sha = hashlib.sha256(data).hexdigest()
        flags.append(f"deleted file {path}: {len(data)} bytes, sha256={sha}")
        flags.append(SKILL_FULL_TEXT_NOTE)
    return flags


def _json_dict(entry: tuple[str, bytes] | None) -> tuple[bool, dict]:
    if entry is None:
        return True, {}
    try:
        parsed = json.loads(entry[1].decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return False, {}
    return (True, parsed) if isinstance(parsed, dict) else (False, {})


def _format_safe_value(
    value: object, redact_secrets: bool = True, *, full_list: bool = False, redact_all_values: bool = False
) -> str:
    if isinstance(value, dict):
        parts = []
        for k in sorted(value, key=str):
            ks = _clean_inline(k, 60)
            v = value[k]
            if redact_all_values or (redact_secrets and _is_freeform_secret_map_key(str(k))):
                if isinstance(v, (dict, list)):
                    parts.append(
                        f"{ks}={_format_safe_value(v, redact_secrets=redact_secrets, redact_all_values=True)}"
                    )
                else:
                    parts.append(f"{ks}=<redacted>")
            elif redact_secrets and _is_secret_key(str(k), value[k]):
                parts.append(f"{ks}=<redacted>")
            else:
                parts.append(
                    f"{ks}={_format_safe_value(value[k], redact_secrets=redact_secrets, full_list=_is_access_list_key(str(k)))}"
                )
        return "{" + ", ".join(parts) + "}"
    if isinstance(value, list):
        items = value if full_list or len(value) <= 10 else value[:10]
        suffix = f", +{len(value) - 10} more (full list in Files)" if (not full_list and len(value) > 10) else ""
        return (
            "("
            + ", ".join(
                _format_safe_value(x, redact_secrets=redact_secrets, redact_all_values=redact_all_values) for x in items
            )
            + suffix
            + ")"
        )
    if redact_all_values:
        return "<redacted>"
    return _clean_inline(value, 80)


def _format_mapping_diff(
    old_val: object, new_val: object, *, redact_secrets: bool = True, redact_all_values: bool = False
) -> str:
    o = old_val if isinstance(old_val, dict) else {}
    n = new_val if isinstance(new_val, dict) else {}
    if not isinstance(old_val, dict) and not isinstance(new_val, dict):
        return (
            f"{_format_safe_value(old_val, redact_secrets, redact_all_values=redact_all_values)} -> "
            f"{_format_safe_value(new_val, redact_secrets, redact_all_values=redact_all_values)}"
        )
    parts: list[str] = []
    for k in sorted(set(o) | set(n), key=str):
        if o.get(k) == n.get(k) and (k in o) == (k in n):
            continue
        ks = _clean_inline(k, 60)
        is_freeform = redact_secrets and (redact_all_values or _is_freeform_secret_map_key(str(k)))
        if is_freeform:
            if k not in o:
                parts.append(f"{ks}=added {_format_safe_value(n[k], redact_secrets, redact_all_values=True)}")
            elif k not in n:
                parts.append(f"{ks}=removed (was {_format_safe_value(o[k], redact_secrets, redact_all_values=True)})")
            else:
                parts.append(
                    f"{ks}: {_format_safe_value(o[k], redact_secrets, redact_all_values=True)} -> "
                    f"{_format_safe_value(n[k], redact_secrets, redact_all_values=True)}"
                )
            continue
        is_secret = redact_secrets and (
            (k in o and _is_secret_key(str(k), o[k])) or (k in n and _is_secret_key(str(k), n[k]))
        )
        full_list = _is_access_list_key(str(k))
        if is_secret:
            state = "added" if k not in o else "removed" if k not in n else "updated"
            parts.append(f"{ks} ({state}, value redacted)")
        elif k not in o:
            parts.append(f"{ks}=added {_format_safe_value(n[k], redact_secrets, full_list=full_list)}")
        elif k not in n:
            parts.append(f"{ks}=removed (was {_format_safe_value(o[k], redact_secrets, full_list=full_list)})")
        else:
            parts.append(
                f"{ks}: {_format_safe_value(o[k], redact_secrets, full_list=full_list)} -> "
                f"{_format_safe_value(n[k], redact_secrets, full_list=full_list)}"
            )
    return "; ".join(parts) if parts else "unchanged"


def _report_coding_agent_config_flags(
    old: tuple[str, bytes] | None, cur: tuple[str, bytes] | None, path: str = "coding-agent-config.json"
) -> list[str]:
    flags = ["developer config changed: the models, MCP servers and skills developers' agents get"]
    ok_old, o = _json_dict(old)
    ok_cur, n = _json_dict(cur)
    if not (ok_old and ok_cur):
        flags.append(f"not valid JSON: see Files ({_format_line_diff_flag(path, old, cur)})")
        return flags
    if o.get("default_agent") != n.get("default_agent"):
        flags.append(f"default_agent: {_clean_inline(o.get('default_agent'), 80)} -> {_clean_inline(n.get('default_agent'), 80)}")

    old_agents = {str(e["agent"]): e for e in (o.get("enabled_agents") or [])
                  if isinstance(e, dict) and isinstance(e.get("agent"), str)}
    new_agents = {str(e["agent"]): e for e in (n.get("enabled_agents") or [])
                  if isinstance(e, dict) and isinstance(e.get("agent"), str)}
    if added_harnesses := sorted(set(new_agents) - set(old_agents)):
        flags.append("enabled_agents added: " + ", ".join(_clean_inline(a, 60) for a in added_harnesses))
    if removed_harnesses := sorted(set(old_agents) - set(new_agents)):
        flags.append("enabled_agents removed: " + ", ".join(_clean_inline(a, 60) for a in removed_harnesses))

    for agent in sorted(set(old_agents) | set(new_agents)):
        if agent in removed_harnesses:
            continue
        oe_raw = old_agents.get(agent) or {}
        ne_raw = new_agents.get(agent) or {}
        a_label = _clean_inline(agent, 60)
        oe_other = {k: v for k, v in oe_raw.items() if k not in ("agent", "config")}
        ne_other = {k: v for k, v in ne_raw.items() if k not in ("agent", "config")}
        if oe_other != ne_other:
            flags.append(f"{a_label} entry: {_format_mapping_diff(oe_other, ne_other)}")

        oc = oe_raw.get("config")
        nc = ne_raw.get("config")
        oc_d = oc if isinstance(oc, dict) else {}
        nc_d = nc if isinstance(nc, dict) else {}

        om = oc_d.get("models") if isinstance(oc_d.get("models"), dict) else {}
        nm = nc_d.get("models") if isinstance(nc_d.get("models"), dict) else {}
        oms = [str(x) for x in (om.get("model_services") or [])] if isinstance(om.get("model_services"), list) else []
        nms = [str(x) for x in (nm.get("model_services") or [])] if isinstance(nm.get("model_services"), list) else []
        if oms != nms:
            ms_added = [_clean_inline(x, 80) for x in nms if x not in oms]
            ms_removed = [_clean_inline(x, 80) for x in oms if x not in nms]
            ms_now = [_clean_inline(x, 80) for x in nms]
            flags.append(
                f"{a_label} models.model_services: added=({', '.join(ms_added) or 'none'}), "
                f"removed=({', '.join(ms_removed) or 'none'}), now=({', '.join(ms_now) or 'none'})"
            )
        other_om = {k: v for k, v in om.items() if k != "model_services"}
        other_nm = {k: v for k, v in nm.items() if k != "model_services"}
        if other_om != other_nm:
            flags.append(f"{a_label} models: {_format_mapping_diff(other_om, other_nm)}")

        odm = oc_d.get("default_models") if isinstance(oc_d.get("default_models"), dict) else {}
        ndm = nc_d.get("default_models") if isinstance(nc_d.get("default_models"), dict) else {}
        if odm != ndm:
            flags.append(f"{a_label} default_models: {_format_mapping_diff(odm, ndm)}")

        if oc_d.get("smart_routing") != nc_d.get("smart_routing"):
            flags.append(f"{a_label} smart_routing: {_format_mapping_diff(oc_d.get('smart_routing'), nc_d.get('smart_routing'))}")
        if oc_d.get("tracing") != nc_d.get("tracing"):
            flags.append(f"{a_label} tracing: {_format_mapping_diff(oc_d.get('tracing'), nc_d.get('tracing'))}")
        if oc_d.get("agent_native_config") != nc_d.get("agent_native_config"):
            flags.append(
                f"{a_label} agent_native_config: "
                f"{_format_mapping_diff(oc_d.get('agent_native_config'), nc_d.get('agent_native_config'), redact_all_values=True)}"
            )
        if oc_d.get("agent_native_settings") != nc_d.get("agent_native_settings"):
            flags.append(
                f"{a_label} agent_native_settings: "
                f"{_format_mapping_diff(oc_d.get('agent_native_settings'), nc_d.get('agent_native_settings'), redact_all_values=True)}"
            )
        if oc_d.get("http_headers") != nc_d.get("http_headers"):
            oh = oc_d.get("http_headers") if isinstance(oc_d.get("http_headers"), dict) else {}
            nh = nc_d.get("http_headers") if isinstance(nc_d.get("http_headers"), dict) else {}
            h_added = [_clean_inline(k, 60) for k in sorted(nh, key=str) if k not in oh]
            h_removed = [_clean_inline(k, 60) for k in sorted(oh, key=str) if k not in nh]
            h_updated = [_clean_inline(k, 60) for k in sorted(nh, key=str) if k in oh and oh[k] != nh[k]]
            flags.append(
                f"{a_label} http_headers (header names only, values redacted): "
                f"added=({', '.join(h_added) or 'none'}), removed=({', '.join(h_removed) or 'none'}), "
                f"updated=({', '.join(h_updated) or 'none'})"
            )
        known_agent_keys = {
            "models", "default_models", "smart_routing", "tracing",
            "agent_native_config", "agent_native_settings", "http_headers",
        }
        other_oc = {k: v for k, v in oc_d.items() if k not in known_agent_keys}
        other_nc = {k: v for k, v in nc_d.items() if k not in known_agent_keys}
        if other_oc != other_nc:
            flags.append(f"{a_label} extra: {_format_mapping_diff(other_oc, other_nc)}")

    old_mcp_raw = o.get("mcp_servers")
    new_mcp_raw = n.get("mcp_servers")
    if isinstance(old_mcp_raw, dict) or isinstance(new_mcp_raw, dict):
        old_mcp_obj = old_mcp_raw if isinstance(old_mcp_raw, dict) else {}
        new_mcp_obj = new_mcp_raw if isinstance(new_mcp_raw, dict) else {}
        old_mcp = [str(x) for x in (old_mcp_obj.get("names") or [])] if isinstance(old_mcp_obj.get("names"), list) else []
        new_mcp = [str(x) for x in (new_mcp_obj.get("names") or [])] if isinstance(new_mcp_obj.get("names"), list) else []
        if old_mcp != new_mcp:
            mcp_added = [_clean_inline(x, 80) for x in new_mcp if x not in old_mcp]
            mcp_removed = [_clean_inline(x, 80) for x in old_mcp if x not in new_mcp]
            flags.append(f"mcp_servers.names: added=({', '.join(mcp_added) or 'none'}), removed=({', '.join(mcp_removed) or 'none'})")
        other_old_mcp = {k: v for k, v in old_mcp_obj.items() if k != "names"}
        other_new_mcp = {k: v for k, v in new_mcp_obj.items() if k != "names"}
        if other_old_mcp != other_new_mcp:
            flags.append(f"mcp_servers: {_format_mapping_diff(other_old_mcp, other_new_mcp)}")
    elif old_mcp_raw != new_mcp_raw:
        flags.append(f"mcp_servers: {_format_mapping_diff(old_mcp_raw, new_mcp_raw)}")

    old_sk_raw = o.get("skills")
    new_sk_raw = n.get("skills")
    if isinstance(old_sk_raw, dict) or isinstance(new_sk_raw, dict):
        old_sk_obj = old_sk_raw if isinstance(old_sk_raw, dict) else {}
        new_sk_obj = new_sk_raw if isinstance(new_sk_raw, dict) else {}
        old_sk = [str(x) for x in (old_sk_obj.get("names") or [])] if isinstance(old_sk_obj.get("names"), list) else []
        new_sk = [str(x) for x in (new_sk_obj.get("names") or [])] if isinstance(new_sk_obj.get("names"), list) else []
        if old_sk != new_sk:
            sk_added = [_clean_inline(x, 80) for x in new_sk if x not in old_sk]
            sk_removed = [_clean_inline(x, 80) for x in old_sk if x not in new_sk]
            flags.append(f"skills.names: added=({', '.join(sk_added) or 'none'}), removed=({', '.join(sk_removed) or 'none'})")
        other_old_sk = {k: v for k, v in old_sk_obj.items() if k != "names"}
        other_new_sk = {k: v for k, v in new_sk_obj.items() if k != "names"}
        if other_old_sk != other_new_sk:
            flags.append(f"skills: {_format_mapping_diff(other_old_sk, other_new_sk)}")
    elif old_sk_raw != new_sk_raw:
        flags.append(f"skills: {_format_mapping_diff(old_sk_raw, new_sk_raw)}")

    if o.get("smart_defaults") != n.get("smart_defaults"):
        osd = o.get("smart_defaults") if isinstance(o.get("smart_defaults"), dict) else None
        nsd = n.get("smart_defaults") if isinstance(n.get("smart_defaults"), dict) else None
        if nsd is None:
            old_bid = _clean_inline((osd or {}).get("budget_id"), 80)
            flags.append(f"smart_defaults: removed (was budget_id={old_bid})")
        else:
            new_bid = _clean_inline(nsd.get("budget_id"), 80)
            old_bid = _clean_inline(osd.get("budget_id"), 80) if osd else None
            bid_str = f"{old_bid} -> {new_bid}" if (osd is not None and old_bid != new_bid) else new_bid
            raw_tiers = nsd.get("tiers") if isinstance(nsd.get("tiers"), list) else []
            tier_strs = []
            known_tier_keys = {"spending_percentage", "recommended_agent", "recommended_model"}
            for tier in raw_tiers:
                if isinstance(tier, dict):
                    pct = _clean_inline(tier.get("spending_percentage"), 40)
                    rec_agent = _clean_inline(tier.get("recommended_agent"), 60)
                    rec_model = _clean_inline(tier.get("recommended_model"), 80)
                    extra_tier = {k: v for k, v in tier.items() if k not in known_tier_keys}
                    extra_str = f", {_format_safe_value(extra_tier)}" if extra_tier else ""
                    tier_strs.append(f"spending_percentage={pct} -> agent={rec_agent}, model={rec_model}{extra_str}")
                else:
                    tier_strs.append(_format_safe_value(tier))
            flags.append(f"smart_defaults: budget_id={bid_str}; tiers=({'; '.join(tier_strs) or 'none'})")
            other_osd = {k: v for k, v in (osd or {}).items() if k not in ("budget_id", "tiers")}
            other_nsd = {k: v for k, v in nsd.items() if k not in ("budget_id", "tiers")}
            if other_osd != other_nsd:
                flags.append(f"smart_defaults extra: {_format_mapping_diff(other_osd, other_nsd)}")

    known_top = {"default_agent", "enabled_agents", "mcp_servers", "skills", "smart_defaults"}
    other_o_top = {k: v for k, v in o.items() if k not in known_top}
    other_n_top = {k: v for k, v in n.items() if k not in known_top}
    if other_o_top != other_n_top:
        flags.append(f"top-level: {_format_mapping_diff(other_o_top, other_n_top)}")
    return flags


def _report_kill_switch_flags(
    old: tuple[str, bytes] | None, cur: tuple[str, bytes] | None, path: str = "kill-switch.json"
) -> list[str]:
    flags = ["kill switch changed"]
    ok_old, o = _json_dict(old)
    ok_cur, n = _json_dict(cur)
    if not (ok_old and ok_cur):
        flags.append(f"not valid JSON: see Files ({_format_line_diff_flag(path, old, cur)})")
        return flags
    oks = [str(x) for x in (o.get("killed_model_services") or [])] if isinstance(o.get("killed_model_services"), list) else []
    nks = [str(x) for x in (n.get("killed_model_services") or [])] if isinstance(n.get("killed_model_services"), list) else []
    if oks != nks:
        killed = [_clean_inline(x, 80) for x in nks if x not in oks]
        restored = [_clean_inline(x, 80) for x in oks if x not in nks]
        active = [_clean_inline(x, 80) for x in nks]
        flags.append(
            f"killed_model_services: killed=({', '.join(killed) or 'none'}), "
            f"restored=({', '.join(restored) or 'none'}), active=({', '.join(active) or 'none'})"
        )
    other_o = {k: v for k, v in o.items() if k != "killed_model_services"}
    other_n = {k: v for k, v in n.items() if k != "killed_model_services"}
    if other_o != other_n:
        flags.append(f"kill switch extra: {_format_mapping_diff(other_o, other_n)}")
    return flags


def _report_spend_permission(flat_new: dict) -> str:
    raw_allow = flat_new.get("bundles.admin.allow_eval_launch")
    enabled = raw_allow is True or (isinstance(raw_allow, str) and raw_allow.strip().lower() == "true")
    raw_max = flat_new.get("bundles.admin.max_launch_usd")
    raw_daily = flat_new.get("bundles.admin.eval_daily_usd_cap")
    max_usd = _clean_inline(raw_max if raw_max is not None else "25.00", 40).lstrip("$")
    daily_usd = _clean_inline(raw_daily if raw_daily is not None else "30.00", 40).lstrip("$")
    state_note = "allow_eval_launch enabled" if enabled else "allow_eval_launch disabled"
    return f"spend permission: the app may start paid eval runs up to ${max_usd} a launch and ${daily_usd} a day ({state_note})"


REMOTE_DRIFT_TEXT = "This undoes a change made outside the kit"
DRIFT_EXACT_SENSITIVE_SEGMENTS = frozenset({
    "comment", "description", "env", "spark_env_vars", "environment",
    "headers", "http_headers", "agent_native_config", "agent_native_settings", "provider_secret", "plaintext", "oauth",
})


def _is_sensitive_drift_field(field_path: str, val: object = None) -> bool:
    for raw_seg in field_path.lower().replace("[", ".").split("."):
        seg = raw_seg.rstrip("]")
        if not seg:
            continue
        if seg in DRIFT_EXACT_SENSITIVE_SEGMENTS:
            return True
        if _is_secret_key(seg, val):
            return True
    return False


def _extract_drift_dest(item: object) -> str:
    if isinstance(item, str):
        return "<redacted>" if _has_secret_value_pattern(item.strip()) else _clean_inline(item, 100)
    if not isinstance(item, dict):
        return "<structured>"
    ppt = item.get("pay_per_token_config")
    if isinstance(ppt, dict) and isinstance(ppt.get("model"), str):
        return _clean_inline(ppt["model"], 100)
    ext = item.get("external_model_config")
    if isinstance(ext, dict):
        prov = _clean_inline(ext.get("model_provider_service") or "unspecified", 80)
        tgt = _clean_inline(ext.get("target") or ext.get("model") or "unspecified", 80)
        return f"provider={prov},target={tgt}"
    pt = item.get("provisioned_throughput_config")
    if isinstance(pt, dict):
        ep = pt.get("endpoint_name") or pt.get("model") or pt.get("serving_endpoint")
        if ep is not None:
            return _clean_inline(ep, 100)
    if isinstance(item.get("model"), str):
        return _clean_inline(item["model"], 100)
    if isinstance(item.get("name"), str):
        return _clean_inline(item["name"], 80)
    return "<structured>"


def _format_drift_value(resource_key: str, field_path: str, val: object) -> str:
    """Safe display of live vs repo values on a remote-drifted bundle field: model routing names destination models; secrets are never printed."""
    if _is_sensitive_drift_field(field_path, val):
        return "<redacted>"
    if val is None:
        return "none"
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, (int, float)):
        return _clean_inline(val, 60)
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return "empty"
        if _has_secret_value_pattern(s):
            return "<redacted>"
        return _clean_inline(s, 100)
    is_model_routing = resource_key.startswith("resources.model_services.") and (
        "routing" in field_path or "destinations" in field_path or "fallback" in field_path or field_path.endswith("model")
    )
    if is_model_routing:
        if isinstance(val, list):
            parts = [_extract_drift_dest(x) for x in val[:10]]
            return "(" + (", ".join(parts) or "none") + ")"
        if isinstance(val, dict):
            if "destinations" in val or "fallback" in val:
                prim = val.get("destinations") if isinstance(val.get("destinations"), list) else []
                fb_obj = val.get("fallback") if isinstance(val.get("fallback"), dict) else {}
                fb = fb_obj.get("destinations") if isinstance(fb_obj.get("destinations"), list) else []
                prim_txt = ", ".join(_extract_drift_dest(x) for x in prim[:10]) or "none"
                if fb:
                    fb_txt = ", ".join(_extract_drift_dest(x) for x in fb[:10])
                    return f"destinations=({prim_txt}), fallback=({fb_txt})"
                return f"destinations=({prim_txt})"
            return _extract_drift_dest(val)
    return "<redacted>"


def report_bundle_plan_drift(bundle: str, plan_doc: dict | str | None) -> list[str]:
    """Remote-only / live-drifted bundle plan changes (`databricks/cli` `bundle/deployplan/plan.go` & `bundle/direct/bundle_plan.go:441-455` @v1.26.0).

    When a resource has an actionable field change whose `remote` value differs from `new` (and differs from saved `old` when present),
    returns a plain-language warning naming the resource, field, live value and repo value while redacting secrets and free-text comments."""
    if plan_doc is None:
        return []
    if isinstance(plan_doc, str):
        try:
            doc = json.loads(plan_doc)
        except json.JSONDecodeError:
            return []
    else:
        doc = plan_doc
    if not isinstance(doc, dict):
        return []
    plan = doc.get("plan")
    if not isinstance(plan, dict):
        return []
    warnings: list[str] = []
    b_clean = _clean_inline(bundle, 40)
    for resource_key, entry in sorted(plan.items(), key=lambda kv: str(kv[0])):
        if not isinstance(entry, dict) or entry.get("action") in (None, "", "skip"):
            continue
        field_changes = entry.get("changes")
        if not isinstance(field_changes, dict):
            continue
        r_key = str(resource_key)
        r_clean = _clean_inline(r_key, 100)
        for field_path, desc in sorted(field_changes.items(), key=lambda kv: str(kv[0])):
            if not isinstance(desc, dict) or desc.get("action") in (None, "", "skip"):
                continue
            f_path = str(field_path)
            is_drift = False
            live_val: object = None
            repo_val: object = desc.get("new")
            if "remote" in desc:
                rem = desc["remote"]
                has_old = "old" in desc and desc.get("old") is not None
                if rem != repo_val and (not has_old or rem != desc.get("old")):
                    is_drift = True
                    live_val = rem
            if not is_drift:
                continue
            f_clean = _clean_inline(f_path, 120)
            live_str = _format_drift_value(r_key, f_path, live_val)
            repo_str = _format_drift_value(r_key, f_path, repo_val)
            warnings.append(
                f"{REMOTE_DRIFT_TEXT}: {b_clean} {r_clean} field {f_clean} "
                f"(live: {live_str} -> repo: {repo_str}). "
                "If an earlier approved apply stopped with 'beyond the approved envelope', a live change outside the kit added this update."
            )
    return warnings


def _format_line_diff_flag(path: str, old: tuple[str, bytes] | None, cur: tuple[str, bytes] | None) -> str:
    """Line-change summary for files without a specialized structured diff formatter (no silent kinds)."""
    def _decode_lines(entry: tuple[str, bytes] | None) -> list[str] | None:
        if entry is None:
            return []
        data = entry[1]
        if b"\x00" in data:
            return None
        try:
            return data.decode("utf-8").splitlines()
        except UnicodeDecodeError:
            return None

    if old is None and cur is not None:
        lines = _decode_lines(cur)
        return f"added binary file {path} ({len(cur[1])} bytes)" if lines is None else f"added {len(lines)} lines in {path}"
    if cur is None and old is not None:
        lines = _decode_lines(old)
        return f"removed binary file {path} ({len(old[1])} bytes)" if lines is None else f"removed {len(lines)} lines in {path}"
    if old is not None and cur is not None:
        old_lines = _decode_lines(old)
        new_lines = _decode_lines(cur)
        if old_lines is None or new_lines is None:
            return f"binary file modified in {path} ({len(old[1])} -> {len(cur[1])} bytes)"
        opcodes = difflib.SequenceMatcher(None, old_lines, new_lines).get_opcodes()
        added = sum(j2 - j1 for tag, _i1, _i2, j1, j2 in opcodes if tag in ("insert", "replace"))
        removed = sum(i2 - i1 for tag, i1, i2, _j1, _j2 in opcodes if tag in ("delete", "replace"))
        return f"+{added}/-{removed} lines changed in {path}"
    return f"0 lines changed in {path}"


def _yaml_value_diff_flag(label: str, old: tuple[str, bytes] | None, cur: tuple[str, bytes] | None, load_yaml=None) -> str | None:
    if load_yaml is not None:
        for entry in (old, cur):
            if entry is not None:
                try:
                    load_yaml(entry[1].decode("utf-8"))
                except Exception:
                    return None
    ok_old, old_doc = _load_plain_yaml_doc(old[1] if old else None, load_yaml)
    ok_cur, cur_doc = _load_plain_yaml_doc(cur[1] if cur else None, load_yaml)
    if not (ok_old and ok_cur):
        return None
    if old_doc == cur_doc:
        return None
    if isinstance(old_doc, dict) or isinstance(cur_doc, dict):
        return f"{label}: {_format_mapping_diff(old_doc, cur_doc, redact_secrets=True)}"
    return f"{label}: {_format_safe_value(old_doc, redact_secrets=True)} -> {_format_safe_value(cur_doc, redact_secrets=True)}"


SKILL_REPORT_SCHEMAS = ("cap_skills_stable", "cap_skills_beta")
SKILL_REPORT_NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
SKILL_REPORT_VER = re.compile(r"v[1-9][0-9]*")
SKILL_INLINE_WHITESPACE = re.compile(r"[\t\r\n]+")
# Named examples of allowed Cf characters in skill text (the unified rule allows non-bidi/non-Tag/non-BOM Cf & Default_Ignorable
# characters while escaping EVERY Default_Ignorable/Cf/Co/Cc character visibly as <U+XXXX> on approval and publish surfaces).
ALLOWED_SKILL_INVISIBLE_CHARS = {
    0x00AD: "SHY",   # Soft Hyphen
    0x061C: "ALM",   # Arabic Letter Mark
    0x180E: "MVS",   # Mongolian Vowel Separator
    0x200B: "ZWSP",  # Zero Width Space
    0x200C: "ZWNJ",  # Zero Width Non-Joiner
    0x200D: "ZWJ",   # Zero Width Joiner
    0x200E: "LRM",   # Left-to-Right Mark
    0x200F: "RLM",   # Right-to-Left Mark
    0x2060: "WJ",    # Word Joiner
}


def normalize_skill_bundle_entries(name: str, raw_entries: dict[str, bytes]) -> list[tuple[str, bytes]]:
    """Normalize `skills/<name>/v<N>/<name>/...` or `skills/<name>/v<N>/...` into sorted `(rel_path, raw_bytes)` pairs."""
    prefix = f"{name}/"
    if (
        f"{name}/SKILL.md" in raw_entries
        and "SKILL.md" not in raw_entries
        and all(rel.startswith(prefix) for rel in raw_entries)
    ):
        return sorted((rel[len(prefix) :], data) for rel, data in raw_entries.items())
    return sorted(raw_entries.items())


def skill_content_sha256(files: list[tuple[str, bytes]] | tuple[tuple[str, bytes], ...]) -> str:
    """Deterministic lowercase hex SHA-256 over a skill bundle's sorted `(rel_path, raw_bytes)` entries.

    Exact platform-independent format:
    For each `(rel_path, data)` sorted by POSIX `/` `rel_path` in UTF-8 / Unicode codepoint order,
    feeds `f"{rel_path}\\0{len(data)}\\0".encode("utf-8") + data` into SHA-256.
    Because `rel_path` contains no NUL bytes and `len(data)` frames exact byte length, changing any
    single byte, file boundary, or filename produces a distinct digest.
    """
    h = hashlib.sha256()
    for rel_path, data in sorted(files, key=lambda item: item[0]):
        h.update(f"{rel_path}\0{len(data)}\0".encode("utf-8"))
        h.update(data)
    return h.hexdigest()


def is_skill_invisible_char(ch: str, *, multiline: bool = True) -> bool:
    """True for every character in the shared pinned Unicode 15.1 `Default_Ignorable_Code_Point ∪ Cf ∪ Co ∪ Cc` predicate
    (preserving `\\t`, `\\n`, `\\r` when `multiline=True`)."""
    return is_invisible_unicode_codepoint(ord(ch), multiline=multiline)


def skill_invisible_codes(text: str) -> list[str]:
    """Unique `U+XXXX` codepoints (in order of first appearance) for all invisible characters in `text` (preserving `\\t`/`\\n`/`\\r`)."""
    codes: list[str] = []
    seen: set[str] = set()
    for ch in text:
        if is_skill_invisible_char(ch, multiline=True):
            code = f"U+{ord(ch):04X}"
            if code not in seen:
                seen.add(code)
                codes.append(code)
    return codes


def escape_skill_invisible_text(text: str, *, multiline: bool = True, inline: bool = False) -> str:
    """Escape every character in the shared pinned Unicode 15.1 `Default_Ignorable ∪ Cf ∪ Co ∪ Cc` predicate as `<U+XXXX>`.

    - `multiline=True` (default): preserves normal multiline `\\n`, `\\r`, `\\t` and escapes all other invisible/control characters.
    - `inline=True`: collapses `\\t`, `\\r`, `\\n` runs to single spaces, escapes every remaining character via
      `escape_invisible_unicode(..., multiline=False)`, and softens `[`/`]` to `(`/`)` for single-line report flags.
    """
    if inline:
        collapsed = SKILL_INLINE_WHITESPACE.sub(" ", text)
        return escape_invisible_unicode(collapsed, multiline=False).replace("[", "(").replace("]", ")").strip()
    return escape_invisible_unicode(text, multiline=multiline)


def skill_invisible_flag(files: list[tuple[str, bytes]] | tuple[tuple[str, bytes], ...], *, include_path: bool) -> str | None:
    """Flag and escape (`<U+XXXX>`) any invisible Unicode or control characters present in skill text so approvers see them."""
    codes: list[str] = []
    seen_codes: set[str] = set()
    previews: list[str] = []
    for rel_path, data in files:
        if b"\x00" in data:
            continue
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            continue
        for line_no, raw_line in enumerate(text.split("\n"), 1):
            line_codes = [f"<U+{ord(ch):04X}>" for ch in raw_line if is_skill_invisible_char(ch, multiline=True)]
            if not line_codes:
                continue
            for code in line_codes:
                if code not in seen_codes:
                    seen_codes.add(code)
                    codes.append(code)
            if len(previews) < 8:
                cleaned = escape_skill_invisible_text(raw_line, inline=True)
                if len(cleaned) > 160:
                    first_idx = cleaned.find("<U+")
                    start = max(0, first_idx - 40) if first_idx >= 0 else 0
                    end = start + 160
                    cleaned = ("..." if start > 0 else "") + cleaned[start:end] + ("..." if end < len(cleaned) else "")
                loc = f"{rel_path}:{line_no}" if include_path else f"line {line_no}"
                previews.append(f"{loc}: {cleaned}")
    if not codes:
        return None
    return f"invisible Unicode ({', '.join(codes)}): {'; '.join(previews)}"


_skill_invisible_flag = skill_invisible_flag


def _configured_skill_names(tree: Tree, env: str) -> list[str]:
    entry = tree.get(f"config/{env}/coding-agent-config.json")
    if entry is None:
        return []
    try:
        doc = json.loads(entry[1].decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return []
    if type(doc) is not dict or type(doc.get("skills")) is not dict:
        return []
    names = doc["skills"].get("names")
    if type(names) is not list:
        return []
    return [n for n in names if type(n) is str]


def _skill_publish_report_lines(
    applied: Tree,
    new: Tree,
    env: str,
    expected_catalog: str | None = None,
    release_root: Path | None = None,
) -> list[str]:
    """Human-readable report lines for skills referenced in `coding-agent-config.json` `skills.names`."""
    old_names = set(_configured_skill_names(applied, env))
    new_names = sorted(set(_configured_skill_names(new, env)))
    out: list[str] = []
    for fqn in new_names:
        parts = fqn.split(".")
        if len(parts) != 3 or parts[1] not in SKILL_REPORT_SCHEMAS or "-v" not in parts[2]:
            continue
        cat, _schema, skill_id = parts
        if expected_catalog and cat != expected_catalog:
            continue
        name, ver_digits = skill_id.rsplit("-v", 1)
        version_tag = f"v{ver_digits}"
        if not SKILL_REPORT_NAME.fullmatch(name) or not SKILL_REPORT_VER.fullmatch(version_tag):
            continue
        source_dir = f"skills/{name}/{version_tag}/"
        folder_changed = any(
            p.startswith(source_dir) and applied.get(p) != new.get(p) for p in (set(applied) | set(new))
        )
        if fqn in old_names and not folder_changed:
            continue
        raw_entries = {
            path[len(source_dir) :]: data
            for path, (_, data) in sorted(new.items())
            if path.startswith(source_dir)
        }
        if not raw_entries and release_root is not None:
            rel_dir = release_root / "skills" / name / version_tag
            if rel_dir.is_dir() and not rel_dir.is_symlink():
                for top, dirs, files in os.walk(rel_dir, followlinks=False):
                    dirs[:] = [d for d in sorted(dirs) if not (Path(top) / d).is_symlink()]
                    for fname in sorted(files):
                        fp = Path(top) / fname
                        if not fp.is_symlink() and fp.is_file():
                            raw_entries[fp.relative_to(rel_dir).as_posix()] = fp.read_bytes()
        if not raw_entries:
            continue
        bundle_files = normalize_skill_bundle_entries(name, raw_entries)
        file_count = len(bundle_files)
        byte_total = sum(len(b) for _, b in bundle_files)
        content_sha = skill_content_sha256(bundle_files)
        noun = "file" if file_count == 1 else "files"
        pub_flags = [
            f"Unity Catalog skill {fqn} from {source_dir} ({file_count} {noun}, {byte_total} bytes, sha256:{content_sha})"
        ]
        if inv_flag := _skill_invisible_flag(bundle_files, include_path=True):
            pub_flags.append(inv_flag)
        out.append(f"publish skills.{fqn}" + "".join(f" [{f}]" for f in pub_flags))
    return out


def report(applied: Tree, new: Tree, env: str, kit_yaml: tuple[dict, dict] | None = None, load_yaml=None,
           releases: tuple[str, str] | None = None, bundle_plans: dict[str, dict | str] | None = None,
           release_root: Path | None = None) -> list[str]:
    """The diff an approver reads: each changed path with its op, and a flag for each change they mustn't miss. kit_yaml is the old
    and new kit.yaml, parsed (cap-deploy's, through Terraform), so its changed keys are named; load_yaml (yaml.safe_load) lets a
    changed own-work suite list what Harbor would download for it. releases (the base's and the tree's): a change of no input on
    another release reads UPGRADE_ONLY. bundle_plans (optional bundle -> `bundle plan -o json` dict/str) appends remote-drift revert lines."""
    drift_lines: list[str] = []
    if bundle_plans:
        for b_name, b_plan in sorted(bundle_plans.items(), key=lambda kv: str(kv[0])):
            drift_lines.extend(report_bundle_plan_drift(str(b_name), b_plan))
    if applied == new and releases and releases[0] != releases[1]:
        return [UPGRADE_ONLY, *drift_lines]
    lines = []
    for path in sorted(set(applied) | set(new)):
        old, cur = applied.get(path), new.get(path)
        if old == cur:
            continue
        op = "add" if old is None else "delete" if cur is None else "modify"
        flags = [f"mode {old[0]} to {cur[0]}"] if old and cur and old[0] != cur[0] else []
        had_specialized = False
        if path == f"config/{env}/kit.yaml" and not kit_yaml:
            flags.append("its keys aren't named: no parsed kit.yaml was given")
            had_specialized = True
        elif path == f"config/{env}/kit.yaml":
            o, n = _flat(kit_yaml[0]), _flat(kit_yaml[1])
            changed = sorted(k for k in set(o) | set(n) if o.get(k) != n.get(k))
            if access := [k for k in changed if k in ACCESS_KEYS]:
                flags.append("access changed: " + ", ".join(k + (f" ({ACCESS_SEES[k]})" if k in ACCESS_SEES else "") for k in access))
            if any(k in SPEND_KEYS for k in changed):
                flags.append(_report_spend_permission(n))
            if rest := [k for k in changed if k not in ACCESS_KEYS]:
                flags.append(f"environment values changed: {', '.join(rest)}")
            if changed:
                o_changed = {k: o[k] for k in changed if k in o}
                n_changed = {k: n[k] for k in changed if k in n}
                flags.append(f"values changed: {_format_mapping_diff(o_changed, n_changed, redact_secrets=True)}")
            had_specialized = True
        elif path == f"config/{env}/coding-agent-config.json":
            flags += _report_coding_agent_config_flags(old, cur, path)
            had_specialized = True
        elif path == f"config/{env}/client.json":
            flags.append("developer client pins changed: the versions developer machines install")
            ok_old, o = _json_dict(old)
            ok_cur, n = _json_dict(cur)
            if not (ok_old and ok_cur):
                flags.append(f"not valid JSON: see Files ({_format_line_diff_flag(path, old, cur)})")
            elif o != n:
                flags.append(f"client pins: {_format_mapping_diff(o, n)}")
            had_specialized = True
        elif path == f"config/{env}/kill-switch.json":
            flags += _report_kill_switch_flags(old, cur, path)
            had_specialized = True
        elif MODEL_SERVICES_FILE.fullmatch(path):
            flags += _report_model_services_flags(old, cur, load_yaml)
            had_specialized = True
        elif path == f"evals/harbor/envs/{env}/prices.yaml":
            flags.append("prices changed")
            if diff_flag := _yaml_value_diff_flag("price values", old, cur, load_yaml):
                flags.append(diff_flag)
            had_specialized = True
        elif path == f"evals/harbor/envs/{env}/accepted.yaml":
            flags.append("the baseline returns to the last 3 runs" if op == "delete" else "accepted runs changed")
            if op != "delete":
                if diff_flag := _yaml_value_diff_flag("accepted entries", old, cur, load_yaml):
                    flags.append(diff_flag)
            had_specialized = True
        elif path.startswith(f"evals/harbor/envs/{env}/proofs/") and path.endswith(".json"):
            flags.append("task proof receipt removed" if op == "delete" else "task proof receipt changed")
            had_specialized = True
        elif path.startswith(f"evals/harbor/envs/{env}/images/") and path.endswith(".yaml"):
            flags.append(
                "environment image pin removed"
                if op == "delete"
                else "environment image pin changed (adopter CI/Colima builds & pushes; never a Databricks Job)"
            )
            if op != "delete":
                if diff_flag := _yaml_value_diff_flag("image pin", old, cur, load_yaml):
                    flags.append(diff_flag)
            had_specialized = True
        elif path.startswith(f"evals/harbor/envs/{env}/") and path.endswith(".profile.yaml"):
            flags.append("verdict profile changed: its margin, kind, anchors and canaries decide verdicts")
            flags.extend(profile_gate_weakening_flags(old[1] if old else None, cur[1] if cur else None, load_yaml))
            if diff_flag := _yaml_value_diff_flag("profile values", old, cur, load_yaml):
                flags.append(diff_flag)
            had_specialized = True
        elif path.startswith(f"evals/harbor/envs/{env}/") and path.endswith(".yaml"):
            flags.append("eval suite changed: what the eval Jobs run")
            if diff_flag := _yaml_value_diff_flag("suite values", old, cur, load_yaml):
                flags.append(diff_flag)
            try:
                remote = _remote(load_yaml(cur[1].decode("utf-8"))) if load_yaml and cur else []
            except Exception:  # check_inputs names a suite that isn't YAML
                remote = []
            if remote:
                flags.append("downloads from Harbor's registry what the change set doesn't hold, so its task.toml isn't checked here: "
                             + ", ".join(remote))
            had_specialized = True
        elif path.startswith("skills/"):
            flags += _report_skill_flags(path, old, cur)
            if cur is not None and (inv_flag := _skill_invisible_flag([(path, cur[1])], include_path=False)):
                flags.append(inv_flag)
            had_specialized = True
        elif path.startswith("evals/harbor/tasks/"):
            parts = path.split("/")
            if parts[-1] == "task.toml":
                before, after = _toml(old[1] if old else None), _toml(cur[1] if cur else None)
                kit_repo_flagged = (after.get("metadata") or {}).get("kit_repo") is True and (before.get("metadata") or {}).get("kit_repo") is not True
                if kit_repo_flagged:
                    flags.append("integrity scope changed: kit_repo = true narrows kit_data_access for this task")
                    had_specialized = True
                if (before.get("metadata") or {}).get("source_repo") != (after.get("metadata") or {}).get("source_repo"):
                    flags.append("integrity scope changed: source_repo scopes upstream_fetch")
                    had_specialized = True
                if any(before.get(k) != after.get(k) for k in ("verifier", "environment", "steps", "multi_step_reward_strategy")):
                    flags.append("grader changed: the task's [verifier], [environment] or steps")
                    had_specialized = True
                handled_top = {"verifier", "environment", "steps", "multi_step_reward_strategy"}

                def _rem_toml(d: dict) -> dict:
                    out = {k: v for k, v in d.items() if k not in handled_top}
                    if isinstance(out.get("metadata"), dict):
                        meta = {
                            mk: mv for mk, mv in out["metadata"].items()
                            if mk != "source_repo" and not (kit_repo_flagged and mk == "kit_repo")
                        }
                        if meta:
                            out["metadata"] = meta
                        else:
                            out.pop("metadata", None)
                    return out

                if had_specialized and _rem_toml(before) != _rem_toml(after):
                    flags.append(_format_line_diff_flag(path, old, cur))
            elif "tests" in parts[4:-1]:
                flags.append("grader changed: the task's tests")
                had_specialized = True
            elif "environment" in parts[4:-1]:
                flags.append("grader changed: the task's environment, where a separate verifier also runs")
                had_specialized = True
        if not had_specialized:
            flags.append(_format_line_diff_flag(path, old, cur))
        if cur is not None:
            inv_codes, inv_lines = _invisible_summary(cur[1])
            if inv_codes:
                flags.append(
                    f"warning: invisible/format/tag/private-use Unicode ({', '.join(inv_codes[:8])}) "
                    f"on line {', '.join(map(str, inv_lines[:8]))} — shown as <U+XXXX> on the approval page"
                )
        lines.append(f"{op} {path}" + "".join(f" [{f}]" for f in flags))
    lines.extend(drift_lines)
    expected_cat = kit_yaml[1].get("catalog") if kit_yaml and isinstance(kit_yaml[1], dict) and isinstance(kit_yaml[1].get("catalog"), str) else None
    lines += _skill_publish_report_lines(applied, new, env, expected_catalog=expected_cat, release_root=release_root)
    return lines


# ---- bounded external-name audit (H13 / E1.20: Databricks workspace APIs only; zero external-network probes) ----

_EXTERNAL_PRINCIPAL_KEYS = (
    "eval_job_deployers",
    "obs_readers",
    "model_service_users",
    "eval_readers",
    "trace_writers",
    "trace_readers",
    "transcript_readers",
    "secret_recorders",
    "beta_skill_users",
    "developer_groups",
    "extra_model_service_users",
    "session_reviewers",
    "integrity_reviewers",
    "approvers",
    "benchmark_runners",
)
_BUILTIN_PRINCIPALS = frozenset({"account users", "users", "admins"})
_UUID_PRINCIPAL_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")
# Strict path-segment allowlists (matches draft_change.OFFER_SYSTEM_AI_MODEL_RE & UC/warehouse ID shapes; blocks /, .., ?, #, %).
AUDIT_SYSTEM_AI_MODEL_RE = re.compile(r"^system\.ai\.[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
_AUDIT_UC_IDENT = r"[A-Za-z0-9_][A-Za-z0-9_-]{0,254}"
AUDIT_UC_TABLE_RE = re.compile(rf"^{_AUDIT_UC_IDENT}\.{_AUDIT_UC_IDENT}\.{_AUDIT_UC_IDENT}\Z")
AUDIT_UC_SCHEMA_RE = re.compile(rf"^{_AUDIT_UC_IDENT}\.{_AUDIT_UC_IDENT}\Z")
AUDIT_WAREHOUSE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\Z")


def _safe_api_get(api_get, path: str, query: dict | None = None):
    """Fail-closed wrapper ensuring H13 external-name audits call ONLY relative Databricks `/api/2.` GET paths."""
    if not isinstance(path, str) or not path.startswith("/api/2.") or ".." in path or "?" in path or "#" in path:
        raise ValueError(f"refused non-Databricks or unsafe API path: {path!r}")
    return api_get(path, query)


def _collect_kit_external_refs(doc: dict | None) -> dict[str, set[str]]:
    refs: dict[str, set[str]] = {
        "warehouses": set(),
        "uc_tables": set(),
        "uc_schemas": set(),
        "principals": set(),
    }
    if not isinstance(doc, dict):
        return refs
    tf = doc.get("terraform") if isinstance(doc.get("terraform"), dict) else {}
    bundles = doc.get("bundles") if isinstance(doc.get("bundles"), dict) else {}
    telem = bundles.get("telemetry") if isinstance(bundles.get("telemetry"), dict) else {}
    for wh in (doc.get("warehouse_id"), tf.get("warehouse_id"), telem.get("warehouse_id")):
        if isinstance(wh, str) and wh.strip():
            refs["warehouses"].add(wh.strip())
    trace_tbl = tf.get("trace_table")
    if isinstance(trace_tbl, str) and trace_tbl.strip().count(".") == 2:
        refs["uc_tables"].add(trace_tbl.strip())
    for sk_key in ("skills_schema", "skill_schemas"):
        raw_sk = tf.get(sk_key)
        vals = [raw_sk] if isinstance(raw_sk, str) else (raw_sk if isinstance(raw_sk, list) else [])
        for v in vals:
            if isinstance(v, str) and v.strip().count(".") == 1:
                refs["uc_schemas"].add(v.strip())
    for pkey in _EXTERNAL_PRINCIPAL_KEYS:
        raw_ps = tf.get(pkey)
        if isinstance(raw_ps, list):
            for p in raw_ps:
                if isinstance(p, str) and p.strip() and p.strip().lower() not in _BUILTIN_PRINCIPALS:
                    refs["principals"].add(p.strip())
    cc_group = doc.get("command_center_group")
    if isinstance(cc_group, str) and cc_group.strip() and cc_group.strip().lower() not in _BUILTIN_PRINCIPALS:
        refs["principals"].add(cc_group.strip())
    pilot = tf.get("pilot_model_service_users")
    if isinstance(pilot, dict):
        for ps in pilot.values():
            if isinstance(ps, list):
                for p in ps:
                    if isinstance(p, str) and p.strip() and p.strip().lower() not in _BUILTIN_PRINCIPALS:
                        refs["principals"].add(p.strip())
    policies = tf.get("catalog_policies")
    if isinstance(policies, dict):
        for pol in policies.values():
            if isinstance(pol, dict) and isinstance(pol.get("to_principals"), list):
                for p in pol["to_principals"]:
                    if isinstance(p, str) and p.strip() and p.strip().lower() not in _BUILTIN_PRINCIPALS:
                        refs["principals"].add(p.strip())
    return refs


def _collect_overlay_model_destinations(doc: dict | None) -> set[str]:
    out: set[str] = set()
    if not isinstance(doc, dict):
        return out
    for _svc_key, primary, fallback in _load_overlay_validator().summarize_overlay(doc):
        for m in (primary, fallback):
            if isinstance(m, str):
                bare = m.strip().removeprefix("models/")
                if bare.startswith("system.ai."):
                    out.add(bare)
    svcs = (((doc.get("targets") or {}).get("kit") or {}).get("resources") or {}).get("model_services") or {}
    if not isinstance(svcs, dict):
        return out
    for svc in svcs.values():
        if not isinstance(svc, dict):
            continue
        routing = (svc.get("config") or {}).get("routing") if isinstance(svc.get("config"), dict) else None
        dest_lists = []
        if isinstance(routing, dict):
            dest_lists.append(routing.get("destinations") or [])
            if isinstance(routing.get("fallback"), dict):
                dest_lists.append(routing["fallback"].get("destinations") or [])
        for entries in dest_lists:
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                ppt = entry.get("pay_per_token_config")
                model = ppt.get("model") if isinstance(ppt, dict) else None
                if isinstance(model, str):
                    bare = model.strip().removeprefix("models/")
                    if bare.startswith("system.ai."):
                        out.add(bare)
    return out


def _collect_cac_system_ai_models(doc: dict | None) -> set[str]:
    out: set[str] = set()
    if not isinstance(doc, dict):
        return out
    for agent in doc.get("enabled_agents") or []:
        if not isinstance(agent, dict):
            continue
        cfg = agent.get("config") if isinstance(agent.get("config"), dict) else {}
        models = cfg.get("models") if isinstance(cfg.get("models"), dict) else {}
        for m in models.get("model_services") or []:
            if isinstance(m, str) and m.strip().startswith("system.ai."):
                out.add(m.strip())
        for dv in (models.get("default_models") or {}).values() if isinstance(models.get("default_models"), dict) else ():
            if isinstance(dv, str) and dv.strip().startswith("system.ai."):
                out.add(dv.strip())
    return out


def extract_external_name_refs(old: Tree, new: Tree, env: str, load_yaml=None) -> dict[str, list[str]]:
    """Return newly added/changed Databricks external names in `new` vs `old` across the 3 bounded H13 categories:
    typed `system.ai.*` model destinations, UC securables & SQL warehouse, and workspace-readable principals."""
    if load_yaml is None:
        import yaml as _yaml
        load_yaml = _yaml.safe_load

    def _load_yaml_path(tree: Tree, rel: str) -> dict | None:
        item = tree.get(rel)
        if not item:
            return None
        try:
            parsed = load_yaml(item[1].decode("utf-8"))
        except Exception:
            return None
        return parsed if isinstance(parsed, dict) else None

    def _load_json_path(tree: Tree, rel: str) -> dict | None:
        item = tree.get(rel)
        if not item:
            return None
        try:
            parsed = json.loads(item[1].decode("utf-8"))
        except Exception:
            return None
        return parsed if isinstance(parsed, dict) else None

    kit_rel = f"config/{env}/kit.yaml"
    old_kit = _collect_kit_external_refs(_load_yaml_path(old, kit_rel))
    new_kit = _collect_kit_external_refs(_load_yaml_path(new, kit_rel))

    overlay_rel = f"bundles/core/resources/model_services_{env}.yml"
    cac_rel = f"config/{env}/coding-agent-config.json"
    old_models = _collect_overlay_model_destinations(_load_yaml_path(old, overlay_rel)) | _collect_cac_system_ai_models(_load_json_path(old, cac_rel))
    new_models = _collect_overlay_model_destinations(_load_yaml_path(new, overlay_rel)) | _collect_cac_system_ai_models(_load_json_path(new, cac_rel))

    return {
        "model_destinations": sorted(new_models - old_models),
        "warehouses": sorted(new_kit["warehouses"] - old_kit["warehouses"]),
        "uc_tables": sorted(new_kit["uc_tables"] - old_kit["uc_tables"]),
        "uc_schemas": sorted(new_kit["uc_schemas"] - old_kit["uc_schemas"]),
        "principals": sorted(new_kit["principals"] - old_kit["principals"]),
    }


def _classify_api_error(exc: BaseException) -> str:
    msg = f"{type(exc).__name__}: {exc}".lower()
    if any(tok in msg for tok in ("resource_does_not_exist", "not_found", "does not exist", "not found", "404")):
        return "not_found"
    if any(tok in msg for tok in ("permission_denied", "forbidden", "unauthorized", "403", "401")):
        return "permission_denied"
    return "error"


def audit_external_names(
    old: Tree,
    new: Tree,
    env: str,
    *,
    api_get,
    load_yaml=None,
) -> dict[str, list[str]]:
    """Bounded Databricks-API-only audit of newly introduced external names (H13 / E1.20).

    Checks ONLY:
      1. Typed `system.ai.*` model destinations (`GET /api/2.1/unity-catalog/models/<fqn>`)
      2. UC tables/schemas and SQL warehouse (`GET /api/2.1/unity-catalog/{tables,schemas}/<fqn>`,
         `GET /api/2.0/sql/warehouses/<id>`)
      3. Workspace-readable principals (`GET /api/2.0/preview/scim/v2/{Users,Groups,ServicePrincipals}`)

    Makes ZERO external-network probes. Returns `{"errors": [...], "warnings": [...], "checked": [...]}`.
    404/not-found -> error (STOP before apply); 403/permission-denied -> warning (`unchecked`).
    """
    from urllib.parse import quote as _url_quote

    refs = extract_external_name_refs(old, new, env, load_yaml=load_yaml)
    errors: list[str] = []
    warnings: list[str] = []
    checked: list[str] = []

    def _safe_get(path: str, query: dict | None = None):
        return _safe_api_get(api_get, path, query)

    for model in refs["model_destinations"]:
        checked.append(f"model:{model}")
        if not AUDIT_SYSTEM_AI_MODEL_RE.fullmatch(model) or ".." in model:
            errors.append(
                f"model destination '{model}' has invalid syntax (must match system.ai.<name> with no '/', '..', '?', or '%')"
            )
            continue
        try:
            _safe_get(f"/api/2.1/unity-catalog/models/{_url_quote(model, safe='')}")
        except Exception as exc:
            kind = _classify_api_error(exc)
            if kind == "not_found":
                hint = ""
                short = model.removeprefix("system.ai.")
                if not short.startswith("databricks-"):
                    alt = f"system.ai.databricks-{short}"
                    if AUDIT_SYSTEM_AI_MODEL_RE.fullmatch(alt) and ".." not in alt:
                        try:
                            _safe_get(f"/api/2.1/unity-catalog/models/{_url_quote(alt, safe='')}")
                            hint = f" (did you mean '{alt}'?)"
                        except Exception:
                            pass
                errors.append(f"model destination '{model}' does not exist in Unity Catalog{hint}")
            else:
                warnings.append(f"model destination '{model}' could not be verified ({kind})")

    for wh in refs["warehouses"]:
        checked.append(f"warehouse:{wh}")
        if not AUDIT_WAREHOUSE_ID_RE.fullmatch(wh) or ".." in wh:
            errors.append(
                f"SQL warehouse '{wh}' has invalid ID syntax (must contain only letters, digits, '_', or '-')"
            )
            continue
        try:
            _safe_get(f"/api/2.0/sql/warehouses/{_url_quote(wh, safe='')}")
        except Exception as exc:
            kind = _classify_api_error(exc)
            if kind == "not_found":
                errors.append(f"SQL warehouse '{wh}' does not exist in this workspace")
            else:
                warnings.append(f"SQL warehouse '{wh}' could not be verified ({kind})")

    for tbl in refs["uc_tables"]:
        checked.append(f"table:{tbl}")
        if not AUDIT_UC_TABLE_RE.fullmatch(tbl) or ".." in tbl:
            errors.append(
                f"Unity Catalog table '{tbl}' has invalid three-part identifier syntax (catalog.schema.table)"
            )
            continue
        try:
            _safe_get(f"/api/2.1/unity-catalog/tables/{_url_quote(tbl, safe='')}")
        except Exception as exc:
            kind = _classify_api_error(exc)
            if kind == "not_found":
                errors.append(f"Unity Catalog table '{tbl}' does not exist")
            else:
                warnings.append(f"Unity Catalog table '{tbl}' could not be verified ({kind})")

    for sch in refs["uc_schemas"]:
        checked.append(f"schema:{sch}")
        if not AUDIT_UC_SCHEMA_RE.fullmatch(sch) or ".." in sch:
            errors.append(
                f"Unity Catalog schema '{sch}' has invalid two-part identifier syntax (catalog.schema)"
            )
            continue
        try:
            _safe_get(f"/api/2.1/unity-catalog/schemas/{_url_quote(sch, safe='')}")
        except Exception as exc:
            kind = _classify_api_error(exc)
            if kind == "not_found":
                errors.append(f"Unity Catalog schema '{sch}' does not exist")
            else:
                warnings.append(f"Unity Catalog schema '{sch}' could not be verified ({kind})")

    for principal in refs["principals"]:
        checked.append(f"principal:{principal}")
        esc = principal.replace("\\", "\\\\").replace('"', '\\"')
        if _UUID_PRINCIPAL_RE.fullmatch(principal):
            scim_path = "/api/2.0/preview/scim/v2/ServicePrincipals"
            scim_query = {"filter": f'applicationId eq "{esc}"'}
        elif "@" in principal:
            scim_path = "/api/2.0/preview/scim/v2/Users"
            scim_query = {"filter": f'userName eq "{esc}"'}
        else:
            scim_path = "/api/2.0/preview/scim/v2/Groups"
            scim_query = {"filter": f'displayName eq "{esc}"'}
        try:
            resp = _safe_get(scim_path, scim_query)
            resources = resp.get("Resources") if isinstance(resp, dict) else None
            if not isinstance(resources, list) or len(resources) == 0:
                errors.append(f"principal '{principal}' was not found in this workspace")
        except Exception as exc:
            kind = _classify_api_error(exc)
            if kind == "not_found":
                errors.append(f"principal '{principal}' was not found in this workspace")
            else:
                warnings.append(f"principal '{principal}' could not be verified via SCIM ({kind})")

    return {"errors": errors, "warnings": warnings, "checked": checked}


# ---- drafting a change set on the admin's machine (the owner's option a, 2026-11-28; the kit-admin skill's change loop) ----

def read_tree(folder: Path, env: str, listing: bytes | None = None) -> Tree:
    """A local folder of inputs laid out as in the repo: a download of the installed inputs, or the admin's edited copy of it. Every
    file must be a regular one at an input path for `env`, and nothing may be a link. A top-level INPUTS is the applied folder's listing,
    never an input. A download keeps no executable bit, so a path the listing names takes its mode from it; any other path is 100755
    only for a task's executable file."""
    if folder.is_symlink() or not folder.is_dir():
        raise ChangeError(f"{folder} isn't a folder (a link to one isn't either)")
    modes = {}
    for n, line in enumerate((listing or b"").decode("utf-8").splitlines(), 1):
        parts = line.split(" ", 2)
        if len(parts) != 3 or parts[0] not in MODES or not SHA256.fullmatch(parts[1]):
            raise ChangeError(f"{folder}/INPUTS line {n} isn't `<mode> <sha256> <path>`: download the applied inputs again, whole")
        modes[parts[2]] = parts[0]
    tree: Tree = {}
    for top, dirs, files in os.walk(folder):  # links to folders are listed in dirs and never followed
        for name in sorted(dirs + files):
            item = Path(top) / name
            rel = item.relative_to(folder).as_posix()
            if item.is_symlink():
                raise ChangeError(f"{folder}/{rel} is a link")
            if name in dirs or rel == "INPUTS":
                continue
            if not item.is_file():
                raise ChangeError(f"{folder}/{rel} isn't a regular file")
            if root_of(rel, env) is None:
                raise ChangeError(f"{folder}/{rel} isn't an input path for {env} (config/{env}/'s four, evals/harbor/envs/{env}/, "
                                  "evals/harbor/tasks/<repo>/ or skills/<name>/v<N>/)")
            executable = item.stat().st_mode & 0o111 and root_of(rel, env) == "tasks"
            tree[rel] = (modes.get(rel) or ("100755" if executable else "100644"), item.read_bytes())
    return tree


def release_paths_of(release: Path) -> set[str]:
    """The paths a verified release folder holds, from its MANIFEST (`<git mode> <sha256> <path>` lines)."""
    return {line.split(" ", 2)[2] for line in (release / "MANIFEST").read_text(encoding="utf-8").splitlines() if line}


def draft(installed: Path, edited: Path, out: Path, *, env: str, change_id: str, base_release: str, tree_release: str,
          release_paths: set[str], installed_digest: str | None = None, note: str = "") -> dict:
    """A change set moving `installed` (the environment's applied inputs, as downloaded) to `edited` (a copy of it with the admin's
    edits), written to `out` as change.json and files/. Its YAML must be plain (check_plain_yaml), and it's read back by load_change
    and applied by apply_change against the release it's for, as cap-deploy will. What only the plan run checks: kit.yaml's rules and the
    suites (check_kit_yaml, check_inputs), which need Terraform's YAML reader. Returns what it drafted: the id, base, tree and each
    file's op."""
    if not CHANGE_ID.fullmatch(change_id or ""):
        raise ChangeError(f"--id {change_id!r} isn't a change set's id (letters, digits, '.', '_' or '-', at most 64)")
    for name, value in (("--base-release", base_release), ("--tree-release", tree_release)) + (
            (("--installed-digest", installed_digest),) if installed_digest is not None else ()):
        if not SHA256.fullmatch(value or ""):
            raise ChangeError(f"{name} {value!r} isn't a lowercase hex SHA-256")
    if out.exists() or out.is_symlink():
        raise ChangeError(f"{out} exists: a draft goes to a new folder")
    listing = (installed / "INPUTS").read_bytes() if (installed / "INPUTS").is_file() else None
    old = read_tree(installed, env, listing)
    if listing is not None and manifest(old) != listing:
        raise ChangeError(f"{installed} isn't what its INPUTS lists: download the applied inputs again, whole")
    if installed_digest is not None and digest(old) != installed_digest:
        raise ChangeError(f"{installed} gives inputs digest {digest(old)[:12]}, and the install record names {installed_digest[:12]}: "
                          "download the inputs the record names")
    new = read_tree(edited, env, listing)
    files = []
    for path in sorted(set(old) | set(new)):
        if path not in new:
            files.append({"path": path, "op": "delete"})
        elif path not in old or old[path] != new[path]:
            files.append({"path": path, "op": "add" if path not in old else "modify", "mode": new[path][0],
                          "sha256": hashlib.sha256(new[path][1]).hexdigest()})
    if not files and tree_release == base_release:  # the same inputs on another release is an upgrade alone, and drafts
        raise ChangeError(f"{edited} is the installed inputs unchanged: there's nothing to draft")
    plain = [f"{path}: {problem}" for path, (_, data) in sorted(new.items())  # cap-deploy's own first check of the overlaid YAML
             if (path.endswith(".yaml") or path.endswith(".yml")) and root_of(path, env) in ("config", "envs", "bundles")
             for problem in check_plain_yaml(data.decode("utf-8", "replace"))]
    if plain:
        raise ChangeError("YAML that isn't plain (quote every value): " + "; ".join(plain[:5]))
    json_inv = [f"{path}: {problem}" for path, (_, data) in sorted(new.items())
                if path.endswith(".json") and root_of(path, env) == "config"
                for problem in check_config_invisible_unicode(data.decode("utf-8", "replace"))]
    if json_inv:
        raise ChangeError("config JSON holds invisible Unicode: " + "; ".join(json_inv[:5]))
    bad_receipts = [
        f"{path}: {problem}"
        for path, (_, data) in sorted(new.items())
        if root_of(path, env) == "envs" and (rt := _proof_receipt(path.split("/")[4:])) is not None
        for problem in check_proof_receipt(data, expected_repo=rt[0], expected_slug=rt[1])
    ]
    if bad_receipts:
        raise ChangeError("invalid proof receipt JSON: " + "; ".join(bad_receipts[:5]))
    image_pins = [
        (path, slug, data)
        for path, (_, data) in sorted(new.items())
        if root_of(path, env) == "envs" and (slug := _image_pin(path.split("/")[4:])) is not None
    ]
    if image_pins:
        try:
            import yaml  # optional in stdlib CLI; full check_image_pin always runs in cap-draft-change & cap-deploy plan (load_yaml=terraform_yamldecode)
        except ImportError:
            yaml = None
        if yaml is not None:
            bad_images: list[str] = []
            for path, slug, data in image_pins:
                try:
                    doc = yaml.safe_load(data.decode("utf-8"))
                except Exception as error:
                    bad_images.append(f"{path}: invalid YAML ({type(error).__name__})")
                    continue
                bad_images += [f"{path}: {p}" for p in check_image_pin(doc, expected_slug=slug)]
            if bad_images:
                raise ChangeError("invalid environment image pin YAML: " + "; ".join(bad_images[:5]))
    body = {"format": FORMAT, "id": change_id, "env": env, "base": {"release": base_release, "inputs": digest(old)},
            "tree": {"release": tree_release, "inputs": digest(new)}, "files": files, **({"note": note} if note else {})}
    partial = out.with_name(out.name + ".partial")
    if partial.exists() or partial.is_symlink():
        raise ChangeError(f"{partial} exists, left by an earlier draft: delete it first")
    try:
        for f in files:
            if f["op"] != "delete":
                (partial / "files" / f["path"]).parent.mkdir(parents=True, exist_ok=True)
                (partial / "files" / f["path"]).write_bytes(new[f["path"]][1])
        partial.mkdir(exist_ok=True)
        (partial / "change.json").write_text(json.dumps(body, indent=1, sort_keys=True) + "\n", encoding="utf-8")
        change = load_change(partial, env)
        apply_change(old, base_release, change, tree_release, release_paths, env=env)
    except BaseException:
        shutil.rmtree(partial, ignore_errors=True)
        raise
    partial.rename(out)
    return {"id": change_id, "env": env, "base": [base_release, body["base"]["inputs"]], "tree": [tree_release, body["tree"]["inputs"]],
            "files": [f"{f['op']} {f['path']}" for f in files], **({"upgrade_only": True} if not files else {}), "folder": str(out)}


def main(argv: list[str] | None = None) -> int:
    import argparse

    p = argparse.ArgumentParser(prog="changes.py", description="Draft a change set from the installed inputs and an edited copy of them")
    sub = p.add_subparsers(dest="command", required=True)
    d = sub.add_parser("draft", help="write change.json and files/ to a new folder, checked as cap-deploy will check them")
    d.add_argument("--env", required=True, help="The environment: config/<env>/")
    d.add_argument("--id", required=True, help="The change set's id, and its folder's name in cap_ops/changes/")
    d.add_argument("--installed", required=True, type=Path, help="The installed inputs, downloaded: the applied folder, or version 0's")
    d.add_argument("--installed-digest", help="The install record's inputs_digest, when it names one")
    d.add_argument("--edited", required=True, type=Path, help="A copy of --installed with the edits made")
    d.add_argument("--base-release", required=True, help="The install record's release")
    d.add_argument("--tree-release", help="The release the change moves to (default: --base-release, an inputs-only change)")
    d.add_argument("--release", required=True, type=Path, help="That release's verified folder, whose MANIFEST lists its own paths")
    d.add_argument("--note", default="", help="One line on what the change is for")
    d.add_argument("--out", required=True, type=Path, help="A new local folder for the draft")
    a = p.parse_args(argv)
    try:
        summary = draft(a.installed, a.edited, a.out, env=a.env, change_id=a.id, base_release=a.base_release,
                        tree_release=a.tree_release or a.base_release, release_paths=release_paths_of(a.release),
                        installed_digest=a.installed_digest, note=a.note)
    except (ValueError, OSError) as error:  # ChangeError and UnicodeDecodeError are ValueErrors
        print(f"changes.py: {error}", file=sys.stderr)
        return 1
    print(json.dumps(summary, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
