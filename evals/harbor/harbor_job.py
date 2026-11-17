"""Run a Harbor job from a Databricks Job: the orchestrator runs here, each trial in its own Databricks Sandbox."""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import tomllib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from databricks.sdk import WorkspaceClient
from harbor.models.trial.error_policy import policy_for

HARBOR = [sys.executable, "-c", "from harbor.cli.main import app; app()"]


# "" is the setup as shipped. The gate's slot includes the variant, so a control run never becomes a product run's baseline.
# no-policy-tier is the control without the kit's tier; other labels name a candidate component, e.g. skill:release-notes@v2.
VARIANT = re.compile(r"[a-z0-9][a-z0-9._:@/+-]{0,79}")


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
    system-ai-dbsql). Codex trials prefix it with cap- (below)."""
    return fqn.replace(".", "-")


def mcp_setup(host: str, fqns: list[str], work: Path) -> tuple[Path, Path]:
    """Harbor MCP config for the gateway's MCP services, and a Claude Code drop-in that allows them under the standard tier.

    The token is a ${VAR} reference: Harbor resolves it from its own environment and writes only the reference to its run files."""
    servers = [{"name": mcp_name(f), "transport": "streamable-http", "url": f"{host}/ai-gateway/mcp-services/{f}",
                "headers": {"Authorization": "Bearer ${DATABRICKS_TOKEN}"}} for f in fqns]
    work.mkdir(parents=True, exist_ok=True)
    config = work / "mcp.json"
    config.write_text(json.dumps({"mcp_servers": servers}, indent=2))
    dropins = work / "managed-settings.d"
    dropins.mkdir(exist_ok=True)
    (dropins / "57-cap-eval-mcp.json").write_text(json.dumps({"allowedMcpServers": [{"serverName": s["name"]} for s in servers]}, indent=2))
    return config, dropins


def to_rerun(job_dir: Path) -> list[tuple[Path, str]]:
    """Trials whose failure Harbor would retry and whose reward it treats as invalid: sandbox, transient provider and unclassified errors."""
    found = []
    for result in sorted(job_dir.glob("*/result.json")):
        exc = (json.loads(result.read_text()).get("exception_info") or {}).get("exception_type")
        if exc and (policy := policy_for(exc)).retry and not policy.reward_valid:
            found.append((result.parent, exc))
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


def scrub(root: Path, secret: str) -> int:
    needle = secret.encode()
    changed = 0
    for path in root.rglob("*"):
        if path.is_file() and not path.is_symlink() and needle in (data := path.read_bytes()):
            path.write_bytes(data.replace(needle, b"<redacted>"))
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
    p.add_argument("--spans-table", help="UC spans table of the eval experiment's traces; required except for terminus-2, which exports none")
    p.add_argument("--run-id", default=f"job-{int(time.time())}", help="Output directory name and harbor.run trace attribute")
    p.add_argument("--results-table", help="UC table that gets one row per trial (cap_evals.harbor_trials)")
    p.add_argument("--kit-commit", help="Git commit of the deployed bundle, recorded with each trial")
    p.add_argument("--rerun-excluded", action=argparse.BooleanOptionalAction, default=True,
                   help="Re-run excluded trials once with `harbor job resume`, keeping the excluded attempts under <run>/excluded/")
    a = p.parse_args()
    if a.agent != "terminus-2" and not a.spans_table:
        p.error("--spans-table is required for this agent")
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
    settings_dirs = [*a.claude_settings, *([a.policy_tier] if with_tier else [])]
    agent_kwargs = [*a.agent_kwarg, *(a.policy_tier_kwarg if with_tier else [])]

    host = w.config.host.rstrip("/")
    token = w.config.authenticate()["Authorization"].split(" ", 1)[1]
    run_id = a.run_id
    local_out = Path("/tmp/harbor-jobs") / run_id
    component_args = [arg for d in skill_dirs for arg in ("--skill", str(d))]
    # Codex gets its servers in its own config (below): Harbor writes a --mcp-config server without an approval mode, and under Harbor's
    # bypass mode (approval never) Codex refuses every MCP tool call that isn't pre-approved (docs/evidence/m3-codex-skills.md).
    if mcp and a.agent != "codex":
        mcp_config, mcp_dropins = mcp_setup(host, mcp, Path("/tmp/harbor-jobs") / f"{run_id}-mcp")
        component_args += ["--mcp-config", str(mcp_config)]
        if a.agent == "claude-code":
            # The standard tier admits managed MCP servers only, and its dontAsk mode runs only the tools it lists.
            settings_dirs.append(str(mcp_dropins))
            extra = ",".join(f"mcp__{mcp_name(f)}" for f in mcp)
            agent_kwargs = [f"{kv},{extra}" if kv.startswith("allowed_tools=") else kv for kv in agent_kwargs]
    label = Path(a.suite).stem if a.suite else a.dataset or a.task.split("/")[-1]

    # Claude Code's trace settings. Codex reads its own from config.toml (below); terminus-2 runs here, not in the sandbox, and exports none.
    otel = {} if a.agent in ("codex", "terminus-2") else {
        "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
        "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
        "OTEL_TRACES_EXPORTER": "otlp",
        "OTEL_METRICS_EXPORTER": "none",
        "OTEL_LOGS_EXPORTER": "none",
        "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL": "http/protobuf",
        "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": f"{host}/api/2.0/otel/v1/traces",
        # Harbor saves agent env verbatim in its run files unless the name looks secret. A ${VAR} reference is resolved from
        # Harbor's own environment (set below) and saved as the reference.
        "OTEL_EXPORTER_OTLP_TRACES_HEADERS": "${CAP_OTEL_TRACES_HEADERS}",
        "OTEL_LOG_USER_PROMPTS": "1",
        "OTEL_LOG_TOOL_DETAILS": "1",
        "OTEL_TRACES_EXPORT_INTERVAL": "1000",
        "OTEL_RESOURCE_ATTRIBUTES": f"harbor.task={label},harbor.run={run_id},cap.env=dev",
    }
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
    for key, value in otel.items():
        cmd += ["--ae", f"{key}={value}"]
    if a.agent == "codex":
        gateway = {"OPENAI_BASE_URL": f"{host}/ai-gateway/codex/v1", "OPENAI_API_KEY": token}
        # Codex takes trace export from config.toml only, so this run's token and labels go into an otel table on the kit's base file.
        # The metrics exporter would otherwise follow Codex's analytics setting.
        codex_config = tomllib.loads((Path(a.code_dir) / "codex" / "config.toml").read_text())
        codex_config["otel"] = {
            "log_user_prompt": True,
            "metrics_exporter": "none",
            "trace_exporter": {"otlp-http": {
                "endpoint": f"{host}/api/2.0/otel/v1/traces",
                "protocol": "binary",
                "headers": {"Authorization": f"Bearer {token}", "X-Databricks-UC-Table-Name": a.spans_table},
            }},
            "span_attributes": {"harbor.task": label, "harbor.run": run_id, "cap.env": "dev"},
        }
        if mcp:
            # Not ug's name: on default-image Sandboxes the platform's own Codex config (managed, so it wins) already defines
            # system-ai-genie_one_mcp as a stdio server, and Codex refuses the merged entry ("url is not supported for stdio") and
            # exits before the task. A name of the kit's own never merges; there Codex sees Genie One twice, the platform's and this one.
            codex_config["mcp_servers"] = {f"cap-{mcp_name(f)}": {
                "url": f"{host}/ai-gateway/mcp-services/{f}",
                "env_http_headers": {"Authorization": "CAP_MCP_AUTHORIZATION"},
                "default_tools_approval_mode": "approve",
            } for f in mcp}
            gateway["CAP_MCP_AUTHORIZATION"] = f"Bearer {token}"
            cmd += ["--ae", "CAP_MCP_AUTHORIZATION=${CAP_MCP_AUTHORIZATION}"]
        cmd += ["--ak", f"config={json.dumps(codex_config)}"]
        # On default-image sandboxes the platform's Codex config wins and authenticates with `ug auth-token`, which takes this variable.
        cmd += ["--ae", "DATABRICKS_BEARER=${DATABRICKS_TOKEN}"]
    elif a.agent == "terminus-2":
        # terminus-2 calls models from this process through litellm (Harbor's only general client for it), on the gateway's
        # OpenAI-compatible route, which serves every model service the same way. Harbor resolves both from its own environment.
        gateway = {"OPENAI_BASE_URL": f"{host}/ai-gateway/mlflow/v1", "OPENAI_API_KEY": token}
    else:
        gateway = {
            "ANTHROPIC_BASE_URL": f"{host}/ai-gateway/anthropic",
            "ANTHROPIC_AUTH_TOKEN": token,
            "CAP_OTEL_TRACES_HEADERS": f"Authorization=Bearer {token},X-Databricks-UC-Table-Name={a.spans_table}",
        }
    env = {
        **os.environ,
        # The subprocess has no notebook context, so the runtime credential provider can't work there.
        "DATABRICKS_HOST": host,
        "DATABRICKS_TOKEN": token,
        "DATABRICKS_AUTH_TYPE": "pat",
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
    # Codex's trace header can only be a literal in the config kwarg, which Harbor saves in config.json, lock.json and result.json.
    print(f"removed the run's token from {scrub(local_out, token)} output files")

    dest = Path(a.volume) / run_id
    copy_started = time.time()
    print(f"copied {copy_out(local_out, dest)} files to the volume in {time.time() - copy_started:.0f}s")
    for result in sorted(dest.glob("*/result.json")):
        summary = json.loads(result.read_text())
        print("result", result.relative_to(dest), json.dumps(summary.get("stats", summary), default=str)[:1500])
    print("outputs", dest, "run", run_id)

    if a.results_table:
        # The Harbor subprocess gets the code directory through PYTHONPATH; this process needs it for cap_harbor too.
        sys.path.insert(0, a.code_dir)
        from cap_harbor.results import append, digest, trial_rows
        from pyspark.sql import SparkSession

        policy = [Path(a.code_dir) / "codex" / "config.toml"] if a.agent == "codex" else [Path(d) for d in settings_dirs]
        rows = trial_rows(dest, run_id, a.suite or a.dataset or a.task, a.kit_commit, digest(policy), variant=a.variant or None)
        print(f"recorded {append(SparkSession.builder.getOrCreate(), a.results_table, rows)} of {len(rows)} trials in {a.results_table}")
    return proc.returncode or resumed


if __name__ == "__main__":
    # Databricks Python tasks treat any SystemExit, even 0, as a failure (and then retry), so only raise on error.
    if main() != 0:
        raise RuntimeError("Harbor job failed; see the run output above")
