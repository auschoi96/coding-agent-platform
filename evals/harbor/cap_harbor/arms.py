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
from dataclasses import dataclass
from pathlib import Path

CURRENT = "current"
# harbor_job's control variant: the run without the kit's policy tier, which is the whole run's (every arm has it or none does).
CONTROL = "no-policy-tier"
NAME = re.compile(r"[a-z][a-z0-9-]{0,39}")
# A run id from a manifest becomes one folder name under the volume: no separators, no dots.
RUN_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,127}")
KEYS = frozenset({"name", "model", "skills", "mcp_servers", "variant"})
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


def _names(value, arm: str, key: str) -> tuple[str, ...]:
    if not isinstance(value, str):
        raise ValueError(f"arm {arm!r}: {key} is a comma-separated string, like the Job parameter")
    return tuple(s.strip() for s in value.split(",") if s.strip())


def parse(text: str, *, run_id: str, model: str, skills: list[str], mcp_servers: list[str], variant: str, n_concurrent: int,
          variant_pattern: re.Pattern) -> list[Arm]:
    """The arms of a run, `current` first. text is the Job parameter: empty for a single run, else a JSON list of candidates, each with a
    name and any of model, skills, mcp_servers (overriding the Job's) and variant. Raises ValueError naming the arm at fault."""
    current = Arm(CURRENT, run_id, model, tuple(skills), tuple(mcp_servers), variant)
    if not text.strip():
        return [current]
    try:
        listed = json.loads(text)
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
        arms.append(Arm(name, f"{run_id}-{name}", arm_model.strip(),
                        _names(spec["skills"], name, "skills") if "skills" in spec else tuple(skills),
                        _names(spec["mcp_servers"], name, "mcp_servers") if "mcp_servers" in spec else tuple(mcp_servers),
                        full))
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


def write_manifest(volume: Path, comparison: str, arms: list[Arm], digests: dict[str, str]) -> Path:
    """The run's arms, written before any arm starts. Refuses an existing manifest: a run id is used once."""
    path = manifest_path(volume, comparison)
    body = {"schema": 1, "comparison": comparison,
            "arms": [{"name": a.name, "run_id": a.run_id, "model": a.model, "variant": a.variant, "skills": list(a.skills),
                      "mcp_servers": list(a.mcp_servers), "digest": digests[a.name]} for a in arms]}
    with path.open("x") as f:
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
