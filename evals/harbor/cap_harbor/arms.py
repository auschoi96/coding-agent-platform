"""Arms: candidate setups run beside the Job's own setup in one Job run (M16 PR-I1).

The Job's own setup is always the arm `current` and keeps the run id job-<id>, so the gate, the dashboards, the alerts and the canary read
it as they read a single run. Each candidate is its own run, job-<id>-<name>, in its own folder with the <run>/<job>/<trial> layout every
reader assumes, and always carries a variant (arm:<name> unless given, after the Job's own as <job variant>+<arm variant>): an ungated
candidate without one would join an as-shipped gate slot and become an unflagged baseline. The manifest <volume>/job-<id>.arms.json lists
the arms; the per-trial tasks (integrity, quality, review, the MLflow run) reach every arm through expand(). Until PR-J pairs them, the gate
judges `current` only."""

import hashlib
import json
import re
from contextlib import ExitStack
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Sequence

CURRENT = "current"
MODELED_DATA = "modeled-data"
READER_PAIR_RE = re.compile(r"[0-9a-f]{64}")
# harbor_job's control variant: the run without the kit's policy tier, which is the whole run's (every arm has it or none does).
CONTROL = "no-policy-tier"
NAME = re.compile(r"[a-z][a-z0-9-]{0,39}")
# A run id from a manifest becomes one folder name under the volume: no separators, no dots.
RUN_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,127}")
# Never expose allow_apt_venv / command_allow_apt_venv per-arm: gated multi-arm runs must never invoke apt.
KEYS = frozenset({
    "name",
    "agent",
    "model",
    "skills",
    "mcp_servers",
    "mcp_tools",
    "reader_pair",
    "runtime_image",
    "sdk_package",
    "variant",
    "subagents_dir",
    "instructions_file",
    "claude_dropins_dir",
    "command_argv_json",
    "command_setup_requirements",
    "command_pip_find_links",
    "command_config_dir",
    "command_env_allowlist",
})
_COMMAND_ONLY_KEYS = frozenset({
    "command_argv_json",
    "command_setup_requirements",
    "command_pip_find_links",
    "command_config_dir",
    "command_env_allowlist",
})
_CLAUDE_ONLY_KEYS = frozenset({"subagents_dir", "instructions_file"})
_ALLOWED_ARM_AGENTS = frozenset({"claude-code", "codex", "command"})
MAX_CANDIDATES = 3
# Sandboxes a workspace runs at once, the plan's figure (docs/plan.md M16 PR-I), measured in PR-I1's proof. Every arm runs at the Job's
# n_concurrent.
SANDBOX_QUOTA = 200


@dataclass(frozen=True)
class Arm:
    name: str
    run_id: str
    model: str
    skills: tuple[str, ...]
    mcp_servers: tuple[str, ...]
    variant: str  # "" is the setup as shipped
    subagents_dir: str = ""
    agent: str = ""
    instructions_file: str = ""
    claude_dropins_dir: str = ""
    command_argv_json: str = ""
    command_setup_requirements: str = ""
    command_pip_find_links: str = ""
    command_config_dir: str = ""
    command_env_allowlist: tuple[str, ...] = ()
    runtime_image: str = ""
    sdk_package: str = ""
    mcp_tools: str = ""
    # Derived for current only. Neither is accepted from the Job parameter.
    absent_sdk_package: str = ""
    ontology_control: bool = False
    # A profile digest shared by both arms. No reader identity or secret reference.
    reader_pair: str = ""

    def native_settings(self) -> dict:
        return {k: getattr(self, k) for k in (
            "runtime_image", "sdk_package", "absent_sdk_package", "mcp_tools", "ontology_control", "reader_pair"
        ) if getattr(self, k)}


ONTOLOGY_SERVER = "system.ai.genie_one_mcp"
ONTOLOGY_TOOLS = "ontology_get_asset_info,ontology_list_domains,ontology_search"
# Keep in step with shared/studio-arm-pins.ts in the app.
_IMAGE = re.compile(
    r"([a-z0-9_]{1,255}\.cap_images)\.(?![a-z0-9_-]*(?:___|_-|-_))"
    r"[a-z0-9](?:[a-z0-9_-]{0,122}[a-z0-9])?@sha256:[0-9a-f]{64}"
)
_PACKAGE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*==[0-9]+(?:\.[0-9]+){1,3}")


def validate_package(package: str) -> None:
    if not isinstance(package, str) or len(package) > 255 or not _PACKAGE.fullmatch(package):
        raise ValueError("sdk_package requires a normalized name and exact 2–4 part numeric version")


def image_schema(image: str) -> str:
    match = isinstance(image, str) and _IMAGE.fullmatch(image)
    if not match:
        raise ValueError("runtime_image requires <catalog>.cap_images.<artifact>@sha256:<64 lowercase hex>")
    return match[1]


def _native_candidate(spec: dict, current: Arm, count: int) -> dict:
    if not {"runtime_image", "sdk_package", "mcp_tools", "reader_pair"}.intersection(spec):
        return {}
    if count != 1 or current.agent not in ("claude-code", "codex"):
        raise ValueError("native studies require one candidate against Claude Code or Codex current")
    if (spec.get("model", current.model) != current.model or spec.get("agent", current.agent) != current.agent
            or current.skills or current.mcp_servers or current.subagents_dir or current.instructions_file
            or current.claude_dropins_dir or any(getattr(current, k) for k in _COMMAND_ONLY_KEYS)
            or current.variant != "study:explicit-components"):
        raise ValueError("native studies require the same harness and model without other components or overlays")
    if "reader_pair" in spec:
        pair = spec["reader_pair"]
        if (not isinstance(pair, str) or not READER_PAIR_RE.fullmatch(pair)
                or spec != {"name": MODELED_DATA, "mcp_servers": ONTOLOGY_SERVER,
                            "mcp_tools": ONTOLOGY_TOOLS, "reader_pair": pair}):
            raise ValueError("reader_pair requires the exact modeled-data arm and a lowercase SHA-256 digest")
        return {"reader_pair": pair, "mcp_tools": ONTOLOGY_TOOLS}
    if set(spec) - {"name", "agent", "model", "mcp_servers", "runtime_image", "sdk_package", "mcp_tools"}:
        raise ValueError("native studies refuse other arm overrides")
    if "mcp_tools" in spec:
        if (spec.get("mcp_servers") != ONTOLOGY_SERVER or spec["mcp_tools"] != ONTOLOGY_TOOLS
                or "runtime_image" in spec or "sdk_package" in spec):
            raise ValueError("mcp_tools requires exactly the three ontology read tools and their server alone")
        return {"mcp_tools": ONTOLOGY_TOOLS}
    if not {"runtime_image", "sdk_package"} <= spec.keys() or "mcp_servers" in spec:
        raise ValueError("runtime_image and sdk_package must be provided together without MCP")
    image_schema(spec["runtime_image"])
    validate_package(spec["sdk_package"])
    return {"runtime_image": spec["runtime_image"], "sdk_package": spec["sdk_package"]}


def _arm_object(pairs: list[tuple]) -> dict:
    spec = dict(pairs)
    if len(spec) != len(pairs) and {"runtime_image", "sdk_package", "mcp_tools", "reader_pair"}.intersection(spec):
        raise ValueError("duplicate native arm fields")
    return spec


def _names(value, arm: str, key: str) -> tuple[str, ...]:
    if not isinstance(value, str):
        raise ValueError(f"arm {arm!r}: {key} is a comma-separated string, like the Job parameter")
    return tuple(s.strip() for s in value.split(",") if s.strip())


def _opt_str(spec: dict, key: str, arm: str, default: str = "") -> str:
    if key not in spec:
        return default
    val = spec[key]
    if not isinstance(val, str):
        raise ValueError(f"arm {arm!r}: {key} must be a string")
    return val.strip()


def _opt_env_allowlist(spec: dict, arm: str, default: tuple[str, ...] = ()) -> tuple[str, ...]:
    if "command_env_allowlist" not in spec:
        return default
    raw = spec["command_env_allowlist"]
    if not isinstance(raw, list) or not all(isinstance(x, str) for x in raw):
        raise ValueError(f"arm {arm!r}: command_env_allowlist must be a list of KEY=VALUE strings")
    return tuple(x.strip() for x in raw if x.strip())


def parse(
    text: str,
    *,
    run_id: str,
    model: str,
    skills: list[str],
    mcp_servers: list[str],
    variant: str,
    n_concurrent: int,
    variant_pattern: re.Pattern,
    subagents_dir: str = "",
    agent: str = "",
    instructions_file: str = "",
    claude_dropins_dir: str = "",
    command_argv_json: str = "",
    command_setup_requirements: str = "",
    command_pip_find_links: str = "",
    command_config_dir: str = "",
    command_env_allowlist: Sequence[str] = (),
) -> list[Arm]:
    """The arms of a run, `current` first. text is the Job parameter: empty for a single run, else a JSON list of candidates, each with a
    name and any of agent, model, skills, mcp_servers, subagents_dir, instructions_file, claude_dropins_dir, command_* (overriding the Job's)
    and variant. Raises ValueError naming the arm at fault."""
    base_agent = agent.strip()
    base_env = tuple(str(x).strip() for x in command_env_allowlist if str(x).strip())
    current = Arm(
        CURRENT,
        run_id,
        model,
        tuple(skills),
        tuple(mcp_servers),
        variant,
        subagents_dir=subagents_dir.strip(),
        agent=base_agent,
        instructions_file=instructions_file.strip(),
        claude_dropins_dir=claude_dropins_dir.strip(),
        command_argv_json=command_argv_json.strip(),
        command_setup_requirements=command_setup_requirements.strip(),
        command_pip_find_links=command_pip_find_links.strip(),
        command_config_dir=command_config_dir.strip(),
        command_env_allowlist=base_env,
    )
    if not text.strip():
        return [current]
    try:
        listed = json.loads(text, object_pairs_hook=_arm_object)
    except json.JSONDecodeError as e:
        raise ValueError(f"arms is not JSON: {e.msg} (character {e.pos})") from None
    if not isinstance(listed, list) or not listed or not all(isinstance(spec, dict) for spec in listed):
        raise ValueError('arms is a JSON list of objects, e.g. [{"name": "v2", "skills": "release-notes/v2"}]')
    if len(listed) > MAX_CANDIDATES:
        raise ValueError(f"arms lists {len(listed)} candidates; at most {MAX_CANDIDATES}")
    arms = [current]
    for i, spec in enumerate(listed, 1):
        name = spec.get("name")
        if not isinstance(name, str) or not NAME.fullmatch(name):
            raise ValueError(f"arm {name if isinstance(name, str) else f'#{i}'!r}: the name must match {NAME.pattern}")
        if name == CURRENT:
            raise ValueError(f"arm {name!r}: the Job's own setup is {CURRENT}; name candidates otherwise")
        if name in (a.name for a in arms):
            raise ValueError(f"arm {name!r}: listed twice")
        if unknown := sorted(set(spec) - KEYS):
            raise ValueError(f"arm {name!r}: unknown keys {', '.join(unknown)} (allowed: {', '.join(sorted(KEYS))})")
        native = _native_candidate(spec, current, len(listed))
        if "reader_pair" in native:
            # The only difference is the verified reader assigned by the parent Job.
            arms[0] = replace(current, mcp_servers=(ONTOLOGY_SERVER,), **native)
        elif native:
            arms[0] = replace(current, absent_sdk_package=native.get("sdk_package", ""), ontology_control="mcp_tools" in native)
        own = spec.get("variant", f"arm:{name}")
        if not isinstance(own, str) or not own:
            raise ValueError(f"arm {name!r}: variant must be a non-empty string")
        if CONTROL in own.split("+"):
            raise ValueError(f"arm {name!r}: {CONTROL} drops the policy tier, which is the whole run's; run the control as its own run")
        full = f"{variant}+{own}" if variant else own
        if not variant_pattern.fullmatch(full):
            raise ValueError(f"arm {name!r}: its variant {full!r} must match {variant_pattern.pattern}")
        arm_model = spec.get("model", model)
        if not isinstance(arm_model, str) or not arm_model.strip():
            raise ValueError(f"arm {name!r}: model must be a non-empty string")

        raw_agent = _opt_str(spec, "agent", name, default=base_agent)
        if "agent" in spec:
            allowed_agents = ({base_agent, "command"} if base_agent else _ALLOWED_ARM_AGENTS)
            if not raw_agent or raw_agent not in allowed_agents:
                raise ValueError(
                    f"arm {name!r}: agent must be one of {', '.join(sorted(allowed_agents))}, got {raw_agent!r}"
                )
        same_agent = (not base_agent) or (raw_agent == base_agent)
        arm_subagents = _opt_str(spec, "subagents_dir", name, default=subagents_dir.strip() if same_agent else "")
        arm_instructions = _opt_str(spec, "instructions_file", name, default=instructions_file.strip() if same_agent else "")
        arm_dropins = _opt_str(spec, "claude_dropins_dir", name, default=claude_dropins_dir.strip() if same_agent else "")
        arm_cmd_argv = _opt_str(spec, "command_argv_json", name, default=command_argv_json.strip() if same_agent else "")
        arm_cmd_reqs = _opt_str(
            spec, "command_setup_requirements", name, default=command_setup_requirements.strip() if same_agent else ""
        )
        arm_cmd_links = _opt_str(
            spec, "command_pip_find_links", name, default=command_pip_find_links.strip() if same_agent else ""
        )
        arm_cmd_cfg = _opt_str(spec, "command_config_dir", name, default=command_config_dir.strip() if same_agent else "")
        arm_cmd_env = _opt_env_allowlist(spec, name, default=base_env if same_agent else ())

        if raw_agent == "command":
            if bad_claude := sorted(k for k in _CLAUDE_ONLY_KEYS if spec.get(k)):
                raise ValueError(f"arm {name!r}: {', '.join(bad_claude)} cannot be used with agent='command'")
            if not arm_cmd_argv:
                raise ValueError(f"arm {name!r}: agent='command' requires command_argv_json")
        else:
            if bad_cmd := sorted(k for k in _COMMAND_ONLY_KEYS if spec.get(k)):
                raise ValueError(
                    f"arm {name!r}: {', '.join(bad_cmd)} require agent='command' (got agent={raw_agent or 'default'!r})"
                )
            if raw_agent and raw_agent != "claude-code":
                if bad_claude := sorted(k for k in _CLAUDE_ONLY_KEYS if spec.get(k)):
                    raise ValueError(f"arm {name!r}: {', '.join(bad_claude)} require agent='claude-code'")

        arms.append(
            Arm(
                name,
                f"{run_id}-{name}",
                arm_model.strip(),
                _names(spec["skills"], name, "skills") if "skills" in spec else tuple(skills),
                _names(spec["mcp_servers"], name, "mcp_servers") if "mcp_servers" in spec else tuple(mcp_servers),
                full,
                subagents_dir=arm_subagents,
                agent=raw_agent,
                instructions_file=arm_instructions,
                claude_dropins_dir=arm_dropins,
                command_argv_json=arm_cmd_argv,
                command_setup_requirements=arm_cmd_reqs,
                command_pip_find_links=arm_cmd_links,
                command_config_dir=arm_cmd_cfg,
                command_env_allowlist=arm_cmd_env,
                **native,
            )
        )
    slots: dict[tuple[str, str], str] = {}
    for arm in arms:
        # The gate's slot includes the model and the variant: two arms in one slot would pool as each other's baseline.
        if (other := slots.setdefault((arm.model, arm.variant), arm.name)) != arm.name:
            raise ValueError(f"arm {arm.name!r}: same model and variant as {other!r}; give it its own variant")
    if len(arms) * n_concurrent > SANDBOX_QUOTA:
        raise ValueError(f"{len(arms)} arms × n_concurrent {n_concurrent} = {len(arms) * n_concurrent} Sandboxes at once; "
                         f"the workspace runs at most {SANDBOX_QUOTA}")
    return arms


def digest(config: dict) -> str:
    """The SHA-256 of an arm's resolved setup (canonical JSON), recorded in the manifest."""
    return hashlib.sha256(json.dumps(config, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def manifest_path(volume: Path, comparison: str) -> Path:
    return Path(volume) / f"{comparison}.arms.json"


def write_manifest(volume: Path, comparison: str, arms: list[Arm], digests: dict[str, str], *,
                   rollback: ExitStack | None = None) -> Path:
    """Publish the run's arms once. Reader pairs defer publication until both arms have finished."""
    path = manifest_path(volume, comparison)
    body = {"schema": 1, "comparison": comparison,
            "arms": [
                {
                    "name": a.name, "run_id": a.run_id, "model": a.model, "variant": a.variant, "skills": list(a.skills),
                    "mcp_servers": list(a.mcp_servers), "digest": digests[a.name],
                    **a.native_settings(),
                    **({"agent": a.agent} if a.agent else {}),
                    **({"subagents_dir": a.subagents_dir} if a.subagents_dir else {}),
                    **({"instructions_file": a.instructions_file} if a.instructions_file else {}),
                    **({"claude_dropins_dir": a.claude_dropins_dir} if a.claude_dropins_dir else {}),
                    **({"command_config_dir": a.command_config_dir} if a.command_config_dir else {}),
                    **({"command_setup_requirements": a.command_setup_requirements} if a.command_setup_requirements else {}),
                    **({"command_pip_find_links": a.command_pip_find_links} if a.command_pip_find_links else {}),
                }
                for a in arms
            ]}
    with path.open("x") as f:
        if rollback is not None:
            rollback.callback(path.unlink)
        f.write(json.dumps(body, indent=1) + "\n")
    return path


def expand(volume: Path, run_ids: list[str]) -> list[str]:
    """run_ids plus, for each run with a manifest, its arms' run ids, in order and each once (a run id listed beside its own arms
    would otherwise be scanned, and appended, twice)."""
    out: list[str] = []
    for run_id in run_ids:
        path = manifest_path(volume, run_id)
        listed = [a["run_id"] for a in json.loads(path.read_text())["arms"]] if path.is_file() else []
        if bad := [rid for rid in listed if not isinstance(rid, str) or not RUN_ID.fullmatch(rid)]:
            raise ValueError(f"{path}: not run ids: {bad}")
        for rid in (run_id, *listed):
            if rid not in out:
                out.append(rid)
    return out
