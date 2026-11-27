"""Change sets, PR-10's format (docs/plan.md M17 Phase 3; the owner's go, 2026-11-27).

An environment's inputs are one tree of allowlisted paths, laid out as in the repo. A change set moves that tree from `base` to `tree`,
each a (release anchor, inputs digest) pair, where the digest is the SHA-256 of the tree's manifest in build_wheel.py's MANIFEST format.
These are pure functions: nothing here reads a workspace or a volume, and nothing they're given is run or imported. Overlay files are
data (the consumer list in plan.md): text is decoded, TOML parsed with tomllib, and anything else only hashed.

The allowlisted paths, for environment <env>:
- `config/<env>/**`: the four inputs and other data; never `identities.json`, the bootstrap's;
- `evals/harbor/envs/<env>/**`: the gate's inputs for the environment, `accepted.yaml` and `prices.yaml` (which `load_accepted` and
  `load_prices` read as data), plus own-work suites and profiles;
- `evals/harbor/tasks/<repo>/**`: own-work tasks;
- `skills/<name>/v<N>/**`.

Never `bundles/`, `infra/`, `ops/` or any other release path: code that runs as cap-ci comes from the release only.
"""
from __future__ import annotations

import hashlib
import json
import posixpath
import re
import tomllib
from dataclasses import dataclass
from pathlib import Path

FORMAT = 1
SHA256 = re.compile(r"[0-9a-f]{64}")
CHANGE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
NAME = re.compile(r"[a-z0-9][a-z0-9._-]*")
SKILL_VERSION = re.compile(r"v[0-9]+")
SEGMENT = re.compile(r"[A-Za-z0-9._@+-]+")
REQUIRED = ("kit.yaml", "coding-agent-config.json", "kill-switch.json", "client.json")
BOOTSTRAP_ONLY = {"identities.json"}
MODES = {"100644", "100755"}
FILE_MAX, CHANGE_MAX = 1 << 20, 20 << 20
OPS = {"add", "modify", "delete"}
# kit.yaml keys a change can't move: they name the install itself. Moving one would orphan or recreate everything (the owner's rule).
IMMUTABLE = ("catalog", "workspace_host", "workspace_id", "account_id", "kit_folder", "ci_client_id", "probe_client_id",
             "eval_client_id", "trial_client_id")
# Overlaid Harbor YAML (the owner's allowlist): what the kit's shipped suites use, minus `user_agent`, which only release suites may
# carry (a stated limit: an own-work suite can't have a simulated user yet). No `agents`, `import_path` or `kwargs` anywhere, since
# Harbor imports code named by an import_path (harbor/models/trial/config.py).
SUITE_KEYS = {"tasks", "datasets", "environment"}
TASK_KEYS = {"path", "name"}
DATASET_KEYS = {"name", "version", "task_names"}
ENVIRONMENT_KEYS = {"force_build"}
# gate.py load_profile's keys, kept equal by ops/tests.
PROFILE_KEYS = {"work_types", "anchors", "canaries", "max_context_increase", "max_initial_context_increase", "margin", "kind"}
# Where a suite's task paths may lead, from evals/harbor (the code folder the eval Jobs run in): the release's task folders, and the
# overlay's own.
TASK_ROOTS = ("evals/harbor/tasks/", "evals/kit-tests/tasks/")
SUITE_ROOTS = ("evals/harbor/suites/", "evals/kit-tests/suites/")
CODE_DIR = "evals/harbor"


class ChangeError(ValueError):
    """A change set that can't be applied, with the reason."""


Tree = dict[str, tuple[str, bytes]]  # path -> (git mode, bytes)


def root_of(path: str, env: str) -> str | None:
    """Which allowlisted root a path is under (config, envs, tasks or skills), or None. Plain relative segments only."""
    parts = path.split("/")
    if path.startswith("/") or any(not SEGMENT.fullmatch(p) or p in (".", "..") for p in parts):
        return None
    if parts[:2] == ["config", env] and len(parts) >= 3 and path != f"config/{env}/identities.json":
        return "config"
    if parts[:4] == ["evals", "harbor", "envs", env] and len(parts) >= 5:
        return "envs"
    if parts[:3] == ["evals", "harbor", "tasks"] and len(parts) >= 5 and NAME.fullmatch(parts[3]):
        return "tasks"
    if parts[0] == "skills" and len(parts) >= 4 and NAME.fullmatch(parts[1]) and SKILL_VERSION.fullmatch(parts[2]):
        return "skills"
    return None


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
    try:
        raw = json.loads((folder / "change.json").read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ChangeError(f"change.json can't be read ({type(error).__name__})") from None
    top = _exact(raw, {"format", "id", "env", "base", "tree", "files"}, {"note", "author"}, "change.json")
    if top["format"] != FORMAT:
        raise ChangeError(f"change.json is format {top['format']!r}; this cap-deploy reads format {FORMAT}")
    if not isinstance(top["id"], str) or not CHANGE_ID.fullmatch(top["id"]):
        raise ChangeError(f"change.json id {top['id']!r} isn't letters, digits, '.', '_' or '-' (at most 64)")
    if top["env"] != env:
        raise ChangeError(f"change.json is for environment {top['env']!r}, and this run is {env!r}")
    if not isinstance(top["files"], list) or not top["files"]:
        raise ChangeError("change.json lists no files")
    if not all(isinstance(top.get(k, ""), str) for k in ("note", "author")):
        raise ChangeError("change.json's note and author are text")
    files_dir, seen, total, changes = folder / "files", set(), 0, []
    for i, entry in enumerate(top["files"]):
        where = f"change.json files[{i}]"
        op = entry.get("op") if isinstance(entry, dict) else None
        if op not in OPS:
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
        if f["mode"] not in MODES or (f["mode"] == "100755" and root_of(path, env) != "tasks"):
            raise ChangeError(f"{where}: mode {f['mode']!r}: 100644, or 100755 for a task's own scripts")
        if not isinstance(f["sha256"], str) or not SHA256.fullmatch(f["sha256"]):
            raise ChangeError(f"{where}: sha256 is a lowercase hex SHA-256")
        source = files_dir / path
        _regular(source, folder)
        data = source.read_bytes()
        if len(data) > FILE_MAX:
            raise ChangeError(f"{path} is {len(data)} bytes; a change set's file is at most {FILE_MAX}")
        total += len(data)
        if hashlib.sha256(data).hexdigest() != f["sha256"]:
            raise ChangeError(f"files/{path} isn't the file change.json lists (its SHA-256 differs)")
        if root_of(path, env) in ("config", "envs"):
            try:
                data.decode("utf-8")
            except UnicodeDecodeError:
                raise ChangeError(f"{path} isn't UTF-8 text, which every file under config/ and envs/ is") from None
        changes.append(FileChange(path, op, f["mode"], data))
    if total > CHANGE_MAX:
        raise ChangeError(f"the change set's files are {total} bytes; a change set is at most {CHANGE_MAX}")
    listed = {c.path for c in changes if c.op != "delete"}
    present = {p.relative_to(files_dir).as_posix() for p in files_dir.rglob("*") if not p.is_dir() or p.is_symlink()} \
        if files_dir.exists() else set()
    if extra := sorted(present - listed):
        raise ChangeError(f"files/ holds what change.json doesn't list for adding or modifying: {', '.join(extra[:5])}")
    return Change(top["id"], env, _pair(top["base"], "change.json base"), _pair(top["tree"], "change.json tree"), tuple(changes),
                  top.get("note", ""))


def apply_change(applied: Tree, applied_release: str, change: Change, release_paths: set[str]) -> Tree:
    """The inputs tree after the change, refused unless it starts from exactly what's applied and ends at exactly its `tree`.
    release_paths are the release's own files: an overlay path may never shadow one, nor add into a task or skill folder the release
    already has (the release's own tasks and skills stay the release's)."""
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
    missing = [r for r in REQUIRED if f"config/{change.env}/{r}" not in new]
    if missing:
        raise ChangeError(f"the change leaves out required inputs: {', '.join(missing)}")
    if clash := overlay_clashes(set(new), release_paths, change.env):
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


def check_kit_yaml(old: dict, new: dict) -> list[str]:
    """kit.yaml keys a change can't move (parsed, as Terraform's yamldecode gives them): each a refusal naming the key."""
    return [f"kit.yaml {key} can't change after install ({old.get(key)!r} to {new.get(key)!r}): remove the install and reinstall"
            for key in IMMUTABLE if old.get(key) != new.get(key)]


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
                for k in sorted(set(doc) - SUITE_KEYS)]
    for i, t in enumerate(doc.get("tasks") or []):
        if not isinstance(t, dict) or set(t) - TASK_KEYS or not set(t) & TASK_KEYS:
            problems.append(f"tasks[{i}] has a path, a name (a registry task), or both, and nothing else")
            continue
        if "name" in t and not isinstance(t["name"], str):
            problems.append(f"tasks[{i}].name is text")
        if "path" in t and (why := _task_path(t["path"], overlay, release_paths)):
            problems.append(f"tasks[{i}].path {why}")
    if "tasks" in doc and not isinstance(doc["tasks"], list):
        problems.append("tasks is a list")
    for i, d in enumerate(doc.get("datasets") or []):
        if not isinstance(d, dict) or set(d) - DATASET_KEYS or not isinstance(d.get("name"), str) \
                or not isinstance(d.get("version", ""), str) \
                or not (isinstance(d.get("task_names", []), list) and all(isinstance(n, str) for n in d.get("task_names", []))):
            problems.append(f"datasets[{i}] has only a name, a version and a list of task_names, all text")
    env = doc.get("environment")
    if env is not None and (not isinstance(env, dict) or set(env) - ENVIRONMENT_KEYS
                            or not isinstance(env.get("force_build", False), bool)):
        problems.append("environment has only force_build, true or false")
    return problems


def check_profile(doc) -> list[str]:
    """An overlaid suite profile: only gate.py load_profile's keys (the gate checks their values)."""
    if not isinstance(doc, dict):
        return ["a profile is a mapping"]
    return [f"key {k!r} isn't a profile key" for k in sorted(set(doc) - PROFILE_KEYS)]


def check_eval_suite(value, env: str, overlay: set[str], release_paths: set[str]) -> list[str]:
    """bundles.evals.eval_suite: a relative path from evals/harbor, no scheme (Harbor's -c fetches a URL), with no escape, to a release
    suite or an overlaid one in evals/harbor/envs/<env>/."""
    if not isinstance(value, str) or not value or ":" in value or value.startswith("/") or "\\" in value:
        return [f"eval_suite {value!r} is a relative path from evals/harbor, with no scheme"]
    resolved = posixpath.normpath(posixpath.join(CODE_DIR, value))
    roots = SUITE_ROOTS + (f"evals/harbor/envs/{env}/",)
    if not resolved.endswith(".yaml") or not any(resolved.startswith(r) for r in roots):
        return [f"eval_suite {value!r} resolves to {resolved}, which isn't a suite (.yaml) in {', '.join(roots)}"]
    if resolved not in overlay | release_paths:
        return [f"eval_suite {value!r} names no suite in the release or the inputs"]
    return []


def _toml(data: bytes | None) -> dict:
    try:
        return tomllib.loads(data.decode("utf-8")) if data is not None else {}
    except (UnicodeDecodeError, tomllib.TOMLDecodeError):
        return {}


def report(applied: Tree, new: Tree, env: str) -> list[str]:
    """The diff an approver reads: each changed path with its op, and a flag for each change they mustn't miss."""
    lines = []
    for path in sorted(set(applied) | set(new)):
        old, cur = applied.get(path), new.get(path)
        if old == cur:
            continue
        op = "add" if old is None else "delete" if cur is None else "modify"
        flags = []
        if path == f"config/{env}/coding-agent-config.json":
            flags.append("developer config changed: the models, MCP servers and skills developers' agents get")
        elif path == f"config/{env}/client.json":
            flags.append("developer client pins changed: the versions developer machines install")
        elif path == f"config/{env}/kill-switch.json":
            flags.append("kill switch changed")
        elif path == f"evals/harbor/envs/{env}/prices.yaml":
            flags.append("prices changed")
        elif path == f"evals/harbor/envs/{env}/accepted.yaml":
            flags.append("the baseline returns to the last 3 runs" if op == "delete" else "accepted runs changed")
        elif path.startswith("skills/"):
            flags.append("skill changed: developers' agents run it once it's published")
        elif path.startswith("evals/harbor/tasks/"):
            parts = path.split("/")
            if parts[-1] == "task.toml":
                before, after = _toml(old[1] if old else None), _toml(cur[1] if cur else None)
                if (after.get("metadata") or {}).get("kit_repo") is True and (before.get("metadata") or {}).get("kit_repo") is not True:
                    flags.append("integrity scope changed: kit_repo = true narrows kit_data_access for this task")
                if before.get("verifier") != after.get("verifier"):
                    flags.append("grader changed: the task's [verifier]")
            elif "tests" in parts[4:-1]:
                flags.append("grader changed: the task's tests")
        lines.append(f"{op} {path}" + "".join(f" [{f}]" for f in flags))
    return lines
