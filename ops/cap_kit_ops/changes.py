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
REQUIRED = ("kit.yaml", "coding-agent-config.json", "kill-switch.json", "client.json")  # deploy.INPUTS, kept equal by ops/tests
SUITE_NAME = re.compile(r"[a-z0-9][a-z0-9_-]*")  # no dot, so <name>.profile.yaml is always a profile (gate.py suite_profile)
GATE_INPUTS = ("accepted.yaml", "prices.yaml")
MODES = {"100644", "100755"}
FILE_MAX, CHANGE_MAX = 1 << 20, 20 << 20
OPS = {"add", "modify", "delete"}
# kit.yaml keys a change can't move: they name the install itself. Moving one would orphan or recreate everything (the owner's rule).
IMMUTABLE = ("catalog", "workspace_host", "workspace_id", "account_id", "kit_folder", "ci_client_id", "probe_client_id",
             "eval_client_id", "trial_client_id", "image_publisher_client_id", "provisioning_client_id")
# bundles.<bundle>.<key> overrides a shared key for one bundle (modules/bundle-vars), so these can't move there either: an override of
# eval_application_id would make the eval Jobs run as another SP (the verifier, #242). environment, kit_commit and trial_secret are
# derived, never kit.yaml's.
BUNDLE_IMMUTABLE = ("catalog", "kit_folder", "ci_application_id", "probe_application_id", "eval_application_id",
                    "trial_application_id", "trial_secret", "environment", "kit_commit")
# kit.yaml keys that decide who can read or call what: the approver's diff calls them out. admin_app_name gives that app's SP the
# catalog and cap_gateway (command_center.tf); the model-service lists decide who gets EXECUTE (main.tf); admin_user gets CAN_USE on the
# command center (bundles/admin).
ACCESS_KEYS = ("terraform.eval_job_deployers", "terraform.obs_readers", "terraform.eval_readers", "terraform.transcript_readers",
               "terraform.trace_readers", "terraform.trace_writers", "terraform.model_service_users", "terraform.secret_recorders",
               "terraform.grant_policies", "terraform.trace_table", "terraform.trace_row_filter_function", "terraform.admin_app_name",
               "terraform.extra_model_services", "terraform.developer_owned_model_services", "bundles.admin.admin_user",
               "bundles.evals.session_reviewers", "bundles.evals.integrity_reviewers")
# What the review queues' reviewers see, said in the flag so an approver knows what they grant (the owner's ask; session_review.py and
# review.py).
ACCESS_SEES = {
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
# gate.py load_profile's keys, kept equal by ops/tests.
PROFILE_KEYS = {"work_types", "anchors", "canaries", "max_context_increase", "max_initial_context_increase", "margin", "kind"}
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
YAML_BAD_CHARS = re.compile("[\x00-\x08\x0b-\x1f\x7f\x85\u2028\u2029\ufeff]")
YAML_NOT_TEXT_KEY = re.compile(r"(?i)true|false|null|~")  # keys PyYAML reads as a boolean or null, Terraform as text
BLOCK_PARENT = re.compile(r"(?:[ ]*-(?:[ ]+|$))*[ ]*")  # a line's indent past any sequence entries: the column its key starts at
YAML_PROPERTY = re.compile(r"[&*!][^\s,\[\]{}]*")  # an anchor, alias or tag, up to flow punctuation


class ChangeError(ValueError):
    """A change set that can't be applied, with the reason."""


Tree = dict[str, tuple[str, bytes]]  # path -> (git mode, bytes)


def root_of(path: str, env: str) -> str | None:
    """Which allowlisted root a path is under (config, envs, tasks or skills), or None. Plain relative segments only: no `.`, `..`, a
    leading `-` (read as a flag by a tool), or a `.git` folder."""
    parts = path.split("/")
    if path.startswith("/") or any(not SEGMENT.fullmatch(p) or p in (".", "..") or p.startswith("-") or p.lower() == ".git"
                                   for p in parts):
        return None
    if parts[:2] == ["config", env] and len(parts) == 3 and parts[2] in REQUIRED:
        return "config"
    if parts[:4] == ["evals", "harbor", "envs", env] and (parts[4:] in [[g] for g in GATE_INPUTS] or _own_suite(parts[4:])):
        return "envs"
    if parts[:3] == ["evals", "harbor", "tasks"] and len(parts) >= 5 and NAME.fullmatch(parts[3]):
        return "tasks"
    if parts[0] == "skills" and len(parts) >= 4 and NAME.fullmatch(parts[1]) and SKILL_VERSION.fullmatch(parts[2]):
        return "skills"
    return None


def _own_suite(rest: list[str]) -> str | None:
    """"suite" or "profile" for envs/<env>/suites/<name>.yaml or <name>.profile.yaml, else None."""
    if len(rest) != 2 or rest[0] != "suites":
        return None
    for kind, suffix in (("profile", ".profile.yaml"), ("suite", ".yaml")):
        if rest[1].endswith(suffix) and SUITE_NAME.fullmatch(rest[1][:-len(suffix)]):
            return kind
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
        if root_of(path, env) in ("config", "envs"):
            try:
                data.decode("utf-8")
            except UnicodeDecodeError:
                raise ChangeError(f"{path} isn't UTF-8 text, which every file under config/ and envs/ is") from None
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


def check_kit_yaml(old: dict, new: dict) -> list[str]:
    """kit.yaml keys a change can't move (parsed, as Terraform's yamldecode gives them), at the top level and as a bundle's override:
    each a refusal naming the key."""
    problems = [f"kit.yaml {key} can't change after install ({old.get(key)!r} to {new.get(key)!r}): remove the install and reinstall"
                for key in IMMUTABLE if old.get(key) != new.get(key)]
    def bundles(doc):
        b = doc.get("bundles") if isinstance(doc, dict) else None
        return b if isinstance(b, dict) else {}
    ob, nb = bundles(old), bundles(new)
    for b in sorted(set(ob) | set(nb)):
        o, n = ob.get(b) if isinstance(ob.get(b), dict) else {}, nb.get(b) if isinstance(nb.get(b), dict) else {}
        problems += [f"kit.yaml bundles.{b}.{key} can't be set or changed by a change ({o.get(key)!r} to {n.get(key)!r}): it names the "
                     "install or is derived" for key in BUNDLE_IMMUTABLE if o.get(key) != n.get(key)]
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


def check_profile(doc) -> list[str]:
    """An overlaid suite profile: only gate.py load_profile's keys (the gate checks their values)."""
    if not isinstance(doc, dict):
        return ["a profile is a mapping"]
    return [f"key {k!r} isn't a profile key" for k in sorted(set(doc) - PROFILE_KEYS, key=repr)]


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
    problems, quote, block, depth = [], None, None, 0  # an open quoted scalar's quote; a block scalar's key column; flow nesting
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
        plain, tokens, j = "", [], 0
        qtext, quoted = "", None  # the quoted scalar being read; the last one closed, while only blanks follow it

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
                quote, qtext = c, ""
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
            elif c in "]}":
                end()
                plain, depth = "", max(depth - 1, 0)
            elif c == ",":
                end()
                plain = ""
            elif c == ":" and (line[j + 1:j + 2] in ("", " ", "\t") or depth):  # in flow, any colon ends a key: stricter than both
                if plain.strip() == "<<":
                    problems.append(f"line {n}: a merge key (<<): write the keys out")
                if not plain.strip() and was_quoted is not None and ("<<" in was_quoted or "\\" in was_quoted):
                    # Terraform merges a quoted or escaped "<<" key (it overrides the keys before it); PyYAML keeps it as text
                    problems.append(f"line {n}: a quoted key holding << or an escape (Terraform merges a quoted <<): write the key "
                                    "plainly")
                end(key=True)
                plain = ""
            elif c == "-" and at_start and line[j + 1:j + 2] in ("", " ", "\t"):
                pass  # a sequence entry
            else:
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
        if root_of(path, env) in ("config", "envs") and path.endswith(".yaml"):
            problems += [f"{path}: {p}" for p in check_plain_yaml(data.decode("utf-8"))]
        kind = _own_suite(parts[4:]) if root_of(path, env) == "envs" else None
        if kind:
            try:
                doc = load_yaml(data.decode("utf-8"))
            except Exception as error:  # the parser's own errors, whatever its library
                problems.append(f"{path} isn't YAML ({type(error).__name__})")
                continue
            found = check_suite(doc, overlay, release_paths) if kind == "suite" else check_profile(doc)
            problems += [f"{path}: {p}" for p in found]
        elif root_of(path, env) == "tasks" and parts[-1] == "task.toml":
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


def _is_default_ignorable_codepoint(cp: int) -> bool:
    """Unicode Default_Ignorable_Code_Point ranges."""
    return (
        cp in (0x00AD, 0x034F, 0x061C, 0x3164, 0xFEFF, 0xFFA0)
        or 0x115F <= cp <= 0x1160
        or 0x17B4 <= cp <= 0x17B5
        or 0x180B <= cp <= 0x180F
        or 0x200B <= cp <= 0x200F
        or 0x202A <= cp <= 0x202E
        or 0x2060 <= cp <= 0x206F
        or 0xFE00 <= cp <= 0xFE0F
        or 0xFFF0 <= cp <= 0xFFF8
        or 0x1BCA0 <= cp <= 0x1BCA3
        or 0x1D173 <= cp <= 0x1D17A
        or 0xE0000 <= cp <= 0xE0FFF
    )


def is_skill_invisible_char(ch: str, *, multiline: bool = True) -> bool:
    """True for every character in `Default_Ignorable_Code_Point ∪ Cf ∪ Co ∪ Cc` (preserving `\\t`, `\\n`, `\\r` when `multiline=True`)."""
    if multiline and ch in ("\t", "\n", "\r"):
        return False
    return unicodedata.category(ch) in ("Cc", "Cf", "Co") or _is_default_ignorable_codepoint(ord(ch))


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
    """Escape every character in `Default_Ignorable_Code_Point ∪ Cf ∪ Co ∪ Cc` as `<U+XXXX>`.

    - `multiline=True` (default): preserves normal multiline `\\n`, `\\r`, `\\t` and escapes all other invisible/control characters.
    - `inline=True`: collapses `\\t`, `\\r`, `\\n` runs to single spaces, escapes every remaining `Default_Ignorable ∪ Cf ∪ Co ∪ Cc`
      character as `<U+XXXX>`, and softens `[`/`]` to `(`/`)` for single-line report flags.
    """
    if inline:
        collapsed = SKILL_INLINE_WHITESPACE.sub(" ", text)
        return escape_skill_invisible_text(collapsed, multiline=False).replace("[", "(").replace("]", ")").strip()
    if not any(is_skill_invisible_char(ch, multiline=multiline) for ch in text):
        return text
    return "".join(f"<U+{ord(ch):04X}>" if is_skill_invisible_char(ch, multiline=multiline) else ch for ch in text)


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
           releases: tuple[str, str] | None = None, release_root: Path | None = None) -> list[str]:
    """The diff an approver reads: each changed path with its op, and a flag for each change they mustn't miss. kit_yaml is the old
    and new kit.yaml, parsed (cap-deploy's, through Terraform), so its changed keys are named; load_yaml (yaml.safe_load) lets a
    changed own-work suite list what Harbor would download for it. releases (the base's and the tree's): a change of no input on
    another release reads UPGRADE_ONLY."""
    if applied == new and releases and releases[0] != releases[1]:
        return [UPGRADE_ONLY]
    lines = []
    for path in sorted(set(applied) | set(new)):
        old, cur = applied.get(path), new.get(path)
        if old == cur:
            continue
        op = "add" if old is None else "delete" if cur is None else "modify"
        flags = [f"mode {old[0]} to {cur[0]}"] if old and cur and old[0] != cur[0] else []
        if path == f"config/{env}/kit.yaml" and not kit_yaml:
            flags.append("its keys aren't named: no parsed kit.yaml was given")
        elif path == f"config/{env}/kit.yaml":
            o, n = _flat(kit_yaml[0]), _flat(kit_yaml[1])
            changed = sorted(k for k in set(o) | set(n) if o.get(k) != n.get(k))
            if access := [k for k in changed if k in ACCESS_KEYS]:
                flags.append("access changed: " + ", ".join(k + (f" ({ACCESS_SEES[k]})" if k in ACCESS_SEES else "") for k in access))
            if rest := [k for k in changed if k not in ACCESS_KEYS]:
                flags.append(f"environment values changed: {', '.join(rest)}")
        elif path == f"config/{env}/coding-agent-config.json":
            flags.append("developer config changed: the models, MCP servers and skills developers' agents get")
        elif path == f"config/{env}/client.json":
            flags.append("developer client pins changed: the versions developer machines install")
        elif path == f"config/{env}/kill-switch.json":
            flags.append("kill switch changed")
        elif path == f"evals/harbor/envs/{env}/prices.yaml":
            flags.append("prices changed")
        elif path == f"evals/harbor/envs/{env}/accepted.yaml":
            flags.append("the baseline returns to the last 3 runs" if op == "delete" else "accepted runs changed")
        elif path.startswith(f"evals/harbor/envs/{env}/") and path.endswith(".profile.yaml"):
            flags.append("verdict profile changed: its margin, kind, anchors and canaries decide verdicts")
        elif path.startswith(f"evals/harbor/envs/{env}/") and path.endswith(".yaml"):
            flags.append("eval suite changed: what the eval Jobs run")
            try:
                remote = _remote(load_yaml(cur[1].decode("utf-8"))) if load_yaml and cur else []
            except Exception:  # check_inputs names a suite that isn't YAML
                remote = []
            if remote:
                flags.append("downloads from Harbor's registry what the change set doesn't hold, so its task.toml isn't checked here: "
                             + ", ".join(remote))
        elif path.startswith("skills/"):
            flags.append("skill changed: developers' agents run it once it's published")
            if cur is not None and (inv_flag := _skill_invisible_flag([(path, cur[1])], include_path=False)):
                flags.append(inv_flag)
        elif path.startswith("evals/harbor/tasks/"):
            parts = path.split("/")
            if parts[-1] == "task.toml":
                before, after = _toml(old[1] if old else None), _toml(cur[1] if cur else None)
                if (after.get("metadata") or {}).get("kit_repo") is True and (before.get("metadata") or {}).get("kit_repo") is not True:
                    flags.append("integrity scope changed: kit_repo = true narrows kit_data_access for this task")
                if (before.get("metadata") or {}).get("source_repo") != (after.get("metadata") or {}).get("source_repo"):
                    flags.append("integrity scope changed: source_repo scopes upstream_fetch")
                if any(before.get(k) != after.get(k) for k in ("verifier", "environment", "steps", "multi_step_reward_strategy")):
                    flags.append("grader changed: the task's [verifier], [environment] or steps")
            elif "tests" in parts[4:-1]:
                flags.append("grader changed: the task's tests")
            elif "environment" in parts[4:-1]:
                flags.append("grader changed: the task's environment, where a separate verifier also runs")
        lines.append(f"{op} {path}" + "".join(f" [{f}]" for f in flags))
    expected_cat = kit_yaml[1].get("catalog") if kit_yaml and isinstance(kit_yaml[1], dict) and isinstance(kit_yaml[1].get("catalog"), str) else None
    lines += _skill_publish_report_lines(applied, new, env, expected_catalog=expected_cat, release_root=release_root)
    return lines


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
             if path.endswith(".yaml") and root_of(path, env) in ("config", "envs")
             for problem in check_plain_yaml(data.decode("utf-8", "replace"))]
    if plain:
        raise ChangeError("YAML that isn't plain (quote every value): " + "; ".join(plain[:5]))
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
