"""cap-deploy in plan mode for the four bundles (M17 PR-2a-1). The Terraform stage (PR-2a-2) and bootstrap mode (PR-2a-3) come next.

A run, as cap-ci on serverless:
1. Unpack the release zip into a new folder with no .git at or above it (DABs looks for .git by walking up, so a release inside a
   checkout would take that checkout's commit and branch), and verify it against --release, the release's published MANIFEST
   SHA-256. The check is this package's own copy of build_wheel.py, never the one inside the release.
2. Refuse a release whose COMMIT isn't the one this wheel was built for, or whose evals/harbor/build_wheel.py isn't byte for byte
   the copy that just checked it: one verifier, shared by the release and this wheel.
3. Put the environment's kit.yaml in place if --kit-yaml names one (the bootstrap writes it for a new environment).
4. Download the pinned CLI and Terraform (tools.json), each checked against its SHA-256.
5. Read the bundle values with terraform console from infra/terraform/workspace/modules/bundle-vars, passing the release's commit as
   kit_commit, and refuse any problem it names.
6. Refuse unless the run's identity is the environment's cap-ci and its workspace is kit.yaml's workspace_host.
7. For core, admin, telemetry and evals, in that order: `bundle validate --strict`, then `bundle plan`. Each command runs in a clean
   environment, holding the host, the Job credential's current token, the CLI's telemetry switched off and that bundle's
   BUNDLE_VAR_* values and nothing inherited, with -t <target>. A plan builds the evals bundle's wheel from the release
   (bundles/evals' artifact runs python3, the verified build_wheel.py, which inherits the CLI's environment), so the Job's own Python
   is on PATH. Proxy variables aren't passed (serverless needs none; spike S-A).

Nothing it prints holds a token. The exit code is 0 when every stage validated and planned, otherwise 1.
"""

import argparse
import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path

from . import build_wheel  # this package's own copy of evals/harbor/build_wheel.py (ops/build_ops_wheel.py puts it here)

HERE = Path(__file__).resolve().parent
BUNDLES = ["core", "admin", "telemetry", "evals"]
MODULE = "infra/terraform/workspace/modules/bundle-vars"
ENVIRONMENT = re.compile(r"[a-z0-9][a-z0-9_-]{0,39}")
PLAN = re.compile(r"^Plan: (\d+) to add, (\d+) to change, (\d+) to delete", re.MULTILINE)
# `bundle plan` prints "<action> <key>" per resource, the action's short name (cli cmd/bundle/plan.go:98, bundle/deployplan/action.go
# @v1.26.0: create, update, resize, recreate, delete).
ACTION = re.compile(r"^(create|update|resize|recreate|delete) (\S+)$", re.MULTILINE)
T0 = time.monotonic()


def say(step: str, **fields) -> None:
    print(json.dumps({"step": step, "t": round(time.monotonic() - T0, 1), **fields}), flush=True)


def refuse(message: str):
    say("refused", reason=message)
    sys.exit(f"cap-deploy: {message}")


def run(cmd: list[str], env: dict[str, str], cwd: Path, stdin: str = "") -> tuple[int, str, str]:
    p = subprocess.run(cmd, env=env, cwd=cwd, input=stdin, capture_output=True, text=True, timeout=1800)
    return p.returncode, p.stdout, p.stderr


def download(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=300) as r:
        return r.read()


def scrub(text: str, secrets: list[str]) -> list[str]:
    """Output lines safe to print: a line holding a secret is dropped, not shown."""
    return [line if not any(s and s in line for s in secrets) else "<a line holding a secret, dropped>" for line in text.splitlines()]


def package_commit() -> str | None:
    """The release commit this wheel was built for (ops/build_ops_wheel.py writes it); none in a source checkout."""
    path = HERE / "COMMIT"
    return path.read_text().strip() if path.is_file() else None


def no_git_above(path: Path) -> None:
    for folder in [path, *path.parents]:
        if (folder / ".git").exists():
            refuse(f"{folder} has a .git: DABs would read that repository's commit and branch, so a release unpacks only where no folder "
                   "at or above it is a checkout")


def fetch_tools(bindir: Path, tools: dict, downloader) -> dict[str, str]:
    """Each pinned tool's binary into bindir, from its official zip, checked against its SHA-256 first."""
    for name, pin in tools.items():
        data = downloader(pin["url"])
        if hashlib.sha256(data).hexdigest() != pin["sha256"]:
            refuse(f"{name} {pin['version']}: the download from {pin['url']} doesn't match the pinned SHA-256")
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            (bindir / name).write_bytes(z.read(name))
        (bindir / name).chmod(0o700)
    return {name: pin["version"] for name, pin in tools.items()}


def host_of(url: str) -> str:
    url = url.strip().rstrip("/").lower()
    return url if url.startswith("https://") else f"https://{url}"


def clean_env(bindir: Path, home: Path, host: str, token: str | None = None, values: dict[str, str] | None = None) -> dict[str, str]:
    """A subprocess's whole environment. Nothing is inherited: a stray DATABRICKS_* or BUNDLE_VAR_* in the Job's own environment
    could point a command elsewhere or replace a value the bundle-vars module checked."""
    env = {"PATH": f"{bindir}:{Path(sys.executable).parent}:/usr/bin:/bin", "HOME": str(home), "DATABRICKS_HOST": host,
           "DATABRICKS_CONFIG_FILE": "/dev/null", "TF_IN_AUTOMATION": "1",
           # Vendor telemetry off (AGENTS.md): the CLI's upload to the workspace (libs/telemetry @v1.26.0) and Terraform's checkpoint.
           "DATABRICKS_CLI_DISABLE_TELEMETRY": "1", "CHECKPOINT_DISABLE": "1"}
    if token:
        # One credential, named: with more than one auth attribute present the SDK would pick by DATABRICKS_AUTH_TYPE.
        env.update(DATABRICKS_TOKEN=token, DATABRICKS_AUTH_TYPE="pat")
    env.update({f"BUNDLE_VAR_{k}": v for k, v in (values or {}).items()})
    return env


def mint(client) -> str:
    """The Job credential's current token, asked for again before each command (the SDK returns its cached token and refreshes it near
    expiry; spike S-A saw one token last a 65-minute run). It goes into that command's environment only, never argv."""
    return client.config.authenticate()["Authorization"].split(" ", 1)[1]


def module_values(kit: Path, environment: str, commit: str, env: dict[str, str], runner) -> dict:
    expression = "jsonencode({problems = local.problems, vars = local.vars, target = local.target, host = local.workspace_host})"
    rc, out, err = runner(["terraform", f"-chdir={kit / MODULE}", "console", "-no-color", f"-var=environment={environment}",
                           f"-var=repo={kit}", f"-var=kit_commit={commit}"], env, kit, expression)
    if rc:
        refuse(f"terraform console on {MODULE} failed: {' '.join(scrub(err, [])[-5:])}")
    return json.loads(json.loads(out))


def plan_summary(text: str) -> tuple[dict | None, list[str]]:
    """A bundle plan's counts, and the deletes and recreates it lists (the bootstrap refuses those; plan mode reports them)."""
    found = PLAN.search(text)
    counts = {"add": int(found[1]), "change": int(found[2]), "delete": int(found[3])} if found else None
    return counts, [f"{verb} {key}" for verb, key in ACTION.findall(text) if verb in ("delete", "recreate")]


def parse(argv: list[str] | None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="cap-deploy", description=__doc__.split("\n\n")[0])
    p.add_argument("--release-zip", required=True, help="The release zip (cap_ops.releases), written by build_wheel.py --write-release")
    p.add_argument("--release", required=True, help="Its published MANIFEST SHA-256, the release's anchor")
    p.add_argument("--env", required=True, help="The environment: config/<env>/kit.yaml")
    p.add_argument("--mode", default="plan", help="plan (bootstrap arrives with PR-2a-3)")
    p.add_argument("--stages", default=",".join(BUNDLES), help="Bundles to run, comma-separated; they always run in deploy order")
    p.add_argument("--kit-yaml", help="The environment's kit.yaml, put at config/<env>/kit.yaml (a new environment's, from the bootstrap)")
    return p.parse_args(argv)


def main(argv: list[str] | None = None, *, client=None, runner=run, downloader=download, tools: dict | None = None,
         work_root: Path | None = None, built_for: str | None = None) -> int:
    a = parse(argv)
    if a.mode != "plan":
        refuse(f"--mode {a.mode}: only plan exists yet; bootstrap mode arrives with PR-2a-3, and apply with PR-2b's approvals")
    if not ENVIRONMENT.fullmatch(a.env):
        refuse(f"--env {a.env!r} isn't an environment name (lowercase letters, digits, - and _)")
    stages = a.stages.split(",")
    if not stages or any(s not in BUNDLES for s in stages):
        refuse(f"--stages {a.stages!r}: each must be one of {', '.join(BUNDLES)}")
    built_for = built_for or package_commit()
    if not built_for:
        refuse("this copy of cap-deploy has no COMMIT: run the wheel ops/build_ops_wheel.py built for the release")
    if client is None:
        from databricks.sdk import WorkspaceClient

        client = WorkspaceClient()
    identity = client.current_user.me().user_name
    host = client.config.host
    say("start", release=a.release, env=a.env, mode=a.mode, stages=[b for b in BUNDLES if b in stages], identity=identity)

    work = Path(tempfile.mkdtemp(prefix="cap-deploy-", dir=work_root)).resolve()
    try:
        no_git_above(work)
        kit = work / "kit"
        build_wheel.unpack_release(Path(a.release_zip), kit)
        commit, count = build_wheel.verify_release(kit, a.release)
        say("release", commit=commit, files=count)
        if commit != built_for:
            refuse(f"the release is commit {commit}, and this cap-deploy wheel was built for {built_for}: use the wheel from the same release")
        ours = hashlib.sha256(Path(build_wheel.__file__).read_bytes()).hexdigest()
        if ours != hashlib.sha256((kit / "evals/harbor/build_wheel.py").read_bytes()).hexdigest():
            refuse("this wheel's verifier isn't the release's evals/harbor/build_wheel.py: use the wheel from the same release")
        if a.kit_yaml:
            target_file = kit / "config" / a.env / "kit.yaml"
            target_file.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(a.kit_yaml, target_file)
            say("kit_yaml", source=a.kit_yaml)
        bindir, home = work / "bin", work / "home"
        bindir.mkdir()
        home.mkdir()
        say("tools", **fetch_tools(bindir, tools or json.loads((HERE / "tools.json").read_text()), downloader))

        values = module_values(kit, a.env, commit, clean_env(bindir, home, host), runner)
        if values["problems"]:
            refuse(f"config/{a.env}/kit.yaml: " + "; ".join(values["problems"]))
        ci = values["vars"].get("core", {}).get("ci_application_id")
        if identity != ci:
            refuse(f"cap-deploy runs as the environment's cap-ci ({ci}, kit.yaml ci_client_id); this run's identity is {identity}")
        if host_of(host) != host_of(values["host"]):
            refuse(f"this run's workspace is {host}, and config/{a.env}/kit.yaml's workspace_host is {values['host']}")
        target = values["target"]
        say("values", target=target, bundles={b: sorted(v) for b, v in values["vars"].items()})

        for bundle in [b for b in BUNDLES if b in stages]:
            for verb in (["validate", "--strict"], ["plan"]):
                token = mint(client)
                rc, out, err = runner(["databricks", "bundle", *verb, "-t", target],
                                      clean_env(bindir, home, host, token, values["vars"].get(bundle, {})), kit / "bundles" / bundle)
                step = f"{bundle}_{verb[0]}"
                if rc:
                    say(step, ok=False, rc=rc, tail=scrub(out + err, [token])[-30:])
                    say("done", ok=False, failed=step)
                    return 1
                if verb[0] == "plan":
                    counts, destructive = plan_summary(out)
                    say(step, ok=True, plan=counts, destructive=destructive, tail=scrub(out, [token])[-15:])
                else:
                    say(step, ok=True)
        say("done", ok=True, commit=commit, target=target)
        return 0
    finally:
        shutil.rmtree(work, ignore_errors=True)
