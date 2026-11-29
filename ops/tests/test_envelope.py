"""PR-2b-2's plan envelope (ops/cap_kit_ops/envelope.py): the pairs, the canonical hash, the read-back and the subset check."""
import hashlib
import json
import re

import pytest

A, B, C, D = "a" * 64, "b" * 64, "c" * 64, "d" * 64


@pytest.fixture(scope="module")
def env(kit):
    import cap_kit_ops.envelope as envelope

    return envelope


STAGES = {"core": [("resources.jobs.x", "create"), ("resources.volumes.v", "update")],
          "terraform": [("databricks_grant.g", "create")], "admin": []}


def made(env, **changed):
    args = {"release": A, "base": (B, C), "tree": (A, D), "stages": STAGES, **changed}
    return env.envelope(args["release"], args["base"], args["tree"], args["stages"])


# ---- pairs ----

def test_bundle_changes_become_pairs_with_a_state_only_delete_kept_apart(env):
    assert env.bundle_pairs(["update resources.jobs.b", "create resources.jobs.a", "delete resources.volumes.v (state only)",
                             "delete resources.volumes.w", "create resources.jobs.a"]) == [
        ("resources.jobs.a", "create"), ("resources.jobs.b", "update"), ("resources.volumes.v", "delete:state_only"),
        ("resources.volumes.w", "delete")]


def test_terraform_changes_become_pairs_without_no_ops_or_reads(env):
    assert env.terraform_pairs({"b.x": "update", "a.y": "create", "data.d.z": "read", "c.n": None, 'g.k["a b"]': "replace"}) == [
        ("a.y", "create"), ("b.x", "update"), ('g.k["a b"]', "replace")]


# ---- the hash ----

def test_the_hash_is_of_canonical_json_whatever_the_order(env):
    shuffled = {"admin": [], "terraform": [("databricks_grant.g", "create")],
                "core": [("resources.volumes.v", "update"), ("resources.jobs.x", "create"), ("resources.jobs.x", "create")]}
    assert made(env)["sha256"] == made(env, stages=shuffled)["sha256"]
    body = json.loads(env.canonical(A, (B, C), (A, D), STAGES))
    assert body == {"format": 1, "release": A, "base": [B, C], "tree": [A, D], "stages": {
        "admin": [], "core": [["resources.jobs.x", "create"], ["resources.volumes.v", "update"]],
        "terraform": [["databricks_grant.g", "create"]]}}
    assert made(env)["sha256"] == hashlib.sha256(env.canonical(A, (B, C), (A, D), STAGES)).hexdigest()
    assert b" " not in env.canonical(A, (B, C), (A, D), STAGES)


@pytest.mark.parametrize("changed", [
    {"release": D}, {"base": (C, B)}, {"tree": (A, C)},
    {"stages": {**STAGES, "core": [("resources.jobs.x", "create")]}},
    {"stages": {**STAGES, "core": [("resources.jobs.x", "update"), ("resources.volumes.v", "update")]}},
    {"stages": {**STAGES, "evals": []}},
    {"stages": {k: v for k, v in STAGES.items() if k != "admin"}},
])
def test_every_part_is_bound_by_the_hash(env, changed):
    assert made(env, **changed)["sha256"] != made(env)["sha256"]


def test_the_step_lists_keys_and_actions_only(env):
    step = made(env)
    assert step["stages"] == {"core": ["create resources.jobs.x", "update resources.volumes.v"], "terraform": ["create databricks_grant.g"],
                              "admin": []}
    assert set(step) == {"format", "sha256", "release", "base", "tree", "stages"}


# ---- the read-back ----

def test_a_printed_envelope_reads_back(env):
    step = json.loads(json.dumps(made(env)))  # as approve mode reads it from the plan run's log
    assert env.verify(step) == []
    assert env.pairs_of(step, "core") == [("resources.jobs.x", "create"), ("resources.volumes.v", "update")]
    assert env.pairs_of(step, "evals") is None


@pytest.mark.parametrize("tamper, says", [
    (lambda s: s["stages"]["core"].append("delete resources.schemas.s"), "isn't the hash of what it lists"),
    (lambda s: s["stages"]["core"].remove("update resources.volumes.v"), "isn't the hash of what it lists"),
    (lambda s: s.update(tree=[A, C]), "isn't the hash of what it lists"),
    (lambda s: s.update(sha256="0" * 64), "isn't the hash of what it lists"),
    (lambda s: s.update(sha256="x"), "no SHA-256"),
    (lambda s: s.update(format=2), "format 2"),
    (lambda s: s.update(format=True), "format True"),
    (lambda s: s.update(format=1.0), "format 1.0"),
    (lambda s: s.update(tree=[D, C]), "isn't its tree's"),
    (lambda s: s.update(base=[B]), "base isn't"),
    (lambda s: s.update(tree=[A, "short"]), "tree isn't"),
    (lambda s: s.update(release=None), "release isn't"),
    (lambda s: s.update(stages={"core": "create resources.jobs.x"}), "stages aren't"),
    (lambda s: s.update(stages={"core": ["create"]}), "stages aren't"),
])
def test_a_changed_envelope_is_refused(env, tamper, says):
    step = json.loads(json.dumps(made(env)))
    tamper(step)
    found = env.verify(step)
    assert found and any(says in p for p in found), found


# ---- the subset check ----

def test_a_plan_inside_the_envelope_passes(env):
    step = made(env)
    assert env.outside(step, "core", [("resources.jobs.x", "create"), ("resources.volumes.v", "update")]) == []
    assert env.outside(step, "core", [("resources.volumes.v", "update")]) == []  # a create applied by an earlier attempt plans as nothing
    assert env.outside(step, "core", []) == []
    assert env.outside(step, "admin", []) == []


@pytest.mark.parametrize("stage, planned, says", [
    ("core", [("resources.jobs.y", "create")], ["create resources.jobs.y"]),
    ("core", [("resources.jobs.x", "update")], ["update resources.jobs.x"]),  # the same key, another action
    ("core", [("resources.volumes.v", "delete")], ["delete resources.volumes.v"]),
    ("core", [("resources.volumes.v", "delete:state_only")], ["delete:state_only resources.volumes.v"]),
    ("admin", [("resources.apps.a", "update")], ["update resources.apps.a"]),
    ("evals", [("resources.jobs.e", "update")], ["update resources.jobs.e"]),  # a stage the envelope doesn't list holds nothing
    ("terraform", [("databricks_grant.g", "replace"), ("databricks_grant.g", "create")], ["replace databricks_grant.g"]),
])
def test_anything_outside_the_envelope_is_named(env, stage, planned, says):
    assert env.outside(made(env), stage, planned) == says


# ---- completeness, and what the pairs leave out ----

def test_an_envelope_is_complete_only_with_every_stage_hashed(env, kit):
    every = made(env, stages={s: [] for s in kit["deploy"].STAGES})
    assert env.complete(every) and not env.complete(made(env))
    assert list(env.STAGES) == kit["deploy"].STAGES


def test_the_workspace_terraform_reads_only_side_effect_free_data_sources():
    """A data source's read is never an envelope pair, so a data source that does work when read (external, http, a script) would act
    outside what the approver signed. The workspace module reads only these lookups; a new type needs that review first."""
    from conftest import REPO

    found = {m for p in (REPO / "infra/terraform/workspace").rglob("*.tf") for m in re.findall(r'^data "([^"]+)"', p.read_text(), re.M)}
    assert found <= {"databricks_app", "databricks_group", "databricks_service_principal"}, found


# ---- #255's rule: the approvals table only ever created ----

@pytest.mark.parametrize("action, refused", [("create", False), ("update", True), ("replace", True), ("delete", True), ("forget", True)])
def test_the_approvals_table_is_only_ever_created(env, action, refused):
    step = made(env, stages={**STAGES, "terraform": [("databricks_sql_table.change_approvals", action), ("databricks_grant.g", "update")]})
    found = env.create_only_problems(step)
    assert bool(found) == refused, found
    if refused:
        assert found == [f"the envelope would {action} databricks_sql_table.change_approvals, which is create-only: it would ALTER the "
                         "approvals table, and every approval after it would be refused"]


def test_other_addresses_and_stages_never_trip_the_create_only_rule(env):
    step = made(env, stages={**STAGES, "core": [("databricks_sql_table.change_approvals", "update")],
                             "terraform": [("databricks_sql_table.change_approvals_v2", "update")]})
    assert env.create_only_problems(step) == []


# ---- the card (M7): #268's rules, one copy, the release's ----

def test_the_card_counts_each_stages_actions_and_names_deletes_and_access_by_key(env):
    step = made(env, stages={
        "core": [("resources.jobs.j", "update"), ("resources.jobs.j.permissions", "update"), ("resources.model_services.coding_fast", "update"),
                 ("resources.schemas.s.grants", "create"), ("resources.volumes.v", "delete:state_only")],
        "terraform": [("databricks_grant.catalog_ci", "update"), ('module.m["a.b"].databricks_permissions.p', "create"),
                      ("restful_resource.coding_agent_config", "update"), ("databricks_access_control_rule_set.eval", "update"),
                      ("databricks_entitlements.e", "create"), ("databricks_group_member.ci_admin", "delete"), ("databricks_group_member.m", "create"),
                      ("databricks_policy_info.p", "update"), ("databricks_sql_table.t", "update"), ("databricks_grants.g", "replace"),
                      ("databricks_job.x", "forget"), ("databricks_volume.v", "forget_and_create")],
        "admin": []})
    card = env.card(step)
    assert list(card) == list(step["stages"])  # the envelope's order
    assert card["admin"] == {"counts": {}, "deletes_and_replaces": [], "access": []}
    assert card["core"] == {"counts": {"update": 3, "create": 1, "delete:state_only": 1},
                            "deletes_and_replaces": ["delete:state_only resources.volumes.v"],
                            "access": ["update resources.jobs.j.permissions", "update resources.model_services.coding_fast",
                                       "create resources.schemas.s.grants"]}
    assert card["terraform"]["deletes_and_replaces"] == ["replace databricks_grants.g", "delete databricks_group_member.ci_admin",
                                                         "forget databricks_job.x", "forget_and_create databricks_volume.v"]  # by key
    assert card["terraform"]["access"] == [  # a grant replaced is named once, with the deletes and replaces
        "update databricks_access_control_rule_set.eval", "create databricks_entitlements.e", "update databricks_grant.catalog_ci",
        "create databricks_group_member.m", "update databricks_policy_info.p", 'create module.m["a.b"].databricks_permissions.p', "update restful_resource.coding_agent_config"]
    assert sum(card["terraform"]["counts"].values()) == len(step["stages"]["terraform"])


def test_a_type_only_named_inside_a_key_isnt_access(env):
    step = made(env, stages={"terraform": [("databricks_sql_table.databricks_grant", "update"), ('module.databricks_grant.databricks_job.j', "update"),
                                           ('module.m["x.databricks_grant.y"].databricks_sql_table.t', "update")]})
    assert env.card(step)["terraform"]["access"] == []


def test_the_notebook_keeps_no_copy_of_the_card_rules(kit):
    text = (kit["release"] / "ops/bootstrap.py").read_text()
    for name in ("ACCESS_TYPES", "MODULES", "def access_change", "forget_and_create"):
        assert name not in text, name
    assert "envelope.card(step_)" in text
