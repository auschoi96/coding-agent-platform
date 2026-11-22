"""cap-deploy's plan mode (PR-2a-1) on a real release of this tree, with the workspace, the CLI and the downloads replaced by fakes:
what it refuses, the commands it runs and in what order, and what each command's environment holds."""

import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from conftest import REPO, commit_of_this_tree, release_of

CI = "78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2"
HOST = "https://fe-sandbox-harness-deployment-admin-test.cloud.databricks.com"
BUNDLE_KEYS = {"PATH", "HOME", "DATABRICKS_HOST", "DATABRICKS_CONFIG_FILE", "TF_IN_AUTOMATION", "CHECKPOINT_DISABLE",
               "DATABRICKS_CLI_DISABLE_TELEMETRY", "DATABRICKS_TOKEN", "DATABRICKS_AUTH_TYPE"}


class Client:
    """The Job's workspace client: who it is, where, and a new token at every authenticate()."""

    def __init__(self, user=CI, host=HOST):
        self.minted = []
        self.current_user = SimpleNamespace(me=lambda: SimpleNamespace(user_name=user))
        self.config = SimpleNamespace(host=host, authenticate=self.authenticate)

    def authenticate(self):
        self.minted.append(f"tok-{len(self.minted) + 1}-{'x' * 20}")
        return {"Authorization": f"Bearer {self.minted[-1]}"}


class Runner:
    """Answers terraform console with fixed bundle values and the CLI with a 0-change plan, and records every call."""

    def __init__(self, values, fail=None, stderr=""):
        self.values, self.fail, self.stderr, self.calls = values, fail, stderr, []

    def __call__(self, cmd, env, cwd, stdin=""):
        self.calls.append({"cmd": cmd, "env": env, "cwd": Path(cwd), "stdin": stdin})
        if cmd[0] == "terraform":
            return 0, json.dumps(json.dumps(self.values)) + "\n", ""
        if self.fail and self.fail == (Path(cwd).name, cmd[2]):
            token = env.get("DATABRICKS_TOKEN", "")
            return 1, "", f"Error: something broke\nAuthorization: Bearer {token}\n{self.stderr}"
        return 0, "Plan: 0 to add, 0 to change, 0 to delete, 5 unchanged\n" if cmd[2] == "plan" else "Validation OK!\n", ""


def values(commit, **over):
    v = {"problems": [], "target": "dev", "host": HOST, "vars": {
        "core": {"catalog": "c", "ci_application_id": CI, "environment": "dev"},
        "admin": {"catalog": "c", "admin_user": "a@example.invalid"},
        "telemetry": {"catalog": "c", "warehouse_id": "wh"},
        "evals": {"catalog": "c", "kit_commit": commit}}}
    v.update(over)
    return v


@pytest.fixture
def tools():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("databricks", b"#!/bin/sh\n")
        z.writestr("terraform", b"#!/bin/sh\n")
    data = buf.getvalue()
    pins = {name: {"version": "0", "url": f"https://example.invalid/{name}.zip", "sha256": hashlib.sha256(data).hexdigest()}
            for name in ("databricks", "terraform")}
    return pins, lambda url: data


def deploy_run(kit, tools, *args, runner=None, client=None, built_for=None, work_root=None, release=None):
    pins, downloader = tools
    runner = runner or Runner(values(kit["commit"]))
    client = client or Client()
    argv = ["--release-zip", str(kit["zip"]), "--release", release or kit["anchor"], "--env", "dev", *args]
    rc = kit["deploy"].main(argv, client=client, runner=runner, downloader=downloader, tools=pins, work_root=work_root,
                            built_for=built_for or kit["commit"])
    return rc, runner, client


def test_plan_mode_validates_then_plans_each_bundle_in_deploy_order(kit, tools, tmp_path):
    rc, runner, client = deploy_run(kit, tools, "--stages", "evals,core,telemetry,admin", work_root=tmp_path)

    assert rc == 0
    console, *bundle_calls = runner.calls
    assert console["cmd"][:3] == ["terraform", console["cmd"][1], "console"] and f"-var=kit_commit={kit['commit']}" in console["cmd"]
    assert "DATABRICKS_TOKEN" not in console["env"]
    assert [(c["cwd"].name, c["cmd"][2]) for c in bundle_calls] == [
        (b, verb) for b in ("core", "admin", "telemetry", "evals") for verb in ("validate", "plan")]
    for call in bundle_calls:
        bundle = call["cwd"].name
        assert call["cmd"][-2:] == ["-t", "dev"]
        assert not any(t in " ".join(call["cmd"]) for t in client.minted)  # no credential in argv
        assert set(call["env"]) == BUNDLE_KEYS | {f"BUNDLE_VAR_{k}" for k in values(kit["commit"])["vars"][bundle]}
        assert call["env"]["DATABRICKS_AUTH_TYPE"] == "pat" and call["env"]["DATABRICKS_CONFIG_FILE"] == "/dev/null"
        assert call["env"]["DATABRICKS_CLI_DISABLE_TELEMETRY"] == "1" and call["env"]["CHECKPOINT_DISABLE"] == "1"
        assert str(Path(sys.executable).parent) in call["env"]["PATH"].split(":")  # the evals plan builds its wheel with python3
    assert len(client.minted) == len(bundle_calls)  # the credential is asked for a token before each command
    assert [c["env"]["DATABRICKS_TOKEN"] for c in bundle_calls] == client.minted
    assert not list(tmp_path.iterdir())  # the work folder is removed


def test_the_job_environment_never_reaches_a_command(kit, tools, tmp_path, monkeypatch):
    monkeypatch.setenv("BUNDLE_VAR_kit_commit", "")
    monkeypatch.setenv("DATABRICKS_CLIENT_ID", "someone-else")
    _, runner, _ = deploy_run(kit, tools, work_root=tmp_path)

    assert all("DATABRICKS_CLIENT_ID" not in c["env"] for c in runner.calls)
    evals_env = [c["env"] for c in runner.calls if c["cwd"].name == "evals"][0]
    assert evals_env["BUNDLE_VAR_kit_commit"] == kit["commit"]


def test_a_failed_command_stops_the_run_and_its_token_is_not_printed(kit, tools, tmp_path, capsys):
    runner = Runner(values(kit["commit"]), fail=("admin", "plan"))
    rc, runner, client = deploy_run(kit, tools, runner=runner, work_root=tmp_path)

    assert rc == 1
    assert [(c["cwd"].name, c["cmd"][2]) for c in runner.calls[1:]][-1] == ("admin", "plan")  # telemetry and evals never ran
    out = capsys.readouterr().out
    assert "something broke" in out and not any(t in out for t in client.minted)


def test_the_environments_kit_yaml_is_put_in_place(kit, tools, tmp_path):
    seen = {}

    class Reading(Runner):
        def __call__(self, cmd, env, cwd, stdin=""):
            if cmd[0] == "terraform":
                seen["kit.yaml"] = (Path(cwd) / "config/dev/kit.yaml").read_text()
            return super().__call__(cmd, env, cwd, stdin)

    own = tmp_path / "kit.yaml"
    own.write_text('catalog: "from-the-bootstrap"\n')
    (tmp_path / "w").mkdir()
    deploy_run(kit, tools, "--kit-yaml", str(own), runner=Reading(values(kit["commit"])), work_root=tmp_path / "w")

    assert seen["kit.yaml"] == 'catalog: "from-the-bootstrap"\n'


@pytest.mark.parametrize("case, message", [
    ("bootstrap mode", "only plan exists yet"),
    ("bad environment", "isn't an environment name"),
    ("unknown stage", "each must be one of"),
    ("wrong anchor", "isn't the release's published"),
    ("another release's wheel", "this cap-deploy wheel was built for"),
    ("not cap-ci", "runs as the environment's cap-ci"),
    ("another workspace", "this run's workspace is"),
    ("kit.yaml problems", "config/dev/kit.yaml: bundles/evals needs alert_email"),
    ("tool checksum", "doesn't match the pinned SHA-256"),
])
def test_plan_mode_refuses(kit, tools, tmp_path, case, message):
    pins, downloader = tools
    kwargs = {"work_root": tmp_path}
    args = []
    if case == "bootstrap mode":
        args = ["--mode", "bootstrap"]
    elif case == "bad environment":
        args = ["--env", "../prod"]
    elif case == "unknown stage":
        args = ["--stages", "core,terraform"]
    elif case == "wrong anchor":
        kwargs["release"] = "0" * 64
    elif case == "another release's wheel":
        kwargs["built_for"] = "f" * 40
    elif case == "not cap-ci":
        kwargs["client"] = Client(user="someone-else")
    elif case == "another workspace":
        kwargs["client"] = Client(host="https://other.cloud.databricks.com/")
    elif case == "kit.yaml problems":
        kwargs["runner"] = Runner(values(kit["commit"], problems=["bundles/evals needs alert_email: set bundles.evals.alert_email"]))
    elif case == "tool checksum":
        pins = {**pins, "terraform": {**pins["terraform"], "sha256": "0" * 64}}

    with pytest.raises(SystemExit, match=re.escape(message)):
        deploy_run(kit, (pins, downloader), *args, **kwargs)


def test_a_release_inside_a_checkout_is_refused(kit, tools, tmp_path):
    (tmp_path / ".git").mkdir()  # DABs would read this repository's commit for every bundle in the release
    (tmp_path / "inside").mkdir()

    with pytest.raises(SystemExit, match="has a .git"):
        deploy_run(kit, tools, work_root=tmp_path / "inside")


def test_a_release_with_another_verifier_is_refused(kit, tools, tmp_path):
    """The release's evals/harbor/build_wheel.py must be the copy this wheel checks with: one verifier for both."""
    def changed(tree):
        path = tree / "evals/harbor/build_wheel.py"
        path.write_text(path.read_text() + "# a different verifier\n")

    other = release_of(commit_of_this_tree(tmp_path / "repo", edit=changed), tmp_path)
    (tmp_path / "w").mkdir()
    pins, downloader = tools
    with pytest.raises(SystemExit, match="this wheel's verifier isn't the release's"):
        kit["deploy"].main(["--release-zip", str(other["zip"]), "--release", other["anchor"], "--env", "dev"], client=Client(),
                           runner=Runner(values(other["commit"])), downloader=downloader, tools=pins, work_root=tmp_path / "w",
                           built_for=other["commit"])


def test_a_copy_without_a_built_commit_is_refused(kit, tools, monkeypatch):
    monkeypatch.setattr(kit["deploy"], "package_commit", lambda: None)
    pins, downloader = tools

    with pytest.raises(SystemExit, match="has no COMMIT"):
        kit["deploy"].main(["--release-zip", str(kit["zip"]), "--release", kit["anchor"], "--env", "dev"], client=Client(),
                           runner=Runner({}), downloader=downloader, tools=pins)


def test_the_verifier_is_the_packages_own(kit):
    """Imported from the unpacked wheel, not from evals/harbor, and byte for byte the repository's build_wheel.py."""
    deploy = kit["deploy"]
    vendored = Path(deploy.build_wheel.__file__)
    assert vendored.parent == Path(deploy.__file__).parent == kit["site"] / "cap_kit_ops" and vendored.name == "build_wheel.py"
    assert vendored.read_bytes() == (REPO / "evals/harbor/build_wheel.py").read_bytes()


def test_a_plan_summary_names_deletes_and_recreates(kit):
    counts, destructive = kit["deploy"].plan_summary(
        "update jobs.a\ndelete dashboards.b\nrecreate experiments.c\nresize apps.d\n\nPlan: 0 to add, 1 to change, 1 to delete, 4 unchanged\n")

    assert counts == {"add": 0, "change": 1, "delete": 1} and destructive == ["delete dashboards.b", "recreate experiments.c"]


def test_the_pinned_tools_are_the_kits_versions(kit):
    pins = json.loads((REPO / "ops/cap_kit_ops/tools.json").read_text())
    client = json.loads((REPO / "config/dev/client.json").read_text())
    terraform = {line.split(":", 1)[1].strip() for wf in (REPO / ".github/workflows").glob("*.yml")
                 for line in wf.read_text().splitlines() if line.strip().startswith("terraform_version:")}

    assert pins["databricks"]["version"] == client["databricks_cli"]
    assert terraform == {pins["terraform"]["version"]}
    for name, pin in pins.items():
        assert pin["version"] in pin["url"] and pin["url"].endswith("_linux_amd64.zip") and re.fullmatch(r"[0-9a-f]{64}", pin["sha256"])


def real_terraform() -> bool:
    """A Terraform 1.17 that can run console, not a stand-in: the kit-admin task image has a stub that answers the version check
    like the real one."""
    if not shutil.which("terraform"):
        return False
    with tempfile.TemporaryDirectory() as empty:
        console = subprocess.run(["terraform", f"-chdir={empty}", "console"], input="1 + 1", capture_output=True, text=True)
    version = subprocess.run(["terraform", "version"], capture_output=True, text=True).stdout
    return console.returncode == 0 and console.stdout.strip() == "2" and version.startswith("Terraform v1.17.")


@pytest.mark.skipif(not real_terraform(), reason="needs Terraform 1.17 on PATH (ops-tests.yml installs the pinned one)")
def test_the_bundle_values_come_from_the_release(kit):
    """The real module, read with the real terraform console the way cap-deploy reads it, on the unpacked release."""
    env = {"PATH": f"{Path(shutil.which('terraform')).parent}:/usr/bin:/bin", "HOME": str(kit["release"].parent),
           "TF_IN_AUTOMATION": "1", "CHECKPOINT_DISABLE": "1"}
    got = kit["deploy"].module_values(kit["release"], "dev", kit["commit"], env, kit["deploy"].run)

    assert got["problems"] == [] and got["target"] == "dev" and got["host"] == HOST
    assert got["vars"]["evals"]["kit_commit"] == kit["commit"] and got["vars"]["core"]["ci_application_id"] == CI


def test_the_wheels_entry_point_fails_the_task_only_for_a_failed_run(kit, monkeypatch):
    """The wheel task's runner counts any SystemExit as a failure, 0 included: success returns."""
    import cap_kit_ops

    monkeypatch.setattr(kit["deploy"], "main", lambda: 0)
    assert cap_kit_ops.run() is None
    monkeypatch.setattr(kit["deploy"], "main", lambda: 1)
    with pytest.raises(SystemExit) as stop:
        cap_kit_ops.run()
    assert stop.value.code == 1
