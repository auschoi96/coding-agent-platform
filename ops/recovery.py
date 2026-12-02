# Databricks notebook source
# MAGIC %md
# MAGIC # Coding-agent platform kit: recovery
# MAGIC
# MAGIC **New to the kit? Read `docs/start-here.md` in the release zip first.** This notebook is for when the bootstrap notebook's rows name it.
# MAGIC
# MAGIC The bootstrap notebook's other modes, for when one of its rows names them. Import it from the same release as the bootstrap
# MAGIC notebook (`ops/recovery.py` in `cap-kit-<sha12>.zip`), to its own path, and run it as a workspace admin on serverless.
# MAGIC
# MAGIC It holds no rules of its own. It loads the release's `ops/bootstrap.py` from the release zip in `<catalog>.cap_ops.releases`,
# MAGIC checked against the anchor you type (the anchor vouches for the zip's MANIFEST, and MANIFEST for the file), and runs it with these
# MAGIC modes:
# MAGIC - `check`: reads only.
# MAGIC - `prepare`: install's steps up to the Job, alone. With **adopt**, it adopts kit service principals or an approvers group someone
# MAGIC   else made. With **account**, it takes the account ID when the workspace doesn't say it.
# MAGIC - `reopen`: re-points an install that started and stopped partway to a fixed release, after a word.
# MAGIC - `remove`: a dry run that lists what a removal would delete, then, with its word, the removal.
# MAGIC - `approve` and `apply`: the fallbacks for cap-admin's Change sets page (**change**, **plan_run**). With **verdict**, optional,
# MAGIC   approve links the eval run you relied on (its `run_id` in `cap_evals.harbor_gate_results`) to the approval.
# MAGIC - `approvals-table`: gives an install from before the approvals table its table and pin.
# MAGIC - `repin`: moves the pin to a recreated approvals table.
# MAGIC
# MAGIC Run all once with **release** and **catalog** set: the rest of the widgets appear with the release's own code.

# COMMAND ----------

# MAGIC %pip install -q databricks-sdk==0.168.0

# COMMAND ----------

# MAGIC %python
# MAGIC dbutils.library.restartPython()

# COMMAND ----------

import hashlib
import re
import sys
import types
import zipfile
from pathlib import Path

BOOTSTRAP, MANIFEST = "ops/bootstrap.py", "MANIFEST"
SHA256 = re.compile(r"[0-9a-f]{64}")
CATALOG = re.compile(r"[A-Za-z0-9_]+")  # bootstrap.py's NAME: the kit's catalog


class Refused(Exception):
    pass


def bootstrap_of(volume: Path, anchor: str) -> types.ModuleType:
    """The release's ops/bootstrap.py, as a module, from a zip in the releases volume whose MANIFEST hashes to the anchor (the one
    stored in releases/<anchor>/ first, then the uploads), by the chain bootstrap.py's own release_module uses: the anchor vouches for
    MANIFEST, and MANIFEST's one line for the file vouches for its bytes. A link, a duplicate entry or a file that isn't MANIFEST's is
    never read. The module is run without dbutils in it, so its notebook cells do nothing; main() is called by this notebook."""
    if not SHA256.fullmatch(anchor or ""):
        raise Refused("type the release's anchor in release: the 64 lowercase hex characters on the release page")
    stored = volume / anchor
    candidates = (sorted(stored.glob("cap-kit-*.zip")) if stored.is_dir() and not stored.is_symlink() else []) + sorted(volume.glob("*.zip"))
    for path in candidates:
        if path.is_symlink() or not path.is_file():
            continue
        try:
            z = zipfile.ZipFile(path)
        except (OSError, zipfile.BadZipFile):
            continue
        with z:
            names = z.namelist()
            if names.count(MANIFEST) != 1:
                continue
            manifest = z.read(MANIFEST)
            if hashlib.sha256(manifest).hexdigest() != anchor:
                continue
            lines = [line.split(" ", 2) for line in manifest.decode("utf-8").splitlines() if line.endswith(" " + BOOTSTRAP)]
            listed = [parts[1] for parts in lines if len(parts) == 3 and parts[2] == BOOTSTRAP and SHA256.fullmatch(parts[1])]
            if len(listed) != 1 or names.count(BOOTSTRAP) != 1:
                raise Refused(f"{path.name}: its MANIFEST or its entries don't list {BOOTSTRAP} exactly once")
            source = z.read(BOOTSTRAP)
            if hashlib.sha256(source).hexdigest() != listed[0]:
                raise Refused(f"{path.name}: its {BOOTSTRAP} isn't the one its MANIFEST lists")
        module = types.ModuleType("cap_bootstrap")
        sys.modules["cap_bootstrap"] = module  # its dataclasses and those of the modules it loads look their module up while built
        exec(compile(source, BOOTSTRAP, "exec"), module.__dict__)
        return module
    raise Refused(f"no zip in {volume} is the release with that anchor: upload it there, or run the bootstrap notebook's install or upgrade "
                  "with it first")


VOLUMES = Path("/Volumes")


def release_widgets(dbutils, workspace) -> None:
    """The two widgets this notebook needs before the release's code is loaded. Its own cell makes them, as the bootstrap notebook's
    widgets cell does: in clean room 4a, widgets made only inside the cell that ends with dbutils.notebook.exit never reached the bar."""
    dbutils.widgets.text("release", "", "Release anchor (the SHA-256 on the release page)")
    dbutils.widgets.text("catalog", workspace.metastores.current().default_catalog_name or "", "Kit catalog")


def load(dbutils, workspace, volumes: Path) -> types.ModuleType:
    """The release's own ops/bootstrap.py, checked by the anchor chain (bootstrap_of), with its recovery widgets made: a cell of its own,
    before the run cell, so the bar shows them."""
    anchor, catalog = dbutils.widgets.get("release").strip(), dbutils.widgets.get("catalog").strip()
    if not CATALOG.fullmatch(catalog):
        raise Refused(f"catalog {catalog!r}: the kit's catalog is a name of letters, digits and underscores")
    bootstrap = bootstrap_of(volumes / catalog / "cap_ops" / "releases", anchor)
    bootstrap.make_widgets(dbutils, workspace, recovery=True)
    return bootstrap


def stopped(refused: Exception) -> dict:
    print(f"{'STOPPED':10} {refused}\n{'NEXT':10} Do what the line above says, then Run all again.\n{'LINK':10} -")
    return {"summary": {"status": "STOPPED", "what": str(refused), "next": "Do what the line above says, then Run all again.", "link": ""}}


# COMMAND ----------

# The two widgets the loader needs, in a cell of their own (release_widgets).
if "dbutils" in globals():
    from databricks.sdk import WorkspaceClient

    workspace = WorkspaceClient()
    release_widgets(globals()["dbutils"], workspace)

# COMMAND ----------

# The release's own code, checked by the anchor chain, and the rest of the widgets it makes, in a cell of their own (load).
if "dbutils" in globals():
    try:
        loaded, refusal = load(globals()["dbutils"], workspace, VOLUMES), None
    except Refused as refused:
        loaded, refusal = None, refused

# COMMAND ----------

# The run: the release's main(), recovery modes, with the widgets already made. It ends with the notebook's exit value.
if "dbutils" in globals():
    import base64
    import json

    from databricks.sdk.service.workspace import ExportFormat

    notebook_dbutils = globals()["dbutils"]

    def own_source():
        try:
            path = notebook_dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get()
            return base64.b64decode(workspace.workspace.export(path, format=ExportFormat.SOURCE).content).decode()
        except Exception:  # no path or no export: the release's main says it couldn't check
            return None

    outcome = stopped(refusal) if loaded is None else loaded.main(notebook_dbutils, workspace, volumes=VOLUMES, own_source=own_source,
                                                                   recovery=True)
    notebook_dbutils.notebook.exit(json.dumps(outcome))
