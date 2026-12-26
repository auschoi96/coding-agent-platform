"""PR-10's change-set format (ops/cap_kit_ops/changes.py), imported from the cap_kit_ops wheel the Job gets (conftest's kit)."""
import hashlib
import json
import re
import time
import shutil

import pytest
import yaml

from conftest import HARBOR_FIXTURES, REPO

ENV = "prod"
ANCHOR, OTHER = "a" * 64, "b" * 64


@pytest.fixture(scope="module")
def changes(kit):
    import cap_kit_ops.changes as changes

    return changes


def inputs(**extra) -> dict:
    """An environment's applied inputs: the four required, plus any extra path -> bytes."""
    tree = {f"config/{ENV}/{n}": ("100644", f"{n}\n".encode()) for n in ("kit.yaml", "coding-agent-config.json", "kill-switch.json",
                                                                          "client.json")}
    tree.update({p: ("100644", data) for p, data in extra.items()})
    return tree


def write_change(changes, folder, applied, edits, release=ANCHOR, tree_release=ANCHOR, **top):
    """A change set on disk moving `applied` by `edits` (path -> bytes, or None to delete)."""
    new = dict(applied)
    files = []
    for path, data in edits.items():
        if data is None:
            files.append({"path": path, "op": "delete"})
            new.pop(path, None)
            continue
        op = "modify" if path in applied else "add"
        files.append({"path": path, "op": op, "mode": "100644", "sha256": hashlib.sha256(data).hexdigest()})
        (folder / "files" / path).parent.mkdir(parents=True, exist_ok=True)
        (folder / "files" / path).write_bytes(data)
        new[path] = ("100644", data)
    body = {"format": 1, "id": "chg-1", "env": ENV, "base": {"release": release, "inputs": changes.digest(applied)},
            "tree": {"release": tree_release, "inputs": changes.digest(new)}, "files": files, **top}
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "change.json").write_text(json.dumps(body))
    return body, new


# ---- paths ----

@pytest.mark.parametrize("path, root", [
    *[(f"config/{ENV}/{n}", "config") for n in ("kit.yaml", "coding-agent-config.json", "kill-switch.json", "client.json")],
    (f"evals/harbor/envs/{ENV}/prices.yaml", "envs"), (f"evals/harbor/envs/{ENV}/accepted.yaml", "envs"),
    (f"evals/harbor/envs/{ENV}/suites/own.yaml", "envs"), (f"evals/harbor/envs/{ENV}/suites/own-2_x.profile.yaml", "envs"),
    ("evals/harbor/tasks/acme-api/fix-1/task.toml", "tasks"), ("skills/release-notes/v3/release-notes/SKILL.md", "skills"),
])
def test_allowlisted_paths(changes, path, root):
    assert changes.root_of(path, ENV) == root


@pytest.mark.parametrize("path", [
    f"config/{ENV}/identities.json",  # the bootstrap's
    f"config/{ENV}/notes.yaml", f"config/{ENV}/sub/kit.yaml", f"config/{ENV}/KIT.yaml", f"config/{ENV}/kit.yaml/x",  # the four only
    f"evals/harbor/envs/{ENV}/own.yaml", f"evals/harbor/envs/{ENV}/notes.md", f"evals/harbor/envs/{ENV}/suites/own.v2.yaml",
    f"evals/harbor/envs/{ENV}/suites/sub/own.yaml", f"evals/harbor/envs/{ENV}/suites/own.yml", f"evals/harbor/envs/{ENV}/suites/.yaml",
    f"evals/harbor/envs/{ENV}/suites/.profile.yaml", f"evals/harbor/envs/{ENV}/suites/Own.yaml", f"evals/harbor/envs/{ENV}/prices.yaml/x",
    f"evals/harbor/envs/{ENV}/suites/own.yaml/x", f"evals/harbor/envs/{ENV}/tests/own.yaml",
    "config/dev/kit.yaml", "evals/harbor/envs/dev/prices.yaml",  # another environment's
    "bundles/core/databricks.yml", "infra/terraform/workspace/main.tf", "ops/cap_kit_ops/deploy.py", "evals/harbor/gate.py",
    "evals/harbor/prices.yaml", f"evals/harbor/envs/{ENV}", "evals/harbor/tasks/acme",  # a repo folder, not a file in it
    "evals/harbor/tasks/Acme/fix/task.toml", "skills/notes/latest/SKILL.md", "skills/notes/SKILL.md",
    f"/config/{ENV}/kit.yaml", f"config/{ENV}/../dev/kit.yaml", f"config/{ENV}/./kit.yaml", f"config//{ENV}/kit.yaml",
    f"config/{ENV}/kit yaml", f"config/{ENV}/kit\\yaml",
    "evals/harbor/tasks/acme/../../../ops/cap_kit_ops/deploy.py", "evals/harbor/tasks/acme/fix/../../cap-fix-median/task.toml",
    "evals/harbor/tasks/acme/./fix/task.toml", "skills/notes/v1/../../../ops/x.py",  # a '.' or '..' anywhere, under every root
    "evals/harbor/tasks/acme/fix/.git/config", "skills/notes/v1/.GIT/hooks/x", "evals/harbor/tasks/acme/-rf/task.toml",
])
def test_every_other_path_is_refused(changes, path):
    assert changes.root_of(path, ENV) is None


def test_config_inputs_are_cap_deploys(changes):
    """config/<env>/ holds exactly cap-deploy's four inputs, and never what it refuses as one (the owner's rule)."""
    from cap_kit_ops import deploy

    assert changes.REQUIRED == tuple(deploy.INPUTS)
    assert all(changes.root_of(f"config/{ENV}/{n}", ENV) is None for n in deploy.NOT_INPUTS)


# ---- digests ----

def test_the_digest_is_build_wheels_manifest_format(changes, tmp_path):
    """The inputs manifest is MANIFEST's format: build_wheel's own reader (cap-deploy's vendored copy) takes it, line for line."""
    from cap_kit_ops import build_wheel

    tree = inputs(**{"evals/harbor/tasks/acme/fix-1/tests/test_x.py": b"assert True\n"})
    tree["evals/harbor/tasks/acme/fix-1/run.sh"] = ("100755", b"#!/bin/sh\n")
    (tmp_path / "MANIFEST").write_bytes(changes.manifest(tree))
    listed = build_wheel.read_manifest(tmp_path)
    assert [p for p, _, _ in listed] == sorted(tree)
    assert {p: (x, d) for p, x, d in listed}["evals/harbor/tasks/acme/fix-1/run.sh"] == (True, hashlib.sha256(b"#!/bin/sh\n").hexdigest())
    assert changes.digest(tree) == hashlib.sha256(changes.manifest(tree)).hexdigest()
    assert changes.digest(tree) != changes.digest({**tree, f"config/{ENV}/kit.yaml": ("100644", b"other\n")})


# ---- loading a change set ----

def test_a_change_set_loads_and_applies_to_its_tree(changes, tmp_path):
    applied = inputs()
    body, new = write_change(changes, tmp_path / "c", applied, {f"config/{ENV}/kit.yaml": b"edited\n",
                                                                f"evals/harbor/envs/{ENV}/accepted.yaml": b"[]\n"}, note="why")
    change = changes.load_change(tmp_path / "c", ENV)
    assert (change.id, change.env, change.note, change.base, change.tree) == (
        "chg-1", ENV, "why", (ANCHOR, changes.digest(applied)), (ANCHOR, changes.digest(new)))
    assert changes.apply_change(applied, ANCHOR, change, ANCHOR, set(), env=ENV) == new


def bad(changes, tmp_path, mutate=None, edits=None, applied=None, **top):
    applied = applied or inputs()
    write_change(changes, tmp_path / "c", applied, edits if edits is not None else {f"config/{ENV}/kit.yaml": b"edited\n"}, **top)
    if mutate:
        body = json.loads((tmp_path / "c" / "change.json").read_text())
        mutate(body)
        (tmp_path / "c" / "change.json").write_text(json.dumps(body))
    with pytest.raises(changes.ChangeError) as refused:
        changes.load_change(tmp_path / "c", ENV)
    return str(refused.value)


@pytest.mark.parametrize("mutate, says", [
    (lambda b: b.update(format=2), "format 2"),
    (lambda b: b.update(format=True), "format True"),  # a bool is an int to Python, never a format
    (lambda b: b.update(format=1.0), "format 1.0"),
    (lambda b: b.update(format="1"), "format '1'"),
    (lambda b: b["base"].update(extra="x"), "change.json base has keys it can't have: extra"),
    (lambda b: b["tree"].update(extra="x"), "change.json tree has keys it can't have: extra"),
    (lambda b: b["tree"].update(inputs="A" * 64), "lowercase hex SHA-256"),
    (lambda b: b.update(files="x"), "lists no files"),
    (lambda b: b["files"].__setitem__(0, "x"), "op is add, modify or delete"),
    (lambda b: b["files"][0].update(mode=100644), "mode 100644"),
    (lambda b: b.update(env="dev"), "is for environment 'dev'"),
    (lambda b: b.update(id="../x"), "id '../x'"),
    (lambda b: b.update(extra=1), "keys it can't have: extra"),
    (lambda b: b.pop("tree"), "is missing tree"),
    (lambda b: b["base"].update(release="nope"), "lowercase hex SHA-256"),
    (lambda b: b.update(files=[]), "lists no files"),
    (lambda b: b["files"][0].update(op="rename"), "op is add, modify or delete"),
    (lambda b: b["files"][0].update(path="bundles/core/databricks.yml"), "isn't a path a change set may touch"),
    (lambda b: b["files"][0].update(path=f"config/{ENV}/identities.json"), "isn't a path a change set may touch"),
    (lambda b: b["files"].append(dict(b["files"][0])), "listed twice"),
    (lambda b: b["files"][0].update(mode="100755"), "100755 for a task's own scripts"),
    (lambda b: b["files"][0].update(mode="120000"), "mode '120000'"),
    (lambda b: b["files"][0].update(sha256="0" * 64), "SHA-256 differs"),
    (lambda b: b["files"][0].update(import_path="x"), "keys it can't have: import_path"),
    (lambda b: b.update(note=["x"]), "note and author are text"),
])
def test_a_malformed_change_set_is_refused(changes, tmp_path, mutate, says):
    assert says in bad(changes, tmp_path, mutate)


def test_a_required_input_can_be_edited_not_deleted(changes, tmp_path):
    assert "a required input" in bad(changes, tmp_path, edits={f"config/{ENV}/client.json": None})


def test_a_delete_carries_only_its_path_and_op(changes, tmp_path):
    applied = inputs(**{f"evals/harbor/envs/{ENV}/accepted.yaml": b"[]\n"})
    says = bad(changes, tmp_path, lambda b: b["files"][0].update(mode="100644"), edits={f"evals/harbor/envs/{ENV}/accepted.yaml": None},
               applied=applied)
    assert "keys it can't have: mode" in says


def test_a_repeated_key_in_change_json_is_refused(changes, tmp_path):
    write_change(changes, tmp_path / "c", inputs(), {f"config/{ENV}/kit.yaml": b"edited\n"})
    text = (tmp_path / "c" / "change.json").read_text()
    (tmp_path / "c" / "change.json").write_text(text.replace('"id": "chg-1"', '"id": "chg-1", "id": "chg-2"'))
    with pytest.raises(changes.ChangeError, match=r"repeats a key: \['id'\]"):
        changes.load_change(tmp_path / "c", ENV)


def test_a_task_script_may_be_executable(changes, tmp_path):
    applied = inputs()
    body, _ = write_change(changes, tmp_path / "c", applied, {"evals/harbor/tasks/acme/fix-1/run.sh": b"#!/bin/sh\n"})
    body["files"][0]["mode"] = "100755"
    body["tree"]["inputs"] = changes.digest({**applied, "evals/harbor/tasks/acme/fix-1/run.sh": ("100755", b"#!/bin/sh\n")})
    (tmp_path / "c" / "change.json").write_text(json.dumps(body))
    change = changes.load_change(tmp_path / "c", ENV)
    assert changes.apply_change(applied, ANCHOR, change, ANCHOR, set(), env=ENV)["evals/harbor/tasks/acme/fix-1/run.sh"][0] == "100755"
    for path in (f"evals/harbor/envs/{ENV}/prices.yaml", "skills/notes/v1/notes/run.sh"):
        assert "100755 for a task's own scripts" in bad(changes, tmp_path / path.replace("/", "_"),
                                                         lambda b: b["files"][0].update(mode="100755"), edits={path: b"x\n"})


def test_a_deleted_file_left_in_files_is_refused(changes, tmp_path):
    applied = inputs(**{f"evals/harbor/envs/{ENV}/accepted.yaml": b"[]\n"})
    write_change(changes, tmp_path / "c", applied, {f"evals/harbor/envs/{ENV}/accepted.yaml": None})
    (tmp_path / "c" / "files" / "evals" / "harbor" / "envs" / ENV).mkdir(parents=True)
    (tmp_path / "c" / "files" / "evals" / "harbor" / "envs" / ENV / "accepted.yaml").write_bytes(b"[]\n")
    with pytest.raises(changes.ChangeError, match="doesn't list for adding or modifying"):
        changes.load_change(tmp_path / "c", ENV)


def test_files_must_be_regular_and_listed(changes, tmp_path):
    write_change(changes, tmp_path / "c", inputs(), {f"config/{ENV}/kit.yaml": b"edited\n"})
    (tmp_path / "c" / "files" / "stray.txt").write_text("x")
    with pytest.raises(changes.ChangeError, match="doesn't list for adding or modifying: 'stray.txt'"):
        changes.load_change(tmp_path / "c", ENV)
    (tmp_path / "c" / "files" / "stray.txt").unlink()
    target = tmp_path / "c" / "files" / "config" / ENV / "kit.yaml"
    (tmp_path / "elsewhere").write_bytes(b"edited\n")
    target.unlink()
    target.symlink_to(tmp_path / "elsewhere")
    with pytest.raises(changes.ChangeError, match="is a symlink"):
        changes.load_change(tmp_path / "c", ENV)


def test_a_linked_files_folder_is_refused_with_no_file_listed(changes, tmp_path):
    """A delete-only change reads no listed file, so only the files/ check stops rglob following files/ itself (the verifier, #247)."""
    applied = inputs(**{f"evals/harbor/envs/{ENV}/accepted.yaml": b"[]\n"})
    write_change(changes, tmp_path / "c", applied, {f"evals/harbor/envs/{ENV}/accepted.yaml": None})
    (tmp_path / "empty").mkdir()
    shutil.rmtree(tmp_path / "c" / "files", ignore_errors=True)
    (tmp_path / "c" / "files").symlink_to(tmp_path / "empty")
    with pytest.raises(changes.ChangeError, match="files is a symlink"):
        changes.load_change(tmp_path / "c", ENV)


def test_a_symlinked_folder_or_change_json_is_refused(changes, tmp_path):
    """A symlink anywhere between the change set's folder and a file, or as change.json, is refused: the check walks every parent."""
    write_change(changes, tmp_path / "c", inputs(), {f"config/{ENV}/kit.yaml": b"edited\n"})
    real = tmp_path / "real-config"
    (tmp_path / "c" / "files" / "config").rename(real)
    (tmp_path / "c" / "files" / "config").symlink_to(real)
    with pytest.raises(changes.ChangeError, match="files/config is a symlink"):
        changes.load_change(tmp_path / "c", ENV)
    write_change(changes, tmp_path / "d", inputs(), {f"config/{ENV}/kit.yaml": b"edited\n"})
    (tmp_path / "d" / "change.json").rename(tmp_path / "elsewhere.json")
    (tmp_path / "d" / "change.json").symlink_to(tmp_path / "elsewhere.json")
    with pytest.raises(changes.ChangeError, match="change.json is a symlink"):
        changes.load_change(tmp_path / "d", ENV)


def test_config_and_envs_files_are_utf8_text(changes, tmp_path):
    assert "isn't UTF-8 text" in bad(changes, tmp_path, edits={f"config/{ENV}/kit.yaml": b"\xff\xfe"})
    assert "isn't UTF-8 text" in bad(changes, tmp_path / "2", edits={f"evals/harbor/envs/{ENV}/suites/own.yaml": b"\xff\xfe"})
    write_change(changes, tmp_path / "3", inputs(), {"evals/harbor/tasks/acme/fix-1/data.bin": b"\xff\xfe"})  # a task's own data
    assert changes.load_change(tmp_path / "3", ENV).files[0].data == b"\xff\xfe"


def test_size_limits(changes, tmp_path, monkeypatch):
    monkeypatch.setattr(changes, "FILE_MAX", 4)
    assert "at most 4" in bad(changes, tmp_path, edits={f"config/{ENV}/kit.yaml": b"edited\n"})
    monkeypatch.setattr(changes, "FILE_MAX", 1 << 20)
    monkeypatch.setattr(changes, "CHANGE_MAX", 10)
    assert "a change set is at most 10" in bad(changes, tmp_path / "2", edits={f"config/{ENV}/kit.yaml": b"edited\n",
                                                                                f"evals/harbor/envs/{ENV}/prices.yaml": b"p: 1\n"})
    monkeypatch.setattr(changes, "CHANGE_JSON_MAX", 10)
    assert "change.json is larger than 10 bytes" in bad(changes, tmp_path / "3")


def test_an_unreadable_change_json_is_named_by_class(changes, tmp_path):
    (tmp_path / "c").mkdir()
    (tmp_path / "c" / "change.json").write_text("{nope")
    with pytest.raises(changes.ChangeError, match=r"can't be read \(JSONDecodeError\)"):
        changes.load_change(tmp_path / "c", ENV)


# ---- applying ----

def loaded(changes, tmp_path, applied, edits, **kw):
    write_change(changes, tmp_path / "c", applied, edits, **kw)
    return changes.load_change(tmp_path / "c", ENV)


def test_a_change_from_another_release_or_older_inputs_needs_a_rebase(changes, tmp_path):
    applied = inputs()
    change = loaded(changes, tmp_path, applied, {f"config/{ENV}/kit.yaml": b"edited\n"})
    with pytest.raises(changes.ChangeError, match="rebase: the change was drafted on release aaaaaaaaaaaa"):
        changes.apply_change(applied, OTHER, change, ANCHOR, set(), env=ENV)
    moved = {**applied, f"evals/harbor/envs/{ENV}/prices.yaml": ("100644", b"p: 1\n")}  # another change landed first
    with pytest.raises(changes.ChangeError, match="another change applied first"):
        changes.apply_change(moved, ANCHOR, change, ANCHOR, set(), env=ENV)


def test_an_upgrade_is_a_change_whose_tree_names_another_release(changes, tmp_path):
    applied = inputs()
    change = loaded(changes, tmp_path, applied, {f"config/{ENV}/kit.yaml": b"edited\n"}, tree_release=OTHER)
    assert change.tree[0] == OTHER and changes.apply_change(applied, ANCHOR, change, OTHER, set(), env=ENV)[f"config/{ENV}/kit.yaml"][1] == \
        b"edited\n"


def test_a_change_applies_only_with_the_release_its_tree_names(changes, tmp_path):
    applied = inputs()
    change = loaded(changes, tmp_path, applied, {f"config/{ENV}/kit.yaml": b"edited\n"}, tree_release=OTHER)
    with pytest.raises(changes.ChangeError, match="the change is for release bbbbbbbbbbbb, and this run deploys aaaaaaaaaaaa"):
        changes.apply_change(applied, ANCHOR, change, ANCHOR, set(), env=ENV)


def test_apply_checks_the_environment_ops_and_modes(changes):
    """A Change for another environment, or with an op or mode load_change would refuse, is refused here too (the verifier, #242)."""
    dev = {f"config/dev/{n}": ("100644", b"x\n") for n in changes.REQUIRED}
    change = changes.Change("c", "dev", (ANCHOR, changes.digest({})), (ANCHOR, changes.digest(dev)),
                            tuple(changes.FileChange(p, "add", "100644", d) for p, (_, d) in dev.items()))
    with pytest.raises(changes.ChangeError, match="for environment 'dev', and this run is 'prod'"):
        changes.apply_change({}, ANCHOR, change, ANCHOR, set(), env=ENV)
    applied = inputs()
    for f in (changes.FileChange(f"evals/harbor/envs/{ENV}/prices.yaml", "add", "120000", b"x\n"),
              changes.FileChange(f"evals/harbor/envs/{ENV}/prices.yaml", "add", "100755", b"x\n"),
              changes.FileChange(f"evals/harbor/envs/{ENV}/prices.yaml", "add", "100644", None),
              changes.FileChange(f"evals/harbor/envs/{ENV}/prices.yaml", "rename", "100644", b"x\n"),
              changes.FileChange(f"evals/harbor/envs/{ENV}/prices.yaml", ["add"], "100644", b"x\n")):
        bad = changes.Change("c", ENV, (ANCHOR, changes.digest(applied)), (ANCHOR, "0" * 64), (f,))
        with pytest.raises(changes.ChangeError, match="add, modify or delete; 100644, or 100755"):
            changes.apply_change(applied, ANCHOR, bad, ANCHOR, set(), env=ENV)


def test_a_file_where_the_inputs_need_a_folder_is_refused(changes):
    """Built in memory, since no disk holds a file and a folder of one name: a tree that can't be written out is refused."""
    applied = inputs(**{"evals/harbor/tasks/acme/fix/task.toml": b"x = 1\n"})
    files = (changes.FileChange("evals/harbor/tasks/acme/fix/tests", "add", "100644", b"x\n"),
             changes.FileChange("evals/harbor/tasks/acme/fix/tests/test_x.py", "add", "100644", b"x\n"))
    new = {**applied, **{f.path: (f.mode, f.data) for f in files}}
    change = changes.Change("c", ENV, (ANCHOR, changes.digest(applied)), (ANCHOR, changes.digest(new)), files)
    with pytest.raises(changes.ChangeError, match="a file where the inputs need a folder: evals/harbor/tasks/acme/fix/tests"):
        changes.apply_change(applied, ANCHOR, change, ANCHOR, set(), env=ENV)


def test_apply_rechecks_every_path(changes):
    """A Change built without load_change (10b's own copy, a test) still can't touch a path outside the allowlist."""
    applied = inputs()
    change = changes.Change("c", ENV, (ANCHOR, changes.digest(applied)), (ANCHOR, "0" * 64),
                            (changes.FileChange("bundles/core/databricks.yml", "add", "100644", b"x\n"),))
    with pytest.raises(changes.ChangeError, match="paths a change set may not touch: bundles/core/databricks.yml"):
        changes.apply_change(applied, ANCHOR, change, ANCHOR, set(), env=ENV)


def test_ops_must_match_the_applied_inputs(changes, tmp_path):
    applied = inputs()
    change = loaded(changes, tmp_path / "a", applied, {f"evals/harbor/envs/{ENV}/prices.yaml": b"p: 1\n"})
    with_prices = {**applied, f"evals/harbor/envs/{ENV}/prices.yaml": ("100644", b"p: 0\n")}
    with pytest.raises(changes.ChangeError, match="already an input"):
        changes.apply_change(with_prices, ANCHOR, change.__class__(change.id, ENV, (ANCHOR, changes.digest(with_prices)), change.tree,
                                                                    change.files), ANCHOR, set(), env=ENV)
    gone = loaded(changes, tmp_path / "b", with_prices, {f"evals/harbor/envs/{ENV}/prices.yaml": None})
    with pytest.raises(changes.ChangeError, match="isn't an input"):
        changes.apply_change(applied, ANCHOR, gone.__class__(gone.id, ENV, (ANCHOR, changes.digest(applied)), gone.tree, gone.files),
                             ANCHOR, set(), env=ENV)


def test_the_tree_digest_must_match_what_the_files_give(changes, tmp_path):
    applied = inputs()
    change = loaded(changes, tmp_path, applied, {f"config/{ENV}/kit.yaml": b"edited\n"})
    lying = change.__class__(change.id, ENV, change.base, (ANCHOR, "0" * 64), change.files)
    with pytest.raises(changes.ChangeError, match="don't give its tree digest"):
        changes.apply_change(applied, ANCHOR, lying, ANCHOR, set(), env=ENV)


def test_required_inputs_stay(changes):
    applied = inputs()
    change = changes.Change("c", ENV, (ANCHOR, changes.digest(applied)), (ANCHOR, "0" * 64),
                            (changes.FileChange(f"config/{ENV}/kit.yaml", "delete"),))
    with pytest.raises(changes.ChangeError, match="leaves out required inputs: kit.yaml"):
        changes.apply_change(applied, ANCHOR, change, ANCHOR, set(), env=ENV)


@pytest.mark.parametrize("path, release", [
    ("evals/harbor/tasks/cap-fix-median/extra.txt", {"evals/harbor/tasks/cap-fix-median/task.toml"}),  # into a release task folder
    ("skills/release-notes/v1/release-notes/SKILL.md", {"skills/release-notes/v1/release-notes/SKILL.md"}),  # a release skill's file
    ("skills/release-notes/v1/release-notes/extra.md", {"skills/release-notes/v1/release-notes/SKILL.md"}),  # into its folder
])
def test_the_overlay_never_shadows_the_release(changes, tmp_path, path, release):
    applied = inputs()
    change = loaded(changes, tmp_path, applied, {path: b"x\n"})
    with pytest.raises(changes.ChangeError, match="shadow the release's own files"):
        changes.apply_change(applied, ANCHOR, change, ANCHOR, release, env=ENV)


def test_the_overlay_against_the_real_release_tree(changes, tmp_path):
    """A new repo's task and a new skill version don't clash with this tree's own tasks and skills; the kit's own task does."""
    release = set(subprocess_ls())
    assert not changes.overlay_clashes({"evals/harbor/tasks/acme-api/fix-1/task.toml", "skills/release-notes/v99/x/SKILL.md"},
                                       release, ENV)
    assert changes.overlay_clashes({"evals/harbor/tasks/cap-fix-median/new.txt"}, release, ENV) == [
        "evals/harbor/tasks/cap-fix-median/new.txt"]


def subprocess_ls():
    import subprocess

    return subprocess.run(["git", "-C", str(REPO), "ls-files"], capture_output=True, text=True, check=True).stdout.split("\n")


# ---- kit.yaml ----

@pytest.mark.parametrize("key", ["catalog", "workspace_host", "workspace_id", "account_id", "kit_folder", "ci_client_id",
                                 "probe_client_id", "eval_client_id", "trial_client_id", "image_publisher_client_id",
                                 "provisioning_client_id"])
def test_kit_yaml_keys_that_name_the_install_cant_change(changes, key):
    old = {k: f"old-{k}" for k in changes.IMMUTABLE} | {"warehouse_id": "w1", "bundles": {"evals": {"alert_email": "a@x"}}}
    assert changes.check_kit_yaml(old, {**old, key: "new"}) == [
        f"kit.yaml {key} can't change after install ('old-{key}' to 'new'): remove the install and reinstall"]
    assert changes.check_kit_yaml(old, {**old, "warehouse_id": "w2", "bundles": {}}) == []  # everything else may


@pytest.mark.parametrize("key", ["catalog", "workspace_id", "kit_folder", "ci_application_id", "probe_application_id", "eval_application_id",
                                 "trial_application_id", "trial_secret", "reviewers_group", "environment", "kit_commit"])
def test_a_bundle_override_of_an_identity_or_derived_key_is_refused(changes, key):
    """Set, changed or removed under bundles.<b>: each is refused, like modules/bundle-vars' reserved keys (defense in depth)."""
    old = {"catalog": "c", "bundles": {"evals": {"alert_email": "a@x"}}}
    set_ = {**old, "bundles": {"evals": {"alert_email": "a@x", key: "ci-id"}}}
    says = f"kit.yaml bundles.evals.{key} can't be set or changed by a change (None to 'ci-id'): it names the install or is derived"
    assert changes.check_kit_yaml(old, set_) == [says]
    assert changes.check_kit_yaml(set_, old) == [says.replace("(None to 'ci-id')", "('ci-id' to None)")]
    assert changes.check_kit_yaml(set_, set_) == []


def test_bundle_immutables_are_bundle_vars_reserved_keys(changes):
    """changes.BUNDLE_IMMUTABLE names the bundle variables modules/bundle-vars reserves that a bundle declares."""
    src = (REPO / "infra/terraform/workspace/modules/bundle-vars/main.tf").read_text()
    block = re.search(r"\n  reserved = \{\n(.*?)\n  \}\n", src, re.S)[1]
    reserved = set(re.findall(r"^    ([a-z_]+) += ", block, re.M))
    declared = set()
    for b in ("core", "admin", "telemetry", "evals"):
        declared |= set((yaml.safe_load((REPO / f"bundles/{b}/databricks.yml").read_text()).get("variables") or {}))
    assert set(changes.BUNDLE_IMMUTABLE) == reserved & declared


def test_kit_yaml_schema_keys_match_kit_tf_and_refuse_unknown_keys(changes):
    """Decision 1(b): changes.KIT_TOP_KEYS, KIT_TF_KEYS, KIT_POLICY_KEYS and KIT_BUNDLE_NAMES match kit.tf / bundle-vars,
    and check_kit_yaml refuses unknown top-level, terraform.*, grant_policies.* and bundles.* keys."""
    kit_tf = (REPO / "infra/terraform/workspace/kit.tf").read_text()

    def tf_list(name: str) -> set[str]:
        m = re.search(rf"\b{name}\s*=\s*\[(.*?)\]", kit_tf, re.S)
        assert m, name
        return set(re.findall(r'"([a-z0-9_]+)"', m.group(1)))

    expected_top = tf_list("kit_top_required") | tf_list("kit_top_optional") | {"terraform", "model_labels", "bundles"}
    expected_tf = tf_list("kit_tf_required") | tf_list("kit_tf_optional")
    assert "study_reader_model_services" in tf_list("kit_tf_optional") & tf_list("kit_tf_lists")
    expected_policy = tf_list("kit_policy_required") | tf_list("kit_policy_strings")
    assert changes.KIT_TOP_KEYS == expected_top
    assert changes.KIT_TF_KEYS == expected_tf
    assert changes.KIT_POLICY_KEYS == expected_policy

    bvars = (REPO / "infra/terraform/workspace/modules/bundle-vars/main.tf").read_text()
    bundle_names = set(re.findall(r'"([a-z0-9_]+)"', re.search(r"bundle_names\s*=\s*\[(.*?)\]", bvars)[1]))
    assert changes.KIT_BUNDLE_NAMES == bundle_names

    base = {"catalog": "c", "terraform": {"obs_readers": ["a@x"]}}
    assert changes.check_kit_yaml(base, {**base, "pw": "supersecret"}) == ["kit.yaml key 'pw' isn't a kit.yaml key"]
    assert changes.check_kit_yaml(base, {**base, "custom_unknown": "supersecret"}) == [
        "kit.yaml key 'custom_unknown' isn't a kit.yaml key"
    ]
    assert changes.check_kit_yaml(base, {**base, "terraform": {"obs_readers": ["a@x"], "pw": "supersecret"}}) == [
        "kit.yaml terraform.pw isn't a kit.yaml key"
    ]
    assert changes.check_kit_yaml(
        base,
        {**base, "terraform": {"grant_policies": {"pol1": {"schema": "s", "for_securable_type": "TABLE", "to_principals": ["u"], "when_condition": "1=1", "secret_extra": "x"}}}},
    ) == ["kit.yaml terraform.grant_policies.pol1.secret_extra isn't a kit.yaml key"]
    assert changes.check_kit_yaml(base, {**base, "bundles": {"unknown_bundle": {"pw": "supersecret"}}}) == [
        "kit.yaml bundles.unknown_bundle: no such bundle (admin, core, evals, telemetry)"
    ]


def test_study_reader_model_services_opt_in_and_removal_are_access_changes(changes):
    tf = {"model_service_users": ["developers"], "extra_model_services": ["coding_astra"]}
    base = {"terraform": tf}
    enabled = {"terraform": {**tf, "study_reader_model_services": ["coding_astra", "coding_default"]}}
    empty = {"terraform": {**tf, "study_reader_model_services": []}}
    old = inputs()
    new = {**old, f"config/{ENV}/kit.yaml": ("100644", b"changed\n")}
    for before, after in [(base, enabled), (enabled, empty), (enabled, base)]:
        assert changes.check_kit_yaml(before, after) == []
        line, = changes.report(old, new, ENV, (before, after))
        assert "[access changed: terraform.study_reader_model_services" in line
        assert "EXECUTE" in line and "coding_astra" in line and "coding_default" in line
        assert "CAN_USE on the cap-evals SQL warehouse" in line


@pytest.mark.parametrize("services, other", [
    (None, {}), ("coding_default", {}), ({"coding_default": []}, {}), ([1], {}), (["coding_default"] * 2, {}),
    (["coding_fast"], {}), (["cap_assistant"], {}), (["coding_astra"], {}),
    (["coding_default"], {"developer_owned_model_services": ["coding_default"]}),
    (["coding_astra"], {"extra_model_services": ["coding_astra"], "pilot_model_service_users": {"coding_astra": []}}),
])
def test_study_reader_model_services_must_be_installed_and_kit_owned(changes, services, other):
    tf = {"study_reader_model_services": services, **other}
    assert any("terraform.study_reader_model_services" in p for p in changes.check_kit_yaml({}, {"terraform": tf}))


def test_study_model_groups_cannot_hold_other_roles_even_when_disabled(changes):
    group = "cap-study-model-123-prod-us-coding_default"
    for key in ("model_service_users", "obs_readers", "eval_readers", "trace_readers", "trace_writers",
                "transcript_readers", "beta_skill_users", "secret_recorders"):
        assert changes.check_kit_yaml({}, {"terraform": {key: [group]}})
    for doc in [
        {"terraform": {"pilot_model_service_users": {"coding_fast": [group]}}},
        {"terraform": {"eval_job_deployers": [f" Groups/{group.upper()} "]}},
        {"terraform": {"grant_policies": {"role": {"to_principals": [group]}}}},
        {"command_center_group": group},
        {"bundles": {"admin": {"admin_user": group}}},
        {"bundles": {"evals": {"session_reviewers": f"someone, {group}"}}},
    ]:
        assert any("cap-study-model" in p for p in changes.check_kit_yaml({}, doc))
    assert changes.check_kit_yaml({}, {"model_labels": {"coding_default": group}}) == []


# ---- overlaid Harbor YAML (the owner's allowlist) ----

RELEASE = {"evals/harbor/tasks/cap-fix-median/task.toml", "evals/kit-tests/tasks/more-itertools/pr-1/task.toml",
           "evals/harbor/suites/calibrated.yaml", "evals/harbor/suites/calibrated.profile.yaml", "evals/kit-tests/suites/customer.yaml"}
# Every kind of envs file is present, so a refused eval_suite is refused for its kind, not for naming nothing.
OVERLAY = {"evals/harbor/tasks/acme/fix-1/task.toml", f"evals/harbor/envs/{ENV}/suites/own.yaml",
           f"evals/harbor/envs/{ENV}/suites/own.profile.yaml", f"evals/harbor/envs/{ENV}/prices.yaml",
           f"evals/harbor/envs/{ENV}/accepted.yaml"}


def test_an_own_work_suite_passes(changes):
    doc = {"tasks": [{"path": "tasks/acme/fix-1"}, {"path": "tasks/cap-fix-median"}, {"name": "hello-world/hello-world"},
                     {"path": "../kit-tests/tasks/more-itertools/pr-1"}],
           "datasets": [{"name": "terminal-bench", "version": "2.0", "task_names": ["a", "b"]}], "environment": {"force_build": True}}
    assert changes.check_suite(doc, OVERLAY, RELEASE) == []


@pytest.mark.parametrize("doc, says", [
    ({"agents": [{"name": "x"}]}, "key 'agents' isn't allowed"),
    ({"import_path": "x:y"}, "key 'import_path' isn't allowed"),
    ({"user_agent": {"name": "claude-code"}}, "only the release's own suites may have a simulated user"),
    ({"tasks": [{"path": "tasks/acme/fix-1", "import_path": "x:y"}]}, "tasks[0] has a path or a name"),
    ({"tasks": [{"path": "tasks/acme/fix-1", "kwargs": {}}]}, "tasks[0] has a path or a name"),
    ({"tasks": [{}]}, "tasks[0] has a path or a name"),
    ({"tasks": [{"path": "tasks/acme/fix-1", "name": "hello-world/hello-world"}]}, "tasks[0] has a path or a name"),  # Harbor: not both
    ({"tasks": [{"name": 3}]}, "tasks[0].name 3 isn't <org>/<name>"),
    ({"tasks": [{"name": "hello-world"}]}, "isn't <org>/<name>"),
    ({"tasks": [{"name": "a/b/c"}]}, "isn't <org>/<name>"),
    ({"tasks": ["tasks/acme/fix-1"]}, "tasks[0] has a path or a name"),
    ({"tasks": "tasks/acme"}, "tasks is a list"),
    ({"datasets": [{"name": "d", "import_path": "x"}]}, "datasets[0] has only"),
    ({"datasets": [{"name": "d", "task_names": "a"}]}, "datasets[0] has only"),
    ({"environment": {"import_path": "x:y"}}, "environment has only force_build"),
    ({"environment": {"type": "docker"}}, "environment has only force_build"),
    ({"environment": {"force_build": "yes"}}, "environment has only force_build"),
    (["tasks"], "a suite is a mapping"),
    ({"tasks": 5}, "tasks is a list"),
    ({"datasets": True}, "datasets is a list"),
    ({1: "x", "a": 1}, "key 1 isn't allowed"),
    ({"tasks": [{"name": "../.."}]}, "isn't <org>/<name>"),
    ({"tasks": [{"name": "./x"}]}, "isn't <org>/<name>"),
    ({"tasks": [{"name": "a/.."}]}, "isn't <org>/<name>"),
    ({"datasets": [{"name": "../x"}]}, "datasets[0].name '../x' isn't a registry dataset or <org>/<name>"),
    ({"datasets": [{"name": "a/b/c"}]}, "isn't a registry dataset or <org>/<name>"),
])
def test_forbidden_suite_keys_are_refused_at_each_level(changes, doc, says):
    assert any(says in p for p in changes.check_suite(doc, OVERLAY, RELEASE)), changes.check_suite(doc, OVERLAY, RELEASE)


@pytest.mark.parametrize("path, says", [
    ("../../ops/cap_kit_ops", "outside the task folders"),
    ("tasks/../../../ops", "outside the task folders"),
    ("/etc", "isn't a relative path"),
    ("https://example.invalid/task", "isn't a relative path"),
    ("file:tasks/acme/fix-1", "isn't a relative path"),
    ("tasks/acme/missing", "names no task"),
    ("suites", "outside the task folders"),
])
def test_a_task_path_that_escapes_or_names_nothing_is_refused(changes, path, says):
    assert any(says in p for p in changes.check_suite({"tasks": [{"path": path}]}, OVERLAY, RELEASE))


def test_the_kits_shipped_suites_pass_but_for_the_simulated_user(changes):
    """Cover every tracked suite, including the opt-in development corpus. Only release suites may carry `user_agent`."""
    release = set(subprocess_ls())
    suites = [p for p in release if re.fullmatch(r"evals/.+/suites/.+\.yaml", p) and not p.endswith(".profile.yaml")]
    assert len(suites) >= 3
    for path in suites:
        doc = yaml.safe_load((REPO / path).read_text()) or {}
        problems = changes.check_suite({k: v for k, v in doc.items() if k != "user_agent"}, set(), release)
        assert problems == [], (path, problems)


def test_default_release_resolves_smoke_and_own_work_without_dev_suites(changes, kit):
    """Use cap-deploy's manifest reader so checkout-only files cannot satisfy a suite reference."""
    release = {path for path, _, _ in kit["deploy"].build_wheel.read_manifest(kit["release"])}
    assert not any(path.startswith(("tests/", "evals/kit-tests/", "docs/evidence/")) for path in release)
    assert not any(path.startswith(("evals/harbor/tests/", "ops/tests/")) for path in release)
    assert not any(path.startswith("bundles/admin/app/") and path.endswith((".test.ts", ".test.tsx")) for path in release)
    assert not any(path.startswith("infra/terraform/") and path.endswith(".tftest.hcl") for path in release)
    assert "evals/harbor/tasks/cap-fix-median/tests/test.sh" in release
    assert changes.check_eval_suite("suites/smoke.yaml", ENV, OVERLAY, release) == []
    smoke = yaml.safe_load((kit["release"] / "evals/harbor/suites/smoke.yaml").read_text())
    assert changes.check_suite(smoke, set(), release) == []
    assert changes.check_eval_suite(f"envs/{ENV}/suites/own.yaml", ENV, OVERLAY, release) == []
    assert changes.check_suite({"tasks": [{"path": "tasks/acme/fix-1"}]}, OVERLAY, release) == []
    assert "names no suite in the release" in changes.check_eval_suite("../kit-tests/suites/customer.yaml", ENV, OVERLAY, release)[0]


def test_profile_keys_are_the_gates(changes):
    src = (REPO / "evals/harbor/gate.py").read_text()
    block = re.search(r"unknown := sorted\(set\(profile\) - \{(.*?)\}\)", src, re.S)[1]
    assert set(re.findall(r'"([a-z_]+)"', block)) == changes.PROFILE_KEYS
    for path in [p for p in subprocess_ls() if p.endswith(".profile.yaml")]:
        assert changes.check_profile(yaml.safe_load((REPO / path).read_text())) == [], path
    assert changes.check_profile({"anchors": [], "import_path": "x"}) == ["key 'import_path' isn't a profile key"]
    assert changes.check_profile({"anchors": [], 2: 1, "z": 0}) == ["key 'z' isn't a profile key", "key 2 isn't a profile key"]


@pytest.mark.parametrize("value, ok", [
    ("suites/calibrated.yaml", True), (f"envs/{ENV}/suites/own.yaml", True), ("../kit-tests/suites/customer.yaml", True),
    # written plainly only: the gate's slot matches the suite string exactly (the verifier, #242)
    (f"envs/{ENV}/suites/../suites/own.yaml", False), ("./suites/calibrated.yaml", False), ("suites//calibrated.yaml", False),
    ("suites/calibrated.yaml/", False), ("../harbor/suites/calibrated.yaml", False),
    ("../../evals/harbor/suites/calibrated.yaml", False), (f"../harbor/envs/{ENV}/suites/own.yaml", False),
    ("https://example.invalid/s.yaml", False), ("file:suites/calibrated.yaml", False), ("s3://b/s.yaml", False),
    ("/evals/harbor/suites/calibrated.yaml", False), ("../../ops/x.yaml", False), ("suites/missing.yaml", False),
    ("envs/dev/suites/own.yaml", False), ("tasks/acme/fix-1/task.toml", False), ("suites\\calibrated.yaml", False), ("", False),
    (None, False), (3, False),
    # never a profile, accepted.yaml or prices.yaml: Harbor would read it as a job config (the verifier's polyglot, #242)
    (f"envs/{ENV}/prices.yaml", False), (f"envs/{ENV}/accepted.yaml", False), (f"envs/{ENV}/suites/own.profile.yaml", False),
    ("suites/calibrated.profile.yaml", False),
])
def test_eval_suite_is_a_relative_path_to_an_allowed_suite(changes, value, ok):
    assert (changes.check_eval_suite(value, ENV, OVERLAY, RELEASE) == []) is ok


def test_eval_suite_rules_hold_on_their_own(changes):
    """Each rule refuses on its own: a release YAML outside the suite folders, an overlaid one outside envs/<env>/, and a listed
    suite whose name holds a ':', which Harbor's -c could read as a scheme."""
    release = RELEASE | {"evals/harbor/prices.yaml", "evals/harbor/suites/a:b.yaml", "evals/harbor/suites/calibrated.profile.yaml"}
    overlay = OVERLAY | {f"config/{ENV}/kit.yaml", f"evals/harbor/envs/{ENV}/prices.yaml", "evals/harbor/suites/listed.yaml"}
    assert "is neither a release suite" in changes.check_eval_suite("prices.yaml", ENV, overlay, release)[0]
    assert "is neither a release suite" in changes.check_eval_suite(f"../../config/{ENV}/kit.yaml", ENV, overlay, release)[0]
    assert "is neither a release suite" in changes.check_eval_suite("suites/calibrated.profile.yaml", ENV, overlay, release)[0]
    assert "is neither a release suite" in changes.check_eval_suite(f"envs/{ENV}/prices.yaml", ENV, overlay, release)[0]
    assert "with no scheme" in changes.check_eval_suite("suites/a:b.yaml", ENV, overlay, release)[0]
    assert "write 'suites/calibrated.yaml'" in changes.check_eval_suite("./suites/calibrated.yaml", ENV, overlay, release)[0]
    assert "write 'suites/calibrated.yaml'" in changes.check_eval_suite("../harbor/suites/calibrated.yaml", ENV, overlay, release)[0]
    # a suite folder path is the release's alone: one the inputs list is never a target
    assert "names no suite in the release" in changes.check_eval_suite("suites/listed.yaml", ENV, overlay, release)[0]


# ---- the whole tree ----

def tree_with(**files):
    return inputs(**{p: d if isinstance(d, bytes) else yaml.safe_dump(d).encode() for p, d in files.items()})


SUITE = f"evals/harbor/envs/{ENV}/suites/own.yaml"
PROFILE = f"evals/harbor/envs/{ENV}/suites/own.profile.yaml"
TASK = "evals/harbor/tasks/acme/fix-1/task.toml"


def test_a_clean_inputs_tree_passes(changes):
    tree = tree_with(**{SUITE: {"tasks": [{"path": "tasks/acme/fix-1"}]}, PROFILE: {"kind": "regression", "margin": 0.1},
                        TASK: b'[metadata]\nsource_repo = "acme/api"\n[environment]\nenv = { A = "1" }\n'})
    assert changes.check_inputs(tree, ENV, RELEASE, yaml.safe_load, eval_suite=f"envs/{ENV}/suites/own.yaml") == []
    assert changes.check_inputs(tree, ENV, RELEASE, yaml.safe_load) == []
    assert changes.check_inputs(tree, ENV, RELEASE, yaml.safe_load, eval_suite="suites/calibrated.yaml") == []


@pytest.mark.parametrize("files, eval_suite, says", [
    ({SUITE: {"tasks": [{"path": "tasks/acme/fix-1", "import_path": "x:y"}]}}, None, f"{SUITE}: tasks[0] has a path or a name"),
    ({SUITE: {"agents": [{"import_path": "x:y"}]}}, None, f"{SUITE}: key 'agents' isn't allowed"),
    ({SUITE: b"tasks: [\n"}, None, f"{SUITE} isn't YAML"),
    ({PROFILE: {"kind": "regression", "import_path": "x"}}, None, f"{PROFILE}: key 'import_path' isn't a profile key"),
    ({PROFILE: b"- [\n"}, None, f"{PROFILE} isn't YAML"),
    ({TASK: b'[environment]\nenv = { T = "${CAP_TRIAL_CLIENT_SECRET}" }\n'}, None, f"{TASK}: task.toml environment.env.T holds '${{'"),
    ({TASK: b'[verifier]\nenv = { K = "x${OPENAI_API_KEY}" }\n'}, None, "task.toml verifier.env.K holds '${'"),
    ({TASK: b'[[steps]]\nenv = ["${A}"]\n'}, None, "task.toml steps[0].env[0] holds '${'"),
    ({TASK: b"[nope\n"}, None, f"{TASK}: task.toml isn't TOML"),
    ({"evals/harbor/tasks/acme/fix-1/sub/task.toml": b'x = "${A}"\n'}, None, "sub/task.toml: task.toml x holds '${'"),
    # the polyglot: a prices.yaml that the gate reads as prices, named as the suite Harbor would run
    ({f"evals/harbor/envs/{ENV}/prices.yaml": {"import_path": "x:y"}}, f"envs/{ENV}/prices.yaml", "is neither a release suite"),
    ({}, f"envs/{ENV}/suites/missing.yaml", "names no suite in the release or the inputs"),
])
def test_the_inputs_tree_is_checked_as_a_whole(changes, files, eval_suite, says):
    problems = changes.check_inputs(tree_with(**files), ENV, RELEASE, yaml.safe_load, eval_suite=eval_suite)
    assert any(says in p for p in problems), problems


def test_a_task_toml_without_interpolation_passes(changes):
    assert changes.check_task_toml(b'[metadata]\nnote = "costs $5"\n[environment]\nenv = { A = "$HOME" }\n') == []


# ---- the approver's diff ----

def test_the_diff_flags_what_an_approver_mustnt_miss(changes):
    old = inputs(**{f"evals/harbor/envs/{ENV}/accepted.yaml": b"[]\n",
                    "evals/harbor/tasks/acme/fix-1/task.toml": b'[metadata]\nkit_repo = false\n[verifier]\ntimeout_sec = 60\n'})
    new = dict(old)
    for name in ("coding-agent-config.json", "client.json", "kill-switch.json"):
        new[f"config/{ENV}/{name}"] = ("100644", b"changed\n")
    new[f"evals/harbor/envs/{ENV}/prices.yaml"] = ("100644", b"p: 1\n")
    del new[f"evals/harbor/envs/{ENV}/accepted.yaml"]
    new["evals/harbor/tasks/acme/fix-1/task.toml"] = ("100644", b'[metadata]\nkit_repo = true\n[verifier]\ntimeout_sec = 90\n')
    new["evals/harbor/tasks/acme/fix-1/tests/test_x.py"] = ("100644", b"assert 1\n")
    new["skills/notes/v2/notes/SKILL.md"] = ("100644", b"# notes\n")
    notes_sha = hashlib.sha256(b"# notes\n").hexdigest()
    lines = changes.report(old, new, ENV)
    assert lines == [
        f"modify config/{ENV}/client.json [developer client pins changed: the versions developer machines install] "
        f"[not valid JSON: see Files (+1/-1 lines changed in config/{ENV}/client.json)]",
        f"modify config/{ENV}/coding-agent-config.json [developer config changed: the models, MCP servers and skills developers' "
        f"agents get] [not valid JSON: see Files (+1/-1 lines changed in config/{ENV}/coding-agent-config.json)]",
        f"modify config/{ENV}/kill-switch.json [kill switch changed] "
        f"[not valid JSON: see Files (+1/-1 lines changed in config/{ENV}/kill-switch.json)]",
        f"delete evals/harbor/envs/{ENV}/accepted.yaml [the baseline returns to the last 3 runs]",
        f"add evals/harbor/envs/{ENV}/prices.yaml [prices changed] [price values: p=added 1]",
        "modify evals/harbor/tasks/acme/fix-1/task.toml [integrity scope changed: kit_repo = true narrows kit_data_access for this "
        "task] [grader changed: the task's [verifier], [environment] or steps]",
        "add evals/harbor/tasks/acme/fix-1/tests/test_x.py [grader changed: the task's tests]",
        f"add skills/notes/v2/notes/SKILL.md [skill changed: developers' agents run it once it's published] "
        f"[file skills/notes/v2/notes/SKILL.md: 8 bytes, sha256={notes_sha}] "
        "[excerpt: # notes] [full verbatim text is shown in 'Files in this change set' on the approval page]",
    ]
    assert changes.report(old, old, ENV) == []


def test_the_diff_flags_kit_yaml_suites_profiles_and_graders(changes):
    old = inputs(**{TASK: b'[metadata]\nsource_repo = "acme/api"\n'})
    new = {**old, SUITE: ("100644", b"tasks: []\n"), PROFILE: ("100644", b"margin: 0.1\n"),
           TASK: ("100644", b'[metadata]\nsource_repo = "acme/other"\n[[steps]]\nname = "a"\n'),
           "evals/harbor/tasks/acme/fix-1/environment/Dockerfile": ("100644", b"FROM ubuntu:24.04\n"),
           f"config/{ENV}/kit.yaml": ("100644", b"changed\n")}
    kit = ({"warehouse_id": "w1", "terraform": {"obs_readers": ["a"]},
            "bundles": {"evals": {"alert_email": "a@x", "session_reviewers": "a@x", "integrity_reviewers": "a@x"}}},
           {"warehouse_id": "w2", "terraform": {"obs_readers": ["a", "b"]},
            "bundles": {"evals": {"alert_email": "b@x", "session_reviewers": "a@x,b@x", "integrity_reviewers": "b@x"}}})
    assert changes.report(old, new, ENV, kit) == [
        f"modify config/{ENV}/kit.yaml [access changed: bundles.evals.integrity_reviewers (sees the passed eval trials with a "
        "suspicious integrity finding other than network, and the tool calls around each), bundles.evals.session_reviewers (sees the "
        "transcripts (developers' prompts, tool calls and the agents' replies, redacted and cut) of the sessions the online review "
        "flags or samples), terraform.obs_readers] [environment values changed: bundles.evals.alert_email, warehouse_id] "
        "[values changed: bundles.evals.alert_email: a@x -> b@x; bundles.evals.integrity_reviewers: a@x -> b@x; "
        "bundles.evals.session_reviewers: a@x -> a@x,b@x; terraform.obs_readers: (a) -> (a, b); warehouse_id: w1 -> w2]",
        f"add {PROFILE} [verdict profile changed: its margin, kind, anchors and canaries decide verdicts] [profile values: margin=added 0.1]",
        f"add {SUITE} [eval suite changed: what the eval Jobs run] [suite values: tasks=added ()]",
        "add evals/harbor/tasks/acme/fix-1/environment/Dockerfile [grader changed: the task's environment, where a separate verifier "
        "also runs]",
        f"modify {TASK} [integrity scope changed: source_repo scopes upstream_fetch] [grader changed: the task's [verifier], "
        "[environment] or steps]",
    ]
    assert changes.report(old, new, ENV)[0] == f"modify config/{ENV}/kit.yaml [its keys aren't named: no parsed kit.yaml was given]"


@pytest.mark.parametrize("key", ["terraform.admin_app_name", "terraform.extra_model_services",
                                 "terraform.developer_owned_model_services", "bundles.admin.admin_user"])
def test_more_keys_that_grant_access_are_flagged(changes, key):
    scope, name = key.split(".", 1)
    def doc(v):
        return {"terraform": {name: v}} if scope == "terraform" else {"bundles": {"admin": {name.split(".")[-1]: v}}}
    old = inputs()
    new = {**old, f"config/{ENV}/kit.yaml": ("100644", b"changed\n")}
    assert changes.report(old, new, ENV, (doc("a"), doc("b"))) == [
        f"modify config/{ENV}/kit.yaml [access changed: {key}] [values changed: {key}: a -> b]"
    ]


@pytest.mark.parametrize("before, after", [
    (b"[verifier]\ntimeout_sec = 60\n", b"[verifier]\ntimeout_sec = 90\n"),
    (b"[environment]\ncpus = 1\n", b"[environment]\ncpus = 2\n"),
    (b'[[steps]]\nname = "a"\n', b'[[steps]]\nname = "b"\n'),
    (b'multi_step_reward_strategy = "mean"\n', b'multi_step_reward_strategy = "min"\n'),
])
def test_each_grader_key_is_flagged(changes, before, after):
    old = inputs(**{TASK: before})
    assert changes.report(old, {**old, TASK: ("100644", after)}, ENV) == [
        f"modify {TASK} [grader changed: the task's [verifier], [environment] or steps]"]


def test_the_diff_lists_what_harbor_downloads_and_mode_changes(changes):
    old = inputs(**{"evals/harbor/tasks/acme/fix-1/run.sh": b"#!/bin/sh\n"})
    new = {**old, SUITE: ("100644", yaml.safe_dump({"tasks": [{"path": "tasks/acme/fix-1"}, {"name": "hello-world/hello-world"}],
                                                    "datasets": [{"name": "terminal-bench", "version": "2.0"}, {"name": "x/y"}]}).encode()),
           "evals/harbor/tasks/acme/fix-1/run.sh": ("100755", b"#!/bin/sh\n")}
    assert changes.report(old, new, ENV, load_yaml=yaml.safe_load) == [
        f"add {SUITE} [eval suite changed: what the eval Jobs run] "
        "[suite values: datasets=added ({name=terminal-bench, version=2.0}, {name=x/y}); tasks=added ({path=tasks/acme/fix-1}, {name=hello-world/hello-world})] "
        "[downloads from Harbor's registry what the change set doesn't hold, so "
        "its task.toml isn't checked here: task hello-world/hello-world (latest), dataset terminal-bench (2.0), dataset x/y (latest)]",
        "modify evals/harbor/tasks/acme/fix-1/run.sh [mode 100644 to 100755] [+0/-0 lines changed in evals/harbor/tasks/acme/fix-1/run.sh]",
    ]
    assert changes.report(old, new, ENV)[0].startswith(f"add {SUITE} [eval suite changed: what the eval Jobs run]")  # no parser, no list
    bad = {**new, SUITE: ("100644", b"tasks: [\n")}
    assert changes.report(old, bad, ENV, load_yaml=yaml.safe_load)[0] == f"add {SUITE} [eval suite changed: what the eval Jobs run]"


def test_kit_repo_counts_only_when_strictly_true(changes):
    old = inputs()
    for text in (b'[metadata]\nkit_repo = "true"\n', b'[metadata]\nkit_repo = 1\n', b"not toml ["):
        new = {**old, "evals/harbor/tasks/acme/fix-1/task.toml": ("100644", text)}
        assert "integrity scope changed" not in " ".join(changes.report(old, new, ENV))


# ---- plain YAML (the owner's rule, PR-10b): what Terraform's yamldecode and PyYAML read alike ----

@pytest.mark.parametrize("text, says", [
    ("base: &b {x: 1}\n", "line 1: an anchor (&b)"),
    ("a: *b\n", "line 1: an alias (*b)"),
    ("o:\n  <<: {x: 1}\n", "line 2: a merge key (<<)"),
    ("a: !!str 12\n", "line 1: a tag (!!str)"),
    ("a: !custom x\n", "line 1: a tag (!custom)"),
    ("- !!binary eA==\n", "line 1: a tag (!!binary)"),
    ("%YAML 1.2\na: 1\n", "line 1: a directive (%YAML)"),
    ("yes: 1\n", "line 1: 'yes' unquoted"),  # True to PyYAML, "true" to Terraform
    ("on: 1\n", "line 1: 'on' unquoted"),
    ("n: 1\n", "line 1: 'n' unquoted"),  # "false" to Terraform, "n" to PyYAML
    ("a: Off\n", "line 1: 'Off' unquoted"),
    ("a: y\n", "line 1: 'y' unquoted"),
    ("a: 0777\n", "line 1: '0777' unquoted"),  # 777 to Terraform, 511 to PyYAML
    ("a: 0o17\n", "line 1: '0o17' unquoted"),
    ("a: 1:30\n", "line 1: '1:30' unquoted"),
    ("a: 1_000\n", "line 1: '1_000' unquoted"),
    ("a: 2026-11-28\n", "line 1: '2026-11-28' unquoted"),  # a date to PyYAML
    ("a: 1e3\n", "line 1: '1e3' unquoted"),
    ("a: +1\n", "line 1: '+1' unquoted"),
    ("a: [x, no]\n", "line 1: 'no' unquoted"),
    ("a: {k: on}\n", "line 1: 'on' unquoted"),
    ("- off\n", "line 1: 'off' unquoted"),
    ('a: "x\n', "a quoted scalar isn't closed"),
])
def test_yaml_the_two_parsers_read_differently_is_refused(changes, text, says):
    problems = changes.check_plain_yaml(text)
    assert len(problems) == 1 and problems[0].startswith(says), problems


@pytest.mark.parametrize("text, says", [
    # (a) a block scalar's text runs only while lines are indented past its key's column, here 2
    ('x:\n- k: |\n    t\n  a: &a ["v"]\n  b: *a\n  c: y\n  m: 0777\n  <<: {z: 1}\n  t: !!str 5\n',
     ["line 4: an anchor (&a)", "line 5: an alias (*a)", "line 6: 'y' unquoted", "line 7: '0777' unquoted", "line 8: a merge key",
      "line 9: a tag (!!str)"]),
    ("? y\n: z\n", ["line 1: an explicit key (?)"]),  # (b)
    ('{"a":y}\n', ["line 1: 'y' unquoted"]),  # (c) a flow colon right after a quote
    ("{a:y}\n", ["line 1: 'y' unquoted"]),  # both read the key "a:y"; the scan splits it anyway, failing closed
    ("k: [x:0777]\n", ["line 1: '0777' unquoted"]),
    ("k: [\n  a:on\n]\n", ["line 2: 'on' unquoted"]),  # flow nesting carries across lines
    ('{"a":0777}\n', ["line 1: '0777' unquoted"]),
    ('k: [a, "b":y]\n', ["line 1: 'y' unquoted"]),
    ("b: y\rc: x\n", ["line 1: character U+000D"]),  # (d) line breaks other than \n
    ("b: y\x85c: x\n", ["line 1: character U+0085"]),
    ("b: x\nc: y\u2028d: x\n", ["line 2: character U+2028"]),
    ("\ufeffy: 1\n", ["line 1: character U+FEFF"]),  # (e)
    ("--- y\n", ["line 1: a document marker (---)"]),  # (f)
    ("a: 1\n...\n", ["line 2: a document marker (...)"]),
    ("k: =\n", ["line 1: '=' unquoted, which PyYAML refuses as a value"]),  # (g)
    ("k: <<\n", ["line 1: '<<' unquoted, which PyYAML refuses as a value"]),
    ("true: 1\n", ["line 1: the key 'true' unquoted"]),  # (h) keys PyYAML reads as anything but text
    ("1: a\n", ["line 1: the key '1' unquoted"]),
    ("1.5: a\n", ["line 1: the key '1.5' unquoted"]),
    ("null: x\n", ["line 1: the key 'null' unquoted"]),
    ("~: x\n", ["line 1: the key '~' unquoted"]),
    ("{x: 1, 2: b}\n", ["line 1: the key '2' unquoted"]),
])
def test_the_verifiers_bypasses_are_refused(changes, text, says):
    """Each input the verifier got past the first scan (#247), with what each problem names."""
    problems = changes.check_plain_yaml(text)
    for say in says:
        assert any(p.startswith(say) for p in problems), (say, problems)


def test_plain_yaml_passes(changes):
    text = ('a: "on"\nb: 0.5\nc: -3\nd: true\ne: "x & y"\nf: \'it\'\'s\'\ng: https://x.example/a#b\nh: x # yes &a *b\n'
            'i: |\n  yes &a *b\n  0777\nj: [1, "no"]\nk: a-b\nl: null\nm: it\'s\nn2: a*b\no:\n  - "y"\n  - 42\np: >-\n  on\n  off\nq: 0\n'
            'r: "first\n  no\n  last"\nt: "a\\"\n  no\n  b"\nu: \'x\n  off\n  y\'\n')
    assert changes.check_plain_yaml(text) == []
    assert changes.check_plain_yaml('"true": 1\n"1": a\nk: [a, "b": "y"]\nx:\n- k: |\n    &a *b yes\n  m: 1\n') == []
    doc = yaml.safe_load(text)
    assert doc["a"] == "on" and doc["r"] == "first no last" and doc["t"] == 'a" no b' and doc["u"] == "x off y"


def test_the_kits_own_yaml_is_plain(changes):
    """Dev's kit.yaml, the shipped prices, suites and profiles, and the bootstrap's kit.yaml (the quickstart's heredoc) all pass."""
    from test_bootstrap import bootstrap

    paths = [p for p in subprocess_ls() if p.endswith(".yaml") and (p.startswith("config/") or "/envs/" in p or "/suites/" in p)]
    assert len(paths) >= 10
    for path in paths:
        assert changes.check_plain_yaml((REPO / path).read_text()) == [], path
    v = {k: "x" for k in ("catalog", "host", "workspace_id", "account_id", "warehouse_id", "kit_folder", "ci", "probe", "eval", "trial",
                          "admin", "developers", "trace_table")}
    assert changes.check_plain_yaml(bootstrap.kit_yaml({**v, "workspace_id": "7474655965767547", "host": "https://h.example"})) == []


def test_every_yaml_input_is_held_to_the_rule(changes):
    for path in (f"config/{ENV}/kit.yaml", f"evals/harbor/envs/{ENV}/prices.yaml", f"evals/harbor/envs/{ENV}/accepted.yaml",
                 SUITE, PROFILE):
        tree = tree_with(**{path: b"x: &a 1\n"}) if path != f"config/{ENV}/kit.yaml" else \
            {**inputs(), path: ("100644", b"x: &a 1\n")}
        problems = changes.check_inputs(tree, ENV, RELEASE, yaml.safe_load)
        assert f"{path}: line 1: an anchor (&a): write the value out, quoted if it's text" in problems, (path, problems)


def test_check_inputs_short_circuits_before_load_yaml_on_plain_yaml_failure(changes):
    def explode(_text: str):
        raise AssertionError("load_yaml must not be called when check_plain_yaml fails")

    for path in (SUITE, f"bundles/core/resources/model_services_{ENV}.yml"):
        tree = tree_with(**{path: b"x: &a 1\n"})
        problems = changes.check_inputs(tree, ENV, RELEASE, explode)
        assert any("anchor" in p for p in problems), (path, problems)


def test_plain_yaml_refuses_duplicate_keys(changes):
    assert any("duplicate key 'a'" in p for p in changes.check_plain_yaml("a: 1\na: 2\n"))
    assert any("duplicate key 'x'" in p for p in changes.check_plain_yaml("top:\n  x: 1\n  x: 2\n"))
    assert any("duplicate key 'k'" in p for p in changes.check_plain_yaml("m: {k: 1, k: 2}\n"))
    assert changes.check_plain_yaml("items:\n  - key: a\n    val: 1\n  - key: b\n    val: 2\n") == []


def test_the_shared_cases_agree_with_the_binding_check(changes):
    """tests/harbor/fixtures/plain-yaml-cases.json, which cap_harbor/plain_yaml.py's tests read too (PR-10c): every case both
    must refuse, this scan refuses, and every plain one it passes. binding_refuses are the binding check's alone (the scan's bound)."""
    cases = json.loads((HARBOR_FIXTURES / "plain-yaml-cases.json").read_text())
    assert len(cases["both_refuse"]) >= 40 and cases["both_pass"] and cases["binding_refuses"]
    for text in cases["both_refuse"]:
        assert changes.check_plain_yaml(text), text
    start = time.monotonic()  # the alias bomb, last: refused within the shared budget, by this scan too
    assert changes.check_plain_yaml(cases["both_refuse"][-1]) and time.monotonic() - start < cases["budget_seconds"]
    for text in cases["both_pass"]:
        assert changes.check_plain_yaml(text) == [], text


def test_build_wheels_input_roots_are_changes_own(changes):
    """build_wheel.py input_root (standard library only) is root_of's copy: it decides which INPUTS files the eval wheel ships, so a
    path one allows and the other refuses would let a change ship code (PR-10c, the owner's addition)."""
    from cap_kit_ops import build_wheel

    assert build_wheel.INPUT_REQUIRED == changes.REQUIRED
    corpus = set(subprocess_ls()) | {
        f"config/{ENV}/{n}" for n in (*changes.REQUIRED, "identities.json", "notes.yaml", "KIT.yaml")} | {
        f"evals/harbor/envs/{ENV}/{n}" for n in ("accepted.yaml", "prices.yaml", "suites/own.yaml", "suites/own.profile.yaml",
                                                  "suites/own.v2.yaml", "suites/sub/own.yaml", "notes.md", "suites/.yaml",
                                                  "suites/Own.yaml", "prices.yaml/x",
                                                  "proofs/custom/my-task.json", "proofs/custom/my_task_1.json",
                                                  "proofs/custom/my-task.yaml", "proofs/custom/my.task.json",
                                                  "proofs/Custom/my-task.json", "proofs/my-task.json",
                                                  "proofs/custom/sub/my-task.json", "proofs/custom/.json",
                                                  "images/custom-py.yaml", "images/custom_py_1.yaml",
                                                  "images/custom.py.yaml", "images/Custom.yaml",
                                                  "images/sub/custom.yaml", "images/.yaml",
                                                  "images/custom.json")} | {
        "evals/harbor/tasks/acme/fix/task.toml", "evals/harbor/tasks/Acme/fix/task.toml", "evals/harbor/tasks/acme", "evals/harbor/tasks/acme/-x/t",
        "evals/harbor/tasks/acme/fix/.git/config", "evals/harbor/tasks/acme/../x/y", "evals/harbor/cap_harbor/x.py", "evals/harbor/sitecustomize.py",
        "skills/notes/v1/notes/SKILL.md", "skills/notes/latest/SKILL.md", "skills/notes/v1/../x", "/config/prod/kit.yaml",
        "config/prod/kit yaml", "config//prod/kit.yaml"}
    for env in (ENV, "dev"):
        for path in sorted(corpus):
            assert build_wheel.input_root(path, env) == changes.root_of(path, env), (env, path)


# ---- draft: a change set made on the admin's machine (the kit-admin skill's change loop; the owner's option a) ----

def put(folder, tree, listing=None):
    for path, (_, data) in tree.items():
        (folder / path).parent.mkdir(parents=True, exist_ok=True)
        (folder / path).write_bytes(data)
    if listing is not None:
        (folder / "INPUTS").write_bytes(listing)
    return folder


def drafted(changes, tmp_path, tree, edit, listing=False, **kw):
    """The installed `tree` downloaded (no executable bits, INPUTS when `listing`), a copy edited by `edit(folder)`, then draft."""
    installed = put(tmp_path / "installed", tree, changes.manifest(tree) if listing else None)
    edited = tmp_path / "edited"
    shutil.copytree(installed, edited)
    edit(edited)
    args = {"env": ENV, "change_id": "chg-1", "base_release": ANCHOR, "tree_release": ANCHOR, "release_paths": set(), **kw}
    return installed, edited, changes.draft(installed, edited, tmp_path / "out", **args)


def test_a_draft_from_version_0_is_the_change_cap_deploy_applies(changes, tmp_path):
    tree = inputs()
    _, edited, summary = drafted(changes, tmp_path, tree, lambda e: (e / f"config/{ENV}/kit.yaml").write_bytes(b"terraform: {}\n"))
    assert summary["files"] == [f"modify config/{ENV}/kit.yaml"] and summary["base"] == [ANCHOR, changes.digest(tree)]
    change = changes.load_change(tmp_path / "out", ENV)
    new = changes.apply_change(tree, ANCHOR, change, ANCHOR, set(), env=ENV)
    assert new == {**tree, f"config/{ENV}/kit.yaml": ("100644", b"terraform: {}\n")} and summary["tree"] == [ANCHOR, changes.digest(new)]
    assert not (tmp_path / "out.partial").exists()


def test_a_draft_from_an_applied_folder_keeps_the_modes_its_listing_names(changes, tmp_path):
    script, toml, suite = "evals/harbor/tasks/acme/fix/tests/test.sh", "evals/harbor/tasks/acme/fix/task.toml", \
        f"evals/harbor/envs/{ENV}/suites/own.yaml"
    tree = {**inputs(), script: ("100755", b"#!/bin/sh\n"), toml: ("100644", b"[task]\n")}

    def edit(e):
        (e / script).write_bytes(b"#!/bin/sh\nexit 0\n")  # its download has no executable bit, as a volume copy keeps none
        (e / toml).unlink()
        (e / suite).parent.mkdir(parents=True)
        (e / suite).write_bytes(b"tasks: []\n")
    _, _, summary = drafted(changes, tmp_path, tree, edit, listing=True, installed_digest=changes.digest(tree))
    assert summary["files"] == [f"add {suite}", f"delete {toml}", f"modify {script}"]
    body = json.loads((tmp_path / "out/change.json").read_text())
    assert {f["path"]: f.get("mode") for f in body["files"]} == {suite: "100644", toml: None, script: "100755"}
    new = changes.apply_change(tree, ANCHOR, changes.load_change(tmp_path / "out", ENV), ANCHOR, set(), env=ENV)
    assert new[script] == ("100755", b"#!/bin/sh\nexit 0\n") and toml not in new


def bend_link(e):
    (e / "evals/harbor/envs").mkdir(parents=True)
    (e / f"evals/harbor/envs/{ENV}").symlink_to(e / "config")


@pytest.mark.parametrize("edit, kw, says", [
    (lambda e: None, {}, "is the installed inputs unchanged: there's nothing to draft"),
    (lambda e: (e / "bundles").mkdir() or (e / "bundles/x.yml").write_bytes(b"x: 1\n"), {}, "bundles/x.yml isn't an input path for prod"),
    (bend_link, {}, "is a link"),
    (lambda e: (e / f"config/{ENV}/client.json").unlink(), {}, "is a required input; a change can edit it, not delete it"),
    (lambda e: (e / f"evals/harbor/envs/{ENV}").mkdir(parents=True) or (e / f"evals/harbor/envs/{ENV}/prices.yaml").write_bytes(b"{}\n"),
     {"release_paths": {f"evals/harbor/envs/{ENV}/prices.yaml"}}, "would shadow the release's own files"),
    (lambda e: (e / f"config/{ENV}/kit.yaml").write_bytes(b"x\n"), {"installed_digest": "0" * 64}, "the install record names 000000000000"),
    (lambda e: (e / f"config/{ENV}/kit.yaml").write_bytes(b"x\n"), {"change_id": "../x"}, "isn't a change set's id"),
    (lambda e: (e / f"config/{ENV}/kit.yaml").write_bytes(b"x\n"), {"tree_release": "X" * 64}, "--tree-release"),
    (lambda e: (e / f"config/{ENV}/kit.yaml").write_bytes(b"terraform:\n  enabled: yes\n"), {}, "YAML that isn't plain"),
])
def test_a_draft_cap_deploy_would_refuse_is_never_written(changes, tmp_path, edit, kw, says):
    with pytest.raises(changes.ChangeError, match=re.escape(says)):
        drafted(changes, tmp_path, inputs(), edit, **kw)
    assert not (tmp_path / "out").exists() and not (tmp_path / "out.partial").exists()


def test_a_download_that_isnt_its_listing_or_a_folder_already_there_is_refused(changes, tmp_path):
    tree = inputs()
    installed = put(tmp_path / "installed", tree, changes.manifest(tree))
    (installed / f"config/{ENV}/client.json").write_bytes(b"cut short")
    edited = put(tmp_path / "edited", {**tree, f"config/{ENV}/kit.yaml": ("100644", b"x\n")})
    args = {"env": ENV, "change_id": "chg-1", "base_release": ANCHOR, "tree_release": ANCHOR, "release_paths": set()}
    with pytest.raises(changes.ChangeError, match="isn't what its INPUTS lists: download the applied inputs again, whole"):
        changes.draft(installed, edited, tmp_path / "out", **args)
    (tmp_path / "out").mkdir()
    with pytest.raises(changes.ChangeError, match="exists: a draft goes to a new folder"):
        changes.draft(put(tmp_path / "v0", tree), edited, tmp_path / "out", **args)
    (installed / "INPUTS").write_bytes(b"100644 short config/prod/kit.yaml\n")
    with pytest.raises(changes.ChangeError, match="INPUTS line 1 isn't `<mode> <sha256> <path>`"):
        changes.draft(installed, edited, tmp_path / "out2", **args)
    (tmp_path / "linked").symlink_to(edited)
    with pytest.raises(changes.ChangeError, match="isn't a folder .a link to one isn't either."):
        changes.draft(put(tmp_path / "v1", tree), tmp_path / "linked", tmp_path / "out3", **args)


def test_draft_runs_as_the_release_files_script_under_an_isolated_python(changes, tmp_path):
    import subprocess
    import sys

    tree = inputs()
    installed = put(tmp_path / "installed", tree)
    edited = put(tmp_path / "edited", {**tree, f"config/{ENV}/kit.yaml": ("100644", b"x\n")})
    (tmp_path / "release").mkdir()
    (tmp_path / "release/MANIFEST").write_text(f"100644 {'c' * 64} bundles/core/databricks.yml\n")
    argv = [sys.executable, "-I", changes.__file__, "draft", "--env", ENV, "--id", "chg-1", "--installed", str(installed), "--edited",
            str(edited), "--base-release", ANCHOR, "--release", str(tmp_path / "release"), "--out", str(tmp_path / "out")]
    done = subprocess.run(argv, capture_output=True, text=True, cwd=tmp_path, env={"PATH": "/usr/bin:/bin"})
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout)["files"] == [f"modify config/{ENV}/kit.yaml"]
    again = subprocess.run(argv, capture_output=True, text=True, cwd=tmp_path, env={"PATH": "/usr/bin:/bin"})
    assert again.returncode == 1 and again.stderr.startswith("changes.py: ") and "exists" in again.stderr


def test_draft_says_any_unreadable_download_in_one_line_never_a_traceback(changes, tmp_path, capsys):
    tree = inputs()
    installed = put(tmp_path / "installed", tree, b"\xff\xfe not text\n")
    edited = put(tmp_path / "edited", {**tree, f"config/{ENV}/kit.yaml": ("100644", b"x\n")})
    (tmp_path / "release").mkdir()
    (tmp_path / "release/MANIFEST").write_text("")
    rc = changes.main(["draft", "--env", ENV, "--id", "chg-1", "--installed", str(installed), "--edited", str(edited), "--base-release",
                       ANCHOR, "--release", str(tmp_path / "release"), "--out", str(tmp_path / "out")])
    err = capsys.readouterr().err
    assert rc == 1 and err.startswith("changes.py: ") and len(err.strip().splitlines()) == 1 and not (tmp_path / "out").exists()


# ---- an upgrade alone: another release, the same inputs (before release D: an adopter upgrades with no input change) ----

def test_an_upgrade_with_no_input_change_loads_and_applies_as_the_same_tree(changes, tmp_path):
    applied = inputs()
    body, new = write_change(changes, tmp_path / "c", applied, {}, release=ANCHOR, tree_release=OTHER)
    change = changes.load_change(tmp_path / "c", ENV)
    assert change.files == () and change.base == (ANCHOR, changes.digest(applied)) and change.tree == (OTHER, changes.digest(applied))
    assert changes.apply_change(applied, ANCHOR, change, OTHER, set(), env=ENV) == applied == new


def test_no_files_on_the_same_release_or_with_other_inputs_is_refused(changes, tmp_path):
    assert "lists no files and keeps the release: there's nothing to apply" in bad(changes, tmp_path / "1", edits={})
    says = bad(changes, tmp_path / "2", lambda b: b["tree"].update(inputs="c" * 64), edits={}, tree_release=OTHER)
    assert "lists no files, so its tree's inputs must be its base's" in says


def test_a_draft_of_the_installed_inputs_on_another_release_is_an_upgrade_alone(changes, tmp_path):
    tree = inputs()
    installed, _, out = drafted(changes, tmp_path, tree, lambda e: None, tree_release=OTHER)
    assert out["files"] == [] and out["upgrade_only"] is True and out["tree"] == [OTHER, changes.digest(tree)]
    body = json.loads((tmp_path / "out" / "change.json").read_text())
    assert body["files"] == [] and body["base"] == {"release": ANCHOR, "inputs": changes.digest(tree)}
    change = changes.load_change(tmp_path / "out", ENV)
    assert changes.apply_change(tree, ANCHOR, change, OTHER, set(), env=ENV) == tree


def test_an_edit_keeps_its_draft_output_without_the_upgrade_mark(changes, tmp_path):
    _, _, out = drafted(changes, tmp_path, inputs(), lambda e: (e / f"config/{ENV}/kit.yaml").write_bytes(b"x\n"), tree_release=OTHER)
    assert out["files"] == [f"modify config/{ENV}/kit.yaml"] and "upgrade_only" not in out


def test_the_report_names_an_upgrade_alone(changes):
    tree = inputs()
    assert changes.report(tree, tree, ENV, releases=(ANCHOR, OTHER)) == [changes.UPGRADE_ONLY] == ["upgrade only: no input changes"]
    assert changes.report(tree, tree, ENV, releases=(ANCHOR, ANCHOR)) == [] and changes.report(tree, tree, ENV) == []
    edited = {**tree, f"config/{ENV}/client.json": ("100644", b"{}\n")}
    assert changes.UPGRADE_ONLY not in changes.report(tree, edited, ENV, releases=(ANCHOR, OTHER))


def test_the_report_flags_profile_edits_that_weaken_the_gate(changes):
    base = inputs(**{PROFILE: b'margin: 0.05\nkind: "capability"\n'})
    reg_flag = (
        "[This weakens the gate: kind capability → regression — "
        "Safe and Better can't be shown; regression suites only catch Worse and Broken]"
    )
    for loader in (None, yaml.safe_load):
        raised = {**base, PROFILE: ("100644", b'margin: 0.1\nkind: "capability"\n')}
        assert changes.report(base, raised, ENV, load_yaml=loader) == [
            f"modify {PROFILE} [verdict profile changed: its margin, kind, anchors and canaries decide verdicts] "
            "[This weakens the gate: margin 0.05 → 0.1] [profile values: margin: 0.05 -> 0.1]"
        ]
        removed = {**base, PROFILE: ("100644", b'kind: "capability"\n')}
        assert changes.report(base, removed, ENV, load_yaml=loader) == [
            f"modify {PROFILE} [verdict profile changed: its margin, kind, anchors and canaries decide verdicts] "
            "[This weakens the gate: margin 0.05 → none] [profile values: margin=removed (was 0.05)]"
        ]
        deleted = {k: v for k, v in base.items() if k != PROFILE}
        assert changes.report(base, deleted, ENV, load_yaml=loader) == [
            f"delete {PROFILE} [verdict profile changed: its margin, kind, anchors and canaries decide verdicts] "
            "[This weakens the gate: margin 0.05 → none] "
            "[profile values: kind=removed (was capability); margin=removed (was 0.05)]"
        ]
        regression = {**base, PROFILE: ("100644", b'margin: 0.05\nkind: "regression"\n')}
        assert changes.report(base, regression, ENV, load_yaml=loader) == [
            f"modify {PROFILE} [verdict profile changed: its margin, kind, anchors and canaries decide verdicts] "
            f"{reg_flag} [profile values: kind: capability -> regression]"
        ]
        tightened = {**base, PROFILE: ("100644", b'margin: 0.02\nkind: "capability"\n')}
        assert changes.report(base, tightened, ENV, load_yaml=loader) == [
            f"modify {PROFILE} [verdict profile changed: its margin, kind, anchors and canaries decide verdicts] "
            "[profile values: margin: 0.05 -> 0.02]"
        ]


def test_stdlib_profile_gate_fallback_unquotes_quoted_yaml_keys_and_refuses_bad_quotes(changes):
    quoted_old = inputs(**{PROFILE: b'"margin": 0.05\n\'kind\': \'capability\'\n'})
    quoted_new = {**quoted_old, PROFILE: ("100644", b'"margin": 0.1\n\'kind\': \'regression\'\n')}
    assert changes.report(quoted_old, quoted_new, ENV, load_yaml=None) == changes.report(
        quoted_old, quoted_new, ENV, load_yaml=yaml.safe_load
    )
    assert changes.profile_gate_weakening_flags(
        b'"margin": 0.05\n', b"'margin': 0.1\n'kind': 'regression'\n", load_yaml=None
    ) == [
        "This weakens the gate: margin 0.05 → 0.1",
        "This weakens the gate: kind capability → regression — Safe and Better can't be shown; regression suites only catch Worse and Broken",
    ]
    # Escaped JSON double-quoted key works; mismatched or unclosed quotes are refused cleanly.
    assert changes._parse_profile_gate_fields(b'"m\\u0061rgin": 0.1\n', load_yaml=None) == {"margin": 0.1}
    assert changes._parse_profile_gate_fields(b'"margin: 0.1\n\'kind": "regression"\n', load_yaml=None) == {}


def test_unicode_15_1_pinned_table_parity_across_all_four_copies(changes):
    """Step 9 fold-in (2026-12-01 21:59Z): all 4 copies of the pinned Unicode 15.1
    (Cf ∪ Default_Ignorable_Code_Point) range table stay byte-for-byte identical with 25 intervals:
    1. ops/cap_kit_ops/changes.py
    2. ops/cap_kit_ops/coding_agent_config.py
    3. evals/harbor/cap_harbor/plain_yaml.py
    4. bundles/admin/app/shared/change-types.ts
    """
    import importlib.util

    def load_py_ranges(rel_path: str) -> tuple[tuple[int, int], ...]:
        path = REPO / rel_path
        spec = importlib.util.spec_from_file_location(f"_parity_{path.stem}", path)
        assert spec is not None and spec.loader is not None, rel_path
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return tuple(mod.UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES)

    changes_ranges = tuple(changes.UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES)
    cac_ranges = load_py_ranges("ops/cap_kit_ops/coding_agent_config.py")
    plain_yaml_ranges = load_py_ranges("evals/harbor/cap_harbor/plain_yaml.py")

    ts_text = (REPO / "bundles/admin/app/shared/change-types.ts").read_text(encoding="utf-8")
    m = re.search(
        r"export const UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES\b.*?=\s*\[(.*?)\];",
        ts_text,
        re.S,
    )
    assert m is not None, "UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES block missing from change-types.ts"
    ts_ranges = tuple(
        (int(lo, 16), int(hi, 16))
        for lo, hi in re.findall(r"\[\s*0x([0-9a-fA-F]+)\s*,\s*0x([0-9a-fA-F]+)\s*\]", m.group(1))
    )

    assert len(changes_ranges) == 25
    assert cac_ranges == changes_ranges
    assert plain_yaml_ranges == changes_ranges
    assert ts_ranges == changes_ranges


def test_check_inputs_does_not_parse_non_plain_model_services_overlay_m16(changes):
    """M16: check_inputs runs check_plain_yaml before load_yaml on model_services_<env>.yml."""
    import yaml

    overlay_path = f"bundles/core/resources/model_services_{ENV}.yml"
    bad_overlay = (
        "targets:\n"
        "  kit:\n"
        "    resources:\n"
        "      model_services:\n"
        "        coding_opus: &anchor\n"
        "          model_service_id: coding_opus\n"
    )
    tree = {**inputs(), overlay_path: ("100644", bad_overlay.encode("utf-8"))}
    called_with: list[str] = []

    def spy_load_yaml(text: str):
        called_with.append(text)
        return yaml.safe_load(text)

    problems = changes.check_inputs(tree, ENV, set(), spy_load_yaml)
    assert any("anchor" in p for p in problems)
    assert not any("coding_opus" in text for text in called_with)


def test_check_profile_validates_mcp_read_only_tools_strict_ascii_rule(changes):
    """S-G: check_profile enforces the app's strict plain-ASCII identifier rule for mcp_read_only_tools."""
    assert changes.check_profile({"mcp_read_only_tools": ["system-ai-genie_one_mcp.list_tables", "local_mcp._read"]}) == []
    assert changes.check_profile({"mcp_read_only_tools": "not-a-list"})
    for bad in (
        "missing_dot",
        "svc.tool\u202e",
        "svc.tool\x00",
        "svc.t\u043eol",
        "a" * 250 + ".tool123",
        "svc:a.tool",
        "svc/a.tool",
        "-svc.tool",
        "svc.-tool",
        "svc..a.tool",
    ):
        assert changes.check_profile({"mcp_read_only_tools": [bad]}), f"expected rejection for {bad!r}"
    assert any("duplicate" in p for p in changes.check_profile({
        "mcp_read_only_tools": ["system.ai.svc.list", "system-ai-svc.list"],
    }))


def test_proof_receipt_validation_classification_and_draft_refusal(changes, tmp_path):
    """BUG-3: envs/<env>/proofs/<repo>/<slug>.json validates strictly as metadata-only JSON,
    never mislabels as an eval suite in report(), and refuses invalid receipts in check_inputs/draft."""
    import yaml

    receipt_path = f"evals/harbor/envs/{ENV}/proofs/custom/my-task.json"
    valid_doc = {
        "schema_version": 1,
        "task_repo": "custom",
        "task_slug": "my-task",
        "task_checksum": "a" * 64,
        "proof_id": "proof-01",
        "oracle_passed": True,
        "nop_failed": True,
        "proven_at": "2026-12-10T10:15:00Z",
    }
    valid_bytes = (json.dumps(valid_doc, indent=2, sort_keys=True) + "\n").encode("utf-8")

    # 1. Valid receipt passes root_of, check_proof_receipt, and check_inputs.
    assert changes.root_of(receipt_path, ENV) == "envs"
    assert changes.root_of(f"evals/harbor/envs/{ENV}/proofs/custom/my-task.yaml", ENV) is None
    assert changes.check_proof_receipt(valid_bytes, expected_repo="custom", expected_slug="my-task") == []
    tree_with_receipt = {**inputs(), receipt_path: ("100644", valid_bytes)}
    assert changes.check_inputs(tree_with_receipt, ENV, set(), yaml.safe_load) == []

    # 2. report() classifies add/modify as "task proof receipt changed" and delete as "task proof receipt removed",
    # NEVER as "eval suite changed".
    add_lines = changes.report(inputs(), tree_with_receipt, ENV, load_yaml=yaml.safe_load)
    assert any("task proof receipt changed" in ln for ln in add_lines)
    assert not any("eval suite changed" in ln for ln in add_lines)

    del_lines = changes.report(tree_with_receipt, inputs(), ENV, load_yaml=yaml.safe_load)
    assert any("task proof receipt removed" in ln for ln in del_lines)
    assert not any("eval suite changed" in ln for ln in del_lines)

    # 3. Malformed / non-metadata / mismatched receipts fail check_proof_receipt, check_inputs, and draft().
    bad_cases = [
        (b"not json", "invalid proof receipt JSON"),
        (json.dumps({**valid_doc, "stdout": "raw logs"}).encode(), "unexpected keys"),
        (json.dumps({**valid_doc, "task_slug": "other-slug"}).encode(), "doesn't match path slug"),
        (json.dumps({**valid_doc, "task_checksum": "not-a-sha"}).encode(), "64-hex"),
        (json.dumps({**valid_doc, "oracle_passed": False}).encode(), "oracle_passed must be boolean true"),
        (json.dumps({**valid_doc, "nop_failed": False}).encode(), "nop_failed must be boolean true"),
        (json.dumps({**valid_doc, "schema_version": 2}).encode(), "schema_version must be integer 1"),
        (json.dumps({**valid_doc, "proven_at": "2026-12-10"}).encode(), "ISO-8601 UTC"),
        (b"{" + b'"x":1,' * 800 + b'"y":1}', "exceeds 4096 bytes"),
        (valid_bytes.replace(b"proof-01", "proof-\u202e01".encode("utf-8")), "invisible"),
    ]
    for bad_bytes, match in bad_cases:
        errs = changes.check_proof_receipt(bad_bytes, expected_repo="custom", expected_slug="my-task")
        assert errs and any(match in e for e in errs), (bad_bytes[:80], errs)
        bad_tree = {**inputs(), receipt_path: ("100644", bad_bytes)}
        assert changes.check_inputs(bad_tree, ENV, set(), yaml.safe_load)

    with pytest.raises(changes.ChangeError, match="invalid proof receipt JSON"):
        drafted(
            changes,
            tmp_path / "bad_draft",
            inputs(),
            lambda e: (
                (e / receipt_path).parent.mkdir(parents=True, exist_ok=True),
                (e / receipt_path).write_bytes(json.dumps({**valid_doc, "extra": 1}).encode()),
            ),
        )


def test_environment_image_pin_overlay_validation_and_reporting(changes, tmp_path):
    """P2-2: evals/harbor/envs/<env>/images/<slug>.yaml plain-YAML overlay validation,
    root_of allowlist, and report() classification (never misclassified as an eval suite)."""
    image_path = f"evals/harbor/envs/{ENV}/images/python-data.yaml"
    digest_a = "a" * 64
    digest_b = "b" * 64
    valid_yaml = (
        'schema_version: "1"\n'
        'slug: "python-data"\n'
        f'base_image: "ubuntu:24.04@sha256:{digest_a}"\n'
        "uc_volume_wheels:\n"
        '  - path: "/Volumes/demo_cat/cap_evals/upload_inbox/custom_sdk-1.0.0-py3-none-any.whl"\n'
        f'    sha256: "{digest_b}"\n'
        "apt_packages:\n"
        '  - "git"\n'
        '  - "jq"\n'
        "allowed_cli_executables:\n"
        '  - "custom-cli"\n'
        'artifact_registry_tag: "registry.example.invalid/cap/sandbox:python-data-20261212-v1"\n'
        'description: "Custom Python data sandbox image"\n'
    ).encode("utf-8")

    # 1. Valid image pin passes root_of, check_image_pin, and check_inputs.
    assert changes.root_of(image_path, ENV) == "envs"
    assert changes.root_of(f"evals/harbor/envs/{ENV}/images/python-data.json", ENV) is None
    assert changes.root_of(f"evals/harbor/envs/{ENV}/images/PythonData.yaml", ENV) is None
    assert changes.root_of(f"evals/harbor/envs/{ENV}/images/sub/python-data.yaml", ENV) is None
    assert changes.check_image_pin(yaml.safe_load(valid_yaml.decode("utf-8")), expected_slug="python-data") == []
    tree_with_img = {**inputs(), image_path: ("100644", valid_yaml)}
    assert changes.check_inputs(tree_with_img, ENV, set(), yaml.safe_load) == []

    # 2. report() flags image pin explicitly and NEVER mislabels it as "eval suite changed".
    add_lines = changes.report(inputs(), tree_with_img, ENV, load_yaml=yaml.safe_load)
    assert any("environment image pin" in ln for ln in add_lines)
    assert not any("eval suite changed" in ln for ln in add_lines)

    del_lines = changes.report(tree_with_img, inputs(), ENV, load_yaml=yaml.safe_load)
    assert any("environment image pin" in ln for ln in del_lines)
    assert not any("eval suite changed" in ln for ln in del_lines)

    # 3. Malformed / unpinned / banned entries are rejected by check_image_pin and check_inputs.
    valid_doc = yaml.safe_load(valid_yaml.decode("utf-8"))
    bad_docs = [
        ({**valid_doc, "extra_key": "nope"}, "unknown key"),
        ({**valid_doc, "slug": "other-slug"}, "slug"),
        ({**valid_doc, "base_image": "ubuntu:24.04"}, "@sha256:"),
        ({**valid_doc, "uc_volume_wheels": [{"path": "/tmp/evil.whl", "sha256": digest_b}]}, "/Volumes/"),
        ({**valid_doc, "uc_volume_wheels": [{"path": "/Volumes/c/s/v/../evil.whl", "sha256": digest_b}]}, "traversal"),
        ({**valid_doc, "uc_volume_wheels": [{"path": "/Volumes/c/s/v/a.whl", "sha256": "not-sha"}]}, "sha256"),
        ({**valid_doc, "apt_packages": ["netcat-openbsd"]}, "apt_packages"),
        ({**valid_doc, "allowed_cli_executables": ["python3"]}, "banned"),
        ({**valid_doc, "allowed_cli_executables": ["bash"]}, "banned"),
        ({**valid_doc, "allowed_cli_executables": ["env"]}, "banned"),
        ({**valid_doc, "artifact_registry_tag": "registry.example.invalid/cap/sandbox:latest"}, "immutable"),
        ({**valid_doc, "artifact_registry_tag": "registry.example.invalid/cap/sandbox:main"}, "immutable"),
    ]
    for bad_doc, match in bad_docs:
        errs = changes.check_image_pin(bad_doc, expected_slug="python-data")
        assert errs and any(match.lower() in e.lower() for e in errs), (bad_doc, errs)

    # 4. Non-plain YAML and invalid schema fail draft().
    bad_yaml = valid_yaml.replace(b'base_image: "ubuntu:24.04@sha256:' + digest_a.encode() + b'"', b'base_image: "ubuntu:24.04"')
    with pytest.raises(changes.ChangeError, match="environment image pin"):
        drafted(
            changes,
            tmp_path / "bad_img_draft",
            inputs(),
            lambda e: (
                (e / image_path).parent.mkdir(parents=True, exist_ok=True),
                (e / image_path).write_bytes(bad_yaml),
            ),
        )


def test_image_pin_draft_runs_without_pyyaml(changes, tmp_path, monkeypatch):
    """P2-2 MUST-FIX #1: stdlib admin CLI (`changes.py draft`) must NOT crash with ModuleNotFoundError: yaml
    when an image pin exists and PyYAML isn't installed; check_plain_yaml still runs."""
    import builtins
    import sys

    image_path = f"evals/harbor/envs/{ENV}/images/python-data.yaml"
    valid_yaml = (
        'schema_version: "1"\n'
        'slug: "python-data"\n'
        f'base_image: "ubuntu:24.04@sha256:{"a" * 64}"\n'
        "uc_volume_wheels: []\n"
        "apt_packages: []\n"
        "allowed_cli_executables: []\n"
        'artifact_registry_tag: "registry.example.invalid/cap/sandbox:python-data-v1"\n'
    ).encode("utf-8")

    real_import = builtins.__import__

    def _no_yaml(name, *args, **kwargs):
        if name == "yaml" or name.startswith("yaml."):
            raise ModuleNotFoundError("No module named 'yaml'")
        return real_import(name, *args, **kwargs)

    monkeypatch.delitem(sys.modules, "yaml", raising=False)
    monkeypatch.setattr(builtins, "__import__", _no_yaml)

    # Drafting a tree containing an image pin must succeed cleanly without PyYAML.
    _, _, res = drafted(
        changes,
        tmp_path / "stdlib_draft",
        inputs(),
        lambda e: (
            (e / image_path).parent.mkdir(parents=True, exist_ok=True),
            (e / image_path).write_bytes(valid_yaml),
        ),
    )
    assert any(image_path in f for f in res["files"])


def test_image_pin_rejects_duplicate_wheel_basename_and_g3_banned_parity(changes):
    """P2-2 MUST-FIX #2 & G3 parity: duplicate wheel basenames fail closed; BANNED_CLI_EXECUTABLES
    + interpreter alias patterns match study-types.ts G3 rules."""
    digest_a = "a" * 64
    digest_b = "b" * 64
    digest_c = "c" * 64
    base_doc = {
        "schema_version": "1",
        "slug": "python-data",
        "base_image": f"ubuntu:24.04@sha256:{digest_a}",
        "uc_volume_wheels": [
            {"path": "/Volumes/cat/sch/vol/v1/demo-1.0.0-py3-none-any.whl", "sha256": digest_b},
            {"path": "/Volumes/cat/sch/vol/v2/demo-1.0.0-py3-none-any.whl", "sha256": digest_c},
        ],
        "apt_packages": [],
        "allowed_cli_executables": [],
        "artifact_registry_tag": "registry.example.invalid/cap/sandbox:python-data-v1",
    }
    dup_errs = changes.check_image_pin(base_doc, expected_slug="python-data")
    assert dup_errs and any("basename" in e.lower() or "filename" in e.lower() for e in dup_errs), dup_errs

    # Every one of the 21 synced G3 banned executables + non-python3.* versioned interpreter aliases must fail closed.
    must_ban = [
        "cmake", "conda", "julia", "ltrace", "luajit", "make", "mamba", "nice", "nohup",
        "pipx", "poetry", "rscript", "rsync", "stdbuf", "strace", "tclsh", "time", "timeout",
        "uvx", "watch", "wish",
        "perl5.38", "ruby3.2", "php8.3", "node20", "nodejs20", "pip3.12", "pypy3.10", "lua5.4",
    ]
    for exe in must_ban:
        doc = {**base_doc, "uc_volume_wheels": [], "allowed_cli_executables": [exe]}
        errs = changes.check_image_pin(doc, expected_slug="python-data")
        assert errs and any("banned" in e.lower() for e in errs), (exe, errs)

    # Pin exact G3 BANNED_SHELL_EXECUTABLES parity unconditionally against study-types.ts (next10 checklist item b).
    from pathlib import Path as _Path
    import re as _re

    study_types_ts = _Path(__file__).resolve().parents[2] / "bundles" / "admin" / "app" / "shared" / "study-types.ts"
    assert study_types_ts.is_file(), f"Missing study-types.ts for G3 banned CLI parity check: {study_types_ts}"
    ts_text = study_types_ts.read_text(encoding="utf-8")
    m = _re.search(r"export const BANNED_SHELL_EXECUTABLES[^=]*=\s*new Set\(\[(.*?)\]\);", ts_text, _re.DOTALL)
    assert m is not None
    ts_banned = set(_re.findall(r"'([^']+)'", m.group(1)))
    assert len(ts_banned) >= 60
    assert ts_banned <= set(changes.BANNED_CLI_EXECUTABLES), ts_banned - set(changes.BANNED_CLI_EXECUTABLES)


