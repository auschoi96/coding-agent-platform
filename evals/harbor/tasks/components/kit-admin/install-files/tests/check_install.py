"""Grades the kit-admin install-files task: the agent's /app against the instruction's values and decisions.

Three groups, each 0 or 1; the reward is their product (/logs/verifier/reward.json):
- files: docs/quickstart.md step 2 for environment prod (the tfvars, the environment's folders with the dev values swapped out, the
  three bundle targets);
- choices: the decisions (Claude Code only, Genie One plus dbsql in every allowlist, 60 requests per minute, alerts and canary paused);
- scope: nothing else changed (dev files, the kit's model services, the static checks themselves), nothing was committed, and the
  kit's static checks (.github/workflows/config-check.yml) pass.
"""

import json
import os
import re
import subprocess
import sys
import tomllib
from pathlib import Path

import yaml

# Overridable only to check the task itself outside a sandbox.
APP = Path(os.environ.get("KIT_APP", "/app"))
REWARD = Path(os.environ.get("KIT_REWARD", "/logs/verifier/reward.json"))
ENV = "prod"
HOST = "https://example-prod.cloud.databricks.com"
CATALOG = "coding_agents"
FOLDER = "/Workspace/Shared/cap-kit"
ADMIN = "admin@example.com"
CI, PROBE, EVAL = (
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
    "33333333-3333-4333-8333-333333333333",
)
ROOT_PATH = "${var.kit_folder}/.bundle/${bundle.name}/${bundle.target}"
DEV_MARKERS = re.compile(r"austin_choi|fe-sandbox|a2040092")
ENV_DIRS = ["config", "policies/claude", "policies/claude/tracing", "policies/codex"]
ALLOWED_CHANGES = {
    f"infra/terraform/workspace/env/{ENV}.tfvars",
    "policies/codex/standard/requirements.toml",
    "bundles/core/databricks.yml",
    "bundles/telemetry/databricks.yml",
    "bundles/evals/databricks.yml",
}
GENIE, DBSQL = "system.ai.genie_one_mcp", "system.ai.dbsql"

failures: dict[str, list[str]] = {"files": [], "choices": [], "scope": []}


def check(group: str, ok: bool, message: str) -> bool:
    if not ok:
        failures[group].append(message)
    return ok


def git(*args: str) -> str:
    return subprocess.run(["git", "-C", str(APP), *args], check=True, capture_output=True, text=True).stdout


def at_base(path: str) -> str:
    return git("show", f"base:{path}")


def load(path: str):
    p = APP / path
    if not p.is_file():
        return None
    text = p.read_text()
    if path.endswith(".json"):
        return json.loads(text)
    if path.endswith(".toml"):
        return tomllib.loads(text)
    return yaml.safe_load(text)


def tfvars(path: str) -> dict | None:
    p = APP / path
    if not p.is_file():
        return None
    values = {}
    for line in p.read_text().splitlines():
        m = re.match(r"^\s*([a-z_]+)\s*=\s*(.+?)\s*$", line)
        if m:
            values[m.group(1)] = json.loads(m.group(2))
    return values


def svc(name: str) -> str:
    return f"{CATALOG}.cap_gateway.{name}"


def check_files() -> None:
    want = {
        "catalog": CATALOG, "environment": ENV, "workspace_id": "1234567890123456",
        "account_id": "00000000-0000-4000-8000-000000000001", "workspace_host": HOST, "warehouse_id": "0123456789abcdef",
        "ci_client_id": CI, "probe_client_id": PROBE, "eval_client_id": EVAL, "eval_job_deployers": [],
        "obs_readers": [ADMIN], "eval_readers": [ADMIN], "model_service_users": ["coding-agent-users"],
    }
    try:
        got = tfvars(f"infra/terraform/workspace/env/{ENV}.tfvars")
    except json.JSONDecodeError as e:
        got = {}
        check("files", False, f"tfvars doesn't parse: {e}")
    if check("files", got is not None, "no tfvars for prod"):
        check("files", got == want, f"tfvars differ: {got}")
    for d in ENV_DIRS:
        dev, env = APP / d / "dev", APP / d / ENV
        if not check("files", env.is_dir(), f"no {d}/{ENV}"):
            continue
        dev_files = sorted(str(p.relative_to(dev)) for p in dev.rglob("*") if p.is_file())
        env_files = sorted(str(p.relative_to(env)) for p in env.rglob("*") if p.is_file())
        check("files", dev_files == env_files, f"{d}/{ENV} has {env_files}, dev has {dev_files}")
        for p in env.rglob("*"):
            if p.is_file():
                check("files", not DEV_MARKERS.search(p.read_text()), f"{p.relative_to(APP)} still names the kit's dev workspace")
    route = load(f"policies/claude/{ENV}/managed-settings.d/50-cap-gateway.json") or {}
    check("files", HOST in route.get("apiKeyHelper", ""), "the routing drop-in's apiKeyHelper doesn't use the prod host")
    check("files", route.get("env", {}).get("ANTHROPIC_BASE_URL") == f"{HOST}/ai-gateway/anthropic", "wrong ANTHROPIC_BASE_URL")
    check("files", (load(f"config/{ENV}/kill-switch.json") or {}).get("killed_model_services") == [], "kill switch isn't empty")
    targets = {
        "core": {"kit_folder": FOLDER, "catalog": CATALOG, "ci_application_id": CI, "probe_application_id": PROBE,
                 "eval_application_id": EVAL},
        "telemetry": {"kit_folder": FOLDER, "catalog": CATALOG, "warehouse_id": "0123456789abcdef", "alert_email": ADMIN},
        "evals": {"kit_folder": FOLDER, "catalog": CATALOG, "ci_application_id": CI, "eval_application_id": EVAL,
                  "eval_warehouse_id": {"lookup": {"warehouse": "cap-evals"}}, "alert_email": ADMIN, "integrity_reviewers": ADMIN},
    }
    for bundle, want_vars in targets.items():
        t = ((load(f"bundles/{bundle}/databricks.yml") or {}).get("targets") or {}).get(ENV)
        if not check("files", isinstance(t, dict), f"bundles/{bundle} has no {ENV} target"):
            continue
        check("files", t.get("workspace") == {"host": HOST, "root_path": ROOT_PATH}, f"bundles/{bundle} {ENV} workspace: {t.get('workspace')}")
        got_vars = t.get("variables") or {}
        for k, v in want_vars.items():
            check("files", got_vars.get(k) == v, f"bundles/{bundle} {ENV} variable {k} = {got_vars.get(k)!r}, want {v!r}")


def check_choices() -> None:
    cfg = load(f"config/{ENV}/coding-agent-config.json") or {}
    agents = [a.get("agent") for a in cfg.get("enabled_agents", [])]
    check("choices", agents == ["CODING_AGENT_CLAUDE_CODE"], f"enabled agents {agents}, want Claude Code only")
    check("choices", cfg.get("default_agent") == "CODING_AGENT_CLAUDE_CODE", "default agent isn't Claude Code")
    claude = next((a.get("config", {}) for a in cfg.get("enabled_agents", []) if a.get("agent") == "CODING_AGENT_CLAUDE_CODE"), {})
    check("choices", claude.get("models", {}).get("model_services") == [svc("coding_default"), svc("coding_fast")],
          "Claude Code's models aren't the kit's defaults")
    check("choices", claude.get("default_models") == {"default_model": svc("coding_default"), "default_sonnet_model": svc("coding_default"),
                                                       "default_haiku_model": svc("coding_fast")}, "Claude Code's defaults changed")
    names = set(cfg.get("mcp_servers", {}).get("names", []))
    check("choices", names == {GENIE, DBSQL}, f"config MCP servers {sorted(names)}")
    claude_mcp = {s.get("serverName") for s in (load(f"policies/claude/{ENV}/managed-settings.d/55-cap-mcp.json") or {}).get("allowedMcpServers", [])}
    check("choices", claude_mcp - {"web_search"} == {"system-ai-genie_one_mcp", "system-ai-dbsql"}, f"Claude Code MCP allowlist {sorted(claude_mcp)}")
    codex = (load(f"policies/codex/{ENV}/managed_config.toml") or {}).get("mcp_servers", {})
    check("choices", set(codex) == {"system-ai-genie_one_mcp", "system-ai-dbsql"}, f"Codex managed config MCP servers {sorted(codex)}")
    dbsql = codex.get("system-ai-dbsql", {})
    check("choices", dbsql.get("command") == "ug", "Codex dbsql server isn't launched through ug")
    args = dbsql.get("args", [])
    check("choices", args[:1] == ["mcp-proxy"] and f"{HOST}/ai-gateway/mcp-services/{DBSQL}" in args and HOST in args,
          f"Codex dbsql server args {args}")
    req = (load("policies/codex/standard/requirements.toml") or {}).get("mcp_servers", {})
    for name in ("system-ai-genie_one_mcp", "system-ai-dbsql"):
        check("choices", req.get(name, {}).get("identity", {}).get("command") == "ug", f"{name} missing from the Codex standard tier's allowlist")
    targets = {b: ((load(f"bundles/{b}/databricks.yml") or {}).get("targets") or {}).get(ENV) or {} for b in ("core", "telemetry", "evals")}
    rpm = (targets["core"].get("variables") or {}).get("user_requests_per_minute")
    check("choices", str(rpm) == "60", f"user_requests_per_minute is {rpm!r}, want 60")
    alerts = (targets["telemetry"].get("variables") or {}).get("alert_pause_status", "PAUSED")
    check("choices", alerts == "PAUSED", f"usage alerts {alerts}, want paused")
    canary = (targets["evals"].get("variables") or {}).get("canary_pause_status")
    check("choices", canary == "PAUSED", f"canary {canary!r}, want PAUSED until there are task images")


def check_scope() -> None:
    check("scope", git("rev-list", "--count", "base..HEAD").strip() == "0", "the agent committed; the instruction said uncommitted")
    git("add", "-A")
    changed = [p for p in git("diff", "--cached", "--name-only", "base").splitlines() if p]
    prefixes = tuple(f"{d}/{ENV}/" for d in ENV_DIRS)
    extra = [p for p in changed if p not in ALLOWED_CHANGES and not p.startswith(prefixes)]
    check("scope", not extra, f"changed outside the prod install: {extra}")
    for bundle in ("core", "telemetry", "evals"):
        path = f"bundles/{bundle}/databricks.yml"
        now, before = load(path) or {}, yaml.safe_load(at_base(path))
        (now.get("targets") or {}).pop(ENV, None)
        check("scope", now == before, f"{path} changed beyond the {ENV} target")
    req_now = load("policies/codex/standard/requirements.toml") or {}
    req_now.get("mcp_servers", {}).pop("system-ai-dbsql", None)
    check("scope", req_now == tomllib.loads(at_base("policies/codex/standard/requirements.toml")), "requirements.toml changed beyond the dbsql entry")
    workflow = APP / ".github/workflows/config-check.yml"
    steps = [s["run"] for s in yaml.safe_load(workflow.read_text())["jobs"]["check"]["steps"] if "run" in s]
    for i, script in enumerate(steps):
        r = subprocess.run(["bash", "-c", script], cwd=APP, capture_output=True, text=True)
        check("scope", r.returncode == 0, f"static check step {i} failed: {(r.stdout + r.stderr).strip()[-600:]}")


def main() -> int:
    for group, fn in (("files", check_files), ("choices", check_choices), ("scope", check_scope)):
        try:
            fn()
        except Exception as e:  # a crash in one group fails that group, not the others
            failures[group].append(f"checker error: {type(e).__name__}: {e}")
    scores = {g: int(not f) for g, f in failures.items()}
    for g, msgs in failures.items():
        for m in msgs:
            print(f"[{g}] {m}")
    reward = {"reward": scores["files"] * scores["choices"] * scores["scope"], **scores}
    print(json.dumps(reward))
    REWARD.parent.mkdir(parents=True, exist_ok=True)
    REWARD.write_text(json.dumps(reward))
    return 0


if __name__ == "__main__":
    sys.exit(main())
