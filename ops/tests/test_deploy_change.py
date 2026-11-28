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
    body = {"format": 1, "id": "chg-1", "env": ENV, "base": {"release": base_release or kit["anchor"], "inputs": changes.digest(applied_tree)},
            "tree": {"release": release or kit["anchor"], "inputs": changes.digest(new)}, "files": files, **top}
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "change.json").write_text(json.dumps(body))
    return body


@pytest.fixture
def kit_changes(kit):
    import cap_kit_ops.changes as changes

    return {**kit, "changes": changes}


def plan(kit, tools, tmp_path, edits=None, *, config=None, runner=None, workspace=None, extra=(), folder=None):
    config = config or applied(tmp_path)
    folder = folder or tmp_path / "chg"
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
    assert change["id"] == "chg-1" and change["files"] == 2 and change["problems"] == []
    assert change["diff"] == [
        f"modify config/{ENV}/coding-agent-config.json [developer config changed: the models, MCP servers and skills developers' agents get]",
        f"add evals/harbor/envs/{ENV}/prices.yaml [prices changed]"]
    assert change["in_wheel"] == [f"config/{ENV}/client.json", f"config/{ENV}/coding-agent-config.json", f"config/{ENV}/kill-switch.json",
                                  f"evals/harbor/envs/{ENV}/prices.yaml"]  # every input the eval wheel ships; kit.yaml never
    before, after = runner.views
    assert after["coding-agent-config.json"] == hashlib.sha256(new_config).hexdigest() != before["coding-agent-config.json"]
    assert {k: v for k, v in after.items() if k != "coding-agent-config.json"} == \
        {k: v for k, v in before.items() if k != "coding-agent-config.json"}
    assert runner.parses == [3]  # one console call: the applied and the new kit.yaml, and prices.yaml
    assert stage_calls(runner)  # the stages planned
    assert client.workspace.writes == [] and not [c for c in client.workspace.calls if c[0] in ("import", "delete", "mkdirs")]


def test_the_change_step_names_kit_yaml_keys_not_their_values(kit_changes, tools, tmp_path, capsys):
    kit = kit_changes
    edited = KIT_YAML.replace('obs_readers: ["a@example.invalid"]', 'obs_readers: ["a@example.invalid", "secret-person@example.invalid"]')
    rc, _, _ = plan(kit, tools, tmp_path, {f"config/{ENV}/kit.yaml": edited.encode()})
    assert rc == 0
    out = capsys.readouterr().out
    [change] = steps(out, "change")
    assert change["diff"] == [f"modify config/{ENV}/kit.yaml [access changed: terraform.obs_readers]"]
    assert "secret-person" not in out


# ---- refusals, each before any stage ----

@pytest.mark.parametrize("extra, message", [
    (["--mode", "bootstrap"], "--change belongs to --mode plan: --mode bootstrap"),
    (["--mode", "remove", "--discard-history"], "--change belongs to --mode plan: --mode remove"),
])
def test_change_is_plan_modes_only(kit_changes, tools, tmp_path, extra, message):
    with pytest.raises(SystemExit, match=re.escape(message)):
        plan(kit_changes, tools, tmp_path, {f"config/{ENV}/client.json": b"{}\n\n"}, extra=extra)


def test_change_needs_the_applied_inputs(kit_changes, tools, tmp_path):
    with pytest.raises(SystemExit, match="--change needs --config"):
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
    change_set(kit, tmp_path / "a", config, {f"config/{ENV}/client.json": b"{}\n\n"}, release="b" * 64)
    assert "the change is for release bbbbbbbbbbbb" in refused(kit, tools, tmp_path, config=config, folder=tmp_path / "a")
    change_set(kit, tmp_path / "b", config, {f"config/{ENV}/client.json": b"{}\n\n"}, base_release="c" * 64)
    assert "rebase: the change was drafted on release cccccccccccc" in refused(kit, tools, tmp_path, config=config, folder=tmp_path / "b")
    change_set(kit, tmp_path / "c", config, {f"config/{ENV}/client.json": b"{}\n\n"})
    (config / "kill-switch.json").write_text('{"killed_model_services": ["coding_fast"]}\n')  # another change applied first
    assert "another change applied first" in refused(kit, tools, tmp_path, config=config, folder=tmp_path / "c")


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
    change_set(kit, tmp_path / "chg", config, {f"config/{ENV}/client.json": b"{}\n\n"}, base_release="d" * 64)
    workspace = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", release="d" * 64)})
    rc, _, _ = plan(kit, tools, tmp_path, config=config, workspace=workspace)
    assert rc == 0
    [change] = steps(capsys.readouterr().out, "change")
    assert change["base"][0] == "d" * 64 and change["tree"][0] == kit["anchor"]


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
    change_set(kit, tmp_path / "chg", config, {f"config/{ENV}/client.json": b"{}\n\n"})
    (tmp_path / "chg" / "files").rename(tmp_path / "real-files")
    (tmp_path / "chg" / "files").symlink_to(tmp_path / "real-files")
    assert "files/config is a symlink" in refused(kit, tools, tmp_path, config=config) or \
        "files is a symlink" in refused(kit, tools, tmp_path / "again", config=applied(tmp_path / "again"), folder=tmp_path / "chg")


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
    body = change_set(kit, tmp_path / "chg", config, edits)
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
    change_set(kit, tmp_path / "chg", config, {f"config/{ENV}/client.json": b"{}\n\n"})
    target = tmp_path / "chg" / "files" / "config" / ENV / "client.json"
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
    change_set(kit, tmp_path / "chg", config, {f"config/{ENV}/client.json": b"{}\n\n"})
    make(tmp_path / "chg", tmp_path / "w2")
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
