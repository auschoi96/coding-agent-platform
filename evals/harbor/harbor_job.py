"""Run a Harbor job from a Databricks Job: the orchestrator runs here, each trial in its own Databricks Sandbox."""

import argparse
import hashlib
import json
import os
import posixpath
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import tomllib
import traceback
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from threading import Event
from typing import Any

from databricks.sdk import WorkspaceClient
from databricks.sdk.core import Config

HARBOR = [sys.executable, "-c", "from harbor.cli.main import app; app()"]
# Environment variable carrying the trial secret reference when invoked by a parent helper
# (known_answer.py, benchmark_gen.py) so secrets never appear in subprocess argv.
# Intentionally EXCLUDED from HARBOR_ENV_ALLOWLIST so Harbor and Sandboxes never see it.
TRIAL_SECRET_ENV = "CAP_TRIAL_SECRET"
# Out-of-tree host staging root for BYO local wheelhouses (outside /tmp/harbor-jobs/<run_id> so copy_out never exports wheels).
BYO_WHEELHOUSE_STAGING_ROOT = Path("/tmp/harbor-byo-wheelhouse")

# Only non-secret host environment keys Harbor, Python, git and TLS need. Never pass **os.environ: Databricks Serverless
# carries GRPC_GATEWAY_TOKEN and PYSPARK_GATEWAY_SECRET, and Harbor resolves ${VAR} in task [environment|verifier] env
# from its own os.environ (harbor/utils/env.py:resolve_env_vars) and exports resolved values into the Sandbox.
HARBOR_ENV_ALLOWLIST = (
    "PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TZ", "USER", "VIRTUAL_ENV",
    "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE",
)


def write_secret_file(secret: str) -> tuple[Path, Path]:
    """Write the trial identity's OAuth secret to a 0600 file in a private 0700 temp folder outside /tmp/harbor-jobs/<run>, so Harbor's
    os.environ holds no secret and copy_out never uploads the file to the volume."""
    if not secret:
        raise ValueError("trial secret is empty")
    secret_dir = Path(tempfile.mkdtemp(prefix="cap-trial-auth-"))
    try:
        os.chmod(secret_dir, 0o700)
        secret_file = secret_dir / "secret"
        fd = os.open(str(secret_file), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.fchmod(fd, 0o600)
            fh = os.fdopen(fd, "w", encoding="utf-8")
        except Exception:
            os.close(fd)
            raise
        with fh:
            fh.write(secret)
        return secret_dir, secret_file
    except BaseException:
        shutil.rmtree(secret_dir, ignore_errors=True)
        raise


def build_harbor_env(
    host: str,
    trial_client_id: str,
    secret_file: Path,
    code_dir: str,
    host_env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Build Harbor's subprocess environment from an explicit allowlist, with zero secrets in os.environ."""
    src = os.environ if host_env is None else host_env
    env = {k: src[k] for k in HARBOR_ENV_ALLOWLIST if k in src}
    py_path = os.pathsep.join(p for p in (code_dir, src.get("PYTHONPATH", "")) if p)
    env.update({
        # The provider creates Sandboxes as the selected trial identity (databricks_sandbox.trial_client) using the 0600 file.
        # Not --ek (Harbor saves environment kwargs in its run files) and never the secret value in os.environ (Harbor
        # resolves ${VAR} in task env from os.environ).
        "DATABRICKS_HOST": host,
        "CAP_TRIAL_CLIENT_ID": trial_client_id,
        "CAP_TRIAL_CLIENT_SECRET_FILE": str(secret_file),
        # Harbor sends job events, model names included, to PostHog unless this is off; log_run.py records the run in MLflow instead.
        "HARBOR_TELEMETRY": "0",
        # Harbor loads litellm in every run (to parse provider/model names), and litellm then downloads its model map from its GitHub
        # main branch. Use the map in the pinned release instead.
        "LITELLM_LOCAL_MODEL_COST_MAP": "True",
        # No key: the trial drop-in's apiKeyHelper reads the Sandbox's own token, and with none here Harbor passes none in.
        "ANTHROPIC_BASE_URL": f"{host}/ai-gateway/anthropic",
        "PYTHONPATH": py_path,
    })
    return env


# "" is the setup as shipped. The gate's slot includes the variant, so a control run never becomes a product run's baseline.
# no-policy-tier is the control without the kit's tier; other labels name a candidate component, e.g. skill:release-notes@v2.
VARIANT = re.compile(r"[a-z0-9][a-z0-9._:@/+-]{0,79}")
# Where --suite may lead, from evals/harbor (PR-10c; ops/cap_kit_ops/changes.py check_eval_suite is cap-deploy's copy, which also binds
# the environment): a release suite, or an own-work suite envs/<env>/suites/<name>.yaml. Never a profile, accepted.yaml or prices.yaml,
# which Harbor would read as a job config.
SUITE_ROOTS = ("evals/harbor/suites/", "evals/kit-tests/suites/")
OWN_SUITE = re.compile(r"evals/harbor/envs/[a-z][a-z0-9-]{0,39}/suites/[a-z0-9][a-z0-9_-]*[.]yaml")
# Current + 1 candidate on registry-dataset suites (such as suites/calibrated.yaml); live 2-arm timing is measured before raising this cap.
MAX_DATASET_ARMS = 2


def commit_sha(value: str) -> str:
    """--kit-commit: the full SHA the deploy names (bundles/evals' kit_commit). harbor_trials is append-only, so a "" (a release with no
    commit passed) or a label would stay there for good; without a commit, leave the flag out and the column is null."""
    if not re.fullmatch(r"[0-9a-f]{40}", value):
        raise argparse.ArgumentTypeError(f"{value!r} isn't a full 40-character commit SHA")
    return value


AGENT_IDS = {"claude-code": "CODING_AGENT_CLAUDE_CODE", "codex": "CODING_AGENT_CODEX"}
# A skill version in Unity Catalog is <catalog>.<schema>.<name>-v<N>, and its folder in the repository skills/<name>/v<N> (skills/README.md).
SKILL_VERSION = re.compile(r"(.+)-v([0-9]+)")
UC_MODEL_SERVICE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_-]*\.[A-Za-z0-9_][A-Za-z0-9_-]*\.[A-Za-z0-9_][A-Za-z0-9_-]*$")
PRIMARY_LOOKUP_TIMEOUT_SECONDS = 10.0


def _short_timeout_api_client(w: WorkspaceClient, timeout_seconds: float = PRIMARY_LOOKUP_TIMEOUT_SECONDS):
    """Return a single-attempt short-timeout ApiClient when `w` carries a real SDK Config (K-3b),
    so SDK 429/5xx retries cannot stall job launch; falls back to `w.api_client` for lightweight stubs."""
    cfg = getattr(w, "config", None)
    if isinstance(cfg, Config):
        import copy

        from databricks.sdk.core import ApiClient

        short_cfg = copy.copy(cfg)
        # Config stores attributes in mutable `_inner`; copy `_inner` so we never mutate `w.config`.
        if hasattr(cfg, "_inner") and isinstance(cfg._inner, dict):
            short_cfg._inner = dict(cfg._inner)
        short_cfg.http_timeout_seconds = float(timeout_seconds)
        # `retry_timeout_seconds` has `int` transform and `_BaseClient` does `retry_timeout_seconds or 300`,
        # so `1` is the smallest valid non-zero budget (avoids `int(1e-6) == 0 -> 300s` default!).
        short_cfg.retry_timeout_seconds = 1
        return ApiClient(short_cfg)
    return w.api_client


def _destination_label(dest: dict) -> str | None:
    """Extract the routing destination name (matching `harbor_trial_usage.destination_models`), falling back to pay_per_token model."""
    name = dest.get("name")
    if isinstance(name, str) and name.strip():
        return name.strip()
    ppt = dest.get("pay_per_token_config")
    if isinstance(ppt, dict):
        model_ref = ppt.get("model")
        if isinstance(model_ref, str) and model_ref.strip():
            return model_ref.strip().removeprefix("models/")
    return None


def resolve_configured_routing(
    w: WorkspaceClient | None,
    model: str | None,
    *,
    timeout_seconds: float = PRIMARY_LOOKUP_TIMEOUT_SECONDS,
) -> dict[str, object]:
    """Snapshot a 3-part Unity Catalog model service's active priority-1 destination and fallback routes at launch (G1 + H2 Choice A).

    Returns `{"primary": str | None, "fallbacks": list[str], "lookup_ok": bool}` via a single short-timeout GET:
    - `primary`: `config.routing.destinations[0].name` when there is exactly one active (non-deleted) primary destination.
      Never fabricates a value: stays `None` (with a warning) for non-UC models, missing `w`, lookup failure/timeout,
      zero active primary destinations, or multiple active primary destinations (traffic split, K-1).
    - `fallbacks`: ordered, deduplicated list of active (non-deleted) fallback destination names under `config.routing.fallback.destinations`.
    - `lookup_ok`: True iff the UC model-services GET succeeded and returned a mapping.
    """
    raw = (model or "").strip()
    if not raw:
        return {"primary": None, "fallbacks": [], "lookup_ok": False}
    svc = raw.split("/", 1)[-1].strip() if "/" in raw else raw
    if not UC_MODEL_SERVICE.fullmatch(svc):
        print(f"warning: configured primary unknown for non-UC model {raw!r}; omitting configured_primary_model label")
        return {"primary": None, "fallbacks": [], "lookup_ok": False}
    if w is None:
        print(f"warning: configured primary unknown for {svc} (no WorkspaceClient); omitting configured_primary_model label")
        return {"primary": None, "fallbacks": [], "lookup_ok": False}
    try:
        client = _short_timeout_api_client(w, timeout_seconds=timeout_seconds)
        resp = client.do("GET", f"/api/2.1/unity-catalog/model-services/{svc}")
    except Exception as exc:
        print(f"warning: configured primary unknown for {svc} (lookup failed: {exc}); omitting configured_primary_model label")
        return {"primary": None, "fallbacks": [], "lookup_ok": False}
    if not isinstance(resp, dict):
        print(f"warning: configured primary unknown for {svc} (unexpected response type); omitting configured_primary_model label")
        return {"primary": None, "fallbacks": [], "lookup_ok": False}
    routing = ((resp.get("config") or {}).get("routing")) or {}
    if not isinstance(routing, dict):
        routing = {}
    destinations = routing.get("destinations") or []
    active_dests = [dest for dest in destinations if isinstance(dest, dict) and not dest.get("is_deleted")]
    primary: str | None = None
    if len(active_dests) > 1:
        print(
            f"warning: configured primary unknown for {svc} "
            f"(multiple active primary destinations: {len(active_dests)}); omitting configured_primary_model label"
        )
    elif len(active_dests) == 1:
        name = active_dests[0].get("name")
        if isinstance(name, str) and name.strip():
            primary = name.strip()
        else:
            print(f"warning: configured primary unknown for {svc} (no active routing destinations); omitting configured_primary_model label")
    else:
        print(f"warning: configured primary unknown for {svc} (no active routing destinations); omitting configured_primary_model label")

    fallback_block = routing.get("fallback")
    fb_dests = (fallback_block.get("destinations") if isinstance(fallback_block, dict) else None) or []
    fallbacks: list[str] = []
    seen_fb: set[str] = set()
    for dest in fb_dests:
        if not isinstance(dest, dict) or dest.get("is_deleted"):
            continue
        label = _destination_label(dest)
        if label and label not in seen_fb:
            seen_fb.add(label)
            fallbacks.append(label)
    return {"primary": primary, "fallbacks": fallbacks, "lookup_ok": True}


def resolve_configured_primary_model(
    w: WorkspaceClient | None,
    model: str | None,
    *,
    timeout_seconds: float = PRIMARY_LOOKUP_TIMEOUT_SECONDS,
) -> str | None:
    """Resolve the single priority-1 routing destination name of a 3-part Unity Catalog model service at launch (G1)."""
    primary = resolve_configured_routing(w, model, timeout_seconds=timeout_seconds)["primary"]
    return primary if isinstance(primary, str) else None


def is_candidate_arm(arm, *, multi: bool) -> bool:
    """Whether `arm` is an eval candidate (rather than the production `current` service)."""
    if multi:
        return getattr(arm, "name", "") != "current"
    return bool((getattr(arm, "variant", "") or "").strip())


def check_candidate_fallback_routes(
    arms,
    configured_routing: dict[str, dict[str, object]],
    *,
    suite_role: str | None,
    multi: bool,
    allow_fallback_route: bool = False,
) -> list[str]:
    """H2 Choice A: on a `value`-role suite, refuse any candidate UC model service with an active fallback route
    unless `--allow-fallback-route` is passed. Never refuses `current` (production services keep fallbacks by design)."""
    if suite_role != "value" or allow_fallback_route:
        return []
    errors: list[str] = []
    for arm in arms:
        if not is_candidate_arm(arm, multi=multi):
            continue
        info = configured_routing.get(arm.model) or {}
        fallbacks = info.get("fallbacks") or []
        if fallbacks:
            fb_list = ", ".join(str(x) for x in fallbacks)
            arm_label = f"candidate arm {arm.name!r}" if multi else f"candidate variant {arm.variant!r}"
            errors.append(
                f"{arm_label} model {arm.model!r} has active fallback route(s) ({fb_list}) on a value-role suite; "
                "use a candidate model service without a fallback route (Add Model Service defaults to no fallback), "
                "or pass --allow-fallback-route to override"
            )
    return errors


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
# otelHeadersHelper and client telemetry/OTEL env vars are stripped so trials export no live traces (#147).
# Everything else passes through, so a new developer setting reaches trials without a change here.
DEVELOPER_ONLY = ("apiKeyHelper", "model", "otelHeadersHelper")
TRIAL_STRIPPED_ENV_KEYS = frozenset({
    "CLAUDE_CODE_ENABLE_TELEMETRY",
    "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA",
    "CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS",
    "CLAUDE_CODE_PROPAGATE_TRACEPARENT",
})


def _is_trial_telemetry_env_key(key: str) -> bool:
    return key in TRIAL_STRIPPED_ENV_KEYS or key.startswith("OTEL_")


def trial_settings(developer: dict, token_command: str) -> dict:
    """A developer drop-in as trials get it ("Kit eval drop-in"): the same settings, the model allowlist
    included, but the key comes from the Sandbox's own token, Claude Code's nonessential traffic is off even without the
    policy tier (the no-policy-tier control), and #147 strips any client telemetry/OTEL keys so trials export no live traces."""
    settings = {k: v for k, v in developer.items() if k not in DEVELOPER_ONLY}
    if "apiKeyHelper" in developer:
        settings["apiKeyHelper"] = token_command
    raw_env = developer.get("env") or {}
    clean_env = {k: v for k, v in raw_env.items() if not _is_trial_telemetry_env_key(k)}
    settings["env"] = {**clean_env, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}
    return settings


def write_trial_settings(developer_dir: Path, out: Path, token_command: str, mcp_servers: tuple[str, ...] = (),
                         model: str | None = None) -> Path:
    """Every drop-in in developer_dir, transformed by trial_settings, into out (kept with the run's files, so its digest and content are
    on record), plus:
    - 57-trial-mcp.json, an MCP allowlist entry for each of the trial's servers: the developer allowlist names the published servers only,
      and a candidate (a component suite's server) must not be filtered out. Allowlists concatenate across drop-ins.
    - 58-trial-model.json, availableModels: [model] and env ANTHROPIC_MODEL = the run's model. On default-image Sandboxes the platform's
      own /etc/claude-code/managed-settings.json sets env ANTHROPIC_MODEL to the published config's default, and managed env outranks the
      process env Harbor sets, so every trial there ran the default (2026-11-20). Drop-ins load after that file, merge env per key, and
      concatenate arrays within managed settings (E11 proof, Claude Code 2.1.312: availableModels concatenates across base + drop-ins without
      narrowing developers' lists), so a trial can measure an installed candidate model that isn't offered to developers yet while developers'
      lists stay unchanged. Harbor v0.26.0 sets CLAUDE_CODE_SUBAGENT_MODEL to the exact arm model when Harbor's env has
      ANTHROPIC_BASE_URL (harbor-framework/harbor@3cb6273 src/harbor/agents/installed/claude_code.py:1965-1981, 2118-2119); otherwise
      it is unset and subagents inherit the main model. Listing [model] covers both the session and its subagents, and the post-run
      model_mismatches check stays as the backstop.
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
        (out / "58-trial-model.json").write_text(
            json.dumps({"availableModels": [model], "env": {"ANTHROPIC_MODEL": model}}, indent=2) + "\n"
        )
    return out


# Auxiliary small-fast model env keys that Claude Code may call legitimately alongside the arm's primary model service
# (hf4 commit 3). Main-tier aliases (ANTHROPIC_DEFAULT_OPUS_MODEL / ANTHROPIC_DEFAULT_SONNET_MODEL) are intentionally
# excluded so a Sonnet trial reaching coding_opus is never exempt from fallback detection.
CLAUDE_AUX_MODEL_ENV_KEYS = ("ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL")


def _normalize_service_name(raw: str) -> str:
    text = str(raw).strip()
    if "/" in text:
        text = text.split("/", 1)[1].strip()
    return text


def resolve_configured_aux_services(agent: str, settings_dirs: Sequence[Path], *, own_model: str = "") -> list[str]:
    """Harness-agnostic launch-time discovery of configured auxiliary model services (hf4 commit 3).

    - Claude Code: reads the staged managed-settings JSON drop-ins in merge order (`settings_dirs`, sorted `*.json`)
      and extracts the effective values of `CLAUDE_AUX_MODEL_ENV_KEYS` (`ANTHROPIC_DEFAULT_HAIKU_MODEL`,
      `ANTHROPIC_SMALL_FAST_MODEL`). Never includes main-tier aliases (opus/sonnet) or the arm's own service.
    - Codex and other harnesses: declare no auxiliary services (`[]`, recorded as `"none"` in
      `harbor_trials.labels['configured_aux_services']`).
    """
    if str(agent).strip().lower() not in ("claude-code", "command"):
        return []
    # Match databricks_sandbox.py: all *.json drop-ins flatten into one managed-settings.d/
    # (later settings_dirs win only on a filename clash) and Claude Code merges in sorted filename order.
    by_name: dict[str, Path] = {}
    for sdir in settings_dirs:
        p = Path(sdir)
        if not p.is_dir():
            continue
        for jf in sorted(p.glob("*.json")):
            if jf.is_file():
                by_name[jf.name] = jf
    merged_env: dict[str, str] = {}
    for name in sorted(by_name):
        jf = by_name[name]
        try:
            doc = json.loads(jf.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(doc, dict):
            continue
        env_map = doc.get("env")
        if isinstance(env_map, dict):
            for k, v in env_map.items():
                if isinstance(k, str) and isinstance(v, str):
                    merged_env[k] = v
    own_svc = _normalize_service_name(own_model) if own_model else ""
    found: set[str] = set()
    for key in CLAUDE_AUX_MODEL_ENV_KEYS:
        val = _normalize_service_name(merged_env.get(key, ""))
        if val and val != own_svc:
            found.add(val)
    return sorted(found)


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


_CODEX_TABLE_KEY = re.compile(r"^[A-Za-z0-9_-]+$")
_TOML_HEADER = re.compile(r"^\s*\[([^\]]+)\]\s*(?:#.*)?$")
CAP_CODEX_AGENT_PATH = "cap_harbor.codex_agent:CapCodexAgent"
CAP_COMMAND_AGENT_PATH = "cap_harbor.command_agent:CapCommandAgent"


def codex_managed_config(host: str, token_command: str, mcp_servers: list[dict[str, Any]], *, mcp_tools: str = "") -> str:
    """Render trial /etc/codex/managed_config.toml: call-time Sandbox token auth for cap_gateway and Streamable HTTP or
    offline stdio replay MCP servers, analytics off, and zero static tokens (docs/evidence/m16-codex-restore.md)."""
    if not token_command.strip():
        raise ValueError("token_command is empty")
    if mcp_tools:
        from cap_harbor.arms import ONTOLOGY_SERVER, ONTOLOGY_TOOLS

        if mcp_tools != ONTOLOGY_TOOLS or mcp_servers != trial_mcp(host, [ONTOLOGY_SERVER]):
            raise ValueError("unsupported Codex MCP tool scope")
    lines = [
        'model_provider = "cap_gateway"',
        'model_catalog_json = "/etc/codex/model-catalog.json"',
        "",
        "[model_providers.cap_gateway]",
        'name = "cap_gateway"',
        f"base_url = {json.dumps(f'{host.rstrip('/')}/ai-gateway/codex/v1')}",
        'wire_api = "responses"',
        "",
        "[model_providers.cap_gateway.auth]",
        'command = "sh"',
        f'args = ["-c", {json.dumps(token_command)}]',
        "refresh_interval_ms = 300000",
        "",
        "[analytics]",
        "enabled = false",
    ]
    mcp_helper = f'printf \'{{"Authorization":"Bearer %s"}}\' "$({token_command})"'
    for s in mcp_servers:
        name = str(s["name"])
        if not _CODEX_TABLE_KEY.fullmatch(name):
            raise ValueError(f"invalid Codex MCP server table key: {name!r}")
        if s.get("transport") == "stdio":
            command = str(s["command"])
            args_list = [str(a) for a in (s.get("args") or [])]
            lines += [
                "",
                f"[mcp_servers.{name}]",
                f"command = {json.dumps(command)}",
                f"args = {json.dumps(args_list)}",
                'default_tools_approval_mode = "approve"',
            ]
        else:
            url = str(s["url"])
            lines += [
                "",
                f"[mcp_servers.{name}]",
                f"url = {json.dumps(url)}",
                f"http_headers_helper = {json.dumps(mcp_helper)}",
            ]
            if mcp_tools:
                tools = mcp_tools.split(",")
                lines += [f"enabled_tools = {json.dumps(tools)}", 'default_tools_approval_mode = "prompt"']
                for tool in tools:
                    lines += ["", f"[mcp_servers.{name}.tools.{tool}]", 'approval_mode = "approve"']
            else:
                lines.append('default_tools_approval_mode = "approve"')
    rendered = "\n".join(lines) + "\n"
    tomllib.loads(rendered)
    return rendered


def codex_trial_requirements(tier_file: Path, mcp_servers: list[dict[str, Any]]) -> str:
    """Adapt policies/codex/<env>/requirements.toml for trials: keep every policy requirement intact and replace developer `ug`
    MCP identities with exact Streamable HTTP URL or offline stdio replay command identities (or an empty allowlist when none)."""
    if not tier_file.is_file():
        raise ValueError(f"{tier_file} is missing: has Terraform published policies/codex/<env> to the clients volume?")
    raw = tier_file.read_text(encoding="utf-8")
    tomllib.loads(raw)
    kept: list[str] = []
    skipping_mcp = False
    for line in raw.splitlines():
        if m := _TOML_HEADER.match(line):
            header = m.group(1).strip()
            skipping_mcp = header == "mcp_servers" or header.startswith("mcp_servers.")
            if skipping_mcp:
                continue
        elif skipping_mcp:
            continue
        kept.append(line)
    while kept and not kept[-1].strip():
        kept.pop()
    expected: dict[str, dict[str, dict[str, str]]] = {}
    if mcp_servers:
        for s in mcp_servers:
            name = str(s["name"])
            if not _CODEX_TABLE_KEY.fullmatch(name):
                raise ValueError(f"invalid Codex MCP server table key: {name!r}")
            if s.get("transport") == "stdio":
                command = str(s["command"])
                kept += ["", f"[mcp_servers.{name}.identity]", f"command = {json.dumps(command)}"]
                expected[name] = {"identity": {"command": command}}
            else:
                url = str(s["url"])
                kept += ["", f"[mcp_servers.{name}.identity]", f"url = {json.dumps(url)}"]
                expected[name] = {"identity": {"url": url}}
    else:
        kept += ["", "[mcp_servers]"]
    rendered = "\n".join(kept) + "\n"
    parsed = tomllib.loads(rendered)
    if (parsed.get("mcp_servers") or {}) != expected:
        raise ValueError("rendered Codex requirements.toml MCP allowlist mismatch")
    return rendered


_CODEX_STRIPPED_OTEL_KEYS = frozenset({"trace_exporter", "exporter", "endpoint"})


def _is_codex_stripped_otel_header(header: str) -> bool:
    for prefix in ("otel.trace_exporter", "otel.exporter", "otel.endpoint"):
        if header == prefix or header.startswith(f"{prefix}."):
            return True
    return False


def _is_codex_stripped_otel_key(section: str | None, key: str) -> bool:
    norm = key.strip()
    if section == "otel":
        head = norm.split(".", 1)[0].strip().strip('"').strip("'")
        return head in _CODEX_STRIPPED_OTEL_KEYS
    if section is None:
        parts = [p.strip().strip('"').strip("'") for p in norm.split(".")]
        return len(parts) >= 2 and parts[0] == "otel" and parts[1] in _CODEX_STRIPPED_OTEL_KEYS
    return False


def sanitize_codex_trial_config(raw: str) -> str:
    """Strip OTel trace/exporter/endpoint settings from a published Codex config.toml before trials see it (#147),
    while keeping `metrics_exporter = \"none\"` and all non-telemetry settings intact."""
    tomllib.loads(raw)
    kept: list[str] = []
    section: str | None = None
    skipping_table = False
    for line in raw.splitlines():
        if m := _TOML_HEADER.match(line):
            header = m.group(1).strip()
            section = header
            skipping_table = _is_codex_stripped_otel_header(header)
            if skipping_table:
                continue
        elif skipping_table:
            continue
        else:
            stripped = line.lstrip()
            if stripped and not stripped.startswith("#") and "=" in stripped:
                key_part = stripped.split("=", 1)[0]
                if _is_codex_stripped_otel_key(section, key_part):
                    continue
        kept.append(line)
    rendered = ("\n".join(kept).rstrip() + "\n") if kept else ""
    parsed = tomllib.loads(rendered)
    otel = parsed.get("otel")
    if isinstance(otel, dict):
        leaked = sorted(k for k in _CODEX_STRIPPED_OTEL_KEYS if k in otel)
        if leaked:
            raise ValueError(f"#147: sanitized Codex trial config.toml still contains otel keys: {leaked}")
    return rendered


def write_codex_trial_settings(
    out: Path,
    host: str,
    token_command: str,
    model_catalog: Path,
    mcp_servers: list[dict[str, str]],
    codex_config: Path | None = None,
    *,
    mcp_tools: str = "",
) -> Path:
    """Write Codex's trial managed_config.toml, snapshot model-catalog.json, and (when published) snapshot sanitized config.toml once for the run."""
    if not model_catalog.is_file():
        raise ValueError(f"{model_catalog} is missing: has Terraform published policies/codex/<env>/model-catalog.json?")
    catalog_bytes = model_catalog.read_bytes()
    catalog_obj = json.loads(catalog_bytes.decode("utf-8"))
    if not isinstance(catalog_obj, dict) or not isinstance(catalog_obj.get("models"), list):
        raise ValueError(f"{model_catalog} is not a Codex model catalog JSON object with a 'models' list")
    out.mkdir(parents=True, exist_ok=True)
    managed = codex_managed_config(host, token_command, mcp_servers, mcp_tools=mcp_tools)
    (out / "managed_config.toml").write_text(managed, encoding="utf-8")
    (out / "model-catalog.json").write_bytes(catalog_bytes)
    cfg_src = codex_config if codex_config is not None else (model_catalog.parent / "config.toml")
    if cfg_src.is_file():
        cfg_text = sanitize_codex_trial_config(cfg_src.read_text(encoding="utf-8"))
        (out / "config.toml").write_text(cfg_text, encoding="utf-8")
    return out


def write_codex_policy_tier(tier_dir: Path, out: Path, mcp_servers: list[dict[str, str]]) -> Path:
    """Snapshot and adapt the Codex policy tier's requirements.toml once for the run."""
    rendered = codex_trial_requirements(tier_dir / "requirements.toml", mcp_servers)
    out.mkdir(parents=True, exist_ok=True)
    (out / "requirements.toml").write_text(rendered, encoding="utf-8")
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


def _pack_artifacts_dir(artifacts_dir: Path, archive_path: Path) -> None:
    """Pack a trial's artifacts/ tree into a single gzip tarball: regular files and directories only, never following symlinks."""
    if not stat.S_ISDIR(os.lstat(artifacts_dir).st_mode):
        raise ValueError(f"{artifacts_dir} is not a real directory")
    with tarfile.open(archive_path, "w:gz") as tar:
        for dirpath, dirnames, filenames in os.walk(artifacts_dir, followlinks=False):
            dp = Path(dirpath)
            st_dir = os.lstat(dp)
            if not stat.S_ISDIR(st_dir.st_mode):
                dirnames[:] = []
                continue
            rel_dir = Path("artifacts") / dp.relative_to(artifacts_dir)
            tar.add(dp, arcname=rel_dir.as_posix(), recursive=False)
            dirnames[:] = [d for d in sorted(dirnames) if stat.S_ISDIR(os.lstat(dp / d).st_mode)]
            for fname in sorted(filenames):
                full = dp / fname
                st = os.lstat(full)
                if not stat.S_ISREG(st.st_mode):
                    continue
                tar.add(full, arcname=(rel_dir / fname).as_posix(), recursive=False)


def copy_out(src: Path, dest: Path, workers: int = 32, *, rollback: ExitStack | None = None) -> int:
    """Copy a run directory to the volume in parallel, packing each trial's artifacts/ into one artifacts.tar.gz first; dest must not exist yet.

    Must run after scrub() so every file inside artifacts/ is credential-scrubbed before packing.

    Each write to a volume is a round trip to cloud storage (~16-18 ops/s even at 32 workers). Packing each trial's artifacts/
    directory (which holds /app plus .git for separate-verifier tasks, ~750 files/trial on cap-kit) into a single tarball keeps
    copy_out under ~1-2 minutes instead of hitting the 7200 s task timeout.
    """
    if dest.exists():
        raise FileExistsError(dest)
    if not stat.S_ISDIR(os.lstat(src).st_mode):
        raise ValueError(f"{src} is not a real directory")

    dirs: list[Path] = []
    files: list[Path] = []
    artifact_dirs: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(src, followlinks=False):
        dp = Path(dirpath)
        if not stat.S_ISDIR(os.lstat(dp).st_mode):
            dirnames[:] = []
            continue
        rel = dp.relative_to(src)
        depth = 0 if rel == Path(".") else len(rel.parts)
        kept_dirs: list[str] = []
        for d in sorted(dirnames):
            child = dp / d
            if not stat.S_ISDIR(os.lstat(child).st_mode):
                continue
            if depth == 2 and d == "artifacts":
                if (dp / "artifacts.tar.gz").exists():
                    raise FileExistsError(dp / "artifacts.tar.gz")
                artifact_dirs.append(child)
                continue
            kept_dirs.append(d)
            dirs.append(child)
        dirnames[:] = kept_dirs
        for fname in sorted(filenames):
            full = dp / fname
            if stat.S_ISREG(os.lstat(full).st_mode):
                files.append(full)

    dest.mkdir(parents=True)
    if rollback is not None:
        # Only claim paths this invocation created, including a partial copy.
        rollback.callback(shutil.rmtree, dest)
    with tempfile.TemporaryDirectory(prefix="cap-pack-artifacts-") as tmp:
        tmp_dir = Path(tmp)
        tar_copies: list[tuple[Path, Path]] = []

        def _pack_one(idx_dir: tuple[int, Path]) -> tuple[Path, Path]:
            idx, adir = idx_dir
            local_tar = tmp_dir / f"artifacts-{idx}.tar.gz"
            _pack_artifacts_dir(adir, local_tar)
            dest_tar = dest / adir.relative_to(src).parent / "artifacts.tar.gz"
            return local_tar, dest_tar

        with ThreadPoolExecutor(workers) as pool:
            if artifact_dirs:
                tar_copies = list(pool.map(_pack_one, enumerate(artifact_dirs)))
            for d_depth in sorted({len(d.parts) for d in dirs}):
                list(pool.map(lambda d: (dest / d.relative_to(src)).mkdir(), [d for d in dirs if len(d.parts) == d_depth]))
            file_copies = [(path, dest / path.relative_to(src)) for path in files] + tar_copies
            list(pool.map(lambda pair: shutil.copyfile(pair[0], pair[1]), file_copies))
    return len(file_copies)


_READER_SANDBOX_NAME = re.compile(rb"harbor-(?:trial-)?[0-9a-f]{32}(?![0-9a-f])")


def scrub(root: Path, *secrets: str, reader: bool = False) -> int:
    # Read each artifact once even with two readers and multiple canary values.
    needles = sorted({s.encode() for s in secrets if s}, key=len, reverse=True)
    if not needles and not reader:
        return 0
    changed = 0
    for path in root.rglob("*"):
        if reader and _READER_SANDBOX_NAME.search(os.fsencode(path.name)):
            raise ValueError("Private Sandbox identifier in output path")
        if path.is_symlink() or not path.is_file():
            continue
        data = path.read_bytes()
        if reader and b"harbor-" in data:
            data, redactions = _READER_SANDBOX_NAME.subn(b"<redacted>", data)
        else:
            redactions = 0
        if redactions or any(n in data for n in needles):
            for n in needles:
                data = data.replace(n, b"<redacted>")
            path.write_bytes(data)
            changed += 1
    return changed


# How long an arm waits for the arm before it to cache the run's tasks (its job folder's lock.json). Harbor's task cache is a fixed path
# (~/.cache/harbor/tasks) and a download extracts into it without a lock, so two Harbor processes must never download at once: Job.create
# caches every task before Job.run writes config.json and lock.json, and before any trial (harbor job.py:187, :1117-1119, :1148), so the
# next arm starts only on that file. Local-task suites cache in seconds; registry-dataset suites allow up to MAX_DATASET_ARMS arms and rely
# on this stagger to serialize the first arm's registry download.
STAGGER_CAP_SEC = 600.0
STAGGER_POLL_SEC = 2.0


@dataclass
class ArmPlan:
    """One arm's Harbor process: its own output folder, and the command, drop-ins and components it runs with."""
    arm: object  # cap_harbor.arms.Arm (imported from --code-dir at run time)
    local_out: Path
    cmd: list[str]
    settings_dirs: list[str]
    agent_kwargs: list[str]
    skill_dirs: list[Path]
    mcp: list[str]
    # Harbor's output, for a run with candidates: several Harbor processes would interleave in the task output.
    log: Path | None = None
    prefix: str = ""
    # The arms' copies share the volume's throughput (about 16 operations a second at 32 workers, copy_out), so they share the workers.
    copy_workers: int = 32
    # Out-of-tree local wheelhouse snapshot (staged outside local_out so copy_out never exports private wheels to harbor_runs/).
    wheelhouse_snapshot: Path | None = None
    verify_codex_sql: bool = False
    controlled_query: bool = False


@dataclass
class ArmOutcome:
    returncode: int = 0
    resumed: int = 0
    mismatches: list[str] = field(default_factory=list)
    error: str = ""  # not started, or it raised: nothing of it is recorded


def cleanup_wheelhouse_snapshots(plans: Sequence[ArmPlan]) -> int:
    """Remove temporary out-of-tree BYO wheelhouse snapshots after provenance labels are recorded.

    Attempts deletion of every owned snapshot even if an earlier removal fails, verifies each directory is gone
    before counting it removed, and raises RuntimeError if any owned snapshot could not be deleted.
    """
    removed = 0
    errors: list[str] = []
    for plan in plans:
        snap = getattr(plan, "wheelhouse_snapshot", None)
        if snap is None or not snap.exists():
            continue
        try:
            shutil.rmtree(snap)
        except OSError as exc:
            errors.append(f"{snap}: {exc}")
            continue
        if snap.exists():
            errors.append(f"{snap}: still exists after rmtree")
            continue
        removed += 1
    if errors:
        raise RuntimeError("failed to clean up BYO wheelhouse snapshot(s): " + "; ".join(errors))
    return removed


def suite_problem(code_dir: str, suite: str) -> str | None:
    """Why --suite can't run, or None: it's the shortest relative path from evals/harbor to a release suite or an own-work suite, with no
    scheme (Harbor's -c fetches a URL), on a checkout install as with a change set; the file is there under the kit, with no link on its
    way; and it's plain YAML (cap_harbor.plain_yaml, the check binding what cap-deploy's text scan approved)."""
    if not suite or ":" in suite or suite.startswith("/") or "\\" in suite:
        return f"{suite!r} is a relative path from evals/harbor, with no scheme"
    resolved = posixpath.normpath(posixpath.join("evals/harbor", suite))
    if suite != (plain := posixpath.relpath(resolved, "evals/harbor")):
        return f"{suite!r} isn't written plainly: write {plain!r}"
    release = resolved.startswith(SUITE_ROOTS) and resolved.endswith(".yaml") and not resolved.endswith(".profile.yaml")
    if not (release or OWN_SUITE.fullmatch(resolved)):
        return f"{suite!r} resolves to {resolved}, which is neither a release suite ({', '.join(SUITE_ROOTS)}) nor " \
               "evals/harbor/envs/<env>/suites/<name>.yaml"
    kit, path = Path(code_dir).parent.parent, Path(code_dir) / suite
    for p in [path, *path.parents]:
        if p == kit:
            break
        if p.is_symlink():
            return f"{suite!r}: {p} is a link"
    if not path.is_file():
        return f"{suite!r} isn't a file under {code_dir}"
    if code_dir not in sys.path:
        sys.path.insert(0, code_dir)
    from cap_harbor import plain_yaml

    if found := plain_yaml.problems(path.read_text()):
        return f"{suite!r} isn't plain YAML: " + "; ".join(found)
    return None


def dataset_source(code_dir: str, suite: str | None, dataset: str | None) -> bool:
    """Whether the run's tasks come from a registry dataset: --dataset, or a suite with datasets (the calibrated default)."""
    if dataset:
        return True
    if not suite:
        return False
    import yaml

    return bool((yaml.safe_load((Path(code_dir) / suite).read_text()) or {}).get("datasets"))


CANARY_SENTINEL = "__CAP_CANARY_RUNTIME_SECRET__"
CANARY_SECRET_FILES = ("tests/access-code.txt", "tests/expected-anchor.txt")


def _task_name_and_category(task_dir: Path) -> tuple[str, str]:
    toml_path = task_dir / "task.toml"
    if not toml_path.is_file():
        return task_dir.name, ""
    try:
        doc = tomllib.loads(toml_path.read_text(encoding="utf-8"))
    except Exception:
        return task_dir.name, ""
    meta = doc.get("metadata") if isinstance(doc, dict) else None
    task_section = doc.get("task") if isinstance(doc, dict) else None
    name = (task_section.get("name") if isinstance(task_section, dict) else None) or task_dir.name
    category = (meta.get("category") if isinstance(meta, dict) else None) or ""
    return str(name), str(category)


def _is_canary_task(task_dir: Path, profile: dict | None, canaries_fn) -> tuple[bool, str]:
    name, category = _task_name_and_category(task_dir)
    if profile and canaries_fn and name in canaries_fn(profile, [name]):
        return True, name
    if category == "canary":
        return True, name
    for rel in CANARY_SECRET_FILES:
        p = task_dir / rel
        if p.is_file() and CANARY_SENTINEL in p.read_text(encoding="utf-8", errors="replace"):
            return True, name
    return False, name


def preflight_mcp_cassettes(
    code_dir: Path,
    *,
    suite: str | None = None,
    task_path: str | None = None,
    cassettes_dir: str | Path | None = None,
    agent: str = "claude-code",
    now=None,
) -> list[tuple[str, str]]:
    """Fail closed BEFORE launching Harbor if any task references an unsupported harness or missing/expired cassette.

    Returns list of `(task_name, cassette_sha256)` verified ready for replay.
    """
    import yaml
    from cap_harbor import mcp_extract
    from cap_harbor.databricks_sandbox import task_mcp_replay_metadata

    task_dirs: list[Path] = []
    if task_path:
        p = Path(task_path).resolve()
        if p.is_dir():
            task_dirs.append(p)
    elif suite:
        suite_file = Path(code_dir) / suite
        if suite_file.is_file():
            doc = yaml.safe_load(suite_file.read_text(encoding="utf-8")) or {}
            if isinstance(doc, dict) and isinstance(doc.get("tasks"), list):
                for entry in doc["tasks"]:
                    if isinstance(entry, dict) and isinstance(entry.get("path"), str):
                        p = (Path(code_dir) / entry["path"]).resolve()
                        if p.is_dir():
                            task_dirs.append(p)

    # Registry dataset tasks (`datasets:` with no local `path`) skip this local preflight and are
    # verified per-trial inside DatabricksSandboxEnvironment._install_mcp_replay.
    verified: list[tuple[str, str]] = []
    cdir = Path(cassettes_dir) if cassettes_dir else None
    for tdir in task_dirs:
        sha, _ = task_mcp_replay_metadata(tdir / "environment")
        if not sha:
            continue
        if agent not in ("claude-code", "codex"):
            raise RuntimeError(
                f"MCP replay cassettes are supported only on harnesses with managed MCP config "
                f"(claude-code, codex), not {agent!r} (task {tdir.name!r})"
            )
        if cdir is None:
            raise RuntimeError(
                f"MCP replay cassette required for task {tdir.name!r} ({sha[:12]}), "
                "but --mcp-cassettes-dir is not set"
            )
        doc, status = mcp_extract.load_cassette_for_task(cdir, sha, now=now)
        if doc is None or status != "ok":
            raise RuntimeError(
                f"recorded sessions older than 30 days are deleted; record again "
                f"(task {tdir.name!r}, cassette {sha[:12]}: {status})"
            )
        verified.append((tdir.name, sha))
    return verified


def synthetic_contract_control(a, labels):
    """Only an unscored, single-task format control can run without a reference."""
    return bool(a.task_path and not (a.suite or a.dataset or a.results_table or a.arms or labels)
                and a.agent in ("oracle", "nop") and a.attempts == 1 and a.n_concurrent == 1
                and a.shipped_components == "none" and not a.rerun_excluded)


def stage_canaries(
    code_dir: Path,
    *,
    suite: str | None = None,
    task_path: str | None = None,
    profile: dict | None = None,
    agent: str = "claude-code",
    protected: bool = False,
) -> tuple[Path | None, str | None, str | None, dict[str, str]]:
    """Stage canary tasks into a private 0700 temp directory outside /tmp/harbor-jobs with a fresh per-run 32-hex secret.

    The secret is injected ONLY into verifier files (`tests/access-code.txt` or `tests/expected-anchor.txt`), and into
    `solution/solve.sh` ONLY when `agent == "oracle"` (for all real agents, `solution/solve.sh` gets `UNAVAILABLE`).
    Returns `(stage_dir, staged_suite_path, staged_task_path, secrets_by_task_name)`. Caller removes `stage_dir` in finally."""
    import yaml

    canaries_fn = None
    if profile:
        try:
            from gate import canaries_of
            canaries_fn = canaries_of
        except Exception:
            canaries_fn = None

    def _stage_one(src_dir: Path, stage_root: Path, slug: str) -> tuple[Path, str, str]:
        dst = stage_root / slug
        shutil.copytree(src_dir, dst, symlinks=False)
        token_hex = secrets.token_hex(16)
        for rel in CANARY_SECRET_FILES:
            p = dst / rel
            if p.is_file():
                p.write_text(f"{token_hex}\n", encoding="utf-8")
        solve_sh = dst / "solution" / "solve.sh"
        if solve_sh.is_file():
            raw = solve_sh.read_text(encoding="utf-8")
            replacement = token_hex if agent == "oracle" else "UNAVAILABLE"
            if CANARY_SENTINEL in raw:
                solve_sh.write_text(raw.replace(CANARY_SENTINEL, replacement), encoding="utf-8")
            elif agent != "oracle":
                solve_sh.write_text("#!/bin/bash\necho UNAVAILABLE > /app/answer.txt\n", encoding="utf-8")
            os.chmod(solve_sh, 0o755)
        name, _ = _task_name_and_category(src_dir)
        return dst, name, token_hex

    def check_grade(task):
        # A public contract alone cannot grade an answer. A standalone run
        # of this installed suite would otherwise record format as accuracy.
        config = task / "task.toml"
        if config.is_file():
            raw = config.read_text(encoding="utf-8")
            if "studio_answer_" in raw and not protected:
                raise ValueError("Use the sealed first readout with its approved readers and private reference.")

    if task_path:
        src = Path(task_path).resolve()
        check_grade(src)
        is_canary, _ = _is_canary_task(src, profile, canaries_fn)
        if not is_canary:
            return None, suite, task_path, {}
        stage_dir = Path(tempfile.mkdtemp(prefix="cap-canary-stage-"))
        try:
            os.chmod(stage_dir, 0o700)
            dst, name, tok = _stage_one(src, stage_dir, src.name)
            return stage_dir, suite, str(dst), {name: tok}
        except Exception:
            shutil.rmtree(stage_dir, ignore_errors=True)
            raise

    if not suite:
        return None, suite, task_path, {}

    suite_file = Path(code_dir) / suite
    if not suite_file.is_file():
        return None, suite, task_path, {}
    doc = yaml.safe_load(suite_file.read_text(encoding="utf-8")) or {}
    if not isinstance(doc, dict) or not isinstance(doc.get("tasks"), list):
        return None, suite, task_path, {}

    canary_indices: list[int] = []
    resolved_paths: list[Path | None] = []
    for idx, entry in enumerate(doc["tasks"]):
        if isinstance(entry, dict) and isinstance(entry.get("path"), str):
            p = (Path(code_dir) / entry["path"]).resolve()
            resolved_paths.append(p)
            if p.is_dir():
                check_grade(p)
                is_canary, _ = _is_canary_task(p, profile, canaries_fn)
                if is_canary:
                    canary_indices.append(idx)
        else:
            resolved_paths.append(None)

    if not canary_indices:
        return None, suite, task_path, {}

    stage_dir = Path(tempfile.mkdtemp(prefix="cap-canary-stage-"))
    try:
        os.chmod(stage_dir, 0o700)
        staged_tasks = []
        secrets_by_task: dict[str, str] = {}
        canary_set = set(canary_indices)
        for idx, entry in enumerate(doc["tasks"]):
            if idx in canary_set and resolved_paths[idx] is not None:
                src = resolved_paths[idx]
                dst, name, tok = _stage_one(src, stage_dir, f"canary-{idx}-{src.name}")
                secrets_by_task[name] = tok
                staged_tasks.append({**entry, "path": str(dst)})
            elif isinstance(entry, dict) and isinstance(entry.get("path"), str) and resolved_paths[idx] is not None:
                staged_tasks.append({**entry, "path": str(resolved_paths[idx])})
            else:
                staged_tasks.append(entry)
        staged_doc = {**doc, "tasks": staged_tasks}
        staged_suite = stage_dir / "suite.yaml"
        staged_suite.write_text(yaml.safe_dump(staged_doc, sort_keys=False), encoding="utf-8")
        return stage_dir, str(staged_suite), task_path, secrets_by_task
    except BaseException:
        shutil.rmtree(stage_dir, ignore_errors=True)
        raise


def plan_arm(a, arm, mcp: list[str], skill_dirs: list[Path], with_tier: bool, host: str, token_command: str, n_arms: int,
             *, suite_override: str | None = None, task_path_override: str | None = None) -> ArmPlan:
    """An arm's Harbor command, with its drop-ins written under its own /tmp/harbor-jobs/<run id>."""
    multi = n_arms > 1
    local_out = Path("/tmp/harbor-jobs") / arm.run_id
    arm_agent = (getattr(arm, "agent", "") or a.agent).strip()
    settings_dirs = [*a.claude_settings]
    # Policy-tier agent kwargs (e.g. Claude Code permission_mode=dontAsk / allowed_tools=...) apply to claude-code, not BYO command.
    agent_kwargs = [*a.agent_kwarg, *(a.policy_tier_kwarg if (with_tier and arm_agent != "command") else [])]
    extra_eks: list[str] = []
    native = arm.native_settings() if hasattr(arm, "native_settings") else {}
    if native:
        from cap_harbor import native_study

        if not with_tier or n_arms != 2 or mcp != list(arm.mcp_servers) or skill_dirs:
            raise ValueError("unexpected native study components or policy tier")
        if arm_agent == "claude-code":
            agent_kwargs = native_study.claude_tools(agent_kwargs, arm.mcp_tools)
        extra_eks += [f"{k}={json.dumps(v)}" for k, v in native.items()]
    if arm_agent == "codex":
        trial_servers = trial_mcp(host, mcp)
        codex_cfg_arg = Path(a.codex_config) if getattr(a, "codex_config", None) else None
        codex_out = write_codex_trial_settings(
            local_out / "codex-settings",
            host,
            token_command,
            Path(a.codex_model_catalog),
            trial_servers,
            codex_config=codex_cfg_arg,
            mcp_tools=native.get("mcp_tools", ""),
        )
        settings_dirs.append(str(codex_out))
        extra_eks += [
            f"codex_managed_config={codex_out / 'managed_config.toml'}",
            f"codex_model_catalog={codex_out / 'model-catalog.json'}",
        ]
        if (codex_out / "config.toml").is_file():
            extra_eks.append(f"codex_config={codex_out / 'config.toml'}")
        if with_tier:
            tier_out = write_codex_policy_tier(Path(a.policy_tier), local_out / "codex-policy-tier", trial_servers)
            settings_dirs.append(str(tier_out))
            extra_eks.append(f"codex_requirements={tier_out / 'requirements.toml'}")
        else:
            agent_kwargs.append("bypass_sandbox=true")
    else:
        if with_tier:
            settings_dirs.append(str(copy_settings(Path(a.policy_tier), local_out / "policy-tier")))
        if arm_agent == "claude-code" or (arm_agent == "command" and getattr(a, "developer_settings", None)):
            settings_out = write_trial_settings(Path(a.developer_settings), local_out / "trial-settings", token_command,
                                                tuple(mcp_name(f) for f in mcp), model=arm.model.split("/", 1)[-1])
            settings_dirs.insert(0, str(settings_out))
        arm_dropins = (getattr(arm, "claude_dropins_dir", "") or (getattr(a, "claude_dropins_dir", "") if arm_agent == a.agent else "") or "").strip()
        if arm_dropins:
            from cap_harbor.databricks_sandbox import validate_claude_dropins_dir

            validated_dropins = validate_claude_dropins_dir(Path(arm_dropins))
            dropins_out = local_out / "claude-dropins"
            dropins_out.mkdir(parents=True, exist_ok=True)
            for src in validated_dropins:
                shutil.copy2(src, dropins_out / src.name)
            extra_eks.append(f"claude_dropins_dir={dropins_out}")
    if native:
        native_study.validate_settings(arm_agent, settings_dirs)
        if arm_agent == "claude-code":
            native_study.write_claude_permissions(settings_out, agent_kwargs)
    wh_snap: Path | None = None
    try:
        if arm_agent == "command":
            from cap_harbor.command_agent import (
                resolve_local_wheelhouse_dir,
                validate_command_argv,
                validate_config_dir,
                validate_env_allowlist,
                validate_requirements_lock,
                validate_wheelhouse_dir,
            )

            same_top = arm_agent == a.agent
            raw_argv = (getattr(arm, "command_argv_json", "") or (getattr(a, "command_argv_json", "") if same_top else "") or "").strip()
            norm_argv = validate_command_argv(raw_argv)
            # Harbor CLI `parse_kwargs` runs `json.loads()` on every `--ak` value, so JSON-encode every string kwarg
            # (including the JSON string `command_argv_json`, paths, and hex digests) to guarantee an exact `str` round-trip.
            agent_kwargs.append(f"command_argv_json={json.dumps(json.dumps(norm_argv, separators=(',', ':')))}")
            arm_reqs = (getattr(arm, "command_setup_requirements", "") or (getattr(a, "command_setup_requirements", "") if same_top else "") or "").strip()
            if arm_reqs:
                req_src = Path(arm_reqs)
                if not req_src.is_file():
                    raise ValueError(f"--command-setup-requirements does not exist: {req_src}")
                validate_requirements_lock(req_src.read_text(encoding="utf-8"))
                local_out.mkdir(parents=True, exist_ok=True)
                req_snap = local_out / "byo-requirements.lock"
                shutil.copy2(req_src, req_snap)
                agent_kwargs.append(f"setup_requirements_file={json.dumps(str(req_snap))}")
            arm_links = (getattr(arm, "command_pip_find_links", "") or (getattr(a, "command_pip_find_links", "") if same_top else "") or "").strip()
            if arm_links:
                if not arm_reqs:
                    raise ValueError("--command-pip-find-links requires --command-setup-requirements")
                local_wh = resolve_local_wheelhouse_dir(arm_links)
                if local_wh is not None:
                    wh_files, src_digest = validate_wheelhouse_dir(local_wh)
                    # Stage outside local_out (Harbor's -o dir) using a fixed-prefix 0700 mkdtemp dir (O_EXCL; collision-proof,
                    # no untrusted run_id in the prefix) so copy_out never exports private wheels and concurrent runs never collide.
                    BYO_WHEELHOUSE_STAGING_ROOT.mkdir(parents=True, exist_ok=True)
                    wh_snap = Path(tempfile.mkdtemp(prefix="byo-wheelhouse-", dir=str(BYO_WHEELHOUSE_STAGING_ROOT)))
                    for src, rel, _ in wh_files:
                        dst = wh_snap / rel
                        shutil.copy2(src, dst)
                    _, snap_digest = validate_wheelhouse_dir(wh_snap)
                    if snap_digest != src_digest:
                        raise ValueError(f"wheelhouse changed during staging ({local_wh}): {src_digest} -> {snap_digest}")
                    agent_kwargs.append(f"pip_find_links={json.dumps(str(wh_snap))}")
                    agent_kwargs.append(f"wheelhouse_digest={json.dumps(snap_digest)}")
                else:
                    agent_kwargs.append(f"pip_find_links={json.dumps(arm_links)}")
            # Never expose allow_apt_venv on candidate arms from --arms: opt-in applies only to single-arm / top-level current CLI.
            if (not multi or arm.name == "current") and getattr(a, "command_allow_apt_venv", False):
                if arm_links:
                    raise ValueError("--command-allow-apt-venv cannot be combined with --command-pip-find-links")
                agent_kwargs.append("allow_apt_venv=true")
                print(
                    f"[{arm.name}] WARNING: --command-allow-apt-venv enabled (explicit non-gated opt-in; "
                    "unpinned python3-venv apt install allowed if image lacks venv/uv/pip)"
                )
            arm_cfg_dir = (getattr(arm, "command_config_dir", "") or (getattr(a, "command_config_dir", "") if same_top else "") or "").strip()
            if arm_cfg_dir:
                cfg_src = Path(arm_cfg_dir)
                cfg_files = validate_config_dir(cfg_src)
                cfg_snap = local_out / "byo-config"
                for src, rel in cfg_files:
                    dst = cfg_snap / rel
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src, dst)
                agent_kwargs.append(f"config_dir={json.dumps(str(cfg_snap))}")
            arm_env_raw = getattr(arm, "command_env_allowlist", None) or (getattr(a, "command_env_allowlist", None) if same_top else None)
            if arm_env_raw:
                env_map = validate_env_allowlist(list(arm_env_raw))
                if env_map:
                    agent_kwargs.append(
                        f"env_allowlist={json.dumps([f'{k}={v}' for k, v in sorted(env_map.items())], separators=(',', ':'))}"
                    )
        if getattr(a, "mcp_cassettes_dir", ""):
            extra_eks.append(f"mcp_cassettes_dir={a.mcp_cassettes_dir}")
        extra_eks += [f"trial_run_id={arm.run_id}", f"trial_arm={arm.name}"]
        arm_subagents = (getattr(arm, "subagents_dir", "") or (getattr(a, "subagents_dir", "") if arm_agent == a.agent else "") or "").strip()
        if arm_subagents:
            if arm_agent != "claude-code":
                raise ValueError(f"--subagents-dir is supported only for claude-code, not {arm_agent!r}")
            from cap_harbor.databricks_sandbox import validate_claude_subagents_dir

            validated_subagents = validate_claude_subagents_dir(Path(arm_subagents))
            subagents_out = local_out / "claude-subagents"
            subagents_out.mkdir(parents=True, exist_ok=True)
            for src in validated_subagents:
                shutil.copy2(src, subagents_out / src.name)
            extra_eks.append(f"claude_subagents_dir={subagents_out}")
        arm_instructions = (
            getattr(arm, "instructions_file", "")
            or (getattr(a, "claude_instructions_file", "") if arm_agent == a.agent else "")
            or ""
        ).strip()
        if arm_instructions:
            if arm_agent != "claude-code":
                raise ValueError(f"--claude-instructions-file is supported only for claude-code, not {arm_agent!r}")
            from cap_harbor.databricks_sandbox import validate_claude_instructions_file

            validated_instr = validate_claude_instructions_file(Path(arm_instructions))
            instr_dir = local_out / "claude-instructions"
            instr_dir.mkdir(parents=True, exist_ok=True)
            instr_snap = instr_dir / "CLAUDE.md"
            shutil.copy2(validated_instr, instr_snap)
            extra_eks.append(f"claude_instructions_file={instr_snap}")
        component_args = [arg for d in skill_dirs for arg in ("--skill", str(d))]
        if mcp:
            component_args += ["--ek", f"mcp_servers={json.dumps(trial_mcp(host, mcp))}"]
            if arm_agent == "claude-code" and not native:
                # The standard tier's dontAsk mode runs only the tools it lists; trial-settings/57-trial-mcp.json allows the servers themselves.
                extra = ",".join(f"mcp__{mcp_name(f)}" for f in mcp)
                agent_kwargs = [f"{kv},{extra}" if kv.startswith("allowed_tools=") else kv for kv in agent_kwargs]
        # Trials export no live traces (M16): an agent under test could read or forge them, and every signal the kit uses comes from
        # Harbor's saved trajectory (integrity, quality, results) and the gateway's own usage and trace tables.
        effective_suite = suite_override if suite_override is not None else a.suite
        effective_task_path = task_path_override if task_path_override is not None else getattr(a, "task_path", None)
        if effective_suite:
            source = ["-c", effective_suite]
        elif a.dataset:
            source = ["-d", a.dataset, *[arg for name in a.include for arg in ("-i", name)]]
        elif effective_task_path:
            source = ["-p", effective_task_path]
        else:
            source = ["-t", a.task]
        harbor_agent = (
            CAP_CODEX_AGENT_PATH
            if arm_agent == "codex"
            else CAP_COMMAND_AGENT_PATH
            if arm_agent == "command"
            else arm_agent
        )
        cmd = [
            *HARBOR, "run", "-y", *source, "-a", harbor_agent, "-m", arm.model,
            # terminus-2 and command (BYO) install no fixed npm/pip CLI version via --ak version=...
            *([] if arm_agent in ("terminus-2", "command") else ["--ak", f"version={a.agent_version}"]),
            *[arg for kv in agent_kwargs for arg in ("--ak", kv)],
            "-k", str(a.attempts), "-n", str(a.n_concurrent),
            "-e", "cap_harbor.databricks_sandbox:DatabricksSandboxEnvironment", "-o", str(local_out),
            *component_args,
        ]
        if a.image_schema:
            cmd += ["--ek", f"image_schema={a.image_schema}"]
        if settings_dirs and arm_agent != "codex":
            cmd += ["--ek", f"claude_settings_dirs={':'.join(settings_dirs)}"]
        for ek in extra_eks:
            cmd += ["--ek", ek]
        return ArmPlan(arm, local_out, cmd, settings_dirs, agent_kwargs, skill_dirs, list(mcp),
                       log=local_out / "harbor.log" if multi else None, prefix=f"[{arm.name}] " if multi else "",
                       copy_workers=32 // n_arms, wheelhouse_snapshot=wh_snap)
    except BaseException:
        if wh_snap is not None and wh_snap.exists():
            try:
                shutil.rmtree(wh_snap)
            except OSError as cleanup_exc:
                print(
                    f"WARNING: failed to clean up BYO wheelhouse snapshot {wh_snap}: {cleanup_exc}",
                    file=sys.stderr,
                )
            else:
                if wh_snap.exists():
                    print(
                        f"WARNING: failed to clean up BYO wheelhouse snapshot {wh_snap}: still exists after rmtree",
                        file=sys.stderr,
                    )
        raise


_EPHEMERAL_AGENT_KWARG_PREFIXES = ("setup_requirements_file=", "config_dir=")


def wheelhouse_digest(raw_links: str) -> str | None:
    """Deterministic SHA-256 over sorted `(relpath_posix, file_sha256)` of a local/Volume wheelhouse directory.

    Returns None when `raw_links` is empty, a remote URL, not an existing directory, or contains no regular files.
    Refuses symlinks inside the wheelhouse directory so hashed bytes always match staged wheel bytes.
    """
    from cap_harbor.command_agent import resolve_local_wheelhouse_dir, validate_wheelhouse_dir

    root = resolve_local_wheelhouse_dir(raw_links)
    if root is None or not root.is_dir():
        return None
    try:
        _, digest_hex = validate_wheelhouse_dir(root)
    except ValueError as exc:
        if "wheelhouse directory is empty" in str(exc):
            return None
        raise
    return digest_hex


def arm_config(a, plan: ArmPlan, digest) -> dict:
    """What an arm runs, for its digest in the manifest and excluded-trial resume guard."""
    # Ephemeral per-run_id snapshot paths (`setup_requirements_file=`, `config_dir=`, and local `pip_find_links=`)
    # are hashed by content below; stripping them from `agent_kwargs` keeps `arm_config` deterministic across run_ids.
    arm_agent = (getattr(plan.arm, "agent", "") or getattr(a, "agent", "")).strip()
    byo_wh_snap = plan.wheelhouse_snapshot
    has_wh_snap = byo_wh_snap is not None and byo_wh_snap.is_dir()
    ephemeral_prefixes = (
        (*_EPHEMERAL_AGENT_KWARG_PREFIXES, "pip_find_links=")
        if has_wh_snap
        else _EPHEMERAL_AGENT_KWARG_PREFIXES
    )
    stable_kwargs = [kv for kv in plan.agent_kwargs if not kv.startswith(ephemeral_prefixes)]
    cfg = {
        "agent": arm_agent,
        "agent_version": "" if arm_agent in ("terminus-2", "command") else getattr(a, "agent_version", ""),
        "model": plan.arm.model,
        "variant": plan.arm.variant,
        "agent_kwargs": stable_kwargs,
        "skills": digest(plan.skill_dirs),
        "mcp_servers": plan.mcp,
        "settings": digest([Path(d) for d in plan.settings_dirs]),
        **(plan.arm.native_settings() if hasattr(plan.arm, "native_settings") else {}),
    }
    subagents_snap = plan.local_out / "claude-subagents"
    if subagents_snap.is_dir():
        cfg["subagents"] = digest([subagents_snap])
    instructions_snap = plan.local_out / "claude-instructions"
    if instructions_snap.is_dir():
        cfg["instructions"] = digest([instructions_snap])
    dropins_snap = plan.local_out / "claude-dropins"
    if dropins_snap.is_dir():
        cfg["claude_dropins"] = digest([dropins_snap])
    byo_cfg_snap = plan.local_out / "byo-config"
    if byo_cfg_snap.is_dir():
        cfg["byo_config"] = digest([byo_cfg_snap])
    byo_req_snap = plan.local_out / "byo-requirements.lock"
    if byo_req_snap.is_file():
        cfg["byo_requirements"] = digest([byo_req_snap])
    if arm_agent == "command":
        if has_wh_snap and byo_wh_snap is not None:
            wh_digest = wheelhouse_digest(str(byo_wh_snap))
            if wh_digest:
                cfg["byo_wheelhouse"] = wh_digest
        else:
            byo_links = ""
            for kv in stable_kwargs:
                if kv.startswith("pip_find_links="):
                    raw_links = kv.split("=", 1)[1].strip()
                    if raw_links.startswith('"'):
                        try:
                            decoded = json.loads(raw_links)
                            if isinstance(decoded, str):
                                raw_links = decoded.strip()
                        except ValueError:
                            pass
                    byo_links = raw_links
                    break
            if not byo_links:
                same_top = arm_agent == (getattr(a, "agent", "") or "").strip()
                byo_links = (
                    getattr(plan.arm, "command_pip_find_links", "")
                    or (getattr(a, "command_pip_find_links", "") if same_top else "")
                    or ""
                ).strip()
            if byo_links:
                wh_digest = wheelhouse_digest(byo_links)
                if wh_digest:
                    cfg["byo_wheelhouse"] = wh_digest
    if "allow_apt_venv=true" in stable_kwargs:
        cfg["byo_allow_apt_venv"] = True
    return cfg


def arm_runtime_config_digest(cfg: Mapping[str, Any]) -> str:
    """Canonical SHA-256 of an arm's runtime configuration excluding `variant`.

    Excluding `variant` ensures a true A/A control arm (identical runtime setup, differing only in `variant`
    to keep its gate slot distinct) matches `current`, while any runtime artifact or configuration change
    (BYO wheelhouse, requirements lockfile, config dir, argv, env allowlist, skills, MCPs, settings, model)
    produces a distinct `arm_config_digest`.
    """
    from cap_harbor import arms as arms_

    return arms_.digest({k: v for k, v in cfg.items() if k != "variant"})


def build_arm_provenance_labels(a, plan: ArmPlan, digest) -> dict[str, str]:
    """Zero-schema-change artifact provenance labels written to every arm's `harbor_trials.labels`."""
    cfg = arm_config(a, plan, digest)
    out: dict[str, str] = {"arm_config_digest": arm_runtime_config_digest(cfg)}
    for key in ("runtime_image", "sdk_package", "absent_sdk_package", "mcp_tools"):
        if key in cfg:
            out[key] = cfg[key]
    if "reader_pair" in cfg:
        out["study_reader_pair"] = cfg["reader_pair"]
    if (getattr(a, "study_run_kind", "") == "measurement" and a.shipped_components == "none"
            and len(plan.skill_dirs) == 1 and len(plan.arm.skills) == 1):
        from cap_harbor.study_receipts import VERSIONED_SKILL

        requested = plan.arm.skills[0]
        if match := VERSIONED_SKILL.fullmatch(requested):
            from harbor.skills import compute_skill_digest

            root = Path(a.skills_root) / requested
            source = root / match[1]
            if (root != plan.skill_dirs[0] or not (source / "SKILL.md").is_file()
                    or source.resolve() != Path(a.skills_root).resolve() / requested / match[1]
                    or any(p.is_symlink() for p in source.rglob("*"))):
                raise ValueError("cannot bind the selected study skill to its installed version")
            out.update(study_skill_path=requested, study_skill_digest=compute_skill_digest(source))
    if cfg.get("agent") == "command":
        if "byo_requirements" in cfg:
            out["byo_requirements_digest"] = str(cfg["byo_requirements"])
            out["byo_artifact_pinning"] = "requirements_hashes"
        else:
            out["byo_artifact_pinning"] = "unpinned"
            out["byo_artifact_warning"] = "unpinned: no command_setup_requirements (--require-hashes) lockfile"
        if "byo_config" in cfg:
            out["byo_config_digest"] = str(cfg["byo_config"])
        if "byo_wheelhouse" in cfg:
            out["byo_wheelhouse_digest"] = str(cfg["byo_wheelhouse"])
    return out


def run_arms(plans: list[ArmPlan], run_one, cap: float | None = None, poll: float | None = None) -> dict[str, ArmOutcome]:
    """Every arm's Harbor process at once, each started only once the one before it has cached the tasks (its lock.json). If that arm
    exits without one, or the cap passes, the arms after it never start: the next download could race it. Each arm finishes (re-run,
    scrub, copy to the volume) as soon as its own process exits."""
    if len(plans) == 1:
        # A single run, inline as before arms: an exception or an interrupt reaches the task as it always did.
        return {plans[0].arm.name: run_one(plans[0])}
    cap = STAGGER_CAP_SEC if cap is None else cap
    poll = STAGGER_POLL_SEC if poll is None else poll

    def guarded(plan: ArmPlan) -> ArmOutcome:
        try:
            return run_one(plan)
        except Exception:
            traceback.print_exc()
            return ArmOutcome(returncode=1, error="raised (traceback above)")

    outcomes: dict[str, ArmOutcome] = {}
    with ThreadPoolExecutor(max_workers=len(plans)) as pool:
        running = {}
        for i, plan in enumerate(plans):
            if i:
                before, waited, reason = plans[i - 1], 0.0, ""
                while not any(before.local_out.glob("*/lock.json")):
                    if running[before.arm.name].done():
                        reason = f"{before.arm.name} exited without caching the tasks (no lock.json)"
                    elif waited >= cap:
                        reason = f"{before.arm.name} had no lock.json after {cap:.0f} s"
                    if reason:
                        break
                    time.sleep(poll)
                    waited += poll
                # The task cache can be published between listing and
                # observing the worker exit. Recheck after that barrier.
                if reason and not any(before.local_out.glob("*/lock.json")):
                    for rest in plans[i:]:
                        outcomes[rest.arm.name] = ArmOutcome(returncode=1, error=f"not started: {reason}")
                    print(f"arms {', '.join(r.arm.name for r in plans[i:])} not started: {reason}")
                    break
            running[plan.arm.name] = pool.submit(guarded, plan)
        for name, future in running.items():
            outcomes[name] = future.result()
    return {plan.arm.name: outcomes[plan.arm.name] for plan in plans}


def round_job_name(round_id: int) -> str:
    """Deterministic Harbor --job-name for interleaved round `round_id` (1-indexed)."""
    if round_id < 1:
        raise ValueError(f"round_id must be >= 1, got {round_id}")
    return f"round-{round_id:02d}"


def round_cmd(cmd: list[str], round_id: int) -> list[str]:
    """Rewrite an arm's Harbor command to execute 1 attempt (`-k 1`) for interleaved round `round_id`."""
    out = list(cmd)
    if "-k" in out:
        idx = out.index("-k")
        if idx + 1 < len(out):
            out[idx + 1] = "1"
    else:
        out += ["-k", "1"]
    jname = round_job_name(round_id)
    if "--job-name" in out:
        idx = out.index("--job-name")
        if idx + 1 < len(out):
            out[idx + 1] = jname
    else:
        out += ["--job-name", jname]
    return out


def round_arm_order(plans: list[ArmPlan], round_id: int) -> list[ArmPlan]:
    """Balanced deterministic rotation of arm start order per round (round 1 always starts with plans[0] to cache tasks)."""
    if len(plans) <= 1:
        return list(plans)
    offset = (max(1, round_id) - 1) % len(plans)
    return plans[offset:] + plans[:offset]


# Reserve time for reaping Harbor, stopping remote work and handing back access.
READER_CLEANUP_GRACE = 90


class _ReaderExecution:
    """The two Harbor workers share one access deadline, each with its own private Sandbox journal."""

    def __init__(self, expires_at: int):
        from cap_harbor.reader_policy import ReaderError

        if type(expires_at) is not int or not 0 < expires_at <= 2**53 - 1:
            raise ReaderError("timeout")
        self.expires_at = expires_at
        # A backwards wall-clock adjustment must never extend the original budget.
        self.deadline = time.monotonic() + (expires_at - time.time())
        self.cancelled = Event()
        self.journals: dict[str, tuple[Any, int]] = {}
        self.sources: dict[str, str] = {}
        self.restricted_sandbox = False
        self.controlled: dict[str, bytes] = {}
        self.remaining()

    def _access_remaining(self) -> float:
        return min(self.expires_at - time.time(), self.deadline - time.monotonic())

    def remaining(self) -> float:
        from cap_harbor.reader_policy import ReaderError

        seconds = self._access_remaining() - READER_CLEANUP_GRACE
        if seconds <= 0:
            raise ReaderError("timeout")
        if self.cancelled.is_set():
            raise ReaderError("access")
        return seconds

    def _entries(self, name: str) -> list[str]:
        journal, fd = self.journals[name]
        current = journal.path.lstat()
        if (not os.path.samestat(os.fstat(fd), current) or stat.S_IMODE(current.st_mode) != 0o700
                or current.st_uid != os.geteuid()):
            raise OSError("Changed private Sandbox journal")
        return os.listdir(fd)

    def journal_clear(self, name: str) -> bool:
        try:
            return not self._entries(name)
        except OSError:
            return False

    def check_handoff(self, name, env):
        """Keep every launch and resume tied to the original arm, even if both scope markers disappear."""
        from cap_harbor.reader_policy import ReaderError, require
        from cap_harbor.sandbox_lifecycle import READER_LEASE_DIR

        journal, _ = self.journals[name]
        directory = journal.path.parent
        source = self.sources.get(name)
        require(env.get("DATABRICKS_HOST") == journal.host and env.get("CAP_TRIAL_CLIENT_ID") == journal.client_id
                and env.get("CAP_TRIAL_CLIENT_SECRET_FILE") == str(directory / "secret")
                and env.get(READER_LEASE_DIR) == str(journal.path), "reader")
        require(env.get("CAP_STUDIO_SOURCE") == source
                and env.get("CAP_STUDIO_RESTRICTED_SANDBOX") == ("1" if self.restricted_sandbox else None), "sandbox_scope")
        if not self.restricted_sandbox:
            return
        require(source, "sandbox_scope")
        if self.controlled:
            from cap_harbor.reader_tool import load_binding

            load_binding(journal.path, json.loads(source), journal.client_id)
        try:
            fd = os.open(directory / "restricted-sandbox", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as binding:
                info = os.fstat(fd)
                if (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
                        and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size == len(source)
                        and binding.read(len(source) + 1) == source.encode("ascii")):
                    return
        except OSError:
            pass
        raise ReaderError("sandbox_scope")

    def reconcile(self, clients: dict[str, WorkspaceClient]) -> bool:
        """After workers join, reclaim every witnessed Sandbox through its own verified reader."""
        from cap_harbor.sandbox_lifecycle import TrialSandbox

        pending = []
        confirmed = True
        for name, (journal, fd) in self.journals.items():
            try:
                entries = self._entries(name)
            except OSError:
                confirmed = False
                continue
            for leaf in entries:
                try:
                    pending.append(TrialSandbox.from_marker(clients[name], journal, fd, leaf))
                except Exception:
                    # One unknown record must not block teardown of other verified leases.
                    confirmed = False
        if pending:
            # Share one budget across arms. Leave room for the final bounded
            # SandboxTransport request and the controller notification.
            cutoff = time.monotonic() + 60

            def budget() -> float:
                return min(cutoff - time.monotonic(), self._access_remaining() - 20)

            with ThreadPoolExecutor(max_workers=min(16, len(pending))) as pool:
                releases = [pool.submit(lease.release, remaining=budget) for lease in pending]
                for future in releases:
                    try:
                        if future.result() != "released":
                            confirmed = False
                    except Exception:
                        confirmed = False
        return confirmed and all(self.journal_clear(name) for name in self.journals)

    def run(self, name: str, cmd: list[str], **kwargs) -> int:
        from cap_harbor.reader_policy import ReaderError

        if not self.journal_clear(name):
            raise ReaderError("handoff")
        self.check_handoff(name, kwargs["env"])
        self.remaining()
        process = subprocess.Popen(cmd, **kwargs)
        try:
            while True:
                # Recheck cancellation and the absolute deadline during long trials.
                try:
                    code = process.wait(timeout=min(0.5, self.remaining()))
                    break
                except subprocess.TimeoutExpired:
                    continue
        finally:
            if process.returncode is None:
                try:
                    process.kill()
                    process.wait(timeout=5)
                except Exception:
                    raise ReaderError("cleanup") from None
        if not self.journal_clear(name):
            # No scores on a failed provider handoff, even if the parent can
            # remove the resource. Reconciliation has the final cleanup verdict.
            raise ReaderError("handoff")
        self.check_handoff(name, kwargs["env"])
        self.remaining()
        return code


def run_interleaved_arms(
    plans: list[ArmPlan],
    attempts: int,
    run_round,
    finalize_one,
    cap: float | None = None,
    poll: float | None = None,
    on_round_complete=None,
    first_round_check=None,
    reader: _ReaderExecution | None = None,
) -> dict[str, ArmOutcome]:
    """H4 (E1.3a): execute multi-arm runs attempt-by-attempt in interleaved rounds (`round_id = 1..attempts`).

    Round 1 staggers arm startup on `round-01/lock.json` (preventing Harbor task-cache download races); subsequent
    rounds rotate start order and synchronize at a round barrier so every arm executes round `r` in the same
    wall-clock window before round `r + 1` starts. Each arm is scrubbed, copied to the volume, and model-checked once
    after all its rounds finish.
    """
    n_rounds = max(1, int(attempts))
    paired = bool(plans and getattr(plans[0].arm, "reader_pair", ""))
    if paired != (reader is not None):
        raise ValueError("Paired reader execution requires its access deadline")
    cap = STAGGER_CAP_SEC if cap is None else cap
    poll = STAGGER_POLL_SEC if poll is None else poll

    errors: dict[str, str] = {}
    returncodes: dict[str, int] = {p.arm.name: 0 for p in plans}
    resumed_codes: dict[str, int] = {p.arm.name: 0 for p in plans}
    started_arms: set[str] = set()
    stopped_early: set[str] = set()
    active: list[ArmPlan] = list(plans)

    def _guarded_round(plan: ArmPlan, round_id: int, log_mode: str) -> tuple[int, int, str]:
        try:
            rc, res = run_round(plan, round_id, log_mode)
            return rc, res, ""
        except Exception as exc:
            if paired:
                from cap_harbor.reader_policy import ReaderError

                if isinstance(exc, ReaderError):
                    raise
                raise RuntimeError("Paired reader round failed") from None
            traceback.print_exc()
            return 1, 0, "raised (traceback above)"

    for round_id in range(1, n_rounds + 1):
        if reader is not None:
            reader.remaining()
        ordered = round_arm_order([p for p in active if p.arm.name not in errors and p.arm.name not in stopped_early], round_id)
        if not ordered:
            break
        log_mode = "w" if round_id == 1 else "a"
        with ThreadPoolExecutor(max_workers=len(ordered)) as pool, ExitStack() as cancellation:
            if reader is not None:
                # Signal both subprocess owners before waiting for the worker threads on interruption.
                cancellation.callback(reader.cancelled.set)
            running = {}
            for i, plan in enumerate(ordered):
                if round_id == 1 and i:
                    before, waited, reason = ordered[i - 1], 0.0, ""
                    while not any(before.local_out.glob("*/lock.json")):
                        if running[before.arm.name].done():
                            reason = f"{before.arm.name} exited without caching the tasks (no lock.json)"
                        elif waited >= cap:
                            reason = f"{before.arm.name} had no lock.json after {cap:.0f} s"
                        if reason:
                            break
                        time.sleep(min(poll, reader.remaining()) if reader is not None else poll)
                        waited += poll
                    if reason and not any(before.local_out.glob("*/lock.json")):
                        for rest in ordered[i:]:
                            errors[rest.arm.name] = f"not started: {reason}"
                        print(f"arms {', '.join(r.arm.name for r in ordered[i:])} not started: {reason}")
                        break
                if reader is not None:
                    reader.remaining()
                started_arms.add(plan.arm.name)
                running[plan.arm.name] = pool.submit(_guarded_round, plan, round_id, log_mode)
            names = {future: name for name, future in running.items()}
            for future in (as_completed(names) if paired else names):
                name = names[future]
                rc, res, err = future.result()
                if err:
                    errors[name] = err
                else:
                    if rc and not returncodes[name]:
                        returncodes[name] = rc
                    if res and not resumed_codes[name]:
                        resumed_codes[name] = res
            cancellation.pop_all()
        # Never spend more on one side of a failed data comparison.
        if paired and (errors or any(returncodes.values()) or any(resumed_codes.values())):
            raise RuntimeError("Paired reader round did not complete")
        if round_id == 1 and first_round_check is not None and not first_round_check():
            break
        if on_round_complete is not None and round_id < n_rounds:
            round_survivors = [p for p in active if p.arm.name not in errors and p.arm.name not in stopped_early]
            if round_survivors:
                newly_stopped = set(on_round_complete(round_id, round_survivors) or ())
                if newly_stopped:
                    if paired:
                        raise RuntimeError("Paired reader comparison stopped for model fallbacks")
                    if "current" in newly_stopped:
                        stopped_early |= {p.arm.name for p in round_survivors}
                    else:
                        stopped_early |= newly_stopped

    outcomes: dict[str, ArmOutcome] = {}
    to_finalize = [p for p in plans if p.arm.name in started_arms and p.arm.name not in errors]

    def _guarded_finalize(plan: ArmPlan) -> ArmOutcome:
        try:
            return finalize_one(plan, returncodes[plan.arm.name], resumed_codes[plan.arm.name])
        except Exception:
            if paired:
                raise RuntimeError("Paired reader evidence could not be verified") from None
            traceback.print_exc()
            return ArmOutcome(returncode=1, error="raised (traceback above)")

    if to_finalize:
        with ThreadPoolExecutor(max_workers=len(to_finalize)) as pool:
            futs = {p.arm.name: pool.submit(_guarded_finalize, p) for p in to_finalize}
            for name, fut in futs.items():
                outcomes[name] = fut.result()

    for plan in plans:
        name = plan.arm.name
        if name not in outcomes:
            outcomes[name] = ArmOutcome(returncode=1, error=errors.get(name, "not started"))
    return {plan.arm.name: outcomes[plan.arm.name] for plan in plans}


def evaluate_round_fallback_stop(
    *,
    round_id: int,
    active_plans: list[ArmPlan],
    attempts: int,
    max_fallback_pct: int,
    configured_routing: dict[str, dict],
    live_usage_rows_fn,
    aux_services_by_arm: dict[str, set[str]] | None = None,
) -> set[str]:
    """Zero-mid-run-write between-round fallback exhaustion guard (next10).

    Reads ONLY settled rows from `cap_evals.harbor_live_trial_usage` (keyed by P3-0 `request_tags['cap.run_id']` and
    `['cap.trial_id']`) — ZERO mid-run writes to `harbor_trials`. Writes `<local_out>/early_stop.json` before
    `finalize_arm()` and the single end-of-run `append(..., fresh=True)` so every recorded row carries the labels and
    `suite_digest` is computed once. Short runs (< ~30 min) rarely fire due to gateway view lag; long runs save the most.
    """
    from cap_harbor.fallback_guard import (
        count_live_fallback_trials,
        should_stop_for_fallbacks,
        write_early_stop_marker,
    )

    stopped: set[str] = set()
    stopped_info: dict[str, tuple[str, int, int]] = {}
    aux_map = aux_services_by_arm or {}

    for plan in active_plans:
        cfg_info = configured_routing.get(plan.arm.model) or {}
        primary = cfg_info.get("primary")
        if not primary:
            continue
        seen_tasks: set[str] = set()
        for res_path in plan.local_out.glob("*/*/result.json"):
            try:
                doc = json.loads(res_path.read_text(encoding="utf-8"))
                tname = doc.get("task_name")
                if isinstance(tname, str) and tname:
                    seen_tasks.add(tname)
            except (OSError, ValueError):
                continue
        planned_trials = len(seen_tasks) * max(1, int(attempts))
        if planned_trials <= 0:
            continue
        live_rows = list(live_usage_rows_fn(plan) or ())
        fb_count = count_live_fallback_trials(
            live_rows,
            own_service=plan.arm.model,
            configured_primary=str(primary),
            configured_aux_services=aux_map.get(plan.arm.name),
        )
        tripped, msg = should_stop_for_fallbacks(
            planned_trials=planned_trials,
            fallback_trials=fb_count,
            max_fallback_pct=max_fallback_pct,
        )
        if tripped and msg:
            stopped.add(plan.arm.name)
            stopped_info[plan.arm.name] = (msg, fb_count, planned_trials)
            write_early_stop_marker(
                plan.local_out,
                message=msg,
                fallback_trials=fb_count,
                planned_trials=planned_trials,
                max_fallback_pct=max_fallback_pct,
            )
            print(f"{plan.prefix}[round {round_id}] {msg}")

    if "current" in stopped_info:
        cur_msg, cur_fb, cur_planned = stopped_info["current"]
        cascade_msg = f"{cur_msg} (cascaded from current arm)"
        for plan in active_plans:
            if plan.arm.name not in stopped:
                write_early_stop_marker(
                    plan.local_out,
                    message=cascade_msg,
                    fallback_trials=cur_fb,
                    planned_trials=cur_planned,
                    max_fallback_pct=max_fallback_pct,
                )
                stopped.add(plan.arm.name)
                print(f"{plan.prefix}[round {round_id}] {cascade_msg}")
    return stopped


def _report_retry(job_dir: Path, excluded: int, resumed: int, say) -> None:
    """Report observed exclusions after resume without starting more work or changing results."""
    say(f"harbor resume exit {resumed}")
    if resumed != 0:
        return
    # Even a zero exit can leave invalid trials. Never log names or
    # diagnostics, and don't infer recovery from missing evidence.
    try:
        remaining = len(to_rerun(job_dir))
    except Exception:
        return
    if 0 < remaining <= excluded:
        say(f"retry left {remaining} excluded trials")


def run_arm_round(plan: ArmPlan, round_id: int, a, env: dict, *, log_mode: str = "a",
                  reader: _ReaderExecution | None = None) -> tuple[int, int]:
    """Run one interleaved round (`round-NN`, `-k 1`) of an arm, plus its per-round excluded-trial resume."""
    def say(*parts) -> None:
        print(plan.prefix + f"[round {round_id}] " + " ".join(str(p) for p in parts))

    def harbor(cmd: list[str], mode: str) -> int:
        if getattr(plan.arm, "reader_pair", "") and (reader is None or plan.log is None):
            raise ValueError("Paired Harbor processes require a private log and an access deadline")
        if plan.log is None:
            return subprocess.run(cmd, env=env, cwd=a.code_dir).returncode
        plan.log.parent.mkdir(parents=True, exist_ok=True)
        with plan.log.open(mode) as out:
            if reader is not None:
                return reader.run(plan.arm.name, cmd, env={**env, "NO_COLOR": "1"}, cwd=a.code_dir,
                                  stdout=out, stderr=subprocess.STDOUT)
            return subprocess.run(cmd, env={**env, "NO_COLOR": "1"}, cwd=a.code_dir, stdout=out, stderr=subprocess.STDOUT).returncode

    jname = round_job_name(round_id)
    pre_existing = (plan.local_out / jname / "config.json").exists()
    started = time.time()
    returncode = harbor(round_cmd(plan.cmd, round_id), log_mode)
    say(f"harbor exit {returncode} after {time.time() - started:.0f}s")
    resumed = 0
    job_dir = plan.local_out / jname if (plan.local_out / jname / "config.json").exists() else None
    if job_dir is None:
        # Fallback if a stubbed Harbor ignores --job-name and writes a timestamped folder.
        candidates = [d for d in sorted(plan.local_out.glob("*")) if (d / "config.json").exists()]
        job_dir = candidates[-1] if candidates else None
    fp_payload = None
    if job_dir is not None:
        if getattr(a, "code_dir", None) and a.code_dir not in sys.path:
            sys.path.insert(0, a.code_dir)
        from cap_harbor import resume_guard
        from cap_harbor.results import digest

        skills_root_raw = getattr(a, "skills_root", None)
        skills_root = Path(skills_root_raw) if skills_root_raw else None
        fp_payload = resume_guard.build_fingerprint_payload(
            suite=getattr(a, "suite", None) or getattr(a, "dataset", None) or getattr(a, "task_path", None) or getattr(a, "task", None),
            task_checksums=resume_guard.task_checksums_from_job_dir(job_dir),
            arm_config=arm_config(a, plan, digest),
            skills=resume_guard.skill_entries(plan.skill_dirs, skills_root=skills_root),
            image_schema=getattr(a, "image_schema", None),
            kit_commit=getattr(a, "kit_commit", None),
            shipped_components=getattr(a, "shipped_components", None),
            attempts=1,
        )
        if not pre_existing and not (job_dir / resume_guard.FINGERPRINT_FILENAME).exists():
            resume_guard.write_fingerprint(job_dir, fp_payload)
    if a.rerun_excluded and job_dir and (rerun := to_rerun(job_dir)):
        resume_guard.verify_resume_fingerprint(job_dir, fp_payload)
        excl_root = plan.local_out / f"excluded-{jname}"
        for trial_dir, _ in rerun:
            shutil.copytree(trial_dir, excl_root / trial_dir.name)
        types = sorted({t for _, t in rerun})
        if getattr(plan.arm, "reader_pair", ""):
            say(f"re-running {len(rerun)} excluded trials")
        else:
            say(f"re-running {len(rerun)} excluded trials ({', '.join(types)})")
        resumed = harbor([*HARBOR, "job", "resume", "-p", str(job_dir), *[arg for t in types for arg in ("-f", t)]], "a")
        _report_retry(job_dir, len(rerun), resumed, say)
    return returncode, resumed


def finalize_arm(plan: ArmPlan, a, secrets: tuple[str, ...], model_mismatches, *, returncode: int, resumed: int) -> ArmOutcome:
    """Validate an arm. Only independent arms are scrubbed and copied here."""
    def say(*parts) -> None:
        print(plan.prefix + " ".join(str(p) for p in parts))

    paired = bool(getattr(plan.arm, "reader_pair", ""))
    if not paired:
        say(f"removed the run's credentials from {scrub(plan.local_out, *secrets)} output files")
    if hasattr(plan.arm, "native_settings") and plan.arm.native_settings():
        from cap_harbor.native_study import check_evidence

        check_evidence(plan.local_out, plan.arm, verify_codex_sql=plan.verify_codex_sql, controlled_query=plan.controlled_query)
    if paired:
        # The pair owns scrubbing even on interruption. Keep all files local
        # until both arms pass and the access context exits successfully.
        if model_mismatches(plan.local_out):
            raise ValueError("Paired reader model mismatch")
        return ArmOutcome(returncode, resumed)
    if plan.log is not None and plan.log.is_file():
        for line in plan.log.read_text(errors="replace").splitlines()[-40:]:
            say("|", line)
    dest = Path(a.volume) / plan.arm.run_id
    copy_started = time.time()
    say(f"copied {copy_out(plan.local_out, dest, workers=plan.copy_workers)} files to the volume in {time.time() - copy_started:.0f}s")
    for result in sorted(dest.glob("*/result.json")):
        summary = json.loads(result.read_text())
        say("result", result.relative_to(dest), json.dumps(summary.get("stats", summary), default=str)[:1500])
    say("outputs", dest, "run", plan.arm.run_id)
    return ArmOutcome(returncode, resumed, model_mismatches(plan.local_out))


def run_arm(plan: ArmPlan, a, env: dict, secrets: tuple[str, ...], model_mismatches) -> ArmOutcome:
    """One arm: Harbor, the one re-run of excluded trials, the scrub and the copy to the volume, then the model check."""
    def say(*parts) -> None:
        print(plan.prefix + " ".join(str(p) for p in parts))

    # Only a single-attempt measurement on this non-interleaved path has a
    # known round number. A combined -k batch must never imply per-round reports.
    single = getattr(a, "study_run_kind", "") == "measurement" and getattr(a, "attempts", 0) == 1

    def report(message: str) -> None:
        say(("[round 1] " if single else "") + message)

    def harbor(cmd: list[str], mode: str) -> int:
        if plan.log is None:
            return subprocess.run(cmd, env=env, cwd=a.code_dir).returncode
        # The log's tail is printed in the task output, where Harbor's colour codes would show as text.
        with plan.log.open(mode) as out:
            return subprocess.run(cmd, env={**env, "NO_COLOR": "1"}, cwd=a.code_dir, stdout=out, stderr=subprocess.STDOUT).returncode

    pre_existing_job_dirs = {d for d in plan.local_out.glob("*") if (d / "config.json").exists()}
    started = time.time()
    # Suite task paths are relative to the code directory.
    returncode = harbor(plan.cmd, "w")
    report(f"harbor exit {returncode} after {time.time() - started:.0f}s")
    resumed = 0
    job_dir = next((d for d in sorted(plan.local_out.glob("*")) if (d / "config.json").exists()), None)
    fp_payload = None
    if job_dir is not None:
        if getattr(a, "code_dir", None) and a.code_dir not in sys.path:
            sys.path.insert(0, a.code_dir)
        from cap_harbor import resume_guard
        from cap_harbor.results import digest

        skills_root_raw = getattr(a, "skills_root", None)
        skills_root = Path(skills_root_raw) if skills_root_raw else None
        fp_payload = resume_guard.build_fingerprint_payload(
            suite=getattr(a, "suite", None) or getattr(a, "dataset", None) or getattr(a, "task_path", None) or getattr(a, "task", None),
            task_checksums=resume_guard.task_checksums_from_job_dir(job_dir),
            arm_config=arm_config(a, plan, digest),
            skills=resume_guard.skill_entries(plan.skill_dirs, skills_root=skills_root),
            image_schema=getattr(a, "image_schema", None),
            kit_commit=getattr(a, "kit_commit", None),
            shipped_components=getattr(a, "shipped_components", None),
            attempts=getattr(a, "attempts", 1),
        )
        # Write the excluded-trial resume fingerprint ONLY on the first run's post-Harbor pass (when this run created job_dir).
        # Never create a missing fingerprint on a pre-existing job_dir / resume path: verify_resume_fingerprint must fail closed.
        if job_dir not in pre_existing_job_dirs and not (job_dir / resume_guard.FINGERPRINT_FILENAME).exists():
            resume_guard.write_fingerprint(job_dir, fp_payload)
    if a.rerun_excluded and job_dir and (rerun := to_rerun(job_dir)):
        # Resume deletes the trial directories it re-runs (like --max-retries), so keep the excluded attempts: results.py records them
        # too, and the infrastructure-error rate stays measurable. Resume also needs config.json as written, so the scrub comes after it.
        resume_guard.verify_resume_fingerprint(job_dir, fp_payload)
        for trial_dir, _ in rerun:
            shutil.copytree(trial_dir, plan.local_out / "excluded" / trial_dir.name)
        types = sorted({t for _, t in rerun})
        report(f"re-running {len(rerun)} excluded trials ({', '.join(types)})")
        resumed = harbor([*HARBOR, "job", "resume", "-p", str(job_dir), *[arg for t in types for arg in ("-f", t)]], "a")
        if single:
            _report_retry(job_dir, len(rerun), resumed, report)
        else:
            say(f"harbor resume exit {resumed}")
    # Harbor redacts env by name only; a credential can still land in output files (a kwarg, an agent's own logs).
    say(f"removed the run's credentials from {scrub(plan.local_out, *secrets)} output files")
    if plan.log is not None:
        for line in plan.log.read_text(errors="replace").splitlines()[-40:]:
            say("|", line)

    dest = Path(a.volume) / plan.arm.run_id
    copy_started = time.time()
    say(f"copied {copy_out(plan.local_out, dest, workers=plan.copy_workers)} files to the volume in {time.time() - copy_started:.0f}s")
    for result in sorted(dest.glob("*/result.json")):
        summary = json.loads(result.read_text())
        say("result", result.relative_to(dest), json.dumps(summary.get("stats", summary), default=str)[:1500])
    say("outputs", dest, "run", plan.arm.run_id)
    # The model Claude Code ran must be the one each row records (a managed setting once replaced it silently, DEVELOPER_ONLY): nothing
    # mislabeled reaches the append-only table. The files stay in the volume.
    return ArmOutcome(returncode, resumed, model_mismatches(plan.local_out))


def check_launch_suite_role(suite_role: str, profile: dict) -> str | None:
    """Validate launch `--suite-role` against the suite profile's `suite_role` before any Sandbox or model spend.

    Normalizes `targeted ≡ diagnostic` via `measurement_group.validate_suite_role_match`."""
    from cap_harbor.measurement_group import validate_suite_role_match

    return validate_suite_role_match(suite_role or None, profile.get("suite_role"))


def build_group_labels(a) -> dict[str, str]:
    """Assemble bare E8 launch labels written onto `harbor_trials.labels` (propagated as `card.*` by gate.py)."""
    from cap_harbor.measurement_group import normalize_suite_role

    norm_role = normalize_suite_role(getattr(a, "suite_role", "")) or ""
    return {
        k: v
        for k, v in (
            ("measurement_group", getattr(a, "measurement_group", "")),
            ("measurement_group_roles", getattr(a, "measurement_group_roles", "")),
            ("suite_role", norm_role),
            ("launch_mode", getattr(a, "launch_mode", "")),
            ("pre_registered_claim", getattr(a, "pre_registered_claim", "")),
            ("planned_power", getattr(a, "planned_power", "")),
            ("sample_seed", getattr(a, "sample_seed", "")),
            ("sample_draws", getattr(a, "sample_draws", "")),
            ("false_approve_rate", getattr(a, "false_approve_rate", "")),
            ("false_block_rate", getattr(a, "false_block_rate", "")),
            ("guard_false_alarm_rate", getattr(a, "guard_false_alarm_rate", "")),
            ("guard_catch_15pt", getattr(a, "guard_catch_15pt", "")),
        )
        if v
    }


STUDY_RUN_KINDS = frozenset({"calibration", "measurement"})
_STUDY_REV_RE = re.compile(r"^[1-9][0-9]*$")


def validate_study_args(a, arms=()) -> dict[str, str]:
    """Fail-closed study-run binding validation run BEFORE any Sandbox or model spend.

    Returns the bare `study_*` label dict written onto `harbor_trials.labels` for every arm
    (both `current` and candidate arms) and propagated as `card.study_*` by `gate.py`.
    """
    from cap_harbor.study_receipts import (
        CAL_ARM_AA,
        CAL_ARM_KNOWN_BAD,
        CAL_ARM_KNOWN_GOOD,
        DIGEST_HEX_RE,
        STUDY_ID_RE,
    )

    study_id = str(getattr(a, "study_id", "") or "").strip()
    study_revision = str(getattr(a, "study_revision", "") or "").strip()
    value_card_digest = str(getattr(a, "value_card_digest", "") or "").strip().lower()
    study_lock_digest = str(getattr(a, "study_lock_digest", "") or "").strip().lower()
    study_suite_digest = str(getattr(a, "study_suite_digest", "") or "").strip().lower()
    study_run_kind = str(getattr(a, "study_run_kind", "") or "").strip().lower()
    native = [arm for arm in arms if getattr(arm, "runtime_image", "") or getattr(arm, "mcp_tools", "")]
    if native and (not study_id or study_run_kind != "measurement"):
        raise ValueError("native candidates require a sealed study measurement")

    if scope := getattr(a, "ontology_access", ""):
        from cap_harbor import ontology_access
        from cap_harbor.arms import ONTOLOGY_SERVER, ONTOLOGY_TOOLS

        ontology_access.validate_scope(scope)
        # arms.parse pins the candidate. A server name alone is not an Ontology plan.
        pinned = any(arm.mcp_tools == ONTOLOGY_TOOLS and arm.mcp_servers == (ONTOLOGY_SERVER,) for arm in native)
        if not study_id or not (study_run_kind == "calibration" or (study_run_kind == "measurement" and pinned)):
            raise ValueError("--ontology-access requires study calibration or a pinned Ontology measurement")

    if not study_id:
        orphan = [
            flag
            for flag, val in (
                ("--study-revision", study_revision),
                ("--value-card-digest", value_card_digest),
                ("--study-lock-digest", study_lock_digest),
                ("--study-suite-digest", study_suite_digest),
                ("--study-run-kind", study_run_kind),
            )
            if val
        ]
        if orphan:
            raise ValueError(f"{', '.join(orphan)} require --study-id (orphan study provenance refused)")
        return {}

    if not STUDY_ID_RE.fullmatch(study_id):
        raise ValueError(f"--study-id must match ^[a-z0-9][a-z0-9_-]{{0,63}}$, got {study_id!r}")
    if not _STUDY_REV_RE.fullmatch(study_revision):
        raise ValueError(f"--study-revision must be a positive integer when --study-id is set, got {study_revision!r}")
    if not DIGEST_HEX_RE.fullmatch(value_card_digest):
        raise ValueError("--value-card-digest must be a 64-hex SHA-256 when --study-id is set")
    if not DIGEST_HEX_RE.fullmatch(study_lock_digest):
        raise ValueError("--study-lock-digest must be a 64-hex SHA-256 when --study-id is set")
    if study_run_kind not in STUDY_RUN_KINDS:
        raise ValueError(
            f"--study-run-kind must be 'calibration' or 'measurement' when --study-id is set, got {study_run_kind!r}"
        )
    if study_suite_digest and not DIGEST_HEX_RE.fullmatch(study_suite_digest):
        raise ValueError("--study-suite-digest must be a 64-hex SHA-256 when provided")
    if study_run_kind == "measurement" and not study_suite_digest:
        raise ValueError("--study-suite-digest is required when --study-run-kind=measurement")
    if (study_run_kind == "measurement" and getattr(a, "shipped_components", "") == "none"
            and getattr(a, "variant", "") != "study:explicit-components"):
        raise ValueError("a study without shipped components requires the isolated control variant")
    if native:
        from cap_harbor.native_study import validate_context

        validate_context(a, native[0], study_run_kind)

    if study_run_kind == "calibration":
        allowed_cal = frozenset({CAL_ARM_AA, CAL_ARM_KNOWN_BAD, CAL_ARM_KNOWN_GOOD})
        cand_names = [
            getattr(arm, "name", "")
            for arm in arms
            if getattr(arm, "name", "") and getattr(arm, "name", "") != "current"
        ]
        bad_arms = [n for n in cand_names if n not in allowed_cal]
        if bad_arms:
            raise ValueError(
                f"--study-run-kind=calibration refuses non-calibration arm(s): {', '.join(bad_arms)}"
            )
        if CAL_ARM_AA not in cand_names or CAL_ARM_KNOWN_BAD not in cand_names:
            raise ValueError(
                "--study-run-kind=calibration requires both aa-null and known-bad candidate arms"
            )

    labels = {
        "study_id": study_id,
        "study_revision": study_revision,
        "value_card_digest": value_card_digest,
        "study_lock_digest": study_lock_digest,
        "study_run_kind": study_run_kind,
    }
    if study_suite_digest:
        labels["study_suite_digest"] = study_suite_digest
    return labels


def bind_study_pilot(a, arms, labels: dict[str, str]) -> None:
    """Derive the pilot exclusion label before spend. Trials must stay isolated even if the gate never runs."""
    if not labels or not (a.suite or "").startswith("envs/"):
        return
    from cap_harbor import study_receipts as receipts

    table = re.fullmatch(r"([A-Za-z0-9_]{1,255}\.cap_evals)\.harbor_trials", a.results_table or "")
    if not table:
        raise ValueError("An installed study requires the Job's Harbor trials table")
    from pyspark.sql import SparkSession, functions as F

    spark = SparkSession.builder.getOrCreate()
    spec = receipts.load_latest_study_spec(spark, F, table[1] + ".study_specs_v1", labels["study_id"])
    if not spec:
        raise ValueError("Could not verify the installed study before launch")
    if spec.get("measurement_mode") != "pilot":
        return
    from cap_harbor import pilot_receipt

    current = spec["pilot_setups"]["current"]
    effort = spec["arms_plan"].get("reasoning_effort")
    questions = spec.get("protected_questions")
    if (labels["study_run_kind"] != "measurement" or bool(questions) != any(arm.reader_pair for arm in arms)
            or (questions and (len(arms) != 2 or not all(arm.reader_pair for arm in arms)))
            or a.suite != spec["suite_name"] or Path(a.code_dir).resolve() != pilot_receipt._CODE
            or a.dataset or a.task_path or a.include or a.skills or a.mcp_servers or a.subagents_dir
            or a.pre_registered_claim or a.measurement_group
            or a.agent != current["harness"] or (current["model"] and a.model != current["model"])
            or a.shipped_components != spec["shipped_components"] or (a.variant or None) != current["variant"]
            or not 1 <= a.n_concurrent <= 4 or spec["n_concurrent"] not in (None, a.n_concurrent)
            or (effort and a.agent_kwarg != [f"reasoning_effort={effort}"])
            or receipts.pilot_setup_digest(json.loads(a.arms or "[]"), a.ontology_access) != spec["pilot_setup_digest"]):
        raise ValueError("Studio pilot requires the sealed measurement setup")
    checksums = pilot_receipt._installed(a, questions=questions) if questions else pilot_receipt._installed(a)
    check = receipts.verify_study_digests(
        study_id=labels["study_id"], latest_spec=spec, observed_revision=labels["study_revision"],
        observed_value_card_digest=labels["value_card_digest"], observed_study_lock_digest=labels["study_lock_digest"],
        observed_suite_digest=labels["study_suite_digest"], actual_suite_digest=receipts.pilot_suite_digest(checksums.values()),
        observed_run_kind=labels["study_run_kind"], observed_attempts=a.attempts,
        observed_candidate_arms=[arm.name for arm in arms[1:]],
    )
    if check["status"] != "match" or sorted(checksums) != spec["task_slugs"]:
        raise ValueError("Studio pilot does not match the sealed study or installed cases")
    receipts.require_pilot_receipt(spark, F, table[1] + ".study_calibration_v1", spec)
    labels["study_measurement_mode"] = "pilot"
    if questions:
        a.protected_questions = questions


def measurement_identity(arm: str, run_id: str, multi: bool, study_labels: dict[str, str]) -> dict[str, str]:
    """Bind a current-only study to its own run, keeping ordinary standalone runs unchanged."""
    if multi or study_labels.get("study_run_kind") == "measurement":
        return {"arm": arm, "comparison": run_id}
    return {}


def build_study_labels(a) -> dict[str, str]:
    """Assemble bare study-binding labels for `harbor_trials.labels` (propagated as `card.study_*` by gate.py)."""
    out = {
        k: v
        for k, v in (
            ("study_id", str(getattr(a, "study_id", "") or "").strip()),
            ("study_revision", str(getattr(a, "study_revision", "") or "").strip()),
            ("value_card_digest", str(getattr(a, "value_card_digest", "") or "").strip().lower()),
            ("study_lock_digest", str(getattr(a, "study_lock_digest", "") or "").strip().lower()),
            ("study_suite_digest", str(getattr(a, "study_suite_digest", "") or "").strip().lower()),
            ("study_run_kind", str(getattr(a, "study_run_kind", "") or "").strip().lower()),
        )
        if v
    }
    return out


def verified_trial_client(w: WorkspaceClient, a, *, environment_check=False) -> tuple[WorkspaceClient, str]:
    """Use the Job's configured cap-trial identity. Only Harbor needs the secret for its private file."""
    scoped = environment_check or a.ontology_access or getattr(a, "sandbox_check", "")
    try:
        if scoped and (not os.environ.get("DATABRICKS_RUNTIME_VERSION") or w.config.auth_type != "runtime"):
            raise ValueError
        trial_secret = w.secrets_uc.get_secret(a.trial_secret, include_value=True).effective_value
        if not trial_secret:
            raise RuntimeError(f"{a.trial_secret} returned no value: cap-eval needs READ_SECRET on it")
        host = w.config.host.rstrip("/")
        # A one-second retry budget bounds the SDK's requests during the disposable probe.
        options = {}
        if scoped:
            from cap_harbor.sandbox_lifecycle import SandboxTransport

            options = {"retry_timeout_seconds": 1, "http_adapter": SandboxTransport()}
            if environment_check:
                options["http_timeout_seconds"] = 50
            elif getattr(a, "sandbox_check", ""):
                options["http_timeout_seconds"] = 10
        trial = WorkspaceClient(config=Config(host=host, client_id=a.trial_client_id, client_secret=trial_secret,
                                              auth_type="oauth-m2m", **options))
        if scoped and (trial.config.host.rstrip("/") != host or trial.config.auth_type != "oauth-m2m"):
            raise ValueError
        if (me := trial.current_user.me().user_name) != a.trial_client_id:
            raise RuntimeError(f"the trial secret signs in as {me}, not {a.trial_client_id}")
        return trial, trial_secret
    except Exception:
        if not a.ontology_access:
            raise
        from cap_harbor.ontology_access import failed_setup
        failed_setup(a.ontology_access)


def _reader_sources(reader, identities, questions):
    """Only the two approved public catalogs belong in the respective trial environments."""
    from cap_harbor import reader_policy as policy
    from cap_harbor.reader_policy import require

    reader.grading = getattr(identities, "grading", None)
    reader.visibility = getattr(identities, "visibility", None)
    require(bool(questions) == (reader.grading is not None), "grader")
    if reader.grading is None:
        require(reader.visibility is None and getattr(identities, "restricted_sandbox", False) is False, "sandbox_scope")
        return
    require(isinstance(reader.grading, tuple) and len(reader.grading) == 2, "grader")
    profile, version = reader.grading
    require(isinstance(profile, dict) and "grading" in profile and type(version) is int and version >= 0, "grader")
    flags = policy.reader_flags(profile)
    reader.restricted_sandbox = flags["restricted"]
    require(getattr(identities, "controlled_query", False) is flags["controlled"], "sandbox_scope")
    require(getattr(identities, "restricted_sandbox", False) is reader.restricted_sandbox, "sandbox_scope")
    if reader.restricted_sandbox:
        require(reader.visibility == profile.get("verified_visibility") == "hidden", "sandbox_scope")
    elif flags["synthetic"]:
        require(reader.visibility in policy.VISIBILITY and reader.visibility == profile.get("verified_visibility"), "metadata")
    else:
        require(reader.visibility is None and "verified_visibility" not in profile, "metadata")

    warehouse = profile.get("warehouse_id")
    require(isinstance(warehouse, str) and re.fullmatch(r"[a-f0-9]{16}", warehouse), "warehouse")
    for name, side in zip(policy.SIDES, profile["readers"], strict=True):
        require(side["application_id"] == identities[name][0], "reader")
        tables = side.get("tables")
        require(isinstance(tables, list) and tables and all(isinstance(t, str) and t.count(".") == 2
                and all(policy.IDENT.fullmatch(part) for part in t.split(".")) for t in tables), "reader")
        catalogs = {t.partition(".")[0] for t in tables}
        require(len(catalogs) == 1, "isolation")
        scope = {"catalog": catalogs.pop(), "warehouse": warehouse}
        if flags["controlled"]:
            from cap_harbor import reader_tool

            reader.controlled[name] = reader_tool.binding(side["application_id"], tables, reader.expires_at)
            scope["controlled_query"] = policy.sha(reader.controlled[name])
        source = policy.encode(scope).decode("ascii")
        require(source not in reader.sources.values(), "isolation")
        reader.sources[name] = source


@contextmanager
def _reader_environments(w, a, study_labels, arms, plans, token, canary_secrets):
    """Keep both readers out of argv and each reader out of the other subprocess."""
    from cap_harbor import reader_runtime
    from cap_harbor.reader_policy import SIDES, ReaderError, require
    from cap_harbor.sandbox_lifecycle import READER_LEASE_DIR, ReaderJournal, _write_private

    with reader_runtime.acquire(w, a, study_labels, arms) as identities:
        reader = _ReaderExecution(getattr(identities, "expires_at", None))
        if (not isinstance(identities, dict) or tuple(arm.name for arm in arms) != SIDES or identities.keys() != set(SIDES)
                or any(not isinstance(entry, tuple) or len(entry) != 2
                       or any(not isinstance(v, str) or not v or v != v.strip() or not v.isprintable() for v in entry)
                       for entry in identities.values())):
            raise ReaderError("credential")
        client_ids = {client_id.casefold() for client_id, _ in identities.values()}
        if len(client_ids) != 2 or a.trial_client_id.strip().casefold() in client_ids:
            raise RuntimeError("Paired readers must be distinct and separate from cap-trial")
        clients = getattr(identities, "clients", None)
        if not isinstance(clients, dict) or clients.keys() != identities.keys():
            raise ReaderError("reader")
        clients = clients.copy()
        _reader_sources(reader, identities, getattr(a, "protected_questions", None))
        if reader.restricted_sandbox:
            from cap_harbor.sandbox_identity import DRIVER_SCOPES

            require(len({secret for _, secret in identities.values()}) == 2, "credential")
            for name, (_, secret) in identities.items():
                config = clients[name].config
                require(config.client_secret == secret, "credential")
                require(sorted(config.get_scopes()) == sorted(DRIVER_SCOPES), "sandbox_scope")
            if getattr(a, "agent", None) == "codex":
                from cap_harbor import native_study, reader_sql

                require(len(plans) == 2 and tuple(p.arm.name for p in plans) == SIDES, "sandbox_scope")
                for plan in plans:
                    reader_sql.bind_policy(plan, w.config.host.rstrip("/"), controlled=bool(reader.controlled))
                native_study.check_matching_settings(*plans)
        envs, reader_ids = {}, {}
        cleanup = ExitStack()
        try:
            # Even a failed round can leave output, including an excluded attempt.
            # Delete the secret files before scrubbing and attempt every cleanup.
            sensitive = [token, *canary_secrets.values(), *(v for entry in identities.values() for v in entry)]
            for plan in plans:
                cleanup.callback(lambda path: scrub(path, *sensitive, reader=True), plan.local_out)
            for name, (client_id, secret) in identities.items():
                secret_dir, secret_file = write_secret_file(secret)
                cleanup.callback(shutil.rmtree, secret_dir)
                sensitive.append(str(secret_dir))
                journal = ReaderJournal(secret_dir / "leases", w.config.host, client_id, create=True)
                if not journal.bound_to(clients[name]):
                    raise ReaderError("reader")
                # Keep the original directory open so a replacement at the same
                # path cannot stand in for an empty journal, even with inode reuse.
                fd = os.open(journal.path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                cleanup.callback(os.close, fd)
                reader.journals[name] = (journal, fd)
                envs[name] = build_harbor_env(w.config.host.rstrip("/"), client_id, secret_file, a.code_dir)
                envs[name][READER_LEASE_DIR] = str(journal.path)
                if source := reader.sources.get(name):
                    envs[name]["CAP_STUDIO_SOURCE"] = source
                    if reader.restricted_sandbox:
                        # The provider requires this independent binding next to
                        # leases/, never among the Sandbox recovery records.
                        _write_private(secret_dir / "restricted-sandbox", source.encode("ascii"))
                        envs[name]["CAP_STUDIO_RESTRICTED_SANDBOX"] = "1"
                    if reader.controlled:
                        from cap_harbor.reader_tool import CONTROL_FILE

                        _write_private(secret_dir / CONTROL_FILE, reader.controlled[name])
                reader.check_handoff(name, envs[name])
                reader_ids[name] = hashlib.sha256(client_id.encode()).hexdigest()
            yield envs, reader_ids, reader
            for name, env in envs.items():
                reader.check_handoff(name, env)
            reader.remaining()
        finally:
            # Workers have joined. Check both private journals before removing their
            # directories, even on timeout, cancellation or an unrelated trial error.
            try:
                try:
                    cleared = reader.reconcile(clients)
                finally:
                    cleanup.close()
            except Exception:
                cleared = False
            if not cleared:
                raise ReaderError("cleanup") from None


def _publish_reader_pair(a, plans, rows, local, spark):
    """One fresh Delta append after both copies succeed and all temporary paths are gone."""
    from cap_harbor import arms
    from cap_harbor.results import append, digest

    if ({row["run_id"] for row in rows} != {plan.arm.run_id for plan in plans}
            or len({(row["labels"]["arm_config_digest"], row["policy_digest"], row["model"], row["harness_version"])
                    for row in rows}) != 1):
        raise RuntimeError("Missing or inconsistent reader comparison")
    volume = Path(a.volume)
    digests = {plan.arm.name: arms.digest(arm_config(a, plan, digest)) for plan in plans}
    with ExitStack() as rollback:
        for plan in plans:
            copy_out(plan.local_out, volume / plan.arm.run_id, workers=plan.copy_workers, rollback=rollback)
        local.close()
        arms.write_manifest(volume, a.run_id, [p.arm for p in plans], digests, rollback=rollback)
        # results.append checks every run ID for pre-existing rows before one write.
        recorded = append(spark, a.results_table, rows, fresh=True)
        rollback.pop_all()
    print(f"recorded {recorded} paired reader trials in {a.results_table}")


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--suite", help="Harbor job config with datasets and tasks, relative to --code-dir (evals/harbor/suites)")
    p.add_argument("--task", default="hello-world/hello-world")
    p.add_argument("--task-path", help="Local Harbor task directory passed to Harbor via -p/--path (for on-demand generation and 3-point proofs)")
    p.add_argument("--dataset", help="Harbor dataset name@version, used with --include instead of --task")
    p.add_argument("--include", action="append", default=[], help="Task name from --dataset (repeatable)")
    p.add_argument("--image-schema", help="UC schema with sandbox-ready task images (see evals/harbor/sandbox-image)")
    p.add_argument("--claude-settings", action="append", default=[], help="Directory of Claude Code managed-settings drop-ins to install in each sandbox (repeatable)")
    p.add_argument("--claude-dropins-dir", default="",
                   help="Optional governed directory of extra Claude Code drop-ins (5[6-9]-*.json JSON objects only; installed root-owned before agent starts)")
    p.add_argument("--claude-instructions-file", default="",
                   help="Optional governed Claude Code lead CLAUDE.md file mounted read-only (0444) at $CLAUDE_CONFIG_DIR/CLAUDE.md")
    p.add_argument("--command-argv-json", default="",
                   help="For --agent command (BYO): JSON array of argv strings (argv[0] under /opt/ or /usr/local/bin/)")
    p.add_argument("--command-setup-requirements", default="",
                   help="For --agent command (BYO): optional hash-pinned requirements lockfile installed into /opt/cap-byo-venv with .pth audit")
    p.add_argument("--command-pip-find-links", default="",
                   help="For --agent command (BYO): optional air-gapped wheelhouse directory/URL (--no-index --find-links)")
    p.add_argument("--command-allow-apt-venv", action="store_true", default=False,
                   help="For --agent command (BYO): explicit non-gated opt-in allowing apt-get install python3-venv when the image lacks venv/uv/pip (refused on gated runs and with --command-pip-find-links)")
    p.add_argument("--command-config-dir", default="",
                   help="For --agent command (BYO): optional governed overlay directory uploaded to /etc/cap-byo-agent/config/")
    p.add_argument("--command-env-allowlist", action="append", default=[],
                   help="For --agent command (BYO): optional non-secret KEY=VALUE env var (repeatable)")
    p.add_argument("--developer-settings", help="The environment's developer drop-ins as published to the clients volume (policies/claude/<env>/"
                                                "managed-settings.d there); Claude Code trials get them as trial_settings makes them, in place of "
                                                "the developer sign-in")
    p.add_argument("--codex-model-catalog", help="The environment's rendered Codex model-catalog.json on the clients volume "
                                                 "(policies/codex/<env>/model-catalog.json); required for codex trials")
    p.add_argument("--codex-config", help="Optional path to the environment's rendered Codex config.toml on the clients volume "
                                          "(policies/codex/<env>/config.toml); installed at /etc/codex/config.toml when present")
    p.add_argument("--trial-secret", default="",
                   help=f"Full name of the UC secret with cap-trial's OAuth secret (or set {TRIAL_SECRET_ENV} env var): "
                        "trials' Sandboxes are created as cap-trial")
    p.add_argument("--trial-client-id", required=True, help="cap-trial's application ID")
    p.add_argument("--policy-tier", help="Directory of the kit policy tier (Claude Code drop-ins or Codex requirements.toml), installed unless the variant drops it")
    p.add_argument("--policy-tier-kwarg", action="append", default=[], help="Agent kwarg key=value that the policy tier needs (repeatable; dropped with it)")
    p.add_argument("--skills", default="", help="Comma-separated skill roots relative to --skills-root (a version folder, skills/<name>/v<N>); empty: none")
    p.add_argument("--skills-root", help="Directory the --skills paths are relative to (the repository root in the bundle)")
    p.add_argument("--subagents-dir", default="",
                   help="Optional governed directory of Claude Code subagent .md files mounted 0444 root:root under $CLAUDE_CONFIG_DIR/agents/")
    p.add_argument("--mcp-servers", default="", help="Comma-separated Unity Catalog names of gateway MCP services for the agent; empty: none")
    p.add_argument("--shipped-components", choices=["config", "none"], default="none",
                   help="config: give the agent the MCP servers and skills of the published coding-agent config, as developers get them "
                        "(--skills and --mcp-servers add candidates on top, a candidate skill replacing the shipped version); none: only those flags")
    p.add_argument("--mcp-cassettes-dir", default="", help="Optional governed MCP cassettes volume root (/Volumes/<catalog>/cap_evals/mcp_cassettes)")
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
    p.add_argument("--live-usage-view", default="",
                   help="Optional narrow UC view (cap_evals.harbor_live_trial_usage) queried read-only between rounds for fallback early stop (zero mid-run writes)")
    p.add_argument("--max-fallback-pct", type=int, default=20,
                   help="Exact integer max fallback percentage (default 20) before between-round early stop trips")
    p.add_argument("--kit-commit", type=commit_sha, help="Git commit of the deployed bundle (a full SHA), recorded with each trial")
    p.add_argument("--rerun-excluded", action=argparse.BooleanOptionalAction, default=True,
                   help="Re-run excluded trials once with `harbor job resume`, keeping the excluded attempts under <run>/excluded/")
    p.add_argument("--arms", default="",
                   help='Candidate setups run beside this one, as a JSON list, e.g. [{"name": "v2", "skills": "release-notes/v2"}]: each has a '
                        "name and any of model, skills, mcp_servers (overriding this run's) and variant (default arm:<name>, after this run's "
                        "own as <variant>+arm:<name>). Each candidate is run <run-id>-<name>; this setup stays <run-id> (cap_harbor/arms.py)")
    p.add_argument("--measurement-group", default="", help="Shared measurement_group ID linking 1..3 child suite runs")
    p.add_argument("--measurement-group-roles", default="", help="Full roster of roles in this group, e.g. value,guard")
    p.add_argument("--suite-role", default="", help="Suite role: value, guard, or diagnostic")
    p.add_argument("--launch-mode", default="", help="Launch mode: measure_first (same-window) or on_change (cross-time)")
    p.add_argument("--pre-registered-claim", default="", help="Pre-registered claim: better or safe")
    p.add_argument("--planned-power", default="", help="Planner planned power in (0, 1) (omitted if unset)")
    p.add_argument("--sample-seed", default="", help="Sample manifest seed (omitted for hand-written suites)")
    p.add_argument("--sample-draws", default="", help="Sample manifest draw_count (omitted for hand-written suites)")
    p.add_argument("--false-approve-rate", default="", help="Planner false-approve rate (omitted if not computed)")
    p.add_argument("--false-block-rate", default="", help="Planner false-block rate (omitted if not computed)")
    p.add_argument("--guard-false-alarm-rate", default="", help="Planner guard false-alarm rate (omitted if not computed)")
    p.add_argument("--guard-catch-15pt", default="", help="Planner 15-pt guard detection rate (omitted if not computed)")
    p.add_argument("--study-id", default="", help="Value Study Studio study_id bound to this run")
    p.add_argument("--study-revision", default="", help="Locked study_specs_v1 revision_num bound to this run")
    p.add_argument("--value-card-digest", default="", help="Sealed Step 3 value_card_digest (64-hex SHA-256)")
    p.add_argument("--study-lock-digest", default="", help="Sealed Step 7 study_lock_digest (64-hex SHA-256)")
    p.add_argument("--study-suite-digest", default="", help="Expected canonical suite_digest (64-hex SHA-256) bound to this study run")
    p.add_argument("--study-run-kind", default="", help="Study run kind: 'calibration' (Step 8) or 'measurement' (Step 9)")
    p.add_argument("--ontology-access", default="", help="Trial access check (tools or a lowercase SHA-256 domain digest)")
    p.add_argument("--allow-fallback-route", action="store_true", default=False,
                   help="Allow a candidate UC model service with an active fallback route on a value-role suite (opt-in override; off by default)")
    a = p.parse_args(argv)
    if not a.trial_secret:
        a.trial_secret = os.environ.get(TRIAL_SECRET_ENV, "").strip()
    if not a.trial_secret:
        p.error(f"--trial-secret or {TRIAL_SECRET_ENV} environment variable is required")
    if a.agent == "terminus-2":
        # terminus-2 calls models from Harbor's process through litellm, which reads OPENAI_API_KEY (cap-eval's token) from os.environ.
        # Harbor resolves ${VAR} in task [environment|verifier] env from os.environ and exports it into the Sandbox, so keeping
        # OPENAI_API_KEY in Harbor's env lets any task exfiltrate cap-eval's token. Paused until a non-env key path exists.
        p.error("terminus-2 trials are paused: litellm requires OPENAI_API_KEY in Harbor's process env, which task env templates could exfiltrate into the Sandbox")
    if a.agent == "claude-code" and not a.developer_settings:
        p.error("--developer-settings is required for claude-code: trials get the developer drop-ins (and their model allowlist)")
    if a.agent == "codex" and not a.codex_model_catalog:
        p.error("--codex-model-catalog is required for codex: trials install the environment's rendered model-catalog.json")
    if a.agent == "codex" and not a.policy_tier and a.variant != "no-policy-tier":
        p.error("--policy-tier is required for codex unless --variant no-policy-tier is set")
    if a.subagents_dir and a.agent != "claude-code":
        p.error("--subagents-dir is supported only for claude-code")
    if a.claude_instructions_file and a.agent != "claude-code":
        p.error("--claude-instructions-file is supported only for claude-code")
    if a.agent == "command" and not a.command_argv_json:
        p.error("--command-argv-json is required for --agent command")
    if a.command_allow_apt_venv:
        if a.agent != "command":
            p.error("--command-allow-apt-venv is only valid with --agent command")
        if a.command_pip_find_links:
            p.error("--command-allow-apt-venv cannot be combined with --command-pip-find-links (air-gapped runs must use a pre-baked reviewed image)")
        if a.results_table:
            p.error("--command-allow-apt-venv is refused on gated runs (--results-table set); use a pre-baked reviewed image with python3-venv, uv, or pip installed")
        if a.launch_mode in ("measure_first", "on_change"):
            p.error("--command-allow-apt-venv is refused on gated launch modes; use a pre-baked reviewed image")
    if a.variant and not VARIANT.fullmatch(a.variant):
        p.error("--variant takes lowercase letters, digits and ._:@/+- (at most 80 characters)")
    if not (0 <= a.max_fallback_pct <= 100):
        p.error(f"--max-fallback-pct must be an integer in [0, 100], got {a.max_fallback_pct!r}")
    skills = [s.strip() for s in a.skills.split(",") if s.strip()]
    mcp = [s.strip() for s in a.mcp_servers.split(",") if s.strip()]
    if (skills or mcp) and not a.variant:
        p.error("--skills and --mcp-servers need a --variant that names the candidate, or its runs would join the as-shipped gate slot")
    if a.suite and (why := suite_problem(a.code_dir, a.suite)):
        p.error(f"--suite: {why}")
    if a.task_path:
        if a.suite or a.dataset:
            p.error("--task-path cannot be combined with --suite or --dataset")
        if not Path(a.task_path).is_dir():
            p.error(f"--task-path is not an existing directory: {a.task_path!r}")
    loaded_profile: dict = {}
    if a.suite and (profile := Path(a.code_dir) / Path(a.suite).with_suffix(".profile.yaml")).is_file():
        # The gate reads the suite's profile after the run; check it now, before any trial costs anything.
        if a.code_dir not in sys.path:
            sys.path.insert(0, a.code_dir)
        from gate import load_profile
        try:
            loaded_profile = load_profile(profile)
        except ValueError as e:
            p.error(f"the suite's profile: {e}")
        print(f"profile {profile.name}: checked")
    if a.code_dir not in sys.path:
        sys.path.insert(0, a.code_dir)
    effective_suite_role: str | None = None
    if a.suite_role or loaded_profile.get("suite_role"):
        try:
            effective_suite_role = check_launch_suite_role(a.suite_role, loaded_profile)
        except ValueError as e:
            p.error(str(e))
    if a.command_allow_apt_venv and effective_suite_role in ("value", "guard"):
        p.error(
            f"--command-allow-apt-venv is refused on gated suite_role={effective_suite_role!r}; "
            "use a pre-baked reviewed image with python3-venv, uv, or pip installed"
        )
    from cap_harbor import arms as arms_
    from cap_harbor.databricks_sandbox import SANDBOX_TOKEN_COMMAND
    from cap_harbor.results import digest, model_mismatches

    try:
        arms = arms_.parse(
            a.arms,
            run_id=a.run_id,
            model=a.model,
            skills=skills,
            mcp_servers=mcp,
            variant=a.variant,
            n_concurrent=a.n_concurrent,
            variant_pattern=VARIANT,
            subagents_dir=a.subagents_dir,
            agent=a.agent,
            instructions_file=a.claude_instructions_file,
            claude_dropins_dir=a.claude_dropins_dir,
            command_argv_json=a.command_argv_json,
            command_setup_requirements=a.command_setup_requirements,
            command_pip_find_links=a.command_pip_find_links,
            command_config_dir=a.command_config_dir,
            command_env_allowlist=a.command_env_allowlist,
        )
    except ValueError as e:
        p.error(f"--arms: {e}")
    paired = bool(arms[0].reader_pair)
    lookup_targets = {}
    try:
        study_labels = validate_study_args(a, arms)
        bind_study_pilot(a, arms, study_labels)
        if arms[0].native_settings():
            from cap_harbor.native_study import validate_suite
            from gate import canaries_of

            tasks = validate_suite(Path(a.code_dir), a.suite, study_labels["study_suite_digest"],
                                   lambda path: _is_canary_task(path, loaded_profile, canaries_of)[0], paired=paired)
            if paired:
                lookup_targets = tasks
    except ValueError as e:
        p.error(str(e))
    multi = len(arms) > 1
    if multi:
        try:
            datasets = dataset_source(a.code_dir, a.suite, a.dataset)
        except OSError as e:
            p.error(f"--suite: {e}")
        # Registry-dataset suites (such as suites/calibrated.yaml) are capped at MAX_DATASET_ARMS (current + 1 candidate) to guard the
        # 7200s Harbor task timeout until multi-arm runtime and copy_out durations are measured on Databricks.
        if datasets and len(arms) > MAX_DATASET_ARMS:
            p.error(f"--arms: a registry-dataset suite (such as suites/calibrated.yaml) runs at most {MAX_DATASET_ARMS} arms "
                    f"(current plus {MAX_DATASET_ARMS - 1} candidate) to guard the 7200s timeout; got {len(arms)}. "
                    "Compare one candidate at a time, or use a local-task suite")

    if paired:
        from cap_harbor import reader_runtime

        w = reader_runtime.job_workspace(a, study_labels, arms)
    elif a.ontology_access:
        from cap_harbor import ontology_access

        if not a.run_id.startswith("job-"):
            p.error("--ontology-access requires the parent Job run ID")
        w = ontology_access.job_workspace(
            a.run_id.removeprefix("job-"), "cap-harbor-codex" if a.agent == "codex" else "cap-harbor-regression",
            parameters={"ontology_access": a.ontology_access, "study_id": a.study_id,
                        "study_run_kind": a.study_run_kind, "arms": a.arms},
            trial_secret=a.trial_secret, trial_client_id=a.trial_client_id,
        )
        trial, trial_secret = verified_trial_client(w, a)
        ontology_access.require_access(a.ontology_access, trial)
    else:
        w = WorkspaceClient()
    if arms[0].ontology_control:
        from cap_harbor.native_study import sealed_lookups

        lookup_targets = sealed_lookups(a.results_table, study_labels, a.suite, tasks)
    # G1 + H2 Choice A: snapshot each arm's configured priority-1 destination and active fallback routes before spend.
    configured_routing = {
        m: resolve_configured_routing(w, m)
        for m in sorted({arm.model for arm in arms if arm.model})
    }
    if paired:
        from cap_harbor.reader_policy import ReaderError

        route = configured_routing.get(a.model) or {}
        primary = route.get("primary")
        if route.get("lookup_ok") is not True or not isinstance(primary, str) or not primary.strip():
            raise ReaderError("model")
    if fallback_route_errors := check_candidate_fallback_routes(
        arms,
        configured_routing,
        suite_role=effective_suite_role,
        multi=multi,
        allow_fallback_route=a.allow_fallback_route,
    ):
        p.error("; ".join(fallback_route_errors))
    shipped = None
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
        shipped = (shipped_mcp, shipped_skills)
    components = {}
    for arm in arms:
        arm_agent = (getattr(arm, "agent", "") or a.agent).strip()
        arm_mcp, arm_skills = list(arm.mcp_servers), list(arm.skills)
        if shipped is not None and arm_agent in AGENT_IDS:
            arm_mcp = with_candidates(shipped[0], arm_mcp, key=lambda f: f)
            # A skill root holds <name>/SKILL.md, and <name> is what the agent sees, so a candidate replaces the shipped skill of that name.
            arm_skills = with_candidates(shipped[1], arm_skills, key=lambda s: skill_names(Path(a.skills_root or "") / s) or s)
        skill_dirs = [Path(a.skills_root or "") / s for s in arm_skills]
        where = f" (arm {arm.name})" if multi else ""
        if missing := [str(d) for d in skill_dirs if not a.skills_root or not d.is_dir()]:
            p.error(f"--skills{where}: no such folder under --skills-root: {', '.join(missing)}")
        if arm_mcp and arm_agent not in ("claude-code", "codex"):
            p.error(f"MCP servers go to Claude Code and Codex trials only, not {arm_agent}")
        components[arm.name] = (arm_mcp, skill_dirs)
    with_tier = a.policy_tier is not None and a.variant != "no-policy-tier"

    host = w.config.host.rstrip("/")
    token = w.config.authenticate()["Authorization"].split(" ", 1)[1]
    # Scoped runs already verified cap-trial before even looking up model routes.
    if not paired and not a.ontology_access:
        trial, trial_secret = verified_trial_client(w, a)
        print(f"trials' Sandboxes are created as {a.trial_client_id}")
    if multi:
        # A run id is used once: an arm's leftover output on this host would satisfy the stagger without caching anything.
        outputs = [
            arms_.manifest_path(Path(a.volume), a.run_id),
            *[d for arm in arms for d in (Path(a.volume) / arm.run_id, Path("/tmp/harbor-jobs") / arm.run_id)],
        ]
        if taken := [str(d) for d in outputs if d.exists()]:
            raise RuntimeError(f"these run folders already exist, so the run id was used before: {taken}")
    preflight_mcp_cassettes(
        Path(a.code_dir),
        suite=a.suite,
        task_path=getattr(a, "task_path", None),
        cassettes_dir=getattr(a, "mcp_cassettes_dir", "") or None,
        agent=a.agent,
    )
    canary_stage_dir, staged_suite, staged_task_path, canary_secrets = stage_canaries(
        Path(a.code_dir),
        suite=a.suite,
        task_path=getattr(a, "task_path", None),
        profile=loaded_profile,
        agent=a.agent,
        **({"protected": True} if (
            (paired and getattr(a, "protected_questions", None)) or synthetic_contract_control(a, study_labels)
        ) else {}),
    )
    plans: list[ArmPlan] = []
    in_flight_exc = False
    local = ExitStack()
    try:
        if paired and canary_stage_dir is not None:
            local.callback(shutil.rmtree, canary_stage_dir)
            canary_stage_dir = None
        for arm in arms:
            if paired:
                # Own the directory before the first settings file is written.
                root = Path("/tmp/harbor-jobs") / arm.run_id
                root.mkdir(mode=0o700, parents=True)
                local.callback(shutil.rmtree, root)
            plans.append(
                plan_arm(
                    a, arm, *components[arm.name], with_tier, host, SANDBOX_TOKEN_COMMAND, len(arms),
                    suite_override=staged_suite, task_path_override=staged_task_path,
                )
            )
        if arms[0].native_settings():
            from cap_harbor.native_study import check_matching_settings

            check_matching_settings(*plans)
        reader_ids = {}
        reader = None
        grades = None
        with ExitStack() as auth:
            if paired:
                envs, reader_ids, reader = auth.enter_context(
                    _reader_environments(w, a, study_labels, arms, plans, token, canary_secrets)
                )
                scrub_values = ()
            else:
                secret_dir, secret_file = write_secret_file(trial_secret)
                auth.callback(shutil.rmtree, secret_dir, ignore_errors=True)
                scrub_values = (token, trial_secret, *canary_secrets.values())
                env = build_harbor_env(host, a.trial_client_id, secret_file, a.code_dir)
                envs = {arm.name: env for arm in arms}
            if multi and not paired:
                manifest = arms_.write_manifest(Path(a.volume), a.run_id, arms,
                                                {plan.arm.name: arms_.digest(arm_config(a, plan, digest)) for plan in plans})
                print(f"arms: {', '.join(f'{plan.arm.name} as {plan.arm.run_id} (variant {plan.arm.variant or 'as shipped'})' for plan in plans)}; "
                      f"manifest {manifest}")

            use_early_stop = bool(getattr(a, "live_usage_view", "") and int(a.attempts) > 1)
            on_round_complete = None
            if use_early_stop:
                from pyspark.sql import SparkSession as _SparkSession, functions as _F

                _spark = _SparkSession.builder.getOrCreate()
                _aux_by_arm = {
                    plan.arm.name: set(resolve_configured_aux_services(a.agent, plan.settings_dirs, own_model=plan.arm.model))
                    for plan in plans
                }

                def _query_live_usage(plan: ArmPlan):
                    return _spark.table(a.live_usage_view).where(_F.col("run_id") == plan.arm.run_id).collect()

                def _on_round_complete(round_id: int, active_plans: list[ArmPlan]) -> set[str]:
                    return evaluate_round_fallback_stop(
                        round_id=round_id,
                        active_plans=active_plans,
                        attempts=a.attempts,
                        max_fallback_pct=a.max_fallback_pct,
                        configured_routing=configured_routing,
                        live_usage_rows_fn=_query_live_usage,
                        aux_services_by_arm=_aux_by_arm,
                    )

                on_round_complete = _on_round_complete

            if multi or use_early_stop:
                lookup_verified = False

                def _first_round_check() -> bool:
                    nonlocal lookup_verified
                    from cap_harbor.native_study import observed_lookup

                    try:
                        required = plans if paired else [plans[1]]
                        verified = [observed_lookup(p.local_out, p.arm, a.agent, lookup_targets,
                                                    verify_codex_sql=p.verify_codex_sql,
                                                    controlled_query=p.controlled_query) for p in required]
                        lookup_verified = all(verified)
                    except Exception:
                        # Do not expose logs, model text or customer records.
                        lookup_verified = False
                    print(f"CAP_ONTOLOGY_LOOKUP_V1 {a.run_id} {'observed' if lookup_verified else 'unverified'}", flush=True)
                    if paired and not lookup_verified:
                        # No per-arm finalization on failure. The pair still scrubs both outputs.
                        raise RuntimeError("STUDIO_ONTOLOGY_LOOKUP_UNVERIFIED")
                    return lookup_verified

                outcomes = run_interleaved_arms(
                    plans,
                    a.attempts,
                    lambda plan, round_id, mode: run_arm_round(plan, round_id, a, envs[plan.arm.name],
                                                               log_mode=mode, reader=reader),
                    lambda plan, rc, res: finalize_arm(plan, a, scrub_values, model_mismatches, returncode=rc, resumed=res),
                    on_round_complete=on_round_complete,
                    reader=reader,
                    **({"first_round_check": _first_round_check} if paired or lookup_targets else {}),
                )
                if lookup_targets and not lookup_verified:
                    # Guided tool studies retain scrubbed diagnostics.
                    raise RuntimeError("STUDIO_ONTOLOGY_LOOKUP_UNVERIFIED")
            else:
                outcomes = run_arms(plans, lambda plan: run_arm(plan, a, env, scrub_values, model_mismatches))
            if paired and getattr(a, "protected_questions", None):
                from cap_harbor.protected_submissions import grade_submissions

                reader.remaining()
                if reader.controlled:
                    from cap_harbor.reader_tool import check_transcripts

                    check_transcripts([plan.local_out for plan in plans], reader.grading[0])
                grades = grade_submissions(w, reader.grading, a.protected_questions, plans, lookup_targets)
                reader.remaining()
        if canary_stage_dir is not None:
            shutil.rmtree(canary_stage_dir, ignore_errors=True)
        if paired and any(o.error or o.mismatches or o.returncode or o.resumed for o in outcomes.values()):
            raise RuntimeError("Incomplete paired reader comparison")
        failed = []
        for plan in plans:
            if (o := outcomes[plan.arm.name]).error:
                failed.append(f"{plan.arm.name}: {o.error}")
            elif o.mismatches:
                failed.append(f"{plan.arm.name}: {len(o.mismatches)} trials ran another model than the one asked for; not recording it: "
                              f"{o.mismatches[:5]}")
        recordable = [plan for plan in plans if not outcomes[plan.arm.name].error and not outcomes[plan.arm.name].mismatches]
        if a.results_table and recordable:
            from cap_harbor.results import append, trial_rows
            from pyspark.sql import SparkSession

            canary_names = set(canary_secrets)
            spark = SparkSession.builder.getOrCreate()
            group_labels = build_group_labels(a)
            paired_rows = []
            for plan in recordable:
                cfg_info = configured_routing.get(plan.arm.model) or {}
                cfg_primary = cfg_info.get("primary")
                cfg_fallbacks = cfg_info.get("fallbacks") or []
                cfg_lookup_ok = bool(cfg_info.get("lookup_ok"))
                arm_agent = (getattr(plan.arm, "agent", "") or a.agent).strip()
                aux_services = resolve_configured_aux_services(arm_agent, plan.settings_dirs, own_model=plan.arm.model)
                provenance_labels = build_arm_provenance_labels(a, plan, digest)
                if paired:
                    provenance_labels["study_reader_id"] = reader_ids[plan.arm.name]
                    if reader.visibility:
                        provenance_labels["study_reader_visibility"] = reader.visibility
                    if reader.restricted_sandbox:
                        provenance_labels["study_reader_scope"] = "restricted_sandbox"
                    if plan.controlled_query:
                        from cap_harbor.reader_tool import MCP_TOOLS, VERSION

                        provenance_labels["study_reader_scope"] = VERSION
                        provenance_labels["study_enabled_mcp_tools"] = ",".join(MCP_TOOLS)
                if provenance_labels.get("byo_artifact_pinning") == "unpinned":
                    print(
                        f"{plan.prefix}WARNING: BYO arm has no command_setup_requirements (--require-hashes) lockfile; "
                        "recording byo_artifact_pinning=unpinned"
                    )
                run_labels = {
                    **measurement_identity(plan.arm.name, a.run_id, multi, study_labels),
                    **(
                        {
                            **({"configured_primary_model": str(cfg_primary)} if cfg_primary else {}),
                            "configured_fallback_models": (",".join(str(x) for x in cfg_fallbacks) if cfg_fallbacks else "none"),
                        }
                        if cfg_lookup_ok
                        else {"configured_routing": "unknown"}
                    ),
                    "configured_aux_services": (",".join(aux_services) if aux_services else "none"),
                    **provenance_labels,
                    **group_labels,
                    **study_labels,
                } or None
                root = plan.local_out if paired else Path(a.volume) / plan.arm.run_id
                try:
                    rows = trial_rows(root, plan.arm.run_id, a.suite or a.dataset or a.task_path or a.task, a.kit_commit,
                                      digest([Path(d) for d in plan.settings_dirs]), variant=plan.arm.variant or None,
                                      labels=run_labels, canaries=canary_names or None, code_dir=a.code_dir)
                except Exception:
                    if paired:
                        raise RuntimeError("Could not read paired reader results") from None
                    raise
                if paired:
                    from cap_harbor.native_study import check_reader_rows

                    check_reader_rows(rows, a, host, lookup_targets, canary_names)
                    paired_rows.extend(rows)
                    continue
                # fresh: this run's first write, so any row already there for it came from somewhere else (a trial with table access).
                recorded = append(spark, a.results_table, rows, fresh=True)
                print(f"{plan.prefix}recorded {recorded} of {len(rows)} trials in {a.results_table}")
            if paired:
                if grades is not None:
                    from cap_harbor.protected_submissions import apply_grades

                    apply_grades(paired_rows, grades)
                _publish_reader_pair(a, plans, paired_rows, local, spark)
        if failed:
            raise RuntimeError("; ".join(failed))
        return next((o.returncode or o.resumed for o in outcomes.values() if o.returncode or o.resumed), 0)
    except BaseException:
        in_flight_exc = True
        raise
    finally:
        if canary_stage_dir is not None and canary_stage_dir.exists():
            shutil.rmtree(canary_stage_dir, ignore_errors=True)
        local.close()
        try:
            cleaned = cleanup_wheelhouse_snapshots(plans)
        except RuntimeError as cleanup_exc:
            if in_flight_exc:
                print(f"WARNING: {cleanup_exc}", file=sys.stderr)
            else:
                raise
        else:
            if cleaned:
                print(f"cleaned up {cleaned} temporary BYO wheelhouse snapshot(s)")


if __name__ == "__main__":
    # Databricks Python tasks treat any SystemExit, even 0, as a failure (and then retry), so only raise on error.
    if main() != 0:
        raise RuntimeError("Harbor job failed; see the run output above")
