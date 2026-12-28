"""Workspace-only shell access for a registered Codex reader, inside its trial Sandbox."""

from __future__ import annotations

import hashlib
import json
import re
import shlex
import tomllib
from pathlib import Path

from cap_harbor.reader_policy import ReaderError, require

# The same platform-managed file the model and MCP clients use. The agent
# runs as its existing Sandbox user. Never copy its contents into settings.
SANDBOX_CONFIG = "/run/lakebox/databrickscfg"
READER_USER = "sandbox-agent"


def _domain(host: str) -> str:
    # Take only the verified workspace host, never a target supplied in a task.
    match = re.fullmatch(r"https://((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})", host)
    require(match and len(match[1]) <= 253 and not match[1].endswith(".localhost"), "sandbox_scope")
    return match[1]


def _controlled(cfg: dict, policy: dict) -> bool:
    """Agent commands have no network. The Codex process alone reaches the model and the two Ontology tools."""
    from cap_harbor.reader_tool import MCP_TOOLS

    server, = cfg["mcp_servers"].values()
    return (not {"network_proxy", "experimental_network"} & policy.keys()
            and json.dumps(cfg.get("sandbox_workspace_write")) == '{"network_access": false}'
            and "shell_environment_policy" not in cfg and server["enabled_tools"] == list(MCP_TOOLS)
            and server["tools"] == {tool: {"approval_mode": "approve"} for tool in MCP_TOOLS})


def verify_policy(host: str, managed: Path, requirements: Path, *, controlled: bool = False) -> None:
    try:
        cfg = tomllib.loads(managed.read_text(encoding="utf-8"))
        policy = tomllib.loads(requirements.read_text(encoding="utf-8"))
        if controlled:
            _domain(host)
            if (cfg["model_providers"]["cap_gateway"]["base_url"] == host + "/ai-gateway/codex/v1"
                    and _controlled(cfg, policy)):
                return
            raise ValueError
        # Private workspace DNS requires local binding. The exclusive allowlist
        # still has exactly one destination. Do not permit an upstream proxy.
        proxy = {"enabled": True, "managed_allowed_domains_only": True, "allow_local_binding": True,
                 "allow_upstream_proxy": False, "domains": {_domain(host): "allow"}}
        if (json.dumps(policy.get("network_proxy"), sort_keys=True) == json.dumps(proxy, sort_keys=True)
                and "experimental_network" not in policy
                and cfg["model_providers"]["cap_gateway"]["base_url"] == host + "/ai-gateway/codex/v1"
                and cfg.get("sandbox_workspace_write") == {"network_access": True}
                and cfg["sandbox_workspace_write"]["network_access"] is True
                and cfg.get("shell_environment_policy") == {"set": {"DATABRICKS_CONFIG_FILE": SANDBOX_CONFIG}}
                and not ({"permissions", "default_permissions"} & (cfg.keys() | policy.keys()))):
            return
    except (OSError, KeyError, ValueError, TypeError):
        pass
    raise ReaderError("sandbox_scope")


def _without_details(text: str) -> str:
    """Drop the asset-details tool from the reviewed settings. Everything else stays byte for byte."""
    from cap_harbor.arms import ONTOLOGY_SERVER, ONTOLOGY_TOOLS
    from cap_harbor.reader_tool import MCP_TOOLS

    removed, = set(ONTOLOGY_TOOLS.split(",")) - set(MCP_TOOLS)
    name = ONTOLOGY_SERVER.replace(".", "-")
    for old, new in ((f"enabled_tools = {json.dumps(ONTOLOGY_TOOLS.split(','))}\n", f"enabled_tools = {json.dumps(list(MCP_TOOLS))}\n"),
                     (f'\n[mcp_servers.{name}.tools.{removed}]\napproval_mode = "approve"\n', "")):
        require(text.count(old) == 1, "sandbox_scope")
        text = text.replace(old, new)
    return text


def bind_policy(plan, host: str, *, controlled: bool = False) -> None:
    """Change only the run's two generated snapshots. Both enter the recorded policy digest."""
    domain = _domain(host)
    folder, tier = plan.local_out / "codex-settings", plan.local_out / "codex-policy-tier"
    require(set(map(Path, plan.settings_dirs)) == {folder, tier}, "sandbox_scope")
    managed, requirements = folder / "managed_config.toml", tier / "requirements.toml"
    # An existing managed policy must be reviewed separately, never overwritten.
    for path in (managed, requirements, folder / "config.toml"):
        if path == folder / "config.toml" and not path.exists():
            continue
        doc = tomllib.loads(path.read_text(encoding="utf-8"))
        require(not ({"network_proxy", "experimental_network", "permissions", "default_permissions",
                      "sandbox_workspace_write", "shell_environment_policy"} & doc.keys()), "sandbox_scope")
    if controlled:
        managed.write_text(_without_details(managed.read_text(encoding="utf-8"))
                           + "\n[sandbox_workspace_write]\nnetwork_access = false\n", encoding="utf-8")
        verify_policy(host, managed, requirements, controlled=True)
        plan.verify_codex_sql = plan.controlled_query = True
        return
    with requirements.open("a", encoding="utf-8") as stream:
        stream.write('\n[network_proxy]\nenabled = true\nmanaged_allowed_domains_only = true\n'
                     'allow_local_binding = true\nallow_upstream_proxy = false\n'
                     f'[network_proxy.domains]\n"{domain}" = "allow"\n')
    with managed.open("a", encoding="utf-8") as stream:
        stream.write('\n[sandbox_workspace_write]\nnetwork_access = true\n'
                     f'[shell_environment_policy.set]\nDATABRICKS_CONFIG_FILE = "{SANDBOX_CONFIG}"\n')
    verify_policy(host, managed, requirements)
    plan.verify_codex_sql = True


# Never import a task helper as a trusted check. Ask only for the session
# identity and selected catalog. Only a fixed marker leaves this process.
_SQL = r"""
import hashlib, json, logging, os, sys
from pathlib import Path
logging.disable(logging.CRITICAL)
try:
    from databricks.sdk import WorkspaceClient
    from databricks.sdk.core import Config
    from databricks.sdk.service import sql
    host, principal, binding = sys.argv[1:]
    raw = Path('/tmp/studio-source.json').read_bytes()
    if hashlib.sha256(raw).hexdigest() != binding or not os.environ.get('HTTPS_PROXY', os.environ.get('https_proxy')):
        sys.exit(1)
    source = json.loads(raw)
    w = WorkspaceClient(config=Config(http_timeout_seconds=18, retry_timeout_seconds=1))
    if w.config.host.rstrip('/') != host:
        sys.exit(1)
    result = w.statement_execution.execute_statement(
        warehouse_id=source['warehouse'], catalog=source['catalog'],
        statement='SELECT current_user(), current_catalog()', row_limit=1, wait_timeout='15s',
        on_wait_timeout=sql.ExecuteStatementRequestOnWaitTimeout.CANCEL)
    if (result.status.state is not sql.StatementState.SUCCEEDED or result.status.error
            or result.manifest.truncated or result.result.external_links or result.result.next_chunk_index is not None):
        sys.exit(1)
    (user, catalog), = result.result.data_array
    if hashlib.sha256(user.encode()).hexdigest() != principal or catalog != source['catalog']:
        sys.exit(1)
except Exception:
    sys.exit(1)
print('verified')
"""


# Prove inside the agent's own shell that nothing is reachable directly and
# that the installed tool answers as the assigned reader.
_CONTROLLED = r"""
import hashlib, runpy, socket, sys
from pathlib import Path
host, client, digest = sys.argv[1:]
if hashlib.sha256(Path(client).read_bytes()).hexdigest() != digest:
    sys.exit(1)
try:
    socket.create_connection((host, 443), timeout=5).close()
except OSError:
    pass
else:
    sys.exit(1)
sys.argv = [client, '--check']
runpy.run_path(client, run_name='__main__')
"""


def controlled_command(binary: str, host: str, client: str) -> str:
    from cap_harbor.reader_tool import DIGEST

    return shlex.join([binary, "-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"',
                       "sandbox", "--", "python3", "-I", "-c", _CONTROLLED, _domain(host), client, DIGEST]) + " 2>/dev/null"


def check_command(binary: str, host: str, reader: str, source: str) -> str:
    _domain(host)
    require(reader and source and set(json.loads(source)) == {"warehouse", "catalog"}, "sandbox_scope")
    principal = hashlib.sha256(reader.encode()).hexdigest()
    binding = hashlib.sha256((source + "\n").encode()).hexdigest()
    # Codex 0.166 selects the host platform itself. This runs a command under
    # the managed sandbox without calling the model or consulting the task.
    return shlex.join([binary, "-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"',
                       "sandbox", "--", "python3", "-I", "-c", _SQL, host, principal, binding]) + " 2>/dev/null"
