"""cap-deploy's --change in plan mode (PR-10b): a change set copied, checked by changes.py against the environment's applied inputs
(version 0: --config's four files and the finished install record's release), its diff printed as the `change` step, and the stages
planned with its config/<env>/, its other inputs and INPUTS written into the run's own release folder for the evals stage's
wheel (PR-10c). Plan mode writes nothing in the workspace."""

import base64
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import zipfile
from pathlib import Path

import pytest
import yaml

from test_deploy import CI, HOST, KIT_FOLDER, RECORD_AT, Client, Reading, Workspace, deploy_run, real_terraform, record, values

ENV = "prod"
KIT_YAML = (f'catalog: "c"\nworkspace_host: "{HOST}"\nworkspace_id: "1"\naccount_id: "acct"\nkit_folder: "{KIT_FOLDER}"\n'
            f'ci_client_id: "{CI}"\nprobe_client_id: "p"\neval_client_id: "e"\ntrial_client_id: "t"\nbundles:\n  evals:\n'
            '    alert_email: "a@example.invalid"\nterraform:\n  obs_readers: ["a@example.invalid"]\n')


def prod_values(commit):
    v = values(commit, target="kit")
    v["vars"]["core"]["kit_folder"] = KIT_FOLDER
    return v


class Changing(Reading):
    """Reading, plus Terraform's yamldecode for parse_yaml's console call, played by PyYAML over the files the expression names (the
    real one is test_parse_yaml_is_terraforms_own). Each module console call's view of config/<env>/ is kept in `views`."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, env=ENV, **kwargs)
        self.parses, self.views = [], []

    def __call__(self, cmd, env, cwd, stdin=""):
        if cmd[0] == "terraform" and "console" in cmd and "yamldecode" in stdin:
            self.calls.append({"cmd": cmd, "env": env, "cwd": Path(cwd), "stdin": stdin})
            found = re.findall(r'"([0-9]+)" = try\(base64encode\(jsonencode\(yamldecode\(file\(("[^"]*")\)\)\)\), "!unparsable"\)', stdin)
            self.parses.append(len(found))
            out = {}
            for key, path in found:
                try:
                    doc = json.dumps(yaml.safe_load(Path(json.loads(path)).read_text()), default=str)
                    out[key] = base64.b64encode(doc.encode()).decode()
                except yaml.YAMLError:
                    out[key] = "!unparsable"
            return 0, json.dumps(json.dumps(out)) + "\n", ""
        rc = super().__call__(cmd, env, cwd, stdin)
        if cmd[0] == "terraform" and "console" in cmd:
            self.views.append(dict(self.seen))
        return rc


def applied(tmp_path, kit_yaml=KIT_YAML) -> Path:
    """The bootstrap's folder for prod: the four inputs, plus its identities record."""
    folder = tmp_path / "config" / ENV
    folder.mkdir(parents=True)
    for name, text in {"kit.yaml": kit_yaml, "coding-agent-config.json": "{}\n", "kill-switch.json": '{"killed_model_services": []}\n',
                       "client.json": "{}\n", "identities.json": "{}\n"}.items():
        (folder / name).write_text(text)
    return folder


def digest(changes, tree):
    return changes.digest(tree)


def change_set(kit, folder: Path, config: Path, edits: dict, release=None, base_release=None, **top) -> dict:
    """A change set on disk moving `config`'s four files by `edits` (path -> bytes, or None to delete), drafted on the install's release
    and for `release` (both the run's by default)."""
    changes = kit["changes"]
    applied_tree = {f"config/{ENV}/{n}": ("100644", (config / n).read_bytes()) for n in changes.REQUIRED}
    new, files = dict(applied_tree), []
    for path, data in edits.items():
        if data is None:
            files.append({"path": path, "op": "delete"})
            new.pop(path, None)
            continue
        files.append({"path": path, "op": "modify" if path in applied_tree else "add", "mode": "100644",
                      "sha256": hashlib.sha256(data).hexdigest()})
        (folder / "files" / path).parent.mkdir(parents=True, exist_ok=True)
        (folder / "files" / path).write_bytes(data)
        new[path] = ("100644", data)
    body = {"format": 1, "id": folder.name, "env": ENV, "base": {"release": base_release or kit["anchor"], "inputs": changes.digest(applied_tree)},
            "tree": {"release": release or kit["anchor"], "inputs": changes.digest(new)}, "files": files, **top}
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "change.json").write_text(json.dumps(body))
    return body


@pytest.fixture(autouse=True)
def volumes(kit, tmp_path, monkeypatch):
    """Where cap-deploy sees Unity Catalog volumes (deploy.VOLUMES, /Volumes in the Job): the drafts and applied inputs (PR-10d)."""
    monkeypatch.setattr(kit["deploy"], "VOLUMES", tmp_path / "Volumes")
    return tmp_path / "Volumes"


def draft(kit, name: str) -> Path:
    """A drafted change set's folder, /Volumes/<catalog>/cap_ops/changes/<id> (the catalog is prod_values' "c")."""
    return kit["deploy"].VOLUMES / "c" / "cap_ops" / "changes" / name


@pytest.fixture
def kit_changes(kit):
    import cap_kit_ops.changes as changes

    return {**kit, "changes": changes}


def plan(kit, tools, tmp_path, edits=None, *, config=None, runner=None, workspace=None, extra=(), folder=None):
    config = config or applied(tmp_path)
    folder = folder or draft(kit, "chg")
    if edits is not None:
        change_set(kit, folder, config, edits)
    runner = runner or Changing(prod_values(kit["commit"]))
    workspace = workspace if workspace is not None else Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished")})
    (tmp_path / "w").mkdir(exist_ok=True)
    rc, runner, client = deploy_run(kit, tools, "--env", ENV, "--config", str(config), "--change", str(folder), *extra, runner=runner,
                                    client=Client(workspace=workspace), work_root=tmp_path / "w")
    return rc, runner, client


def steps(out: str, name: str) -> list[dict]:
    return [json.loads(line) for line in out.splitlines() if line.startswith("{") and json.loads(line).get("step") == name]


def stage_calls(runner):
    return [c for c in runner.calls if c["cmd"][0] == "databricks" or (c["cmd"][0] == "terraform" and "console" not in c["cmd"])]


# ---- the plan of a change ----

def test_a_change_is_checked_shown_and_planned_with_its_config(kit_changes, tools, tmp_path, capsys):
    kit = kit_changes
    new_config = b'{"enabled_agents": ["claude"]}\n'
    rc, runner, client = plan(kit, tools, tmp_path, {f"config/{ENV}/coding-agent-config.json": new_config,
                                                     f"evals/harbor/envs/{ENV}/prices.yaml": b"m:\n  input: 0.5\n"})
    assert rc == 0
    out = capsys.readouterr().out
    [change] = steps(out, "change")
    assert change["id"] == "chg" and change["files"] == 2 and change["problems"] == []
    assert change["diff"] == [
        f"modify config/{ENV}/coding-agent-config.json [developer config changed: the models, MCP servers and skills developers' agents get]",
        f"add evals/harbor/envs/{ENV}/prices.yaml [prices changed] [price values: m=added {{input=0.5}}]"]
    assert change["in_wheel"] == [f"config/{ENV}/client.json", f"config/{ENV}/coding-agent-config.json", f"config/{ENV}/kill-switch.json",
                                  f"evals/harbor/envs/{ENV}/prices.yaml"]  # every input the eval wheel ships; kit.yaml never
    before, after = runner.views
    assert after["coding-agent-config.json"] == hashlib.sha256(new_config).hexdigest() != before["coding-agent-config.json"]
    assert {k: v for k, v in after.items() if k != "coding-agent-config.json"} == \
        {k: v for k, v in before.items() if k != "coding-agent-config.json"}
    assert runner.parses == [3]  # one console call: the applied and the new kit.yaml, and prices.yaml
    assert stage_calls(runner)  # the stages planned
    assert client.workspace.writes == [] and not [c for c in client.workspace.calls if c[0] in ("import", "delete", "mkdirs")]


def test_the_change_step_shows_kit_yaml_access_values_for_approver(kit_changes, tools, tmp_path, capsys):
    kit = kit_changes
    edited = KIT_YAML.replace('obs_readers: ["a@example.invalid"]', 'obs_readers: ["a@example.invalid", "new-reader@example.invalid"]')
    rc, _, _ = plan(kit, tools, tmp_path, {f"config/{ENV}/kit.yaml": edited.encode()})
    assert rc == 0
    out = capsys.readouterr().out
    [change] = steps(out, "change")
    assert change["diff"] == [
        f"modify config/{ENV}/kit.yaml [access changed: terraform.obs_readers] "
        "[values changed: terraform.obs_readers: (a@example.invalid) -> (a@example.invalid, new-reader@example.invalid)]"
    ]


# ---- refusals, each before any stage ----

@pytest.mark.parametrize("extra, message", [
    (["--mode", "bootstrap"], "a change belongs to --mode plan or apply: --mode bootstrap"),
    (["--mode", "remove", "--discard-history"], "a change belongs to --mode plan or apply: --mode remove"),
])
def test_change_is_plan_modes_only(kit_changes, tools, tmp_path, extra, message):
    with pytest.raises(SystemExit, match=re.escape(message)):
        plan(kit_changes, tools, tmp_path, {f"config/{ENV}/client.json": b"{}\n\n"}, extra=extra)


def test_change_needs_the_applied_inputs(kit_changes, tools, tmp_path):
    with pytest.raises(SystemExit, match="a change needs --config"):
        deploy_run(kit_changes, tools, "--env", ENV, "--change", str(tmp_path), work_root=tmp_path)


@pytest.mark.parametrize("files, says", [
    ({}, "record is none"),
    ({RECORD_AT: "started"}, "prod's, started"),
    ({RECORD_AT: "other"}, "staging's, finished"),
])
def test_a_change_plans_only_on_a_finished_install(kit_changes, tools, tmp_path, files, says):
    kit = kit_changes
    stored = {k: record(kit, environment="staging", status="finished") if v == "other" else record(kit, environment=ENV, status=v)
              for k, v in files.items()}
    runner = Changing(prod_values(kit["commit"]))
    with pytest.raises(SystemExit, match=re.escape(says)):
        plan(kit, tools, tmp_path, {f"config/{ENV}/client.json": b"{}\n\n"}, runner=runner, workspace=Workspace(files=stored))
    assert not stage_calls(runner)


def refused(kit, tools, tmp_path, edits=None, capsys=None, **kw) -> str:
    runner = kw.pop("runner", None) or Changing(prod_values(kit["commit"]))
    with pytest.raises(SystemExit) as stop:
        plan(kit, tools, tmp_path, edits, runner=runner, **kw)
    assert not stage_calls(runner)
    return str(stop.value)


def test_a_change_from_another_release_or_older_inputs_is_refused(kit_changes, tools, tmp_path):
    kit = kit_changes
    config = applied(tmp_path)
    change_set(kit, draft(kit, "a"), config, {f"config/{ENV}/client.json": b"{}\n\n"}, release="b" * 64)
    assert "the change is for release bbbbbbbbbbbb" in refused(kit, tools, tmp_path, config=config, folder=draft(kit, "a"))
    change_set(kit, draft(kit, "b"), config, {f"config/{ENV}/client.json": b"{}\n\n"}, base_release="c" * 64)
    assert "rebase: the change was drafted on release cccccccccccc" in refused(kit, tools, tmp_path, config=config, folder=draft(kit, "b"))
    change_set(kit, draft(kit, "c"), config, {f"config/{ENV}/client.json": b"{}\n\n"})
    (config / "kill-switch.json").write_text('{"killed_model_services": ["coding_fast"]}\n')  # another change applied first
    assert "another change applied first" in refused(kit, tools, tmp_path, config=config, folder=draft(kit, "c"))


@pytest.mark.parametrize("edits, says", [
    ({"bundles/core/databricks.yml": b"x\n"}, "isn't a path a change set may touch"),
    ({f"config/{ENV}/kit.yaml": KIT_YAML.replace('catalog: "c"', 'catalog: "other"').encode()}, "kit.yaml catalog can't change"),
    ({f"config/{ENV}/kit.yaml": (KIT_YAML + "x: [\n").encode()}, "isn't YAML Terraform reads"),
    ({f"config/{ENV}/kit.yaml": KIT_YAML.replace('    alert_email: "a@example.invalid"\n',
                                                 '    alert_email: "a@example.invalid"\n    eval_application_id: "x"\n').encode()},
     "kit.yaml bundles.evals.eval_application_id can't be set"),
    ({f"config/{ENV}/kit.yaml": KIT_YAML.replace('    alert_email: "a@example.invalid"\n',
                                                 '    alert_email: "a@example.invalid"\n    eval_suite: "prices.yaml"\n').encode()},
     "eval_suite 'prices.yaml'"),
    ({f"config/{ENV}/kit.yaml": (KIT_YAML + "x: &a 1\n").encode()}, "an anchor (&a)"),
    ({f"config/{ENV}/kit.yaml": (KIT_YAML + "x: on\n").encode()}, "'on' unquoted"),
    ({f"evals/harbor/envs/{ENV}/suites/own.yaml": b"agents: [{import_path: 'x:y'}]\n"}, "key 'agents' isn't allowed"),
    ({f"evals/harbor/envs/{ENV}/suites/own.yaml": b"tasks: [\n"}, "isn't YAML Terraform reads"),
    ({"evals/harbor/tasks/acme/fix/task.toml": b'[environment]\nenv = { T = "${CAP_TRIAL_CLIENT_SECRET_FILE}" }\n'}, "holds '${'"),
])
def test_a_change_with_a_problem_is_refused_naming_it(kit_changes, tools, tmp_path, capsys, edits, says):
    message = refused(kit_changes, tools, tmp_path, edits)
    assert says in message, message
    [change] = steps(capsys.readouterr().out, "change") or [None]
    assert change is None or any(says in p for p in change["problems"])  # load_change's refusals come before the step


def test_a_change_never_shadows_the_release(kit_changes, tools, tmp_path):
    """release_paths is the release MANIFEST's: a file into one of the release's own task folders is refused (the owner's decision 2)."""
    says = refused(kit_changes, tools, tmp_path, {"evals/harbor/tasks/cap-fix-median/extra.txt": b"x\n"})
    assert "shadow the release's own files: evals/harbor/tasks/cap-fix-median/extra.txt" in says


def test_an_upgrade_is_planned_from_the_installed_release(kit_changes, tools, tmp_path, capsys):
    """A change drafted on the release the record names and for the release this run deploys: an upgrade with the same inputs."""
    kit = kit_changes
    config = applied(tmp_path)
    change_set(kit, draft(kit, "chg"), config, {f"config/{ENV}/client.json": b"{}\n\n"}, base_release="d" * 64)
    workspace = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", release="d" * 64)})
    rc, _, _ = plan(kit, tools, tmp_path, config=config, workspace=workspace)
    assert rc == 0
    out = capsys.readouterr().out
    [change], [card] = steps(out, "change"), steps(out, "card")
    assert change["base"][0] == "d" * 64 and change["tree"][0] == kit["anchor"] and card["upgrade"] is True


def test_an_upgrade_with_no_input_change_plans_and_says_so(kit_changes, tools, tmp_path, capsys):
    """An adopter's plain upgrade: the installed inputs, unchanged, on the release this run deploys."""
    kit = kit_changes
    config = applied(tmp_path)
    change_set(kit, draft(kit, "up"), config, {}, base_release="d" * 64)
    workspace = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", release="d" * 64)})
    rc, _, _ = plan(kit, tools, tmp_path, config=config, workspace=workspace, folder=draft(kit, "up"))
    assert rc == 0
    out = capsys.readouterr().out
    [change], [card] = steps(out, "change"), steps(out, "card")
    assert change["files"] == 0 and change["diff"] == ["upgrade only: no input changes"] and change["problems"] == []
    assert change["base"][1] == change["tree"][1] and card["upgrade"] is True and card["approvable"] is True


def test_yaml_that_isnt_plain_never_reaches_terraform(kit_changes, tools, tmp_path):
    """An alias bomb: yamldecode expands aliases without limit (5.7 GB at 8 levels deep, the verifier, #247), so the scan runs first."""
    kit = kit_changes
    bomb = "a: &a [x, x, x]\nb: &b [*a, *a, *a]\nc: &c [*b, *b, *b]\n"
    runner = Changing(prod_values(kit["commit"]))
    says = refused(kit, tools, tmp_path, {f"evals/harbor/envs/{ENV}/suites/own.yaml": bomb.encode()}, runner=runner)
    assert "an anchor (&a)" in says and "an alias (*a)" in says and runner.parses == []


def test_the_applied_kit_yaml_is_held_to_the_rule_too(kit_changes, tools, tmp_path):
    kit = kit_changes
    runner = Changing(prod_values(kit["commit"]))
    config = applied(tmp_path, kit_yaml=KIT_YAML + "x: &a 1\n")
    says = refused(kit, tools, tmp_path, {f"config/{ENV}/client.json": b"{}\n\n"}, config=config, runner=runner)
    assert "the applied kit.yaml: line 15: an anchor (&a)" in says and runner.parses == []


def test_a_comment_only_file_is_an_empty_document(kit_changes, tools, tmp_path):
    """yamldecode refuses an empty document and PyYAML reads it as null, which the gate takes as no entries: it never goes to the console."""
    kit = kit_changes
    rc, runner, _ = plan(kit, tools, tmp_path / "a", {f"evals/harbor/envs/{ENV}/accepted.yaml": b"# none yet\n\n"})
    assert rc == 0 and runner.parses == [2]
    # a non-breaking space isn't YAML whitespace: both parsers read this as text, so it's parsed like any other file (the verifier, #247)
    rc, runner, _ = plan(kit, tools, tmp_path / "b", {f"evals/harbor/envs/{ENV}/accepted.yaml": "\xa0# c\n".encode()})
    assert rc == 0 and runner.parses == [3]


def test_a_kit_yaml_without_a_kit_folder_is_named(kit_changes, tools, tmp_path):
    kit = kit_changes
    v = prod_values(kit["commit"])
    del v["vars"]["core"]["kit_folder"]
    says = refused(kit, tools, tmp_path, {f"config/{ENV}/client.json": b"{}\n\n"}, runner=Changing(v))
    assert "names no kit_folder" in says


def test_a_linked_files_folder_is_refused(kit_changes, tools, tmp_path):
    """rglob would follow files/ itself, so a delete-only change with files -> / would walk the whole container (the verifier, #247)."""
    kit = kit_changes
    config = applied(tmp_path)
    change_set(kit, draft(kit, "chg"), config, {f"config/{ENV}/client.json": b"{}\n\n"})
    (draft(kit, "chg") / "files").rename(tmp_path / "real-files")
    (draft(kit, "chg") / "files").symlink_to(tmp_path / "real-files")
    assert "files/config is a symlink" in refused(kit, tools, tmp_path, config=config) or \
        "files is a symlink" in refused(kit, tools, tmp_path / "again", config=applied(tmp_path / "again"), folder=draft(kit, "chg"))


class Building(Changing):
    """Changing, plus, at the evals bundle's plan (which builds the wheel from the release folder), the folder's INPUTS and the wheel
    the release's own build_wheel.py builds there."""

    def __init__(self, *args, out=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.out, self.inputs, self.wheel = out, None, None

    def __call__(self, cmd, env, cwd, stdin=""):
        if cmd[:3] == ["databricks", "bundle", "plan"] and Path(cwd).name == "evals" and self.wheel is None:
            kit = Path(cwd).parent.parent
            self.inputs = (kit / "INPUTS").read_bytes() if (kit / "INPUTS").exists() else None
            spec = importlib.util.spec_from_file_location("release_build_wheel", kit / "evals/harbor/build_wheel.py")
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            self.wheel = module.build(kit, self.out, False)
        return super().__call__(cmd, env, cwd, stdin)


def test_the_evals_stage_builds_the_wheel_with_the_changes_inputs(kit_changes, tools, tmp_path):
    """PR-10c: the overlay and INPUTS are in the release folder when the evals stage plans, so its wheel ships the change's own suite,
    task and skill, and never kit.yaml."""
    kit = kit_changes
    edits = {f"evals/harbor/envs/{ENV}/suites/own.yaml": b"tasks: [{path: tasks/acme/fix}]\n",
             "evals/harbor/tasks/acme/fix/task.toml": b"[task]\n", "skills/notes/v1/notes/SKILL.md": b"# notes\n"}
    config = applied(tmp_path)
    body = change_set(kit, draft(kit, "chg"), config, edits)
    runner = Building(prod_values(kit["commit"]), out=tmp_path / "wheel")
    rc, runner, _ = plan(kit, tools, tmp_path, config=config, runner=runner)
    assert rc == 0 and runner.wheel is not None
    applied_tree = {f"config/{ENV}/{n}": ("100644", (config / n).read_bytes()) for n in kit["changes"].REQUIRED}
    new = {**applied_tree, **{p: ("100644", d) for p, d in edits.items()}}
    assert runner.inputs == kit["changes"].manifest(new) and kit["changes"].digest(new) == body["tree"]["inputs"]
    with zipfile.ZipFile(runner.wheel) as z, zipfile.ZipFile(io.BytesIO(z.read("cap_kit_evals/tree.zip"))) as tree:
        names = set(tree.namelist())
    assert set(edits) <= names and f"config/{ENV}/client.json" in names and f"config/{ENV}/kit.yaml" not in names


def test_a_delete_of_a_required_input_is_refused(kit_changes, tools, tmp_path):
    assert "a required input" in refused(kit_changes, tools, tmp_path, {f"config/{ENV}/client.json": None})


# ---- the copy ----

def test_the_change_is_checked_and_planned_from_its_copy(kit_changes, tools, tmp_path, monkeypatch):
    kit, seen = kit_changes, []
    real = kit["changes"].load_change

    def spy(folder, env):
        seen.append(Path(folder))
        return real(folder, env)
    monkeypatch.setattr(kit["changes"], "load_change", spy)
    rc, _, _ = plan(kit, tools, tmp_path, {f"config/{ENV}/client.json": b"{}\n\n"})
    assert rc == 0 and seen and seen[0].name == "change" and (tmp_path / "w").resolve() in seen[0].parents


def test_a_link_in_the_change_set_is_kept_and_refused(kit_changes, tools, tmp_path):
    kit = kit_changes
    config = applied(tmp_path)
    change_set(kit, draft(kit, "chg"), config, {f"config/{ENV}/client.json": b"{}\n\n"})
    target = draft(kit, "chg") / "files" / "config" / ENV / "client.json"
    (tmp_path / "elsewhere").write_bytes(target.read_bytes())
    target.unlink()
    target.symlink_to(tmp_path / "elsewhere")
    assert "is a symlink" in refused(kit, tools, tmp_path, config=config)


@pytest.mark.parametrize("make, says", [
    (lambda root, tmp: (shutil.rmtree(root), root.symlink_to(tmp)), "isn't a folder"),
    (lambda root, tmp: shutil.rmtree(root), "isn't a folder"),
    (lambda root, tmp: os.mkfifo(root / "pipe"), "pipe isn't a file, a folder or a link"),
])
def test_a_change_folder_that_cant_be_copied_is_refused(kit_changes, tools, tmp_path, make, says):
    kit = kit_changes
    config = applied(tmp_path)
    change_set(kit, draft(kit, "chg"), config, {f"config/{ENV}/client.json": b"{}\n\n"})
    make(draft(kit, "chg"), tmp_path / "w2")
    assert says in refused(kit, tools, tmp_path, config=config)


def test_the_copy_is_bounded(kit_changes, tools, tmp_path, monkeypatch):
    kit = kit_changes
    monkeypatch.setattr(kit["deploy"], "CHANGE_ENTRIES", 3)
    assert "more than 3 entries" in refused(kit, tools, tmp_path / "a", {f"config/{ENV}/client.json": b"{}\n\n"})
    monkeypatch.setattr(kit["deploy"], "CHANGE_ENTRIES", 10_000)
    monkeypatch.setattr(kit["changes"], "CHANGE_JSON_MAX", 10)
    monkeypatch.setattr(kit["changes"], "CHANGE_MAX", 10)
    assert "more than 20 bytes" in refused(kit, tools, tmp_path / "b", {f"config/{ENV}/client.json": b"{}\n\n"})


# ---- Terraform's yamldecode ----

@pytest.mark.skipif(not real_terraform(), reason="needs Terraform 1.17 on PATH (ops-tests.yml installs the pinned one)")
def test_parse_yaml_is_terraforms_own(kit, tmp_path):
    """The real terraform console, one call for every file: what the plain-YAML rule exists for shows (y is a boolean to Terraform,
    text to PyYAML), and a file it refuses is UNPARSABLE."""
    env = {"PATH": f"{Path(shutil.which('terraform')).parent}:/usr/bin:/bin", "HOME": str(tmp_path), "TF_IN_AUTOMATION": "1",
           "CHECKPOINT_DISABLE": "1"}
    calls = []

    def runner(cmd, env, cwd, stdin=""):
        calls.append(cmd)
        return kit["deploy"].run(cmd, env, cwd, stdin)
    wide = "a\U000e0001b"  # Go-quoted by the console as \U000e0001, which isn't JSON: base64 carries it
    got = kit["deploy"].parse_yaml({"a": b'k: "v"\nnums: [1, 0.5]\n', "b": b"x: y\nn: 1\n", "c": b"tasks: [\n",
                                    "d": f'w: "{wide}"\n'.encode()}, tmp_path, env, runner)
    assert got == {"a": {"k": "v", "nums": [1, 0.5]}, "b": {"x": True, "false": 1}, "c": kit["deploy"].UNPARSABLE, "d": {"w": wide}}
    assert len(calls) == 1 and yaml.safe_load("x: y\nn: 1\n") == {"x": "y", "n": 1}  # PyYAML reads both as text


# ---- PR-10d: the drafts' path, and applied inputs past version 0 ----

def test_a_change_set_outside_the_drafts_or_misnamed_is_refused(kit_changes, tools, tmp_path):
    """--change is /Volumes/<catalog>/cap_ops/changes/<id>, the folder named by its change.json id (the owner's decision 3)."""
    kit = kit_changes
    config = applied(tmp_path)
    change_set(kit, tmp_path / "elsewhere", config, {f"config/{ENV}/client.json": b"{}\n\n"})
    assert "isn't a drafted change set" in refused(kit, tools, tmp_path, config=config, folder=tmp_path / "elsewhere")
    change_set(kit, draft(kit, "named"), config, {f"config/{ENV}/client.json": b"{}\n\n"}, id="other")
    assert "its change.json id is 'other'" in refused(kit, tools, tmp_path, config=config, folder=draft(kit, "named"))
    other = kit["deploy"].VOLUMES / "x" / "cap_ops" / "changes" / "x1"  # another catalog's drafts
    change_set(kit, other, config, {f"config/{ENV}/client.json": b"{}\n\n"})
    assert "isn't a drafted change set" in refused(kit, tools, tmp_path, config=config, folder=other)


def applied_folder(kit, config: Path, extra=None) -> tuple[str, dict]:
    """An apply's folder (PR-2b's, written here by hand): config's four files plus extra, and INPUTS, named by its digest."""
    changes = kit["changes"]
    tree = {f"config/{ENV}/{n}": ("100644", (config / n).read_bytes()) for n in changes.REQUIRED}
    tree.update({p: ("100644", d) for p, d in (extra or {}).items()})
    digest = changes.digest(tree)
    folder = kit["deploy"].VOLUMES / "c" / "cap_ops" / "inputs" / ENV / digest
    for path, (_, data) in tree.items():
        (folder / path).parent.mkdir(parents=True, exist_ok=True)
        (folder / path).write_bytes(data)
    (folder / "INPUTS").write_bytes(changes.manifest(tree))
    return digest, tree


def test_a_change_to_applied_inputs_is_planned_against_their_folder(kit_changes, tools, tmp_path, capsys):
    """With the record's inputs_digest, the applied tree is its folder, not --config (version 0): a change drafted on it plans."""
    kit = kit_changes
    config = applied(tmp_path)
    suite = f"evals/harbor/envs/{ENV}/suites/own.yaml"
    digest, tree = applied_folder(kit, config, {suite: b"tasks: []\n"})
    folder = draft(kit, "on-applied")
    body = change_set(kit, folder, config, {f"config/{ENV}/client.json": b"{}\n\n"})
    new = {**tree, f"config/{ENV}/client.json": ("100644", b"{}\n\n")}
    body["base"]["inputs"], body["tree"]["inputs"] = digest, kit["changes"].digest(new)
    (folder / "change.json").write_text(json.dumps(body))
    workspace = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", inputs_digest=digest)})
    rc, _, _ = plan(kit, tools, tmp_path, config=config, workspace=workspace, folder=folder)
    assert rc == 0
    [change] = steps(capsys.readouterr().out, "change")
    assert change["base"] == [kit["anchor"], digest] and suite in change["in_wheel"]
    # the same change against version 0 needs a rebase: --config isn't the applied tree any more
    workspace = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished")})
    assert "another change applied first" in refused(kit, tools, tmp_path / "v0", config=applied(tmp_path / "v0"), workspace=workspace,
                                                     folder=folder)


@pytest.mark.parametrize("how, says", [
    ("no folder", "isn't a folder: the record's inputs_digest names inputs no apply wrote"),
    ("INPUTS link", "INPUTS isn't a regular file"),
    ("INPUTS changed", "its INPUTS isn't the record's inputs_digest"),
    ("file missing", "INPUTS lists it, and the release doesn't have it"),
    ("file changed", "doesn't match INPUTS's SHA-256"),
    ("file a link", "config/prod/client.json leads outside the release"),
    ("extra file", "holds what its INPUTS doesn't list: 'notes.txt'"),
    ("folder a link", "evals/harbor/envs/prod/prices.yaml leads outside the release"),
    ("an unlisted link", "stray is a link"),
    ("a link inside", "config/prod/client.json isn't a regular file"),
    ("not an input path", "lists evals/harbor/cap_harbor/x.py, which isn't an input path for prod"),
    ("config missing", "lacks config/prod/client.json"),
])
def test_the_applied_folder_is_read_as_a_release_is(kit_changes, tmp_path, how, says):
    """Each of the owner's checks refuses on its own: regular files only, no links, nothing unlisted, every listed file present and
    unchanged, at input paths, the four config inputs, and the folder's name = INPUTS' digest = the record's inputs_digest."""
    kit = kit_changes
    deploy, changes = kit["deploy"], kit["changes"]
    config = applied(tmp_path)
    digest, tree = applied_folder(kit, config, {f"evals/harbor/envs/{ENV}/prices.yaml": b"{}\n"})
    folder = deploy.VOLUMES / "c" / "cap_ops" / "inputs" / ENV / digest
    if how == "no folder":
        shutil.rmtree(folder)
    elif how == "INPUTS link":
        (folder / "INPUTS").rename(tmp_path / "INPUTS")
        (folder / "INPUTS").symlink_to(tmp_path / "INPUTS")
    elif how == "INPUTS changed":
        (folder / "INPUTS").write_text((folder / "INPUTS").read_text().replace("100644", "100755", 1))
    elif how == "file missing":
        (folder / f"config/{ENV}/client.json").unlink()
    elif how == "file changed":
        (folder / f"config/{ENV}/client.json").write_text("changed\n")
    elif how == "file a link":
        (folder / f"config/{ENV}/client.json").unlink()
        (folder / f"config/{ENV}/client.json").symlink_to(config / "client.json")
    elif how == "extra file":
        (folder / "notes.txt").write_text("x\n")
    elif how == "a link inside":
        (folder / f"config/{ENV}/client.json").unlink()
        (folder / f"config/{ENV}/client.json").symlink_to(folder / f"config/{ENV}/kill-switch.json")
    elif how == "an unlisted link":
        (folder / "stray").symlink_to(folder / "INPUTS")
    elif how == "folder a link":
        (tmp_path / "real-evals").mkdir()
        shutil.move(str(folder / "evals"), str(tmp_path / "real-evals" / "evals"))
        (folder / "evals").symlink_to(tmp_path / "real-evals" / "evals")
    if how in ("not an input path", "config missing"):
        tree = dict(tree)
        if how == "not an input path":
            tree["evals/harbor/cap_harbor/x.py"] = ("100644", b"import os\n")
        else:
            del tree[f"config/{ENV}/client.json"]
        digest = changes.digest(tree)
        folder = deploy.VOLUMES / "c" / "cap_ops" / "inputs" / ENV / digest
        for path, (_, data) in tree.items():
            (folder / path).parent.mkdir(parents=True, exist_ok=True)
            (folder / path).write_bytes(data)
        (folder / "INPUTS").write_bytes(changes.manifest(tree))
    with pytest.raises(SystemExit, match=re.escape(says)):
        deploy.applied_inputs({"inputs_digest": digest}, ENV, "c", tmp_path / "config" / ENV)


def test_the_applied_folder_reads_back_its_tree_and_version_0_is_config(kit_changes, tmp_path):
    kit = kit_changes
    config = applied(tmp_path)
    digest, tree = applied_folder(kit, config, {"evals/harbor/tasks/acme/fix/task.toml": b"[task]\n"})
    assert kit["deploy"].applied_inputs({"inputs_digest": digest}, ENV, "c", config) == tree
    assert kit["deploy"].applied_inputs({}, ENV, "c", config) == {
        f"config/{ENV}/{n}": ("100644", (config / n).read_bytes()) for n in kit["changes"].REQUIRED}


@pytest.mark.parametrize("value", ["", "A" * 64, "a" * 63, 7, None])
def test_a_record_whose_inputs_digest_isnt_a_digest_is_refused(kit_changes, value):
    workspace = Workspace(files={RECORD_AT: record(kit_changes, environment=ENV, status="finished", inputs_digest=value)})
    with pytest.raises(SystemExit, match="inputs_digest isn't a lowercase hex SHA-256"):
        kit_changes["deploy"].read_record(Client(workspace=workspace), RECORD_AT)


def test_cap_deploys_volumes_are_the_bootstraps(kit_changes):
    from test_bootstrap import bootstrap

    deploy = kit_changes["deploy"]
    assert (deploy.OPS_SCHEMA, deploy.INPUTS_VOLUME, deploy.CHANGES_VOLUME) == (bootstrap.SCHEMA, bootstrap.INPUTS_VOLUME,
                                                                                 bootstrap.CHANGES_VOLUME)
    assert {deploy.INPUTS_VOLUME, deploy.CHANGES_VOLUME} < set(bootstrap.KIT_VOLUMES)
    assert deploy.INPUTS_DIGEST == bootstrap.INPUTS_DIGEST


@pytest.mark.parametrize("how, says", [
    ("top unreadable", "can't be listed"),
    ("subfolder unreadable", "can't be listed"),
    ("an empty folder", "holds a folder its INPUTS lists nothing in: 'junk'"),
    ("a folder link inside", "skills/a/v1 is a link"),
    ("an executable config file", "lists config/prod/client.json executable, which only a task's own scripts are"),
])
def test_the_applied_folder_is_read_whole(kit_changes, tmp_path, how, says):
    """verify_release's other rules (the verifier, #252): a folder the walk can't list is refused, not skipped; so is a folder no
    listed file is in; a link to a folder inside is still a link; and only a task's scripts may be executable."""
    kit = kit_changes
    deploy, changes = kit["deploy"], kit["changes"]
    config = applied(tmp_path)
    same = {"skills/a/v1/a/SKILL.md": b"# same\n", "skills/b/v1/a/SKILL.md": b"# same\n", "evals/harbor/tasks/acme/fix/run.sh": b"x\n"}
    digest, tree = applied_folder(kit, config, same)
    folder = deploy.VOLUMES / "c" / "cap_ops" / "inputs" / ENV / digest
    locked = []
    try:
        if how == "top unreadable":
            (folder / "notes.txt").write_text("unlisted\n")
            folder.chmod(0o311)
            locked.append(folder)
        elif how == "subfolder unreadable":
            (folder / "evals/harbor/tasks/acme/fix/unlisted.sh").write_text("x\n")
            (folder / "evals/harbor/tasks/acme/fix").chmod(0o311)
            locked.append(folder / "evals/harbor/tasks/acme/fix")
        elif how == "an empty folder":
            (folder / "junk" / "deeper").mkdir(parents=True)
        elif how == "a folder link inside":
            shutil.rmtree(folder / "skills/a/v1")
            (folder / "skills/a/v1").symlink_to(folder / "skills/b/v1")
        elif how == "an executable config file":
            tree = {**tree, f"config/{ENV}/client.json": ("100755", tree[f"config/{ENV}/client.json"][1])}
            digest = changes.digest(tree)
            folder = deploy.VOLUMES / "c" / "cap_ops" / "inputs" / ENV / digest
            for path, (_, data) in tree.items():
                (folder / path).parent.mkdir(parents=True, exist_ok=True)
                (folder / path).write_bytes(data)
            (folder / "INPUTS").write_bytes(changes.manifest(tree))
        with pytest.raises(SystemExit, match=re.escape(says)):
            deploy.applied_inputs({"inputs_digest": digest}, ENV, "c", config)
    finally:
        for p in locked:
            p.chmod(0o755)


def test_a_kit_yaml_without_a_catalog_is_named(kit_changes, tools, tmp_path):
    kit = kit_changes
    v = prod_values(kit["commit"])
    del v["vars"]["core"]["catalog"]
    assert "names no catalog" in refused(kit, tools, tmp_path, {f"config/{ENV}/client.json": b"{}\n\n"}, runner=Changing(v))


def test_inputs_swapped_between_its_hash_and_its_read_is_refused(kit_changes, tmp_path, monkeypatch):
    """The tree as read must give the record's digest, end to end: INPUTS and a file swapped after INPUTS was hashed (as on a shared,
    writable volume) are refused, though each file then matches the INPUTS read (the verifier, #252)."""
    kit = kit_changes
    deploy, changes = kit["deploy"], kit["changes"]
    config = applied(tmp_path)
    digest, tree = applied_folder(kit, config)
    folder = deploy.VOLUMES / "c" / "cap_ops" / "inputs" / ENV / digest
    real = deploy.build_wheel.read_manifest

    def swapped(repo, name="MANIFEST"):
        other = {**tree, f"config/{ENV}/client.json": ("100644", b"swapped\n")}
        (folder / f"config/{ENV}/client.json").write_bytes(b"swapped\n")
        (folder / "INPUTS").write_bytes(changes.manifest(other))
        return real(repo, name)
    monkeypatch.setattr(deploy.build_wheel, "read_manifest", swapped)
    with pytest.raises(SystemExit, match="what it holds doesn't give the record's inputs_digest"):
        deploy.applied_inputs({"inputs_digest": digest}, ENV, "c", config)


# ---- the plan envelope (PR-2b-2) ----

def test_a_change_plan_prints_its_envelope_of_every_stage(kit_changes, tools, tmp_path, capsys):
    import cap_kit_ops.envelope as envelope
    from test_deploy import bundle_plan_json

    kit = kit_changes
    show = {"resource_changes": [
        {"address": "databricks_sql_table.t", "change": {"actions": ["create"]}},
        {"address": "databricks_grant.a", "change": {"actions": ["no-op"]}},
        {"address": "data.databricks_group.admins", "change": {"actions": ["read"]}},
        {"address": 'databricks_grant.k["x y"]', "change": {"actions": ["update"]}},
    ], "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": []}}}}
    runner = Changing(prod_values(kit["commit"]), show=show, plans={
        "core": [bundle_plan_json({"resources.schemas.s": "skip", "resources.jobs.j": "update"})],
        "evals": [bundle_plan_json({"resources.jobs.e": "create", "resources.volumes.v": {"action": "delete", "state_only": True}})]})
    config = applied(tmp_path)
    body = change_set(kit, draft(kit, "chg"), config, {f"config/{ENV}/client.json": b'{"x": 1}\n'})
    rc, runner, client = plan(kit, tools, tmp_path, config=config, runner=runner)
    assert rc == 0
    [step] = steps(capsys.readouterr().out, "envelope")
    assert list(step["stages"]) == ["core", "admin", "terraform", "telemetry", "evals"] and "complete" not in step
    assert step["stages"] == {"core": ["update resources.jobs.j"], "admin": [], "telemetry": [],
                              "terraform": ['update databricks_grant.k["x y"]', "create databricks_sql_table.t"],  # by key
                              "evals": ["create resources.jobs.e", "delete:state_only resources.volumes.v"]}
    assert step["release"] == kit["anchor"]
    assert step["base"] == [body["base"]["release"], body["base"]["inputs"]] and step["tree"] == [body["tree"]["release"], body["tree"]["inputs"]]
    printed = {k: v for k, v in step.items() if k not in ("step", "t")}
    assert envelope.verify(printed) == [] and envelope.complete(printed)
    assert step["sha256"] == envelope.envelope(kit["anchor"], tuple(step["base"]), tuple(step["tree"]),
                                               {s: envelope.pairs_of(printed, s) for s in step["stages"]})["sha256"]


def test_a_change_plan_prints_a_card_of_its_envelope_after_it(kit_changes, tools, tmp_path, capsys):
    """M7: the card is the release's own read of the printed envelope (verify, complete, create-only) and envelope.card's rows."""
    import cap_kit_ops.envelope as envelope
    from test_deploy import bundle_plan_json

    kit = kit_changes
    show = {"resource_changes": [{"address": 'databricks_grant.k["x y"]', "change": {"actions": ["update"]}},
                                 {"address": "databricks_sql_table.t", "change": {"actions": ["create"]}}],
            "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": []}}}}
    runner = Changing(prod_values(kit["commit"]), show=show, plans={
        "evals": [bundle_plan_json({"resources.jobs.e": "create", "resources.volumes.v": {"action": "delete", "state_only": True}})]})
    rc, _, _ = plan(kit, tools, tmp_path, {f"config/{ENV}/client.json": b'{"x": 1}\n'}, runner=runner)
    assert rc == 0
    out = capsys.readouterr().out
    names = [json.loads(line)["step"] for line in out.splitlines() if line.startswith("{")]
    assert names.index("card") == names.index("envelope") + 1
    [step], [card] = steps(out, "envelope"), steps(out, "card")
    printed = {k: v for k, v in step.items() if k not in ("step", "t")}
    assert card["sha256"] == step["sha256"] and card["change"] == "chg" and card["upgrade"] is False
    assert card["approvable"] is True and card["problems"] == [] and card["approve_hours"] == 24
    assert card["stages"] == envelope.card(printed)
    assert card["stages"]["evals"]["deletes_and_replaces"] == ["delete:state_only resources.volumes.v"]
    assert card["stages"]["terraform"]["access"] == ['update databricks_grant.k["x y"]']
    assert card["approvers"] is None and card["approvers_problem"] == "this run names no --approvers-group"


def test_a_card_of_some_stages_isnt_approvable(kit_changes, tools, tmp_path, capsys):
    rc, _, _ = plan(kit_changes, tools, tmp_path, {f"config/{ENV}/client.json": b'{"x": 1}\n'}, extra=("--stages", "core"))
    assert rc == 0
    [card] = steps(capsys.readouterr().out, "card")
    assert card["approvable"] is False and card["problems"] == ["the envelope is of core, not every stage"]


@pytest.mark.parametrize("action", ["update", "replace"])
def test_a_card_that_would_alter_the_approvals_table_isnt_approvable(kit_changes, tools, tmp_path, capsys, action):
    kit = kit_changes
    actions = {"update": ["update"], "replace": ["delete", "create"]}[action]
    show = {"resource_changes": [{"address": "databricks_sql_table.change_approvals", "change": {"actions": actions}}],
            "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": []}}}}
    rc, _, _ = plan(kit, tools, tmp_path, {f"config/{ENV}/client.json": b'{"x": 1}\n'}, runner=Changing(prod_values(kit["commit"]), show=show))
    assert rc == 0
    [card] = steps(capsys.readouterr().out, "card")
    assert card["approvable"] is False and len(card["problems"]) == 1 and "create-only" in card["problems"][0]


def test_the_card_names_the_approvers_apply_would_count(kit_changes, tools, tmp_path, capsys, monkeypatch):
    kit = kit_changes
    approvals = kit["deploy"].approvals
    members = [{"value": "1", "$ref": "Users/1"}, {"value": "2", "$ref": "Users/2"}, {"value": "3", "$ref": "Groups/3"},
               {"value": "4", "$ref": "ServicePrincipals/4"}, {"value": "5", "$ref": "Users/5"}, {"value": "6", "$ref": "Users/6"}]
    users = {"1": {"id": "1", "userName": "b@example.invalid", "active": True}, "2": {"id": "2", "userName": "off@example.invalid", "active": False},
             "6": {"id": "6", "userName": "a@example.invalid"},
             "3": {"id": "3", "userName": "group@example.invalid"}, "4": {"id": "4", "userName": "sp@example.invalid"}}  # never by $ref
    asked = []
    monkeypatch.setattr(approvals, "read_members", lambda client, group_id: asked.append(group_id) or members)
    monkeypatch.setattr(approvals, "read_user", lambda client, user_id: users.get(user_id))
    rc, _, _ = plan(kit, tools, tmp_path, {f"config/{ENV}/client.json": b'{"x": 1}\n'}, extra=("--approvers-group", "987"))
    assert rc == 0 and asked == ["987"]
    [card] = steps(capsys.readouterr().out, "card")
    # direct Users members who are SCIM users and not deactivated, by userName, sorted: never a group, a service principal or an ID
    assert card["approvers"] == ["a@example.invalid", "b@example.invalid"] and card["approvers_problem"] is None


def test_an_unreadable_approvers_group_never_fails_the_plan(kit_changes, tools, tmp_path, capsys, monkeypatch):
    from databricks.sdk.errors import PermissionDenied

    kit = kit_changes

    def refused(client, group_id):
        raise PermissionDenied("a body that must not be printed")
    monkeypatch.setattr(kit["deploy"].approvals, "read_members", refused)
    rc, _, _ = plan(kit, tools, tmp_path, {f"config/{ENV}/client.json": b'{"x": 1}\n'}, extra=("--approvers-group", "987"))
    out = capsys.readouterr().out
    assert rc == 0 and "a body that must not be printed" not in out
    [card] = steps(out, "card")
    assert card["approvers"] is None and card["approvers_problem"] == "the approvers group 987 can't be read as cap-ci (PermissionDenied)"
    assert card["approvable"] is True


def test_a_partial_change_plans_envelope_isnt_complete(kit_changes, tools, tmp_path, capsys):
    import cap_kit_ops.envelope as envelope

    kit = kit_changes
    rc, _, _ = plan(kit, tools, tmp_path, {f"config/{ENV}/client.json": b'{"x": 1}\n'}, extra=("--stages", "core"))
    assert rc == 0
    [step] = steps(capsys.readouterr().out, "envelope")
    printed = {k: v for k, v in step.items() if k not in ("step", "t")}
    assert list(step["stages"]) == ["core"] and envelope.verify(printed) == [] and not envelope.complete(printed)


def test_a_plan_without_a_change_prints_no_envelope(kit_changes, tools, tmp_path, capsys):
    from test_deploy import deploy_run

    rc, _, _ = deploy_run(kit_changes, tools, work_root=tmp_path)
    out = capsys.readouterr().out
    assert rc == 0 and steps(out, "envelope") == [] and steps(out, "card") == []


def test_a_failed_stage_prints_no_envelope(kit_changes, tools, tmp_path, capsys):
    kit = kit_changes
    runner = Changing(prod_values(kit["commit"]), plans={"telemetry": [None]})
    rc, _, _ = plan(kit, tools, tmp_path, {f"config/{ENV}/client.json": b'{"x": 1}\n'}, runner=runner)
    out = capsys.readouterr().out
    assert rc == 1 and steps(out, "envelope") == [] and steps(out, "card") == []


def test_profile_gate_weakening_flags_work_through_deploys_real_yaml_loader(kit_changes, tools, tmp_path, capsys):
    """Plan mode feeds BOTH old (applied) and new profile YAML through parse_yaml -> load_yaml -> changes.report so raising margin,
    removing margin, deleting a profile, renaming a profile, and setting kind=regression all surface on the approver's diff and card."""
    kit = kit_changes
    config = applied(tmp_path)
    suite = f"evals/harbor/envs/{ENV}/suites/own.yaml"
    profile = f"evals/harbor/envs/{ENV}/suites/own.profile.yaml"
    renamed_suite = f"evals/harbor/envs/{ENV}/suites/renamed.yaml"
    renamed_profile = f"evals/harbor/envs/{ENV}/suites/renamed.profile.yaml"
    digest_val, base_tree = applied_folder(
        kit,
        config,
        {
            suite: b"tasks: []\n",
            profile: b'margin: 0.05\nkind: "capability"\n',
        },
    )
    workspace = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", inputs_digest=digest_val)})

    def run_case(cid: str, tree_edits: dict) -> list[str]:
        folder = draft(kit, cid)
        new_tree = dict(base_tree)
        files = []
        for path, data in sorted(tree_edits.items()):
            if data is None:
                files.append({"path": path, "op": "delete"})
                new_tree.pop(path, None)
            else:
                op = "modify" if path in base_tree else "add"
                files.append({"path": path, "op": op, "mode": "100644", "sha256": hashlib.sha256(data).hexdigest()})
                (folder / "files" / path).parent.mkdir(parents=True, exist_ok=True)
                (folder / "files" / path).write_bytes(data)
                new_tree[path] = ("100644", data)
        body = {
            "format": 1,
            "id": cid,
            "env": ENV,
            "base": {"release": kit["anchor"], "inputs": digest_val},
            "tree": {"release": kit["anchor"], "inputs": kit["changes"].digest(new_tree)},
            "files": files,
        }
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "change.json").write_text(json.dumps(body))
        case_work = tmp_path / f"work-{cid}"
        case_work.mkdir()
        rc, _, _ = deploy_run(
            kit,
            tools,
            "--env",
            ENV,
            "--config",
            str(config),
            "--change",
            str(folder),
            "--stages",
            "core",
            runner=Changing(prod_values(kit["commit"])),
            client=Client(workspace=workspace),
            work_root=case_work,
        )
        assert rc == 0
        out = capsys.readouterr().out
        [chg_step] = steps(out, "change")
        assert chg_step["problems"] == []
        return chg_step["diff"]

    # 1. Raising margin (0.05 -> 0.1) weakens the gate
    diff_raise = run_case("weaken-raise", {profile: b'margin: 0.1\nkind: "capability"\n'})
    assert any("[This weakens the gate: margin 0.05 → 0.1]" in line for line in diff_raise), diff_raise

    # 2. Removing margin (0.05 -> none) weakens the gate
    diff_remove = run_case("weaken-remove", {profile: b'kind: "capability"\n'})
    assert any("[This weakens the gate: margin 0.05 → none]" in line for line in diff_remove), diff_remove

    # 3. Deleting the profile weakens the gate (0.05 -> none)
    diff_delete = run_case("weaken-delete", {profile: None})
    assert any(
        line.startswith(f"delete {profile} ") and "[This weakens the gate: margin 0.05 → none]" in line
        for line in diff_delete
    ), diff_delete

    # 4. Renaming the profile (deleting old + adding new) flags the old profile's removed margin
    diff_rename = run_case(
        "weaken-rename",
        {
            suite: None,
            profile: None,
            renamed_suite: b"tasks: []\n",
            renamed_profile: b'margin: 0.05\nkind: "capability"\n',
        },
    )
    assert any(
        line.startswith(f"delete {profile} ") and "[This weakens the gate: margin 0.05 → none]" in line
        for line in diff_rename
    ), diff_rename

    # 5. Setting kind to regression weakens the gate with explicit explanation
    diff_reg = run_case("weaken-reg", {profile: b'margin: 0.05\nkind: "regression"\n'})
    assert any(
        "[This weakens the gate: kind capability → regression — Safe and Better can't be shown; regression suites only catch Worse and Broken]"
        in line
        for line in diff_reg
    ), diff_reg

    # 6. Lowering margin (0.05 -> 0.02) tightens the gate -> NO red gate-weakening flag
    diff_tighten = run_case("tighten-lower", {profile: b'margin: 0.02\nkind: "capability"\n'})
    assert all("This weakens the gate" not in line for line in diff_tighten), diff_tighten


@pytest.mark.parametrize("extra_yaml, expected_problem", [
    ('pw: "supersecret-top-val"\n', "kit.yaml key 'pw' isn't a kit.yaml key"),
    ('custom_unknown: "supersecret-custom-val"\n', "kit.yaml key 'custom_unknown' isn't a kit.yaml key"),
    ('  pw: "supersecret-tf-val"\n', "kit.yaml terraform.pw isn't a kit.yaml key"),
])
def test_unknown_kit_yaml_keys_refused_before_report_runs(kit_changes, tools, tmp_path, capsys, monkeypatch, extra_yaml, expected_problem):
    """Decision 1(b): unknown top-level or terraform.* keys in kit.yaml are refused before changes.report() runs."""
    kit = kit_changes
    called = []
    real_report = kit["deploy"].changes.report

    def spy_report(*args, **kwargs):
        called.append(True)
        return real_report(*args, **kwargs)

    monkeypatch.setattr(kit["deploy"].changes, "report", spy_report)
    edited = KIT_YAML + extra_yaml
    msg = refused(kit, tools, tmp_path, {f"config/{ENV}/kit.yaml": edited.encode("utf-8")})
    out = capsys.readouterr().out
    assert expected_problem in msg
    assert called == [], "changes.report() must not run when kit.yaml has schema problems"
    assert "supersecret" not in msg and "supersecret" not in out
    [chg_step] = steps(out, "change")
    assert chg_step["diff"] == [] and any(expected_problem in p for p in chg_step["problems"])


def test_m38_plan_collects_drift_out_and_prints_remote_drift_on_card(kit_changes, tools, tmp_path, capsys):
    """M38: deploy.py collects bundle_stage drift_out and emits remote_drift on the plan card."""
    kit = kit_changes
    drift_plan_doc = json.dumps({
        "plan": {
            "resources.jobs.j": {
                "action": "update",
                "changes": {
                    "timeout_seconds": {"action": "update", "old": 100, "new": 100, "remote": 999},
                },
            }
        }
    })
    runner = Changing(prod_values(kit["commit"]), plans={"core": [drift_plan_doc]})
    rc, _, _ = plan(kit, tools, tmp_path, {f"config/{ENV}/client.json": b'{"x": 1}\n'}, runner=runner)
    assert rc == 0
    out = capsys.readouterr().out
    [core_step] = steps(out, "core_plan")
    [card] = steps(out, "card")
    expected_drift = (
        "This undoes a change made outside the kit: core resources.jobs.j field timeout_seconds (live: 999 -> repo: 100)."
    )
    assert any(expected_drift in d for d in core_step["remote_drift"])
    assert any(expected_drift in d for d in card["remote_drift"])


def test_m39_apply_refuses_naming_remote_drift_when_live_drift_exceeds_approved_envelope(kit_changes, tools, tmp_path, monkeypatch):
    """M39: deploy.py apply mode refuses naming remote drift when live outside-the-kit drift pushes plan beyond envelope."""
    from test_deploy import JOB, RUN, Jobs

    kit = kit_changes
    config = applied(tmp_path)
    body = change_set(kit, draft(kit, "chg-drift"), config, {f"config/{ENV}/client.json": b'{"x": 1}\n'})
    base = (body["base"]["release"], body["base"]["inputs"])
    tree = (body["tree"]["release"], body["tree"]["inputs"])
    pairs = {"core": [], "admin": [], "terraform": [], "telemetry": [], "evals": []}
    env_step = kit["deploy"].envelope.envelope(kit["anchor"], base, tree, pairs)

    v = prod_values(kit["commit"])
    v["vars"]["admin"].update(kit_folder=KIT_FOLDER, environment=ENV)
    v.update(warehouse="wh1", workspace_id="1")

    drift_plan_doc = json.dumps({
        "plan": {
            "resources.jobs.j": {
                "action": "update",
                "changes": {
                    "timeout_seconds": {"action": "update", "old": 100, "new": 100, "remote": 999},
                },
            }
        }
    })
    runner = Changing(v, plans={"core": [drift_plan_doc]})

    argv = ["--env", ENV, "--config", str(config), "--mode", "apply", "--change-id", "chg-drift", "--plan-run", "9001",
            "--approvers-group", "555", "--job-run", str(RUN)]
    a = kit["deploy"].parse(["--release-zip", str(kit["zip"]), "--release", kit["anchor"], "--env", "dev", *argv])
    jobs = Jobs(a)
    jobs.runs[9001] = {
        "run_id": 9001,
        "job_id": JOB,
        "status": {"state": "TERMINATED", "termination_details": {"code": "SUCCESS"}},
        "job_parameters": [{"name": "mode", "value": "plan"}, {"name": "change", "value": "chg-drift"}],
        "tasks": [{"run_id": 9002}],
    }
    jobs.outputs[9002] = {
        "logs": "\n".join([
            json.dumps({"step": "start", "t": 0.1, "release": kit["anchor"], "env": ENV, "mode": "plan"}),
            json.dumps({"step": "envelope", "t": 9, **env_step}),
        ])
    }
    ws = Workspace({RECORD_AT: record(kit, environment=ENV, status="finished", finished_at="2026-11-27T00:00:00Z")})
    client = Client(workspace=ws)
    client.api_client.jobs = jobs
    monkeypatch.setattr(
        kit["deploy"].approvals,
        "check",
        lambda *_args, **_kw: (
            {"change_id": "chg-drift", "version": 1, "approver": "admin@example.invalid",
             "approved_at": "2026-11-28T09:00:00+00:00", "expires_at": "2026-11-29T09:00:00+00:00"},
            [],
        ),
    )
    (tmp_path / "w").mkdir(exist_ok=True)
    with pytest.raises(SystemExit) as stop:
        deploy_run(kit, tools, *argv, runner=runner, client=client, work_root=tmp_path / "w")
    msg = str(stop.value)
    assert "core: the plan goes beyond the approved envelope: update resources.jobs.j" in msg
    assert "Remote drift outside the kit: This undoes a change made outside the kit: core resources.jobs.j field timeout_seconds (live: 999 -> repo: 100)." in msg
