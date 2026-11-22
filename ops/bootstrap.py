# Databricks notebook source
# MAGIC %md
# MAGIC # Coding-agent platform kit: bootstrap
# MAGIC
# MAGIC Run this as a workspace admin, on serverless. Import it from the kit release you downloaded from the release page: it's
# MAGIC `ops/bootstrap.py` in `cap-kit-<sha12>.zip`.
# MAGIC
# MAGIC 1. Run it with **mode** `prepare`. It creates the volume `<catalog>.cap_ops.releases`, which only you write to.
# MAGIC 2. Upload the release zip to that volume: Catalog Explorer, the volume, **Upload to this volume**.
# MAGIC 3. Type the release's **anchor** and run `prepare` again. The anchor is the SHA-256 in `cap-kit-<sha12>.manifest.sha256` on the
# MAGIC    release page: type it from there, never from anything this notebook shows. The notebook checks the zip against it, then stores
# MAGIC    the checked copy, with cap-deploy's wheel built from it, in `releases/<anchor>/`.
# MAGIC
# MAGIC The default mode, `check`, only reads. It says what's there and what `prepare` would do.

# COMMAND ----------

# MAGIC %pip install -q databricks-sdk==0.168.0

# COMMAND ----------

# MAGIC %python
# MAGIC dbutils.library.restartPython()

# COMMAND ----------

import base64
import hashlib
import io
import json
import re
import subprocess
import sys
import tempfile
import types
import zipfile
import zlib
from pathlib import Path

from databricks.sdk.errors import DatabricksError, NotFound
from databricks.sdk.service.catalog import VolumeType
from databricks.sdk.service.workspace import ExportFormat

SCHEMA, VOLUME = "cap_ops", "releases"
MODES = ["check", "prepare"]
SHA256 = re.compile(r"[0-9a-f]{64}")
MANIFEST = "MANIFEST"
VERIFIER = "evals/harbor/build_wheel.py"  # the release's own verifier: it runs only once the anchor vouches for its bytes
WHEEL_BUILDER = "ops/build_ops_wheel.py"
NOTEBOOK = "ops/bootstrap.py"
LARGEST_MANIFEST = 16 << 20
COMMENT = "Coding-agent platform kit: releases and install values, written by the bootstrap notebook as the workspace admin"


class Stop(Exception):
    """A step that can't go on. The notebook says why and what to do, and does nothing after it."""


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def step(rows: list, name: str, result: str, detail: str, fix: str = "") -> None:
    rows.append({"step": name, "result": result, "detail": detail, "fix": fix})


def owned_by(owner: str | None, what: str, admin: str) -> None:
    if owner != admin:
        raise Stop(f"{what} exists and is owned by {owner}, not you: the release volume must be yours. Ask its owner to hand it over, "
                   "or pick another catalog")


def release_volume(client, catalog: str, admin: str, write: bool, rows: list) -> bool:
    """<catalog>.cap_ops.releases, the admin's own. check only reads; prepare creates what's missing. True once the volume exists."""
    schema, volume = f"{catalog}.{SCHEMA}", f"{catalog}.{SCHEMA}.{VOLUME}"
    try:
        owned_by(client.schemas.get(schema).owner, f"Schema {schema}", admin)
        step(rows, "schema", "ALREADY", schema)
    except NotFound:
        if not write:
            step(rows, "schema", "TODO", f"{schema} doesn't exist yet", "Run with mode prepare: it creates the schema and the volume.")
            return False
        client.schemas.create(name=SCHEMA, catalog_name=catalog, comment=COMMENT)
        step(rows, "schema", "DONE", f"created {schema}")
    try:
        owned_by(client.volumes.read(volume).owner, f"Volume {volume}", admin)
        step(rows, "volume", "ALREADY", volume)
    except NotFound:
        if not write:
            step(rows, "volume", "TODO", f"{volume} doesn't exist yet", "Run with mode prepare: it creates the volume.")
            return False
        client.volumes.create(catalog_name=catalog, schema_name=SCHEMA, name=VOLUME, volume_type=VolumeType.MANAGED, comment=COMMENT)
        step(rows, "volume", "DONE", f"created {volume}")
    return True


def uploads(inbox: Path) -> list[Path]:
    return sorted(p for p in inbox.iterdir() if p.suffix == ".zip" and p.is_file() and not p.is_symlink())


def manifest_of(data: bytes) -> bytes | None:
    """A zip's MANIFEST, read as data. None for anything that isn't a readable zip holding one."""
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            info = z.getinfo(MANIFEST)
            return z.read(info) if info.file_size <= LARGEST_MANIFEST else None
    except Exception:  # whatever was uploaded, a zip that can't be read just isn't the release
        return None


def find_release(inbox: Path, anchor: str) -> tuple[Path, bytes] | None:
    """The uploaded zip whose MANIFEST is the anchor. The anchor comes from the content, never from the file's name. Two uploads that
    claim it stop the run rather than one being picked: the admin keeps the one from the release page."""
    found = []
    for path in uploads(inbox):
        data = path.read_bytes()
        manifest = manifest_of(data)
        if manifest is not None and sha256(manifest) == anchor:
            found.append((path, data))
    if len(found) > 1:
        raise Stop(f"{len(found)} uploaded zips claim that anchor ({', '.join(p.name for p, _ in found)}): delete all but the one you "
                   "downloaded from the release page, then run again")
    return found[0] if found else None


def anchored(z: zipfile.ZipFile, manifest: bytes, path: str) -> bytes:
    """A file of the zip whose bytes MANIFEST's one line for it vouches for. Until this returns, the file is only data."""
    digests = [fields[1] for fields in (line.split(" ", 2) for line in manifest.decode(errors="replace").split("\n"))
               if len(fields) == 3 and fields[2] == path]
    try:
        data = z.read(path)
    except KeyError:
        data = None
    if len(digests) != 1 or data is None or sha256(data) != digests[0]:
        raise Stop(f"the release's {path} isn't the one its MANIFEST lists: the zip was changed after the release was made")
    return data


def load_verifier(source: bytes) -> types.ModuleType:
    """The release's build_wheel.py as a module, compiled from the bytes just checked: the code that runs is the code that was hashed,
    with no file in between that could change."""
    module = types.ModuleType("cap_release_build_wheel")
    try:
        code = compile(source, VERIFIER, "exec")
    except (SyntaxError, ValueError) as error:  # ValueError: a NUL byte
        raise Stop(f"the release's {VERIFIER} isn't Python this notebook can run ({error}): not a release this notebook can check") from None
    exec(code, module.__dict__)
    return module


def check_release(data: bytes, anchor: str, work: Path) -> dict:
    """The whole release checked against the anchor the admin typed, then cap-deploy's wheel built from it.

    The trust chain: the anchor the admin typed from the release page, then MANIFEST (its SHA-256 must be the anchor), then MANIFEST's
    one line for evals/harbor/build_wheel.py (that file's bytes must match it), then that build_wheel.py, which unpacks the release
    and checks every file against MANIFEST (PR-0's verify_release). So the one piece of the zip that runs before the whole release is
    checked is its verifier, and only once the anchor vouches for its bytes: the release's authenticity, not yet its completeness.
    It runs in this notebook's process, with the admin's credentials, as the notebook itself does: the trust is the same.

    cap-deploy's wheel is built by the release's own ops/build_ops_wheel.py, which verify_release has just covered, in a subprocess
    with only PATH in its environment. The same release builds the same wheel, so there's no second artifact to check."""
    archive = work / "release.zip"
    archive.write_bytes(data)
    with zipfile.ZipFile(archive) as z:
        manifest = z.read(MANIFEST)
        if sha256(manifest) != anchor:
            raise Stop("the release's MANIFEST isn't the anchor you typed")
        verifier = load_verifier(anchored(z, manifest, VERIFIER))
    kit = work / "kit"
    try:
        verifier.unpack_release(archive, kit)
        commit, count = verifier.verify_release(kit, anchor)
    except SystemExit as refused:  # build_wheel's refusals end the process with their message
        raise Stop(f"the release doesn't check out: {refused.code}") from None
    out = work / "wheel"
    try:
        built = subprocess.run([sys.executable, "-I", str(kit / WHEEL_BUILDER), "--release", str(kit), "--out", str(out)],
                               env={"PATH": "/usr/bin:/bin"}, capture_output=True, text=True, timeout=600)
    except subprocess.TimeoutExpired:
        raise Stop("building cap-deploy's wheel from the checked release took over 10 minutes: run again") from None
    wheels = sorted(out.glob("*.whl")) if built.returncode == 0 else []
    if len(wheels) != 1:
        raise Stop(f"building cap-deploy's wheel from the checked release failed: {(built.stderr or built.stdout).strip()[-300:]}")
    return {"commit": commit, "files": count, "kit": kit, "wheel": wheels[0]}


def wheel_content(wheel: Path) -> str:
    """The SHA-256 of a wheel's RECORD, which lists every other member's SHA-256: the same for two wheels with the same members, whatever
    zlib compressed them (the wheel's own bytes depend on it). release.yml's summary shows the same value for its build."""
    with zipfile.ZipFile(wheel) as z:
        records = [n for n in z.namelist() if n.endswith(".dist-info/RECORD")]
        return sha256(z.read(records[0])) if len(records) == 1 else ""


def same_notebook(source: str, kit: Path) -> bool:
    """Whether this notebook is the release's ops/bootstrap.py. A check against mistakes (a notebook imported from another release),
    not a security check: whoever could change this notebook could change this check too, so the root of trust is where the admin
    downloaded it from. The Workspace export of an imported notebook may differ in line endings and the last newline."""
    def plain(text: str) -> str:
        return text.replace("\r\n", "\n").rstrip("\n")

    return plain(source) == plain((kit / NOTEBOOK).read_text())


def store(folder: Path, name: str, data: bytes, write: bool) -> str:
    """One checked file into releases/<anchor>/, read back after writing. A copy there with other bytes is replaced, so what's stored
    is always what this run checked (cap-deploy checks it against the anchor again before using it). A run that stops between the
    zip and the wheel leaves the zip alone, which cap-deploy can't use without its wheel; the next prepare stores what's missing."""
    target = folder / name
    if folder.exists() and not folder.is_dir():
        raise Stop(f"{folder} isn't a folder: remove it, then run prepare again")
    if target.exists() and not target.is_file():
        raise Stop(f"{target} isn't a file: remove it, then run prepare again")
    if target.is_file() and sha256(target.read_bytes()) == sha256(data):
        return "ALREADY"
    if not write:
        return "TODO"
    replaced = target.exists()
    folder.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    if sha256(target.read_bytes()) != sha256(data):
        raise Stop(f"{target} reads back differently from what was written: run prepare again, which stores what's missing")
    return "REPLACED" if replaced else "DONE"


def intake(client, me, write: bool, catalog: str, anchor: str, volumes: Path, own_source, rows: list, result: dict) -> None:
    if not any(g.display == "admins" for g in me.groups or []):
        raise Stop(f"{me.user_name} isn't a workspace admin: a workspace admin runs this notebook")
    step(rows, "you", "OK", f"{me.user_name}, a workspace admin")
    try:
        client.catalogs.get(catalog)
    except NotFound:
        raise Stop(f"there's no catalog {catalog!r}: type the kit's catalog (the workspace's default catalog is filled in)") from None
    except DatabricksError as error:
        raise Stop(f"you can't read catalog {catalog!r} ({type(error).__name__}): the kit's catalog must be one you can use") from None
    step(rows, "catalog", "OK", catalog)
    if not release_volume(client, catalog, me.user_name, write, rows):
        return
    inbox = volumes / catalog / SCHEMA / VOLUME
    if not anchor:
        step(rows, "release", "TODO", "no anchor typed",
             f"Upload the release zip to {inbox}, type its anchor (the SHA-256 in cap-kit-<sha12>.manifest.sha256 on the release page) "
             "and run again.")
        return
    if not SHA256.fullmatch(anchor):
        raise Stop(f"{anchor!r} isn't an anchor: it's the 64 lowercase hex characters in cap-kit-<sha12>.manifest.sha256 on the "
                   "release page")
    found = find_release(inbox, anchor)
    if found is None:
        names = [p.name for p in uploads(inbox)]
        step(rows, "release", "TODO", f"no zip in {inbox} is the release with that anchor ("
             + (f"zips there: {', '.join(names)})" if names else "no zips there)"),
             "Upload that release's cap-kit-<sha12>.zip, or check the anchor against the release page. This notebook never shows an "
             "uploaded zip's anchor: the one to trust is the release page's.")
        return
    path, data = found
    with tempfile.TemporaryDirectory(prefix="cap-bootstrap-") as tmp:
        checked = check_release(data, anchor, Path(tmp))
        result["commit"] = checked["commit"]
        step(rows, "release", "OK", f"{path.name}: commit {checked['commit']}, {checked['files']} files, each as its MANIFEST lists, "
             "and MANIFEST is the anchor you typed")
        source = own_source()
        if source is None:
            step(rows, "notebook", "INFO", "couldn't read this notebook's own source, so it can't tell whether it's this release's")
        elif not same_notebook(source, checked["kit"]):
            raise Stop(f"this notebook isn't this release's {NOTEBOOK}: import the notebook from the same release zip, and run that")
        else:
            step(rows, "notebook", "OK", f"this notebook is the release's {NOTEBOOK}")
        folder = inbox / anchor
        wheel = checked["wheel"]
        content = wheel_content(wheel)
        for name, payload in ((f"cap-kit-{checked['commit'][:12]}.zip", data), (wheel.name, wheel.read_bytes())):
            outcome = store(folder, name, payload, write)
            result["stored"][name] = {"sha256": sha256(payload), **({"record_sha256": content} if name == wheel.name else {})}
            step(rows, "store", outcome, str(folder / name) + (f" (its RECORD's SHA-256: {content})" if name == wheel.name else ""),
                 "Run with mode prepare to store it." if outcome == "TODO" else "")


def show(rows: list) -> None:
    for row in rows:
        print(f"{row['result']:8} {row['step']}: {row['detail']}")
        if row["fix"]:
            print(f"{'':9}-> {row['fix']}")


def main(dbutils, client, volumes: Path = Path("/Volumes"), own_source=lambda: None) -> dict:
    rows: list = []
    result = {"mode": None, "catalog": None, "release": None, "commit": None, "stored": {}, "rows": rows,
              "python": sys.version.split()[0], "zlib": zlib.ZLIB_RUNTIME_VERSION}
    try:
        me = client.current_user.me()
        dbutils.widgets.dropdown("mode", "check", MODES, "Mode")
        dbutils.widgets.text("catalog", client.metastores.current().default_catalog_name or "", "Kit catalog")
        dbutils.widgets.text("release", "", "Release anchor (the SHA-256 on the release page)")
        mode, catalog, anchor = (dbutils.widgets.get(k).strip() for k in ("mode", "catalog", "release"))
        result.update(mode=mode, catalog=catalog, release=anchor or None)
        if mode not in MODES:
            raise Stop(f"mode {mode!r}: it's one of {', '.join(MODES)}")
        intake(client, me, mode == "prepare", catalog, anchor, volumes, own_source, rows, result)
    except Stop as stopped:
        step(rows, "stopped", "STOP", str(stopped))
    except DatabricksError as error:
        step(rows, "stopped", "STOP", f"a workspace call failed ({type(error).__name__}): {str(error).splitlines()[0][:300]}")
    except OSError as error:  # the volume, read or written through its /Volumes path
        step(rows, "stopped", "STOP", f"{type(error).__name__}: {error}")
    finally:
        show(rows)  # on every path, an unexpected error included: what was done comes before its traceback
    return result


def own_source(dbutils, client) -> str | None:
    """This notebook's source, through the Workspace API: serverless can't read /Workspace files reliably on a new workspace."""
    try:
        path = dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get()
        return base64.b64decode(client.workspace.export(path, format=ExportFormat.SOURCE).content).decode()
    except Exception:  # no path or no export (a job run of a copy, say): the mistake check is skipped, and the notebook says so
        return None


# COMMAND ----------

if __name__ == "__main__":  # the notebook only: the tests import this file as a module
    from databricks.sdk import WorkspaceClient
    from databricks.sdk.runtime import dbutils

    workspace = WorkspaceClient()
    outcome = main(dbutils, workspace, own_source=lambda: own_source(dbutils, workspace))
    dbutils.notebook.exit(json.dumps(outcome))
