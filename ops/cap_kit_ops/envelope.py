"""The plan envelope, PR-2b-2 (docs/plan.md M17, "PR-2b's design"): what an approval signs about a change's plan, and the check that
apply's plans stay inside it.

Plan mode with --change prints the envelope as its `envelope` step: per stage, the sorted (key, action) pairs of everything that would
change, never a value, and their hash, SHA-256 of the canonical JSON {format, release, base, tree, stages}. The approver signs that
hash (the approvals row's envelope_sha256). At apply (2b-3), each stage is planned again against the state as it then is, and goes on
only if every pair of that plan is in the envelope's pairs for the stage; anything else stops the run before the stage writes: plan
again, and approve that plan.

What a pair leaves out: a bundle's `skip`, Terraform's no-op and a data source's `read` change nothing, so they're never in an envelope
and never outside one. A plan can lose pairs (a create already applied by an earlier attempt plans as nothing), never gain one.

These are pure functions: nothing here reads a workspace.
"""
from __future__ import annotations

import hashlib
import json
import re

FORMAT = 1
STAGES = ("core", "admin", "terraform", "telemetry", "evals")  # deploy.STAGES, kept equal by ops/tests: an envelope covers them all
STATE_ONLY = " (state only)"  # deploy.bundle_plan's mark on a state-only delete: a delete here, kept apart from one the workspace sees
SHA256 = re.compile(r"[0-9a-f]{64}")


def bundle_pairs(changes: list[str]) -> list[tuple[str, str]]:
    """deploy.bundle_plan's changes ("<action> <key>", a state-only delete marked) as sorted (key, action) pairs."""
    pairs = set()
    for change in changes:
        action, key = change.split(" ", 1)
        if key.endswith(STATE_ONLY):
            key, action = key[: -len(STATE_ONLY)], f"{action}:state_only"
        pairs.add((key, action))
    return sorted(pairs)


def terraform_pairs(changes: dict[str, str | None]) -> list[tuple[str, str]]:
    """deploy.terraform_changes' action per address as sorted (address, action) pairs, without what changes nothing (no-op, read)."""
    return sorted((address, kind) for address, kind in changes.items() if kind not in (None, "read"))


def canonical(release: str, base: tuple[str, str], tree: tuple[str, str], stages: dict[str, list[tuple[str, str]]]) -> bytes:
    """The bytes the envelope's hash is of: sorted keys, no whitespace, ASCII, each stage's pairs sorted and unique."""
    body = {"format": FORMAT, "release": release, "base": list(base), "tree": list(tree),
            "stages": {stage: [list(p) for p in sorted({tuple(p) for p in pairs})] for stage, pairs in stages.items()}}
    return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()


def envelope(release: str, base: tuple[str, str], tree: tuple[str, str], stages: dict[str, list[tuple[str, str]]]) -> dict:
    """The `envelope` step's fields: the hash, what it binds, and each stage's changes as "<action> <key>" (keys and actions only)."""
    return {"format": FORMAT, "sha256": hashlib.sha256(canonical(release, base, tree, stages)).hexdigest(), "release": release,
            "base": list(base), "tree": list(tree),
            "stages": {stage: [f"{action} {key}" for key, action in sorted({tuple(p) for p in pairs})] for stage, pairs in stages.items()}}


def pairs_of(step: dict, stage: str) -> list[tuple[str, str]] | None:
    """A printed envelope's pairs for a stage, as `envelope` wrote them; None when the stage isn't in it."""
    listed = (step.get("stages") or {}).get(stage)
    return None if listed is None else [(c.split(" ", 1)[1], c.split(" ", 1)[0]) for c in listed]


def verify(step: dict) -> list[str]:
    """A printed envelope read back (approve and apply mode read it from the plan run's log): its fields well formed, and its hash the
    hash of what it lists, so a log line can't claim one hash and list other changes."""
    problems = []
    if type(step.get("format")) is not int or step.get("format") != FORMAT:
        problems.append(f"the envelope is format {step.get('format')!r}; this cap-deploy reads format {FORMAT}")
    if not isinstance(step.get("sha256"), str) or not SHA256.fullmatch(step["sha256"]):
        problems.append("the envelope has no SHA-256")
    for field in ("base", "tree"):
        value = step.get(field)
        if not (isinstance(value, list) and len(value) == 2 and all(isinstance(v, str) and SHA256.fullmatch(v) for v in value)):
            problems.append(f"the envelope's {field} isn't a (release, inputs) pair of SHA-256s")
    if not isinstance(step.get("release"), str) or not SHA256.fullmatch(step.get("release") or ""):
        problems.append("the envelope's release isn't a SHA-256")
    elif isinstance(step.get("tree"), list) and step["tree"][:1] != [step["release"]]:
        problems.append("the envelope's release isn't its tree's: plan mode plans a change on the release it moves to")
    stages = step.get("stages")
    if not isinstance(stages, dict) or not all(isinstance(v, list) and all(isinstance(c, str) and " " in c for c in v)
                                               for v in stages.values()):
        problems.append("the envelope's stages aren't lists of \"<action> <key>\"")
    if problems:
        return problems
    again = envelope(step["release"], tuple(step["base"]), tuple(step["tree"]), {s: pairs_of(step, s) for s in stages})
    if again["sha256"] != step["sha256"]:
        problems.append("the envelope's SHA-256 isn't the hash of what it lists: it was changed after the plan wrote it")
    return problems


def complete(step: dict) -> bool:
    """An envelope of every stage, read from its hashed stage names (never from a flag beside it): approve mode signs only these."""
    return set(step.get("stages") or {}) == set(STAGES)


APPROVALS_TABLE = "databricks_sql_table.change_approvals"  # create-only (#255): any other action would ALTER it, which approvals.py refuses


def create_only_problems(step: dict) -> list[str]:
    """#255's rule on an envelope: the approvals table only ever created. Approve mode never shows an envelope that would do more, and
    apply mode never takes one."""
    return [f"the envelope would {action} {key}, which is create-only: it would ALTER the approvals table, and every approval after it "
            "would be refused" for key, action in pairs_of(step, "terraform") or [] if key == APPROVALS_TABLE and action != "create"]


def outside(step: dict, stage: str, planned: list[tuple[str, str]]) -> list[str]:
    """The subset check: each of a stage's planned pairs that the envelope doesn't hold, as "<action> <key>", sorted. A stage the envelope
    doesn't list holds nothing, so every change it plans is outside. [] means the plan is inside the envelope."""
    allowed = set(pairs_of(step, stage) or [])
    return sorted(f"{action} {key}" for key, action in {tuple(p) for p in planned} if (key, action) not in allowed)
