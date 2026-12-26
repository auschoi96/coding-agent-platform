"""The plan envelope, PR-2b-2 (docs/plan.md M17, "PR-2b's design"): what an approval signs about a change's plan, and the check that
apply's plans stay inside it.

Plan mode with --change prints the envelope as its `envelope` step: per stage, the sorted (key, action) pairs of everything that would
change, never a value, and their hash, SHA-256 of the canonical JSON {format, release, base, tree, stages}. The approver signs that
hash (the approvals row's envelope_sha256). At apply (2b-3), each stage is planned again against the state as it then is, and goes on
only if every pair of that plan is in the envelope's pairs for the stage; anything else stops the run before the stage writes: plan
again, and approve that plan.

What a pair leaves out: a bundle's `skip`, Terraform's no-op and a data source's `read` change nothing, so they're never in an envelope
and never outside one. A plan can lose pairs (a create already applied by an earlier attempt plans as nothing), never gain one.

What an approver reads of an envelope (card, #268's rules, moved here for M7): per stage, the count of each action, every delete or
replace by key, and every other change to who can do what by key. The plan run prints it as its `card` step for the command
center, and the notebook's approve shows it as rows: one copy, the release's.

These are pure functions: nothing here reads a workspace.
"""
from __future__ import annotations

import hashlib
import json
import re

FORMAT = 1
STAGES = ("core", "admin", "terraform", "telemetry", "evals")  # deploy.STAGES, kept equal by tests/ops: an envelope covers them all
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


def reader_scope(groups: dict[str, str] | None, warehouse: dict | None) -> str | None:
    """Bind the approved group identities and direct ACL across separate plans for the same change."""
    if not groups and warehouse is None:
        return None
    data = json.dumps({"groups": groups or {}, "warehouse": warehouse}, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


def canonical(release: str, base: tuple[str, str], tree: tuple[str, str], stages: dict[str, list[tuple[str, str]]],
              *, reader_scope_sha256: str | None = None) -> bytes:
    """The bytes the envelope's hash is of: sorted keys, no whitespace, ASCII, each stage's pairs sorted and unique."""
    body = {"format": FORMAT, "release": release, "base": list(base), "tree": list(tree),
            "stages": {stage: [list(p) for p in sorted({tuple(p) for p in pairs})] for stage, pairs in stages.items()}}
    if reader_scope_sha256 is not None:
        body["reader_scope_sha256"] = reader_scope_sha256
    return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()


def envelope(release: str, base: tuple[str, str], tree: tuple[str, str], stages: dict[str, list[tuple[str, str]]],
             *, reader_scope_sha256: str | None = None) -> dict:
    """The `envelope` step's fields: the hash, what it binds, and each stage's changes as "<action> <key>" (keys and actions only)."""
    content = canonical(release, base, tree, stages, reader_scope_sha256=reader_scope_sha256)
    return {"format": FORMAT, "sha256": hashlib.sha256(content).hexdigest(), "release": release,
            **({"reader_scope_sha256": reader_scope_sha256} if reader_scope_sha256 is not None else {}),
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
    if "reader_scope_sha256" in step and (not isinstance(step["reader_scope_sha256"], str)
                                          or not SHA256.fullmatch(step["reader_scope_sha256"])):
        problems.append("the signed reader permission scope is invalid")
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
    again = envelope(step["release"], tuple(step["base"]), tuple(step["tree"]), {s: pairs_of(step, s) for s in stages},
                     reader_scope_sha256=step.get("reader_scope_sha256"))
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


DESTRUCTIVE = ("delete", "replace", "recreate", "forget", "forget_and_create")  # a state-only delete is `delete:state_only`, named too
# A change to who can do what, named even as a create or update (the owner, reviewing #265; the input diff's changes.ACCESS_KEYS is the
# same idea): Terraform's grants, permissions, rule sets, entitlements, group memberships, ABAC policies and the coding-agent config (its
# one restful_resource), and a bundle's permissions, grants and model services (their rate limits).
ACCESS_TYPES = re.compile(r"databricks_grants?|[a-z_]+_permissions|databricks_access_control_rule_set|databricks_entitlements|"
                          r"databricks_group_member|databricks_policy_info|restful_resource")
MODULES = re.compile(r'(?:module\.[^.\[]+(?:\[(?:"[^"]*"|[^\]]*)\])?\.)*')  # module prefixes, a for_each key with dots included


def destructive(change: str) -> bool:
    """An "<action> <key>" that deletes or replaces something, a state-only delete included."""
    return change.split(" ", 1)[0].split(":")[0] in DESTRUCTIVE


def access_change(change: str) -> bool:
    """An "<action> <key>" that changes who can do what: a bundle's permissions or grants or a model service, or a Terraform address of
    an ACCESS_TYPES type under any module prefix."""
    key = change.split(" ", 1)[1]
    parts = key.split(".")
    if parts[0] == "resources":
        return parts[-1] in ("permissions", "grants") or parts[1:2] == ["model_services"]
    return ACCESS_TYPES.fullmatch(key[MODULES.match(key).end():].split(".", 1)[0]) is not None


def card(step: dict) -> dict:
    """A printed envelope's stages, in its order, each as {counts: {action: n}, deletes_and_replaces: [...], access: [...]}: every
    delete or replace by key, and every other access change by key, as the envelope lists them. A change is in one list at most."""
    out = {}
    for stage, listed in (step.get("stages") or {}).items():
        counts: dict[str, int] = {}
        for change in listed:
            counts[change.split(" ", 1)[0]] = counts.get(change.split(" ", 1)[0], 0) + 1
        gone = [c for c in listed if destructive(c)]
        out[stage] = {"counts": counts, "deletes_and_replaces": gone, "access": [c for c in listed if c not in gone and access_change(c)]}
    return out
