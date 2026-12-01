"""Apply-time Unity Catalog skill validation and publishing for cap-deploy (Ext 5).

Runs inside cap-deploy (`run_as: cap-ci`, which owns `<catalog>.cap_skills_beta` and `<catalog>.cap_skills_stable`)
with Python 3.10+ stdlib and `databricks-sdk==0.168.0` only (never importing `cap_harbor` or third-party YAML).

Verified `databricks-sdk==0.168.0` API surface:
- `client.ai_gateway.get_skill(name=f"skills/{catalog}.{schema}.{skill_id}") -> Skill`
  (`GET /api/2.1/unity-catalog/skills/{catalog}.{schema}.{skill_id}`; `Skill.finalize_time` is non-None once finalized).
- `client.ai_gateway.create_skill(skill=Skill(comment=...), parent=f"schemas/{catalog}.{schema}", skill_id=skill_id) -> Skill`
  (`POST /api/2.1/unity-catalog/skills?parent=schemas/{catalog}.{schema}&skill_id={skill_id}`).
- `client.files.upload(f"/Skills/{catalog}/{schema}/{skill_id}/{rel_path}", io.BytesIO(raw_bytes), overwrite=True)`
  (verified in `databricks/sdk/service/files.py` @ `databricks-sdk==0.168.0`: `FilesAPI.upload` calls
  `PUT /api/2.0/fs/files{_escape_multi_segment_path_parameter(file_path)}?overwrite=true`, where
  `_escape_multi_segment_path_parameter` is `urllib.parse.quote(param)`, preserving `/` path segments without
  rewriting `/Skills/...`).
- `client.files.list_directory_contents(f"/Skills/{catalog}/{schema}/{skill_id}") -> Iterator[DirectoryEntry]` and
  `client.files.download(f"/Skills/{catalog}/{schema}/{skill_id}/{rel_path}") -> DownloadResponse`
  (`GET /api/2.0/fs/directories/...` and `GET /api/2.0/fs/files/...`, used to verify that an already-finalized
  Unity Catalog skill matches on-disk content byte-for-byte before idempotently skipping).
- `client.ai_gateway.finalize_skill(name=f"skills/{catalog}.{schema}.{skill_id}") -> Skill`
  (`POST /api/2.1/unity-catalog/skills/{catalog}.{schema}.{skill_id}/finalize`).
- `client.ai_gateway.delete_skill(name=f"skills/{catalog}.{schema}.{skill_id}", etag=etag)`
  (`DELETE /api/2.1/unity-catalog/skills/{catalog}.{schema}.{skill_id}`).
"""
from __future__ import annotations

import io
import json
import os
import re
import stat
from dataclasses import dataclass
from pathlib import Path

from . import changes
from . import envelope

SKILL_SCHEMAS = frozenset({"cap_skills_stable", "cap_skills_beta"})
SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
SKILL_VERSION_RE = re.compile(r"^v[1-9][0-9]*$")
SKILL_FILE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

MAX_SKILL_FILE_BYTES = 256 * 1024
MAX_SKILL_TOTAL_BYTES = 2 * 1024 * 1024
MAX_SKILL_FILES = 32
MAX_SKILL_PATH_DEPTH = 4
MAX_SKILL_DESCRIPTION_CHARS = 512

ENVELOPE_STAGE = "terraform"
ENVELOPE_PREFIX = "skills."

ALLOWED_SKILL_INVISIBLE_CHARS = changes.ALLOWED_SKILL_INVISIBLE_CHARS
escape_skill_invisible_text = changes.escape_skill_invisible_text
is_skill_invisible_char = changes.is_skill_invisible_char
skill_content_sha256 = changes.skill_content_sha256
_COMMENT_SHA256_RE = re.compile(r"\bsha256:([0-9a-f]{64})\b")


class SkillPublishError(ValueError):
    """A skill validation, envelope, state, or Unity Catalog publish refusal with a plain reason."""


@dataclass(frozen=True)
class ValidatedSkillBundle:
    name: str
    version: str
    source_dir: str  # "skills/<name>/v<N>/"
    files: tuple[tuple[str, bytes], ...]  # sorted (rel_path, raw_bytes), with "SKILL.md" at bundle root
    total_bytes: int
    description: str
    content_sha256: str = ""


@dataclass(frozen=True)
class PlannedSkillPublish:
    fqn: str  # "<catalog>.<schema>.<name>-v<N>"
    catalog: str
    schema: str
    skill_id: str  # "<name>-v<N>"
    bundle: ValidatedSkillBundle

    @property
    def content_sha256(self) -> str:
        return self.bundle.content_sha256


def format_published_skill(
    fqn: str,
    content_sha256: str,
    files: list[tuple[str, bytes]] | tuple[tuple[str, bytes], ...] | None = None,
) -> str:
    """Human-readable publish summary line naming the skill FQN, its deterministic SHA-256 content digest,
    and any `<U+XXXX>` escaped invisible-Unicode warning."""
    safe_fqn = escape_skill_invisible_text(fqn, inline=True)
    base = f"published {envelope_key(safe_fqn)} (sha256:{content_sha256})"
    if files:
        inv_flag = changes.skill_invisible_flag(files, include_path=True)
        if inv_flag:
            return f"{base} [{inv_flag}]"
    return base


def envelope_key(fqn: str) -> str:
    return f"{ENVELOPE_PREFIX}{fqn}"


def envelope_pairs(planned: list[PlannedSkillPublish]) -> list[tuple[str, str]]:
    return sorted((envelope_key(item.fqn), "create") for item in planned)


def parse_skill_fqn(fqn: object, expected_catalog: str) -> tuple[str, str, str, str, str]:
    """Validate `<catalog>.<cap_skills_stable|cap_skills_beta>.<name>-v<N>` and return
    `(catalog, schema, skill_id, name, version_tag)`."""
    if type(fqn) is not str or not fqn or fqn.strip() != fqn or _find_forbidden_skill_char(fqn, allow_newlines_and_tabs=False) is not None:
        raise SkillPublishError(f"coding-agent-config.json skills.names entry {fqn!r} must be a non-empty plain string")
    parts = fqn.split(".")
    if len(parts) != 3 or any(not p or len(p) > 255 for p in parts):
        raise SkillPublishError(
            f"coding-agent-config.json skills.names entry {fqn!r} must match '<catalog>.<schema>.<name>-v<N>'"
        )
    cat, schema, skill_id = parts
    if cat != expected_catalog:
        raise SkillPublishError(
            f"skill {fqn!r} targets catalog {cat!r}, expected kit.yaml catalog {expected_catalog!r}"
        )
    if schema not in SKILL_SCHEMAS:
        raise SkillPublishError(
            f"skill {fqn!r} targets schema {schema!r}; allowed schemas are {', '.join(sorted(SKILL_SCHEMAS))}"
        )
    if "-v" not in skill_id:
        raise SkillPublishError(
            f"skill {fqn!r} identifier {skill_id!r} must match '<name>-v<N>' (e.g. 'release-notes-v1')"
        )
    name, ver_digits = skill_id.rsplit("-v", 1)
    version_tag = f"v{ver_digits}"
    if not SKILL_NAME_RE.fullmatch(name):
        raise SkillPublishError(
            f"skill {fqn!r} name {name!r} must match {SKILL_NAME_RE.pattern}"
        )
    if not SKILL_VERSION_RE.fullmatch(version_tag):
        raise SkillPublishError(
            f"skill {fqn!r} version {version_tag!r} must match {SKILL_VERSION_RE.pattern}"
        )
    return cat, schema, skill_id, name, version_tag


def _load_json_object(raw: bytes, where: str) -> dict:
    def _no_dups(pairs: list[tuple[str, object]]) -> dict[str, object]:
        out: dict[str, object] = {}
        for k, v in pairs:
            if k in out:
                raise SkillPublishError(f"{where} repeats JSON key {k!r}")
            out[k] = v
        return out

    try:
        text = raw.decode("utf-8", errors="strict")
        parsed = json.loads(text, object_pairs_hook=_no_dups)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise SkillPublishError(f"{where} isn't valid UTF-8 JSON ({type(exc).__name__})") from None
    if type(parsed) is not dict:
        raise SkillPublishError(f"{where} must be a JSON object")
    return parsed


def _parse_skills_names_from_config(cfg: dict, where: str, expected_catalog: str) -> list[tuple[str, str, str, str, str, str]]:
    skills_obj = cfg.get("skills")
    if skills_obj is None:
        return []
    if type(skills_obj) is not dict:
        raise SkillPublishError(f"{where}: 'skills' must be a JSON object")
    names = skills_obj.get("names")
    if names is None:
        return []
    if type(names) is not list:
        raise SkillPublishError(f"{where}: 'skills.names' must be a list of skill FQNs")
    seen: set[str] = set()
    parsed: list[tuple[str, str, str, str, str, str]] = []
    for raw_fqn in names:
        cat, schema, skill_id, name, version_tag = parse_skill_fqn(raw_fqn, expected_catalog)
        assert isinstance(raw_fqn, str)
        if raw_fqn in seen:
            raise SkillPublishError(f"{where}: duplicate skill {raw_fqn!r} in skills.names")
        seen.add(raw_fqn)
        parsed.append((raw_fqn, cat, schema, skill_id, name, version_tag))
    return sorted(parsed, key=lambda item: item[0])


def has_configured_skills(kit_root: Path, env: str) -> bool:
    """Return True if `config/<env>/coding-agent-config.json` declares non-empty `skills.names` (or an invalid `skills` block)."""
    cfg_path = kit_root / "config" / env / "coding-agent-config.json"
    if cfg_path.is_symlink() or not cfg_path.is_file():
        return False
    try:
        doc = json.loads(cfg_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return False
    if type(doc) is not dict or doc.get("skills") is None:
        return False
    skills_obj = doc["skills"]
    if type(skills_obj) is not dict:
        return True
    names = skills_obj.get("names")
    if names is None:
        return False
    return type(names) is not list or len(names) > 0


def extract_configured_skills(kit_root: Path, env: str, expected_catalog: str) -> list[tuple[str, str, str, str, str, str]]:
    """Read `<kit_root>/config/<env>/coding-agent-config.json` and return validated
    `(fqn, catalog, schema, skill_id, name, version_tag)` entries sorted by FQN."""
    rel = f"config/{env}/coding-agent-config.json"
    cfg_path = _check_no_symlink_path(kit_root, ("config", env, "coding-agent-config.json"))
    raw = _read_regular_bytes(cfg_path, changes.FILE_MAX, rel)
    cfg = _load_json_object(raw, rel)
    return _parse_skills_names_from_config(cfg, rel, expected_catalog)


def _check_no_symlink_path(kit_root: Path, parts: tuple[str, ...]) -> Path:
    if kit_root.is_symlink() or not kit_root.is_dir():
        raise SkillPublishError(f"kit root {kit_root} isn't a non-symlink directory")
    cur = kit_root
    for part in parts:
        if not part or part in (".", "..") or "/" in part or "\\" in part:
            raise SkillPublishError(f"invalid path segment {part!r}")
        cur = cur / part
        if cur.is_symlink():
            raise SkillPublishError(f"{'/'.join(parts)}: symlink is forbidden ({cur.relative_to(kit_root)})")
    try:
        cur.resolve().relative_to(kit_root.resolve())
    except ValueError:
        raise SkillPublishError(f"{'/'.join(parts)} escapes kit root") from None
    return cur


def _read_regular_bytes(path: Path, max_bytes: int, label: str) -> bytes:
    if path.is_symlink():
        raise SkillPublishError(f"{label}: symlink is forbidden")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        raise SkillPublishError(f"{label} can't be opened ({type(exc).__name__})") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise SkillPublishError(f"{label} isn't a regular file")
        with os.fdopen(fd, "rb") as handle:
            fd = -1
            data = handle.read(max_bytes + 1)
    except OSError as exc:
        raise SkillPublishError(f"{label} can't be read ({type(exc).__name__})") from None
    finally:
        if fd >= 0:
            os.close(fd)
    if len(data) > max_bytes:
        raise SkillPublishError(f"{label} exceeds maximum file size of {max_bytes} bytes")
    return data


def _validate_rel_segments(rel_posix: str, where: str, *, max_depth: int) -> None:
    if not rel_posix or rel_posix.startswith("/") or "\\" in rel_posix:
        raise SkillPublishError(f"{where}: invalid relative path {rel_posix!r}")
    segs = rel_posix.split("/")
    if len(segs) > max_depth:
        raise SkillPublishError(f"{where}: path {rel_posix!r} exceeds maximum depth of {max_depth}")
    for seg in segs:
        if (
            not seg
            or seg in (".", "..")
            or ".." in seg
            or seg.startswith("-")
            or seg.lower() == ".git"
            or not SKILL_FILE_SEGMENT_RE.fullmatch(seg)
        ):
            raise SkillPublishError(f"{where}: invalid path segment {seg!r} in {rel_posix!r}")


def _is_variation_selector(cp: int) -> bool:
    return (
        0xFE00 <= cp <= 0xFE0F
        or 0xE0100 <= cp <= 0xE01EF
        or 0x180B <= cp <= 0x180D
        or cp == 0x180F
    )


def _is_forbidden_skill_invisible_char(ch: str, cp: int | None = None) -> bool:
    """Single-codepoint skill-text refusal predicate (ignoring context-sensitive VS runs; tab/LF allowed in multiline):
    REFUSE C0 (`<= 0x001F` except `0x09`/`0x0A`), DEL (`0x007F`), C1 (`0x0080..0x009F`), `U+2028`, `U+2029`,
    BOM (`U+FEFF`), bidi (`U+202A..U+202E`, `U+2066..U+2069`), Unicode Tags (`U+E0000..U+E007F`), and `Co`
    (`U+E000..U+F8FF`, `U+F0000..U+FFFFD`, `U+100000..U+10FFFD`)."""
    if cp is None:
        cp = ord(ch)
    if cp in (0x09, 0x0A):
        return False
    return (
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
    )


def _find_forbidden_skill_char(text: str, *, allow_newlines_and_tabs: bool = True) -> tuple[str, int] | None:
    """Return `(U+XXXX, 1_based_line)` for the first forbidden control/invisible/PUA char or VS run, or `None`.

    Unified skill-text invisible-character rule (identical to `evals/harbor/cap_harbor/draft_change.py:_find_forbidden_skill_char`):
    - REFUSE: C0 controls (`<= 0x001F`, except tab `0x09` and LF `0x0A` when allowed), DEL (`0x007F`),
      C1 (`0x0080..0x009F`, incl. NEL `U+0085`), `U+2028`, `U+2029`, BOM (`U+FEFF`), bidi embedding/override
      (`U+202A..U+202E`) and bidi isolates (`U+2066..U+2069`), Unicode Tags (`U+E0000..U+E007F`), Private-Use `Co`
      (`U+E000..U+F8FF`, `U+F0000..U+FFFFD`, `U+100000..U+10FFFD`), and variation-selector runs (`>= 2` consecutive
      or `> 4` per line across `U+FE00..U+FE0F`, `U+E0100..U+E01EF`, `U+180B..U+180D`, `U+180F`).
    - ALLOW: All other `Cf` / `Default_Ignorable` characters (`ZWJ` `U+200D`, `ZWNJ` `U+200C`, `LRM` `U+200E`,
      `RLM` `U+200F`, `ZWSP` `U+200B`, `WJ` `U+2060`, `SHY` `U+00AD`, `U+061C`, `U+2061..U+2064`, `U+206A..U+206F`,
      `U+FFF9..U+FFFB`, `U+180E`, single `VS16` `U+FE0F`, `CGJ` `U+034F`, Hangul fillers `U+3164`/`U+FFA0`/`U+1160`),
      which approval and publish surfaces escape visibly as `<U+XXXX>`.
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
        if cp == 0x09 or _is_forbidden_skill_invisible_char(ch, cp):
            return f"U+{cp:04X}", line
        if _is_variation_selector(cp):
            consecutive_vs += 1
            line_vs_count += 1
            if consecutive_vs >= 2 or line_vs_count > 4:
                return f"U+{cp:04X}", line
        else:
            consecutive_vs = 0
    return None


def validate_skill_text_bytes(raw_bytes: bytes, label: str) -> str:
    """Validate that `raw_bytes` is non-empty, bounded, UTF-8 text passing `_find_forbidden_skill_char`."""
    if len(raw_bytes) == 0:
        raise SkillPublishError(f"{label}: skill file cannot be empty")
    if len(raw_bytes) > MAX_SKILL_FILE_BYTES:
        raise SkillPublishError(
            f"{label}: file size ({len(raw_bytes)} bytes) exceeds maximum of {MAX_SKILL_FILE_BYTES} bytes"
        )
    if b"\x00" in raw_bytes:
        raise SkillPublishError(f"{label}: binary NUL bytes are forbidden in skill files")
    try:
        text = raw_bytes.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        raise SkillPublishError(f"{label}: binary or non-UTF-8 content is forbidden in skill files") from None
    bad_char = _find_forbidden_skill_char(text, allow_newlines_and_tabs=True)
    if bad_char is not None:
        codepoint, line_no = bad_char
        cp = int(codepoint[2:], 16)
        if cp <= 0x001F or cp == 0x007F or 0x0080 <= cp <= 0x009F or cp in (0x2028, 0x2029):
            raise SkillPublishError(
                f"{label} line {line_no}: CR/CRLF and control characters other than \\n and \\t ({codepoint}) "
                "are forbidden in skill files"
            )
        if _is_variation_selector(cp):
            raise SkillPublishError(
                f"{label} line {line_no}: forbidden variation-selector run at {codepoint} "
                "(at most 1 consecutive and 4 per line allowed) in skill file"
            )
        raise SkillPublishError(
            f"{label} line {line_no}: forbidden Unicode character {codepoint} "
            "(BOM, bidi override/isolate, Tag, or Private-Use Co) in skill file"
        )
    if not text.strip():
        raise SkillPublishError(f"{label}: skill file cannot be whitespace-only")
    return text


def _unquote_yaml_scalar(raw_val: str, line_no: int, key: str) -> str:
    if not raw_val:
        raise SkillPublishError(f"SKILL.md frontmatter line {line_no}: key {key!r} has an empty value")
    if raw_val[0] == '"':
        # Strip optional trailing comment after closing double quote.
        i = 1
        while i < len(raw_val):
            if raw_val[i] == "\\":
                i += 2
                continue
            if raw_val[i] == '"':
                rest = raw_val[i + 1 :].strip(" \t")
                if rest and not rest.startswith("#"):
                    raise SkillPublishError(
                        f"SKILL.md frontmatter line {line_no}: unexpected trailing tokens after quoted {key!r}"
                    )
                try:
                    val = json.loads(raw_val[: i + 1])
                except json.JSONDecodeError:
                    raise SkillPublishError(
                        f"SKILL.md frontmatter line {line_no}: invalid double-quoted string for {key!r}"
                    ) from None
                if type(val) is not str:
                    raise SkillPublishError(f"SKILL.md frontmatter line {line_no}: {key!r} must be a string")
                return val
            i += 1
        raise SkillPublishError(f"SKILL.md frontmatter line {line_no}: unclosed double quote for {key!r}")
    if raw_val[0] == "'":
        i = 1
        chars: list[str] = []
        while i < len(raw_val):
            if raw_val[i] == "'" and raw_val[i + 1 : i + 2] == "'":
                chars.append("'")
                i += 2
                continue
            if raw_val[i] == "'":
                rest = raw_val[i + 1 :].strip(" \t")
                if rest and not rest.startswith("#"):
                    raise SkillPublishError(
                        f"SKILL.md frontmatter line {line_no}: unexpected trailing tokens after quoted {key!r}"
                    )
                return "".join(chars)
            chars.append(raw_val[i])
            i += 1
        raise SkillPublishError(f"SKILL.md frontmatter line {line_no}: unclosed single quote for {key!r}")
    if raw_val[0] in "[{|>&*!":
        raise SkillPublishError(
            f"SKILL.md frontmatter line {line_no}: {key!r} must be a plain or quoted single-line string"
        )
    # Plain unquoted scalar: strip `# ...` comment if preceded by whitespace, and forbid unquoted `: `.
    clean = raw_val
    for idx, ch in enumerate(raw_val):
        if ch == "#" and idx > 0 and raw_val[idx - 1] in (" ", "\t"):
            clean = raw_val[:idx].rstrip(" \t")
            break
    for idx, ch in enumerate(clean):
        if ch == ":" and clean[idx + 1 : idx + 2] in ("", " ", "\t"):
            raise SkillPublishError(
                f"SKILL.md frontmatter line {line_no}: unquoted ': ' in {key!r}; quote the value"
            )
    return clean


def validate_skill_frontmatter(text: str, *, expected_name: str, label: str = "SKILL.md") -> dict[str, str]:
    """Validate `SKILL.md` frontmatter using `changes.check_plain_yaml` + stdlib plain-mapping parser."""
    if not text.startswith("---\n"):
        raise SkillPublishError(f"{label}: must start with '---\\n' YAML frontmatter")
    close_idx = text.find("\n---\n", 3)
    if close_idx == -1:
        raise SkillPublishError(f"{label}: missing closing '\\n---\\n' frontmatter delimiter before markdown body")
    frontmatter_text = text[4:close_idx]
    body_text = text[close_idx + 5 :]
    if not body_text.strip():
        raise SkillPublishError(f"{label}: markdown body after frontmatter cannot be empty")

    if problems := changes.check_plain_yaml(frontmatter_text):
        raise SkillPublishError(f"{label} frontmatter isn't plain YAML: {'; '.join(problems)}")

    mapping: dict[str, str] = {}
    for line_no, raw_line in enumerate(frontmatter_text.split("\n"), 2):
        stripped = raw_line.strip(" \t")
        if not stripped or stripped.startswith("#"):
            continue
        if raw_line[0] in (" ", "\t", "-"):
            raise SkillPublishError(
                f"{label} frontmatter line {line_no}: expected top-level 'key: value' mapping entry"
            )
        sep = -1
        for idx, ch in enumerate(raw_line):
            if ch == ":" and raw_line[idx + 1 : idx + 2] in ("", " ", "\t"):
                sep = idx
                break
        if sep <= 0:
            raise SkillPublishError(f"{label} frontmatter line {line_no}: expected 'key: value'")
        key = raw_line[:sep].strip(" \t")
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]*", key):
            raise SkillPublishError(f"{label} frontmatter line {line_no}: invalid key {key!r}")
        if key in mapping:
            raise SkillPublishError(f"{label} frontmatter line {line_no}: duplicate key {key!r}")
        raw_val = raw_line[sep + 1 :].strip(" \t")
        mapping[key] = _unquote_yaml_scalar(raw_val, line_no, key)

    allowed = {"name", "description"}
    if missing := sorted(allowed - set(mapping)):
        raise SkillPublishError(f"{label} frontmatter missing required field(s): {', '.join(missing)}")
    if extra := sorted(set(mapping) - allowed):
        raise SkillPublishError(f"{label} frontmatter has unsupported field(s): {', '.join(extra)}")

    fm_name = mapping["name"]
    if not SKILL_NAME_RE.fullmatch(fm_name):
        raise SkillPublishError(f"{label} frontmatter name {fm_name!r} must match {SKILL_NAME_RE.pattern}")
    if fm_name != expected_name:
        raise SkillPublishError(
            f"{label} frontmatter name {fm_name!r} doesn't match skill folder name {expected_name!r}"
        )

    fm_desc = mapping["description"].strip()
    if not fm_desc:
        raise SkillPublishError(f"{label} frontmatter description cannot be empty")
    bad_desc = _find_forbidden_skill_char(fm_desc, allow_newlines_and_tabs=False)
    if bad_desc is not None:
        codepoint, _ = bad_desc
        raise SkillPublishError(
            f"{label} frontmatter description must be single-line plain text (forbidden character {codepoint})"
        )
    if len(fm_desc) > MAX_SKILL_DESCRIPTION_CHARS:
        raise SkillPublishError(
            f"{label} frontmatter description ({len(fm_desc)} chars) exceeds maximum of "
            f"{MAX_SKILL_DESCRIPTION_CHARS} characters"
        )
    return {"name": fm_name, "description": fm_desc}


def _build_validated_bundle(
    name: str,
    version_tag: str,
    raw_entries: dict[str, bytes],
    raw_dirs: set[str],
) -> ValidatedSkillBundle:
    """Normalize either `skills/<name>/v<N>/<name>/SKILL.md` (canonical Harbor/kit layout) or
    `skills/<name>/v<N>/SKILL.md` into bundle-root relative paths with `SKILL.md` at root."""
    where = f"skills/{name}/{version_tag}"
    if not SKILL_NAME_RE.fullmatch(name):
        raise SkillPublishError(f"{where}: invalid skill name {name!r}")
    if not SKILL_VERSION_RE.fullmatch(version_tag):
        raise SkillPublishError(f"{where}: invalid skill version {version_tag!r}")
    if not raw_entries:
        raise SkillPublishError(f"{where}/ contains no files (missing SKILL.md)")

    has_nested_md = f"{name}/SKILL.md" in raw_entries
    has_root_md = "SKILL.md" in raw_entries
    if has_nested_md and has_root_md:
        raise SkillPublishError(f"{where}/ has both SKILL.md and {name}/SKILL.md; keep one bundle root")
    if has_nested_md:
        prefix = f"{name}/"
        outside_files = sorted(rel for rel in raw_entries if not rel.startswith(prefix))
        outside_dirs = sorted(d for d in raw_dirs if d != name and not d.startswith(prefix))
        if outside_files or outside_dirs:
            stray = (outside_files + outside_dirs)[0]
            raise SkillPublishError(f"{where}/ contains stray entry {stray!r} outside bundle folder {name}/")
        bundle_raw = {rel[len(prefix) :]: data for rel, data in raw_entries.items()}
        bundle_dirs = {d[len(prefix) :] for d in raw_dirs if d.startswith(prefix)}
    elif has_root_md:
        bundle_raw = dict(raw_entries)
        bundle_dirs = set(raw_dirs)
    else:
        raise SkillPublishError(f"{where}/ lacks SKILL.md (expected {where}/{name}/SKILL.md or {where}/SKILL.md)")

    file_parents = {"/".join(rel.split("/")[:i]) for rel in bundle_raw for i in range(1, rel.count("/") + 1)}
    if empty_dirs := sorted(bundle_dirs - file_parents):
        raise SkillPublishError(f"{where}/ holds empty directory {empty_dirs[0]!r}")

    if len(bundle_raw) > MAX_SKILL_FILES:
        raise SkillPublishError(
            f"{where}/ has {len(bundle_raw)} files; at most {MAX_SKILL_FILES} files are allowed per skill"
        )

    seen_lower: set[str] = set()
    validated_files: list[tuple[str, bytes]] = []
    total_bytes = 0
    description = ""
    for rel_path in sorted(bundle_raw):
        _validate_rel_segments(rel_path, where, max_depth=MAX_SKILL_PATH_DEPTH)
        lowered = rel_path.lower()
        if lowered in seen_lower:
            raise SkillPublishError(f"{where}/ contains case-colliding file path {rel_path!r}")
        seen_lower.add(lowered)
        data = bundle_raw[rel_path]
        total_bytes += len(data)
        if total_bytes > MAX_SKILL_TOTAL_BYTES:
            raise SkillPublishError(
                f"{where}/ total size ({total_bytes} bytes) exceeds maximum of {MAX_SKILL_TOTAL_BYTES} bytes"
            )
        file_label = f"{where}/{rel_path}"
        text = validate_skill_text_bytes(data, file_label)
        if rel_path == "SKILL.md":
            fm = validate_skill_frontmatter(text, expected_name=name, label=file_label)
            description = fm["description"]
        validated_files.append((rel_path, data))

    files_tuple = tuple(validated_files)
    return ValidatedSkillBundle(
        name=name,
        version=version_tag,
        source_dir=f"skills/{name}/{version_tag}/",
        files=files_tuple,
        total_bytes=total_bytes,
        description=description,
        content_sha256=skill_content_sha256(files_tuple),
    )


def validate_skill_source_dir(kit_root: Path, name: str, version_tag: str) -> ValidatedSkillBundle:
    """Independently re-validate `<kit_root>/skills/<name>/<version_tag>/` on disk (zero symlinks, zero `..`,
    strict UTF-8 text, size bounds, and plain-YAML `SKILL.md` frontmatter)."""
    if not SKILL_NAME_RE.fullmatch(name):
        raise SkillPublishError(f"invalid skill name {name!r}: must match {SKILL_NAME_RE.pattern}")
    if not SKILL_VERSION_RE.fullmatch(version_tag):
        raise SkillPublishError(f"invalid skill version {version_tag!r}: must match {SKILL_VERSION_RE.pattern}")
    where = f"skills/{name}/{version_tag}"
    version_dir = _check_no_symlink_path(kit_root, ("skills", name, version_tag))
    if not version_dir.exists() or not version_dir.is_dir():
        raise SkillPublishError(f"{where}/ does not exist in the release or applied inputs")

    def _walk_err(err: OSError) -> None:
        raise SkillPublishError(f"{where}/ can't be listed ({type(err).__name__})") from None

    raw_entries: dict[str, bytes] = {}
    raw_dirs: set[str] = set()
    kit_resolved = kit_root.resolve()
    for top, dirs, files in os.walk(version_dir, followlinks=False, onerror=_walk_err):
        top_p = Path(top)
        dirs.sort()
        files.sort()
        for dname in dirs:
            dpath = top_p / dname
            rel_d = dpath.relative_to(version_dir).as_posix()
            if dpath.is_symlink():
                raise SkillPublishError(f"{where}/{rel_d}: symlink is forbidden in skill directory")
            _validate_rel_segments(rel_d, where, max_depth=MAX_SKILL_PATH_DEPTH + 1)
            try:
                dpath.resolve().relative_to(kit_resolved)
            except ValueError:
                raise SkillPublishError(f"{where}/{rel_d} escapes kit root") from None
            raw_dirs.add(rel_d)
        for fname in files:
            fpath = top_p / fname
            rel_f = fpath.relative_to(version_dir).as_posix()
            if fpath.is_symlink():
                raise SkillPublishError(f"{where}/{rel_f}: symlink is forbidden in skill directory")
            _validate_rel_segments(rel_f, where, max_depth=MAX_SKILL_PATH_DEPTH + 1)
            try:
                fpath.resolve().relative_to(kit_resolved)
            except ValueError:
                raise SkillPublishError(f"{where}/{rel_f} escapes kit root") from None
            raw_entries[rel_f] = _read_regular_bytes(fpath, MAX_SKILL_FILE_BYTES, f"{where}/{rel_f}")

    return _build_validated_bundle(name, version_tag, raw_entries, raw_dirs)


def check_tree_skills(tree: changes.Tree, release_root: Path, env: str, expected_catalog: str) -> list[str]:
    """Offline pre-stage check for `planned_change`: validate `coding-agent-config.json` `skills.names` and each
    referenced `skills/<name>/v<N>/` bundle (either in `tree` overlay or `release_root`)."""
    cfg_key = f"config/{env}/coding-agent-config.json"
    if cfg_key not in tree:
        return []
    try:
        cfg = _load_json_object(tree[cfg_key][1], cfg_key)
        configured = _parse_skills_names_from_config(cfg, cfg_key, expected_catalog)
    except SkillPublishError as exc:
        return [str(exc)]
    problems: list[str] = []
    for _fqn, _cat, _schema, _skill_id, name, version_tag in configured:
        prefix = f"skills/{name}/{version_tag}/"
        overlay_files = {p[len(prefix) :]: data for p, (_, data) in tree.items() if p.startswith(prefix)}
        try:
            if overlay_files:
                _build_validated_bundle(name, version_tag, overlay_files, set())
            else:
                validate_skill_source_dir(release_root, name, version_tag)
        except SkillPublishError as exc:
            problems.append(str(exc))
    return problems


def _is_not_found(exc: BaseException) -> bool:
    from databricks.sdk.errors import NotFound

    if isinstance(exc, NotFound):
        return True
    code = getattr(exc, "error_code", None)
    if code in ("NOT_FOUND", "RESOURCE_DOES_NOT_EXIST"):
        return True
    status = getattr(exc, "http_status_code", None) or getattr(exc, "status_code", None)
    return status == 404 or str(status) == "404"


def _is_default_storage_501(exc: BaseException) -> bool:
    from databricks.sdk.errors import NotImplemented as SdkNotImplemented

    if isinstance(exc, SdkNotImplemented):
        return True
    if getattr(exc, "error_code", None) == "NOT_IMPLEMENTED":
        return True
    status = getattr(exc, "http_status_code", None) or getattr(exc, "status_code", None)
    if status == 501 or str(status) == "501":
        return True
    msg = str(exc).lower()
    return "not supported for this skill's storage location" in msg or "default storage" in msg


def _gap41_message(fqn: str, catalog: str, phase: str, *, cleanup_note: str | None = None) -> str:
    suffix = f" ({cleanup_note})" if cleanup_note else ""
    return (
        f"Unity Catalog skill {fqn} failed with HTTP 501 NOT_IMPLEMENTED while {phase} (gap 41): "
        f"Unity Catalog skill files cannot live on Databricks Default Storage. "
        f"Configure catalog {catalog!r} (or its cap_skills_stable and cap_skills_beta schemas) with customer-managed "
        f"storage backed by a Unity Catalog external location before publishing skills{suffix}"
    )


def _get_existing_skill(client, fqn: str, catalog: str):
    skill_resource = f"skills/{fqn}"
    try:
        return client.ai_gateway.get_skill(name=skill_resource)
    except Exception as exc:
        if _is_default_storage_501(exc):
            raise SkillPublishError(_gap41_message(fqn, catalog, "reading")) from None
        if _is_not_found(exc):
            return None
        raise SkillPublishError(
            f"Unity Catalog skill {skill_resource} can't be checked ({type(exc).__name__})"
        ) from None


def _refuse_preexisting_unfinalized(fqn: str) -> None:
    skill_resource = f"skills/{fqn}"
    raise SkillPublishError(
        f"Unity Catalog skill {skill_resource} already exists as an unfinalized shell (finalize_time is unset) "
        f"that this run did not create; cap-deploy refuses to overwrite or delete a pre-existing shell. "
        f"Inspect and remove it with `databricks ai-gateway delete-skill {skill_resource}`, then run again"
    )


def _read_published_skill_files(
    client, fqn: str, catalog: str, schema: str, skill_id: str
) -> tuple[tuple[str, bytes], ...] | None:
    """Read sorted `(rel_path, raw_bytes)` from `/Skills/{catalog}/{schema}/{skill_id}` via `client.files`.
    Returns `None` if the remote tree is missing or exceeds skill count/size/depth limits."""
    root_path = f"/Skills/{catalog}/{schema}/{skill_id}"
    collected: list[tuple[str, bytes]] = []
    total_bytes = 0

    def _walk_remote(rel_dir: str, depth: int) -> bool:
        nonlocal total_bytes
        if depth > MAX_SKILL_PATH_DEPTH + 1:
            return False
        dir_path = f"{root_path}/{rel_dir}" if rel_dir else root_path
        try:
            entries = list(client.files.list_directory_contents(dir_path))
        except Exception as exc:
            if _is_default_storage_501(exc):
                raise SkillPublishError(_gap41_message(fqn, catalog, "reading published files of")) from None
            if _is_not_found(exc) and not rel_dir:
                return False
            raise SkillPublishError(
                f"Unity Catalog skill skills/{fqn} is already finalized, and cap-deploy can't read the published version; "
                f"refusing ({dir_path} can't be listed: {type(exc).__name__})"
            ) from None
        for entry in sorted(entries, key=lambda e: (getattr(e, "name", None) or getattr(e, "path", None) or "")):
            raw_name = getattr(entry, "name", None)
            if not raw_name:
                raw_path = (getattr(entry, "path", None) or "").rstrip("/")
                raw_name = raw_path.rsplit("/", 1)[-1]
            if not raw_name:
                return False
            child_rel = f"{rel_dir}/{raw_name}" if rel_dir else raw_name
            if getattr(entry, "is_directory", False):
                if not _walk_remote(child_rel, depth + 1):
                    return False
                continue
            if len(collected) >= MAX_SKILL_FILES:
                return False
            fsize = getattr(entry, "file_size", None)
            if isinstance(fsize, int) and fsize > MAX_SKILL_FILE_BYTES:
                return False
            file_path = f"{root_path}/{child_rel}"
            try:
                dl = client.files.download(file_path)
                stream = getattr(dl, "contents", None)
                if stream is None:
                    return False
                try:
                    data = stream.read(MAX_SKILL_FILE_BYTES + 1)
                finally:
                    close_fn = getattr(stream, "close", None)
                    if callable(close_fn):
                        close_fn()
            except Exception as exc:
                if _is_default_storage_501(exc):
                    raise SkillPublishError(_gap41_message(fqn, catalog, "downloading published files of")) from None
                if _is_not_found(exc):
                    return False
                raise SkillPublishError(
                    f"Unity Catalog skill skills/{fqn} is already finalized, and cap-deploy can't read the published version; "
                    f"refusing ({file_path} can't be read: {type(exc).__name__})"
                ) from None
            if len(data) > MAX_SKILL_FILE_BYTES:
                return False
            total_bytes += len(data)
            if total_bytes > MAX_SKILL_TOTAL_BYTES:
                return False
            collected.append((child_rel, data))
        return True

    if not _walk_remote("", 1):
        return None
    return tuple(sorted(collected, key=lambda item: item[0]))


def _verify_finalized_skill_matches_bundle(
    client,
    existing,
    fqn: str,
    catalog: str,
    schema: str,
    skill_id: str,
    bundle: ValidatedSkillBundle,
) -> None:
    """Verify an already-finalized UC skill matches on-disk `bundle` byte-for-byte; refuse if unreadable or modified."""
    published_files = _read_published_skill_files(client, fqn, catalog, schema, skill_id)
    if not published_files:
        raise SkillPublishError(
            f"Unity Catalog skill skills/{fqn} is already finalized, and cap-deploy can't read the published version; "
            f"refusing to assume it matches {bundle.source_dir} (sha256:{bundle.content_sha256}). "
            f"Verify storage permissions on /Skills/{catalog}/{schema}/{skill_id} or publish a new version "
            f"(copy {bundle.source_dir} to the next v<N+1> folder and update coding-agent-config.json)"
        )
    published_sha = skill_content_sha256(published_files)
    comment_text = getattr(existing, "comment", None) or ""
    comment_match = _COMMENT_SHA256_RE.search(comment_text) if isinstance(comment_text, str) else None
    comment_sha = comment_match.group(1) if comment_match else None
    if (
        published_files != bundle.files
        or published_sha != bundle.content_sha256
        or (comment_sha is not None and comment_sha != bundle.content_sha256)
    ):
        shown_pub = published_sha or comment_sha
        raise SkillPublishError(
            f"Unity Catalog skill skills/{fqn} is already finalized with different content "
            f"(published sha256:{shown_pub}, on-disk {bundle.source_dir} sha256:{bundle.content_sha256}); "
            f"published skill versions cannot be overwritten or unpublished — "
            f"publish a new version (copy {bundle.source_dir} to the next v<N+1> folder and update coding-agent-config.json)"
        )


def plan_skills(
    client,
    kit_root: Path,
    env: str,
    expected_catalog: str,
    *,
    digests_out: dict[str, str] | None = None,
) -> tuple[list[PlannedSkillPublish], list[str]]:
    """Inspect `<kit_root>/config/<env>/coding-agent-config.json` `skills.names`, re-validate every referenced
    `skills/<name>/v<N>/` folder on disk, and query live UC via `get_skill`.
    Returns `(to_publish, already_published_fqns)`."""
    configured = extract_configured_skills(kit_root, env, expected_catalog)
    if not configured:
        return [], []
    validated = [
        (fqn, cat, schema, skill_id, validate_skill_source_dir(kit_root, name, version_tag))
        for fqn, cat, schema, skill_id, name, version_tag in configured
    ]
    to_publish: list[PlannedSkillPublish] = []
    already_published: list[str] = []
    for fqn, cat, schema, skill_id, bundle in validated:
        if digests_out is not None:
            digests_out[fqn] = bundle.content_sha256
        existing = _get_existing_skill(client, fqn, cat)
        if existing is not None:
            if getattr(existing, "finalize_time", None) is not None:
                _verify_finalized_skill_matches_bundle(client, existing, fqn, cat, schema, skill_id, bundle)
                already_published.append(fqn)
                continue
            _refuse_preexisting_unfinalized(fqn)
        to_publish.append(PlannedSkillPublish(fqn=fqn, catalog=cat, schema=schema, skill_id=skill_id, bundle=bundle))
    return to_publish, already_published


def publish_skills(
    client,
    kit_root: Path,
    env: str,
    expected_catalog: str,
    *,
    approved_envelope: dict | None,
    digests_out: dict[str, str] | None = None,
    lines_out: list[str] | None = None,
) -> tuple[list[str], list[str]]:
    """Publish unfinalized skills referenced by `coding-agent-config.json` `skills.names` to Unity Catalog.

    Enforces:
    1. Independent validation of `skills.names` (`catalog`, `schema` in `cap_skills_stable`/`cap_skills_beta`,
       `<name>-v<N>` regex) and `<kit_root>/skills/<name>/v<N>/` (no symlinks, no `..`, UTF-8 text without NUL/BOM/CR,
       size limits, and plain-YAML `SKILL.md` frontmatter).
    2. Live `get_skill` check:
       - finalized (`finalize_time` set): verify published `/Skills/...` content matches on-disk `bundle.content_sha256`
         byte-for-byte; idempotently skip if identical, or refuse with `"publish a new version"` if modified;
       - unfinalized (`finalize_time` unset): refuse without deleting a shell this run did not create;
       - missing (404 / `NotFound` / `ResourceDoesNotExist`): require `("skills.<fqn>", "create")` in
         `approved_envelope` (`terraform` stage), then `create_skill` -> `files.upload` -> `finalize_skill`,
         deleting the newly created shell on any upload/finalize failure.
    Returns `(published_fqns, already_published_fqns)`.
    """
    from databricks.sdk.service.catalog import Skill

    if not isinstance(approved_envelope, dict):
        raise SkillPublishError("apply requires an approved plan envelope before publishing Unity Catalog skills")
    approved_pairs = set(envelope.pairs_of(approved_envelope, ENVELOPE_STAGE) or [])

    configured = extract_configured_skills(kit_root, env, expected_catalog)
    if not configured:
        return [], []
    validated = [
        (fqn, cat, schema, skill_id, validate_skill_source_dir(kit_root, name, version_tag))
        for fqn, cat, schema, skill_id, name, version_tag in configured
    ]

    published: list[str] = []
    already_published: list[str] = []
    for fqn, cat, schema, skill_id, bundle in validated:
        if digests_out is not None:
            digests_out[fqn] = bundle.content_sha256
        existing = _get_existing_skill(client, fqn, cat)
        if existing is not None:
            if getattr(existing, "finalize_time", None) is not None:
                _verify_finalized_skill_matches_bundle(client, existing, fqn, cat, schema, skill_id, bundle)
                already_published.append(fqn)
                continue
            _refuse_preexisting_unfinalized(fqn)

        required_pair = (envelope_key(fqn), "create")
        if required_pair not in approved_pairs:
            raise SkillPublishError(
                f"refusing to publish Unity Catalog skill {fqn}: 'create {envelope_key(fqn)}' is not in the "
                "approved plan envelope"
            )

        skill_resource = f"skills/{fqn}"
        created_by_this_run = False
        etag: str | None = None
        try:
            created = client.ai_gateway.create_skill(
                skill=Skill(
                    comment=f"Published by cap-deploy ({env}) from {bundle.source_dir} (sha256:{bundle.content_sha256})"
                ),
                parent=f"schemas/{cat}.{schema}",
                skill_id=skill_id,
            )
        except Exception as exc:
            if _is_default_storage_501(exc):
                raise SkillPublishError(_gap41_message(fqn, cat, "creating")) from None
            raise SkillPublishError(
                f"failed to create Unity Catalog skill {skill_resource} ({type(exc).__name__})"
            ) from None

        created_by_this_run = True
        etag = getattr(created, "etag", None)

        phase = "uploading bundle files"
        try:
            # Verified against databricks-sdk==0.168.0 (databricks/sdk/service/files.py FilesAPI.upload):
            # FilesAPI.upload(file_path, contents, overwrite=True) sends
            # PUT /api/2.0/fs/files{urllib.parse.quote(file_path)}?overwrite=true, hitting
            # /api/2.0/fs/files/Skills/{catalog}/{schema}/{skill_id}/{rel_path} cleanly without rewriting the path.
            for rel_path, raw_bytes in bundle.files:
                upload_path = f"/Skills/{cat}/{schema}/{skill_id}/{rel_path}"
                client.files.upload(upload_path, io.BytesIO(raw_bytes), overwrite=True)
            phase = "finalizing"
            finalized = client.ai_gateway.finalize_skill(name=skill_resource)
            if getattr(finalized, "finalize_time", None) is None:
                raise SkillPublishError(
                    f"Unity Catalog skill {skill_resource} returned unset finalize_time after finalize_skill"
                )
        except Exception as exc:
            cleaned_up = False
            if created_by_this_run:
                try:
                    client.ai_gateway.delete_skill(name=skill_resource, etag=etag)
                    cleaned_up = True
                except Exception:
                    cleaned_up = False
            cleanup_note = (
                f"cleaned up unfinalized shell {skill_resource}"
                if cleaned_up
                else f"unfinalized shell {skill_resource} could not be deleted automatically; "
                f"run `databricks ai-gateway delete-skill {skill_resource}`"
            )
            if _is_default_storage_501(exc):
                raise SkillPublishError(_gap41_message(fqn, cat, phase, cleanup_note=cleanup_note)) from None
            if isinstance(exc, SkillPublishError):
                raise SkillPublishError(f"{exc} ({cleanup_note})") from None
            raise SkillPublishError(
                f"failed {phase} for Unity Catalog skill {skill_resource} ({type(exc).__name__}; {cleanup_note})"
            ) from None

        published.append(fqn)
        if lines_out is not None:
            lines_out.append(format_published_skill(fqn, bundle.content_sha256, bundle.files))

    return published, already_published
