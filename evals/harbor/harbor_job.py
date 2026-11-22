"""Run a Harbor job from a Databricks Job: the orchestrator runs here, each trial in its own Databricks Sandbox."""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from databricks.sdk import WorkspaceClient
from databricks.sdk.core import Config

HARBOR = [sys.executable, "-c", "from harbor.cli.main import app; app()"]


# "" is the setup as shipped. The gate's slot includes the variant, so a control run never becomes a product run's baseline.
# no-policy-tier is the control without the kit's tier; other labels name a candidate component, e.g. skill:release-notes@v2.
VARIANT = re.compile(r"[a-z0-9][a-z0-9._:@/+-]{0,79}")


def commit_sha(value: str) -> str:
    """--kit-commit: the full SHA the deploy names (bundles/evals' kit_commit). harbor_trials is append-only, so a "" (a release with no
    commit passed) or a label would stay there for good; without a commit, leave the flag out and the column is null."""
    if not re.fullmatch(r"[0-9a-f]{40}", value):
        raise argparse.ArgumentTypeError(f"{value!r} isn't a full 40-character commit SHA")
    return value


AGENT_IDS = {"claude-code": "CODING_AGENT_CLAUDE_CODE", "codex": "CODING_AGENT_CODEX"}
# A skill version in Unity Catalog is <catalog>.<schema>.<name>-v<N>, and its folder in the repository skills/<name>/v<N> (skills/README.md).
SKILL_VERSION = re.compile(r"(.+)-v([0-9]+)")


def listed(w: WorkspaceClient, path: str, schema: str, key: str) -> list[str]:
    """Full names of the UC objects in a schema from a paginated list API (MCP services or skills)."""
    names, token = [], None
    while True:
        page = w.api_client.do("GET", path, query={"parent": f"schemas/{schema}", **({"page_token": token} if token else {})})
        if key not in page and set(page) - {"next_page_token"}:
            raise RuntimeError(f"{path} returned {sorted(page)}, not {key}")
        # Items are named <kind>/<full name>, e.g. mcp-services/system.ai.dbsql.
        names += [item["name"].split("/", 1)[-1] for item in page.get(key) or []]
        if not (token := page.get("next_page_token")):
            return names


def selected(w: WorkspaceClient, selector: dict | None, path: str, key: str) -> list[str]:
    """A config selector's full names: its names list, or everything in its unity_catalog_location schema."""
    selector = selector or {}
    if selector.get("names"):
        return list(selector["names"])
    if selector.get("unity_catalog_location"):
        return listed(w, path, selector["unity_catalog_location"], key)
    return []


def published_components(w: WorkspaceClient, agent: str) -> tuple[list[str], list[str]]:
    """The MCP servers and skills of the workspace's published coding-agent config, which `ug configure` installs on developers' machines."""
    configs = w.api_client.do("GET", "/api/ai-gateway/v2/coding-agent-configs").get("coding_agent_configs") or []
    if not configs:
        print("no published coding-agent config: no shipped MCP servers or skills")
        return [], []
    config = configs[0]
    if AGENT_IDS.get(agent) not in {e.get("agent") for e in config.get("enabled_agents") or []}:
        print(f"warning: the published config doesn't enable {agent}; testing it with the config's MCP servers and skills anyway")
    mcp = selected(w, config.get("mcp_servers"), "/api/2.1/unity-catalog/mcp-services", "mcp_services")
    skills = selected(w, config.get("skills"), "/api/2.1/unity-catalog/skills", "skills")
    return mcp, skills


def skill_folder(fqn: str) -> str:
    """The repository folder of a published skill version: <catalog>.<schema>.<name>-v<N> is skills/<name>/v<N>."""
    if not (m := SKILL_VERSION.fullmatch(fqn.rsplit(".", 1)[-1])):
        raise ValueError(f"published skill {fqn} isn't named <name>-v<N> (skills/README.md)")
    return f"skills/{m[1]}/v{m[2]}"


def skill_names(root: Path) -> tuple[str, ...]:
    """The skills a skill root installs: the folders under it that hold a SKILL.md (skills/release-notes/v2 holds release-notes)."""
    return tuple(sorted(p.parent.name for p in root.glob("*/SKILL.md")))


def with_candidates(shipped: list[str], candidates: list[str], key) -> list[str]:
    """The shipped components plus the candidates, a candidate replacing the shipped one with the same key (another version of a skill)."""
    replaced = {key(c) for c in candidates}
    return [s for s in shipped if key(s) not in replaced] + list(dict.fromkeys(candidates))


def mcp_name(fqn: str) -> str:
    """ug's name for a gateway MCP service, so Claude Code trials and developers' machines call it the same (system.ai.dbsql:
    system-ai-dbsql)."""
    return fqn.replace(".", "-")


def trial_mcp(host: str, fqns: list[str]) -> list[dict]:
    """The gateway MCP services as the provider installs them (Claude Code's managed MCP config, with the Sandbox's own token).

    Not Harbor's --mcp-config: Harbor resolves header values here and passes them into the Sandbox's env, which put cap-eval's token
    into every trial with MCP servers, and a token minted for the run would expire after an hour."""
    return [{"name": mcp_name(f), "url": f"{host}/ai-gateway/mcp-services/{f}"} for f in fqns]


# Settings of the developer drop-ins that trials can't use. apiKeyHelper runs `ug auth-token`, and trials have no ug (custom images) and
# no developer sign-in. model is the developers' default, and each run chooses its own (write_trial_settings' 58-trial-model.json). A
# managed model doesn't outrank ANTHROPIC_MODEL (tested 2026-11-20); the platform's managed env ANTHROPIC_MODEL did (below).
# Everything else passes through, so a new developer setting reaches trials without a change here.
DEVELOPER_ONLY = ("apiKeyHelper", "model")


def trial_settings(developer: dict, token_command: str) -> dict:
    """A developer drop-in as trials get it (Austin, 2026-11-19, "Kit eval drop-in"): the same settings, the model allowlist
    included, but the key comes from the Sandbox's own token, and Claude Code's nonessential traffic is off even without the
    policy tier (the no-policy-tier control)."""
    settings = {k: v for k, v in developer.items() if k not in DEVELOPER_ONLY}
    if "apiKeyHelper" in developer:
        settings["apiKeyHelper"] = token_command
    settings["env"] = {**developer.get("env", {}), "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}
    return settings


def write_trial_settings(developer_dir: Path, out: Path, token_command: str, mcp_servers: tuple[str, ...] = (),
                         model: str | None = None) -> Path:
    """Every drop-in in developer_dir, transformed by trial_settings, into out (kept with the run's files, so its digest and content are
    on record), plus:
    - 57-trial-mcp.json, an MCP allowlist entry for each of the trial's servers: the developer allowlist names the published servers only,
      and a candidate (a component suite's server) must not be filtered out. Allowlists concatenate across drop-ins.
    - 58-trial-model.json, env ANTHROPIC_MODEL = the run's model. On default-image Sandboxes the platform's own
      /etc/claude-code/managed-settings.json sets env ANTHROPIC_MODEL to the published config's default, and managed env outranks the
      process env Harbor sets, so every trial there ran the default (2026-11-20). Drop-ins load after that file and merge env per key,
      so this one wins without touching the other env keys. Subagents keep Harbor's own CLAUDE_CODE_SUBAGENT_MODEL (process env).
    """
    out.mkdir(parents=True, exist_ok=True)
    files = sorted(developer_dir.glob("*.json"))
    if not any("apiKeyHelper" in json.loads(f.read_text()) for f in files):
        raise ValueError(f"{developer_dir} has no drop-in with an apiKeyHelper: not the environment's developer drop-ins")
    for f in files:
        (out / f.name).write_text(json.dumps(trial_settings(json.loads(f.read_text()), token_command), indent=2) + "\n")
    if mcp_servers:
        allowed = {"allowedMcpServers": [{"serverName": name} for name in mcp_servers]}
        (out / "57-trial-mcp.json").write_text(json.dumps(allowed, indent=2) + "\n")
    if model:
        (out / "58-trial-model.json").write_text(json.dumps({"env": {"ANTHROPIC_MODEL": model}}, indent=2) + "\n")
    return out


def copy_settings(src: Path, out: Path) -> Path:
    """The drop-ins in src copied into out, read once: the provider reads its settings folders again for every trial, and src (the clients
    volume) can change during a run (a Terraform apply), so every trial, the policy digest and a resume get the copy. An empty or missing
    src fails, so a run never goes ahead without its policy tier."""
    files = sorted(src.glob("*.json"))
    if not files:
        raise ValueError(f"{src} has no drop-ins (*.json): has Terraform published them to the clients volume?")
    out.mkdir(parents=True, exist_ok=True)
    for f in files:
        (out / f.name).write_bytes(f.read_bytes())
    return out


def to_rerun(job_dir: Path) -> list[tuple[Path, str]]:
    """Trials whose failure Harbor would retry and whose reward it treats as invalid (sandbox and transient provider errors), read with
    Harbor's own model, so the policy is the one it applied (a suite's override_error_policy included)."""
    from harbor.models.trial.result import TrialResult

    found = []
    for result in sorted(job_dir.glob("*/result.json")):
        r = TrialResult.model_validate_json(result.read_text())
        if (exc := r.exception_info) and exc.policy.should_retry and not r.reward_valid:
            found.append((result.parent, exc.exception_type))
    return found


def copy_out(src: Path, dest: Path, workers: int = 32) -> int:
    """Copy a run directory to the volume in parallel, directories level by level and then the files; dest must not exist yet.

    Each write to a volume is a round trip to cloud storage. One at a time (shutil.copytree, 3.5 files a second), a customer-suite
    run of 63 trials (126 files and 88 directories each, mostly the /app copy a separate verifier gets) took most of the 49 minutes
    between Harbor's exit and the end of the task on 2026-11-04, and two runs hit the task timeout during it. With 32 workers the
    same tree took 823 s (10 files a second; the volume served about 16 operations a second).
    """
    paths = sorted(src.rglob("*"))
    dirs = [path for path in paths if path.is_dir()]
    files = [path for path in paths if path.is_file()]
    dest.mkdir(parents=True)
    with ThreadPoolExecutor(workers) as pool:
        for depth in sorted({len(d.parts) for d in dirs}):
            list(pool.map(lambda d: (dest / d.relative_to(src)).mkdir(), [d for d in dirs if len(d.parts) == depth]))
        list(pool.map(lambda path: shutil.copyfile(path, dest / path.relative_to(src)), files))
    return len(files)


def scrub(root: Path, *secrets: str) -> int:
    needles = [s.encode() for s in secrets if s]
    changed = 0
    for path in root.rglob("*"):
        if path.is_file() and not path.is_symlink() and any(n in (data := path.read_bytes()) for n in needles):
            for n in needles:
                data = data.replace(n, b"<redacted>")
            path.write_bytes(data)
            changed += 1
    return changed


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--suite", help="Harbor job config with datasets and tasks, relative to --code-dir (evals/harbor/suites)")
    p.add_argument("--task", default="hello-world/hello-world")
    p.add_argument("--dataset", help="Harbor dataset name@version, used with --include instead of --task")
    p.add_argument("--include", action="append", default=[], help="Task name from --dataset (repeatable)")
    p.add_argument("--image-schema", help="UC schema with sandbox-ready task images (see evals/harbor/sandbox-image)")
    p.add_argument("--claude-settings", action="append", default=[], help="Directory of Claude Code managed-settings drop-ins to install in each sandbox (repeatable)")
    p.add_argument("--developer-settings", help="The environment's developer drop-ins as published to the clients volume (policies/claude/<env>/"
                                                "managed-settings.d there); Claude Code trials get them as trial_settings makes them, in place of "
                                                "the developer sign-in")
    p.add_argument("--trial-secret", required=True, help="Full name of the UC secret with cap-trial's OAuth secret: trials' Sandboxes are created as cap-trial")
    p.add_argument("--trial-client-id", required=True, help="cap-trial's application ID")
    p.add_argument("--policy-tier", help="Directory of the kit policy tier's Claude Code drop-ins, installed like --claude-settings unless the variant drops it")
    p.add_argument("--policy-tier-kwarg", action="append", default=[], help="Agent kwarg key=value that the policy tier needs (repeatable; dropped with it)")
    p.add_argument("--skills", default="", help="Comma-separated skill roots relative to --skills-root (a version folder, skills/<name>/v<N>); empty: none")
    p.add_argument("--skills-root", help="Directory the --skills paths are relative to (the repository root in the bundle)")
    p.add_argument("--mcp-servers", default="", help="Comma-separated Unity Catalog names of gateway MCP services for the agent; empty: none")
    p.add_argument("--shipped-components", choices=["config", "none"], default="none",
                   help="config: give the agent the MCP servers and skills of the published coding-agent config, as developers get them "
                        "(--skills and --mcp-servers add candidates on top, a candidate skill replacing the shipped version); none: only those flags")
    p.add_argument("--variant", default="",
                   help="Deliberate variant of the as-shipped setup, recorded with each trial; no-policy-tier is the control row without --policy-tier")
    p.add_argument("--agent", default="claude-code")
    # Sandboxes enforce the kit config's availableModels, so this must be an org model service.
    p.add_argument("--model", required=True, help="provider/<catalog>.<schema>.<model service>")
    p.add_argument("--agent-version", default="2.1.312")
    p.add_argument("--agent-kwarg", action="append", default=[], help="Extra Harbor agent kwarg key=value (repeatable)")
    p.add_argument("--attempts", type=int, default=3)
    p.add_argument("--n-concurrent", type=int, default=3)
    p.add_argument("--code-dir", required=True, help="Workspace directory holding the cap_harbor package")
    p.add_argument("--volume", required=True, help="Volume path that gets each run directory (cap_evals/harbor_runs)")
    p.add_argument("--run-id", default=f"job-{int(time.time())}", help="Output directory name in --volume")
    p.add_argument("--results-table", help="UC table that gets one row per trial (cap_evals.harbor_trials)")
    p.add_argument("--kit-commit", type=commit_sha, help="Git commit of the deployed bundle (a full SHA), recorded with each trial")
    p.add_argument("--rerun-excluded", action=argparse.BooleanOptionalAction, default=True,
                   help="Re-run excluded trials once with `harbor job resume`, keeping the excluded attempts under <run>/excluded/")
    a = p.parse_args()
    if a.agent == "codex":
        # Its route put cap-eval's token into the Sandbox (OPENAI_API_KEY, the platform provider's DATABRICKS_BEARER, MCP headers), and on
        # default-image Sandboxes the platform's Codex config outranks the kit's (gap 64): paused until both are solved (M16 Phase 6; the
        # Codex route from before M16 PR-G2b is in git history).
        p.error("Codex trials are paused: they would carry cap-eval's credential into the Sandbox and measure the platform's Codex config")
    if a.agent == "claude-code" and not a.developer_settings:
        p.error("--developer-settings is required for claude-code: trials get the developer drop-ins (and their model allowlist)")
    if a.variant and not VARIANT.fullmatch(a.variant):
        p.error("--variant takes lowercase letters, digits and ._:@/+- (at most 80 characters)")
    skills = [s.strip() for s in a.skills.split(",") if s.strip()]
    mcp = [s.strip() for s in a.mcp_servers.split(",") if s.strip()]
    if (skills or mcp) and not a.variant:
        p.error("--skills and --mcp-servers need a --variant that names the candidate, or its runs would join the as-shipped gate slot")
    if a.suite and (profile := Path(a.code_dir) / Path(a.suite).with_suffix(".profile.yaml")).is_file():
        # The gate reads the suite's profile after the run; check it now, before any trial costs anything.
        sys.path.insert(0, a.code_dir)
        from gate import load_profile
        try:
            load_profile(profile)
        except ValueError as e:
            p.error(f"the suite's profile: {e}")
        print(f"profile {profile.name}: checked")

    sys.path.insert(0, a.code_dir)
    from cap_harbor.databricks_sandbox import SANDBOX_TOKEN_COMMAND
    from cap_harbor.results import model_mismatches

    w = WorkspaceClient()
    if a.shipped_components == "config" and a.agent not in AGENT_IDS:
        # Harbor refuses MCP servers and skills for an agent without the capability (oracle, nop; trial.py _validate_agent_capabilities).
        print(f"{a.agent} gets no shipped components: only harnesses developers run do")
    elif a.shipped_components == "config":
        # A change to the published components isn't a variant: like a policy change, the gate judges it against the slot's earlier runs.
        shipped_mcp, shipped_skills = published_components(w, a.agent)
        try:
            shipped_skills = [skill_folder(s) for s in shipped_skills]
        except ValueError as e:
            p.error(str(e))
        print(f"published config: MCP servers {shipped_mcp or 'none'}, skills {shipped_skills or 'none'}")
        mcp = with_candidates(shipped_mcp, mcp, key=lambda f: f)
        # A skill root holds <name>/SKILL.md, and <name> is what the agent sees, so a candidate replaces the shipped skill of that name.
        skills = with_candidates(shipped_skills, skills, key=lambda s: skill_names(Path(a.skills_root or "") / s) or s)
    skill_dirs = [Path(a.skills_root or "") / s for s in skills]
    if missing := [str(d) for d in skill_dirs if not a.skills_root or not d.is_dir()]:
        p.error(f"--skills: no such folder under --skills-root: {', '.join(missing)}")
    with_tier = a.policy_tier is not None and a.variant != "no-policy-tier"
    settings_dirs = [*a.claude_settings]
    agent_kwargs = [*a.agent_kwarg, *(a.policy_tier_kwarg if with_tier else [])]

    host = w.config.host.rstrip("/")
    token = w.config.authenticate()["Authorization"].split(" ", 1)[1]
    # Sandboxes are created as cap-trial (gap 76). Its secret stays in this process and Harbor's env; check it before any trial runs.
    trial_secret = w.secrets_uc.get_secret(a.trial_secret, include_value=True).effective_value
    if not trial_secret:
        raise RuntimeError(f"{a.trial_secret} returned no value: cap-eval needs READ_SECRET on it")
    trial = WorkspaceClient(config=Config(host=host, client_id=a.trial_client_id, client_secret=trial_secret, auth_type="oauth-m2m"))
    if (me := trial.current_user.me().user_name) != a.trial_client_id:
        raise RuntimeError(f"the trial secret signs in as {me}, not {a.trial_client_id}")
    print(f"trials' Sandboxes are created as {me}")
    run_id = a.run_id
    local_out = Path("/tmp/harbor-jobs") / run_id
    if with_tier:
        settings_dirs.append(str(copy_settings(Path(a.policy_tier), local_out / "policy-tier")))
    if a.agent == "claude-code":
        settings_out = write_trial_settings(Path(a.developer_settings), local_out / "trial-settings", SANDBOX_TOKEN_COMMAND,
                                            tuple(mcp_name(f) for f in mcp), model=a.model.split("/", 1)[-1])
        settings_dirs.insert(0, str(settings_out))
    component_args = [arg for d in skill_dirs for arg in ("--skill", str(d))]
    if mcp and a.agent != "claude-code":
        p.error(f"MCP servers go to Claude Code trials only (the provider installs them as its managed MCP config), not {a.agent}")
    if mcp:
        component_args += ["--ek", f"mcp_servers={json.dumps(trial_mcp(host, mcp))}"]
        # The standard tier's dontAsk mode runs only the tools it lists; trial-settings/57-trial-mcp.json allows the servers themselves.
        extra = ",".join(f"mcp__{mcp_name(f)}" for f in mcp)
        agent_kwargs = [f"{kv},{extra}" if kv.startswith("allowed_tools=") else kv for kv in agent_kwargs]
    # Trials export no live traces (M16): an agent under test could read or forge them, and every signal the kit uses comes from
    # Harbor's saved trajectory (integrity, quality, results) and the gateway's own usage and trace tables.
    if a.suite:
        source = ["-c", a.suite]
    elif a.dataset:
        source = ["-d", a.dataset, *[arg for name in a.include for arg in ("-i", name)]]
    else:
        source = ["-t", a.task]
    cmd = [
        *HARBOR, "run", "-y", *source, "-a", a.agent, "-m", a.model,
        # terminus-2 installs nothing in the sandbox and refuses a version kwarg.
        *([] if a.agent == "terminus-2" else ["--ak", f"version={a.agent_version}"]),
        *[arg for kv in agent_kwargs for arg in ("--ak", kv)],
        "-k", str(a.attempts), "-n", str(a.n_concurrent),
        "-e", "cap_harbor.databricks_sandbox:DatabricksSandboxEnvironment", "-o", str(local_out),
        *component_args,
    ]
    if a.image_schema:
        cmd += ["--ek", f"image_schema={a.image_schema}"]
    if settings_dirs:
        cmd += ["--ek", f"claude_settings_dirs={':'.join(settings_dirs)}"]
    if a.agent == "terminus-2":
        # terminus-2 calls models from this process through litellm (Harbor's only general client for it), on the gateway's
        # OpenAI-compatible route, which serves every model service the same way. Harbor resolves both from its own environment.
        gateway = {"OPENAI_BASE_URL": f"{host}/ai-gateway/mlflow/v1", "OPENAI_API_KEY": token}
    else:
        # No key: the trial drop-in's apiKeyHelper reads the Sandbox's own token, and with none here Harbor passes none in.
        gateway = {"ANTHROPIC_BASE_URL": f"{host}/ai-gateway/anthropic"}
    env = {
        **os.environ,
        # The provider creates the Sandboxes as cap-trial (cap_harbor/databricks_sandbox.py, trial_client). Not --ek: Harbor saves
        # environment kwargs in its run files. Nothing in the subprocess gets cap-eval's token, except terminus-2's model calls, which run
        # in this process, not in a Sandbox.
        "DATABRICKS_HOST": host,
        "CAP_TRIAL_CLIENT_ID": a.trial_client_id,
        "CAP_TRIAL_CLIENT_SECRET": trial_secret,
        # Harbor sends job events, model names included, to PostHog unless this is off; log_run.py records the run in MLflow instead.
        "HARBOR_TELEMETRY": "0",
        # Harbor loads litellm in every run (to parse provider/model names), and litellm then downloads its model map from its GitHub
        # main branch. Use the map in the pinned release instead.
        "LITELLM_LOCAL_MODEL_COST_MAP": "True",
        **gateway,
        "PYTHONPATH": os.pathsep.join([a.code_dir, os.environ.get("PYTHONPATH", "")]),
    }
    started = time.time()
    # Suite task paths are relative to the code directory.
    proc = subprocess.run(cmd, env=env, cwd=a.code_dir)
    print(f"harbor exit {proc.returncode} after {time.time() - started:.0f}s")
    resumed = 0
    job_dir = next((d for d in sorted(local_out.glob("*")) if (d / "config.json").exists()), None)
    if a.rerun_excluded and job_dir and (rerun := to_rerun(job_dir)):
        # Resume deletes the trial directories it re-runs (like --max-retries), so keep the excluded attempts: results.py records them
        # too, and the infrastructure-error rate stays measurable. Resume also needs config.json as written, so the scrub comes after it.
        for trial_dir, _ in rerun:
            shutil.copytree(trial_dir, local_out / "excluded" / trial_dir.name)
        types = sorted({t for _, t in rerun})
        print(f"re-running {len(rerun)} excluded trials ({', '.join(types)})")
        resumed = subprocess.run([*HARBOR, "job", "resume", "-p", str(job_dir), *[arg for t in types for arg in ("-f", t)]],
                                 env=env, cwd=a.code_dir).returncode
        print(f"harbor resume exit {resumed}")
    # Harbor redacts env by name only; a credential can still land in output files (a kwarg, an agent's own logs).
    print(f"removed the run's credentials from {scrub(local_out, token, trial_secret)} output files")

    dest = Path(a.volume) / run_id
    copy_started = time.time()
    print(f"copied {copy_out(local_out, dest)} files to the volume in {time.time() - copy_started:.0f}s")
    for result in sorted(dest.glob("*/result.json")):
        summary = json.loads(result.read_text())
        print("result", result.relative_to(dest), json.dumps(summary.get("stats", summary), default=str)[:1500])
    print("outputs", dest, "run", run_id)
    # The model Claude Code ran must be the one each row records (a managed setting once replaced it silently, DEVELOPER_ONLY): fail the
    # task before the results write, so nothing mislabeled reaches the append-only table. The files stay in the volume.
    if wrong := model_mismatches(local_out):
        raise RuntimeError(f"{len(wrong)} trials ran another model than the one asked for; not recording the run: {wrong[:5]}")

    if a.results_table:
        # The Harbor subprocess gets the code directory through PYTHONPATH; this process needs it for cap_harbor too.
        sys.path.insert(0, a.code_dir)
        from cap_harbor.results import append, digest, trial_rows
        from pyspark.sql import SparkSession

        policy = [Path(d) for d in settings_dirs]
        rows = trial_rows(dest, run_id, a.suite or a.dataset or a.task, a.kit_commit, digest(policy), variant=a.variant or None)
        # fresh: this run's first write, so any row already there for it came from somewhere else (a trial with table access).
        recorded = append(SparkSession.builder.getOrCreate(), a.results_table, rows, fresh=True)
        print(f"recorded {recorded} of {len(rows)} trials in {a.results_table}")
    return proc.returncode or resumed


if __name__ == "__main__":
    # Databricks Python tasks treat any SystemExit, even 0, as a failure (and then retry), so only raise on error.
    if main() != 0:
        raise RuntimeError("Harbor job failed; see the run output above")
