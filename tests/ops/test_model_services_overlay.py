"""Tests for Narrow Ext 1: New Model Services via Overlay (ops/cap_kit_ops/model_services_overlay.py)."""
from __future__ import annotations

import importlib.util
import subprocess

import pytest
import yaml

from conftest import REPO

ENV = "prod"
ANCHOR = "a" * 64


@pytest.fixture(scope="module")
def changes(kit):
    import cap_kit_ops.changes as _changes

    return _changes


@pytest.fixture(scope="module")
def model_services_overlay(kit):
    import cap_kit_ops.model_services_overlay as _overlay

    return _overlay


@pytest.fixture(scope="module")
def build_wheel():
    spec = importlib.util.spec_from_file_location("build_wheel", REPO / "evals/harbor/build_wheel.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _base_inputs() -> dict[str, tuple[str, bytes]]:
    return {
        f"config/{ENV}/kit.yaml": ("100644", b"catalog: \"test_cat\"\n"),
        f"config/{ENV}/coding-agent-config.json": ("100644", b"{}\n"),
        f"config/{ENV}/kill-switch.json": ("100644", b"{}\n"),
        f"config/{ENV}/client.json": ("100644", b"{}\n"),
    }


def test_overlay_root_and_build_wheel_input_root_parity(changes, build_wheel) -> None:
    prod_overlay = "bundles/core/resources/model_services_prod.yml"
    assert changes.root_of(prod_overlay, "prod") == "bundles"
    assert build_wheel.input_root(prod_overlay, "prod") == "bundles"

    for disallowed_env, path in [
        ("dev", "bundles/core/resources/model_services_dev.yml"),
        ("prod", "bundles/core/resources/model_services_dev.yml"),
        ("prod", "bundles/core/resources/model_services.yml"),
        ("prod", "bundles/core/resources/other.yml"),
        ("prod", "bundles/core/databricks.yml"),
        ("prod", "bundles/admin/resources/model_services_prod.yml"),
    ]:
        assert changes.root_of(path, disallowed_env) is None, (disallowed_env, path)
        assert build_wheel.input_root(path, disallowed_env) is None, (disallowed_env, path)


def test_coding_opus_fixture_renders_validates_and_reports(changes, model_services_overlay) -> None:
    rendered = model_services_overlay.render_model_services_overlay(
        ENV,
        {
            "coding_opus": {
                "primary_model": "system.ai.databricks-claude-opus-5-5",
                "fallback_model": "system.ai.databricks-claude-sonnet-5-5",
                "comment": "Opt-in Opus 5.5 coding model.",
            }
        },
    )
    assert changes.check_plain_yaml(rendered) == []
    doc = yaml.safe_load(rendered)
    assert model_services_overlay.check_overlay(doc, ENV) == []

    applied = _base_inputs()
    overlay_path = f"bundles/core/resources/model_services_{ENV}.yml"
    new = {**applied, overlay_path: ("100644", rendered.encode("utf-8"))}
    assert changes.check_inputs(new, ENV, set(), yaml.safe_load) == []

    report_lines = changes.report(applied, new, ENV, load_yaml=yaml.safe_load)
    joined = "\n".join(report_lines)
    assert overlay_path in joined
    assert "coding_opus" in joined
    assert "system.ai.databricks-claude-opus-5-5" in joined
    assert "system.ai.databricks-claude-sonnet-5-5" in joined


@pytest.mark.parametrize("bad_service", ["coding_default", "coding_fast", "coding_codex", "cap_assistant", "cap_judge"])
def test_refuses_overriding_base_services(model_services_overlay, bad_service: str) -> None:
    rendered = model_services_overlay.render_model_services_overlay(
        ENV,
        {"coding_opus": {"primary_model": "system.ai.databricks-claude-opus-5-5"}},
    )
    doc = yaml.safe_load(rendered)
    svc = doc["targets"]["kit"]["resources"]["model_services"].pop("coding_opus")
    svc["model_service_id"] = bad_service
    doc["targets"]["kit"]["resources"]["model_services"][bad_service] = svc

    problems = model_services_overlay.check_overlay(doc, ENV)
    assert any("cannot override base service" in p for p in problems)


def test_refuses_dev_env_overlay(model_services_overlay) -> None:
    doc = yaml.safe_load(
        model_services_overlay.render_model_services_overlay(
            ENV,
            {"coding_opus": {"primary_model": "system.ai.databricks-claude-opus-5-5"}},
        )
    )
    assert model_services_overlay.check_overlay(doc, "dev")


def test_refuses_external_provider_and_permissions_and_var_injection(model_services_overlay) -> None:
    base_doc = yaml.safe_load(
        model_services_overlay.render_model_services_overlay(
            ENV,
            {"coding_opus": {"primary_model": "system.ai.databricks-claude-opus-5-5"}},
        )
    )

    # 1. External provider refused
    ext_doc = yaml.safe_load(yaml.safe_dump(base_doc))
    ext_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["routing"]["destinations"][0] = {
        "name": "ext",
        "destination_type": "DESTINATION_TYPE_EXTERNAL_MODEL",
        "external_model_config": {"provider": "openai"},
    }
    assert any("external" in p.lower() for p in model_services_overlay.check_overlay(ext_doc, ENV))

    # 2. permissions / grants keys forbidden (access comes strictly from Terraform)
    perm_doc = yaml.safe_load(yaml.safe_dump(base_doc))
    perm_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["permissions"] = []
    assert any("permissions" in p and "forbidden" in p for p in model_services_overlay.check_overlay(perm_doc, ENV))

    # 3. Arbitrary ${var.secret_token} injection refused
    var_doc = yaml.safe_load(yaml.safe_dump(base_doc))
    var_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["comment"] = "leak ${var.secret_token}"
    assert any("disallowed variable" in p for p in model_services_overlay.check_overlay(var_doc, ENV))


def test_release_never_ships_non_dev_model_services_overlay() -> None:
    """Location pin: repo/release never tracks model_services_<env>.yml (only model_services_dev.yml for dev)."""
    out = subprocess.check_output(
        ["git", "ls-files", "bundles/core/resources/model_services_*.yml"],
        cwd=REPO,
        text=True,
    )
    tracked = sorted(line.strip() for line in out.splitlines() if line.strip())
    assert tracked == ["bundles/core/resources/model_services_dev.yml"]


def test_base_services_pinned_against_model_services_yml(model_services_overlay) -> None:
    """Pin BASE_SERVICES directly against bundles/core/resources/model_services.yml's actual keys."""
    base_doc = yaml.safe_load((REPO / "bundles" / "core" / "resources" / "model_services.yml").read_text())
    actual_keys = frozenset(base_doc["resources"]["model_services"].keys())
    assert model_services_overlay.BASE_SERVICES == actual_keys


def test_refuses_grants_and_non_prevent_destroy_lifecycle(changes, model_services_overlay) -> None:
    """Blocking #1: grants are forbidden everywhere; lifecycle is restricted strictly to prevent_destroy: true."""
    rendered = model_services_overlay.render_model_services_overlay(
        ENV,
        {"coding_opus": {"primary_model": "system.ai.databricks-claude-opus-5-5"}},
    )
    overlay_path = f"bundles/core/resources/model_services_{ENV}.yml"

    grants_doc = yaml.safe_load(rendered)
    grants_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["grants"] = [
        {"principal": "account users", "privileges": ["EXECUTE", "MANAGE"]}
    ]
    assert any("grants" in p and "forbidden" in p for p in model_services_overlay.check_overlay(grants_doc, ENV))
    grants_yml = yaml.safe_dump(grants_doc, sort_keys=False)
    problems = changes.check_inputs({**_base_inputs(), overlay_path: ("100644", grants_yml.encode("utf-8"))}, ENV, set(), yaml.safe_load)
    assert any("grants" in p and "forbidden" in p for p in problems)

    for bad_lc in (
        {"create_before_destroy": True},
        {"prevent_destroy": False},
        {"prevent_destroy": True, "ignore_changes": ["comment"]},
    ):
        lc_doc = yaml.safe_load(rendered)
        lc_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["lifecycle"] = bad_lc
        assert any("lifecycle" in p for p in model_services_overlay.check_overlay(lc_doc, ENV))
        lc_yml = yaml.safe_dump(lc_doc, sort_keys=False)
        lc_probs = changes.check_inputs({**_base_inputs(), overlay_path: ("100644", lc_yml.encode("utf-8"))}, ENV, set(), yaml.safe_load)
        assert any("lifecycle" in p for p in lc_probs)

    ok_lc_doc = yaml.safe_load(rendered)
    ok_lc_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["lifecycle"] = {"prevent_destroy": True}
    assert model_services_overlay.check_overlay(ok_lc_doc, ENV) == []


def test_explicit_co_owner_items_e7_e8_e10_e11_e13_e15_e16(changes, model_services_overlay) -> None:
    """Explicitly test E7, E8, E10, E11, E13, E15, E16."""
    rendered = model_services_overlay.render_model_services_overlay(
        ENV,
        {"coding_opus": {"primary_model": "system.ai.databricks-claude-opus-5-5"}},
    )
    overlay_path = f"bundles/core/resources/model_services_{ENV}.yml"

    # E7: destination_type must be DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL
    e7_doc = yaml.safe_load(rendered)
    e7_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["routing"]["destinations"][0][
        "destination_type"
    ] = "DESTINATION_TYPE_CUSTOM_MODEL"
    assert any("destination_type" in p for p in model_services_overlay.check_overlay(e7_doc, ENV))

    # E8: system.ai model regex (refuse outside models/system.ai.* or bad chars)
    for bad_model in ("models/openai/gpt-5", "models/system.ai.bad model!", "system.ai.databricks-claude-opus-5-5"):
        e8_doc = yaml.safe_load(rendered)
        e8_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["routing"]["destinations"][0][
            "pay_per_token_config"
        ]["model"] = bad_model
        assert any("pay_per_token_config.model" in p for p in model_services_overlay.check_overlay(e8_doc, ENV))

    # E10: model_service_id must equal YAML key
    e10_doc = yaml.safe_load(rendered)
    e10_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["model_service_id"] = "other_name"
    assert any("model_service_id" in p for p in model_services_overlay.check_overlay(e10_doc, ENV))

    # E11: rate-limit key allowlist
    e11_doc = yaml.safe_load(rendered)
    e11_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"][0]["key"] = (
        "RATE_LIMIT_KEY_ENDPOINT"
    )
    assert any("allowlisted rate limit key" in p for p in model_services_overlay.check_overlay(e11_doc, ENV))

    # E13: check_inputs calls check_overlay (deploy-time enforcement)
    e13_yml = yaml.safe_dump(e10_doc, sort_keys=False)
    e13_probs = changes.check_inputs({**_base_inputs(), overlay_path: ("100644", e13_yml.encode("utf-8"))}, ENV, set(), yaml.safe_load)
    assert any("model_service_id" in p for p in e13_probs)

    # E15 (per-env scope): model_services_dev.yml applies only under targets.dev, so a prod overlay may define
    # a name present in model_services_dev.yml (e.g. if dev has a dev-only service). Duplicate keys within the
    # same YAML file are refused by check_plain_yaml (E16).
    dev_doc = yaml.safe_load((REPO / "bundles" / "core" / "resources" / "model_services_dev.yml").read_text())
    dev_only_names = sorted(
        set((((dev_doc.get("targets") or {}).get("dev") or {}).get("resources") or {}).get("model_services") or {})
        - set(model_services_overlay.BASE_SERVICES)
    )
    if dev_only_names:
        per_env_rendered = model_services_overlay.render_model_services_overlay(
            ENV,
            {dev_only_names[0]: {"primary_model": "system.ai.databricks-claude-opus-5-5"}},
        )
        assert model_services_overlay.check_overlay(yaml.safe_load(per_env_rendered), ENV) == []

    # E16: duplicate keys in YAML & duplicate rate_limits refused
    dup_yml = rendered + "      model_services:\n        other: \"x\"\n"
    dup_probs = changes.check_inputs({**_base_inputs(), overlay_path: ("100644", dup_yml.encode("utf-8"))}, ENV, set(), yaml.safe_load)
    assert any("duplicate key" in p for p in dup_probs)

    e16_doc = yaml.safe_load(rendered)
    e16_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"].append(
        dict(e16_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"][0])
    )
    assert any("duplicate RATE_LIMIT_KEY_USER_DEFAULT" in p for p in model_services_overlay.check_overlay(e16_doc, ENV))


def test_rate_limits_type_checks_unhashable_and_unlisted_principal(model_services_overlay) -> None:
    """Should-fix (b) & M14: list/dict requests or principal never raise TypeError; unlisted principal string is refused."""
    rendered = model_services_overlay.render_model_services_overlay(
        ENV,
        {"coding_opus": {"primary_model": "system.ai.databricks-claude-opus-5-5"}},
    )

    for bad_val in ([1, 2], {"a": 1}):
        # User default requests
        doc_u = yaml.safe_load(rendered)
        doc_u["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"][0]["requests"] = bad_val
        probs_u = model_services_overlay.check_overlay(doc_u, ENV)
        assert any("requests" in p for p in probs_u)

        # SP requests
        doc_sp_req = yaml.safe_load(rendered)
        doc_sp_req["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"][1]["requests"] = bad_val
        probs_sp_req = model_services_overlay.check_overlay(doc_sp_req, ENV)
        assert any("requests" in p for p in probs_sp_req)

        # SP principal
        doc_sp_p = yaml.safe_load(rendered)
        doc_sp_p["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"][1]["principal"] = bad_val
        probs_sp_p = model_services_overlay.check_overlay(doc_sp_p, ENV)
        assert any("principal" in p for p in probs_sp_p)

    # M14: unlisted principal string refused
    doc_m14 = yaml.safe_load(rendered)
    doc_m14["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"][1]["principal"] = (
        "unlisted-sp-id"
    )
    probs_m14 = model_services_overlay.check_overlay(doc_m14, ENV)
    assert any("principal" in p and "allowlisted" in p for p in probs_m14)


@pytest.mark.parametrize(
    "embed_model",
    [
        "system.ai.databricks-bge-large-en",
        "system.ai.databricks-gte-large-en",
        "system.ai.databricks-qwen3-embedding-0-6b",
        "system.ai.my-embed-model",
    ],
)
def test_refuses_embedding_models(model_services_overlay, embed_model: str) -> None:
    with pytest.raises(ValueError, match="embedding"):
        model_services_overlay.render_model_services_overlay(ENV, {"coding_embed": {"primary_model": embed_model}})
    doc = yaml.safe_load(
        model_services_overlay.render_model_services_overlay(
            ENV, {"coding_opus": {"primary_model": "system.ai.databricks-claude-opus-5-5"}}
        )
    )
    doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["routing"]["destinations"][0][
        "pay_per_token_config"
    ]["model"] = f"models/{embed_model}"
    assert any("embedding" in p for p in model_services_overlay.check_overlay(doc, ENV))


def test_rate_limits_pinned_against_base_model_services_yml(model_services_overlay, changes) -> None:
    core_bundle = yaml.safe_load((REPO / "bundles" / "core" / "databricks.yml").read_text())
    user_default = core_bundle["variables"]["user_requests_per_minute"]["default"]
    probe_default = core_bundle["variables"]["probe_requests_per_minute"]["default"]
    trial_default = core_bundle["variables"]["trial_requests_per_minute"]["default"]
    assert 1 <= user_default <= model_services_overlay.MAX_USER_REQUESTS_PER_MINUTE
    assert 1 <= probe_default <= model_services_overlay.MAX_SP_REQUESTS_PER_MINUTE
    assert trial_default == 300
    assert 1 <= trial_default <= model_services_overlay.MAX_SP_REQUESTS_PER_MINUTE
    assert "trial_requests_per_minute" not in changes.BUNDLE_IMMUTABLE

    base_svcs = yaml.safe_load((REPO / "bundles" / "core" / "resources" / "model_services.yml").read_text())["resources"]["model_services"]
    expected_trial_entry = {
        "key": "RATE_LIMIT_KEY_SERVICE_PRINCIPAL",
        "principal": "${var.trial_application_id}",
        "renewal_period": "RATE_LIMIT_RENEWAL_PERIOD_MINUTE",
        "requests": "${var.trial_requests_per_minute}",
    }
    for svc_name in ("coding_default", "coding_fast", "coding_codex"):
        assert expected_trial_entry in base_svcs[svc_name]["config"]["rate_limits"]
    for non_coding in ("cap_assistant", "cap_judge"):
        assert all(
            rl.get("principal") != "${var.trial_application_id}"
            for rl in base_svcs[non_coding]["config"]["rate_limits"]
        )
    dev_svcs = yaml.safe_load((REPO / "bundles" / "core" / "resources" / "model_services_dev.yml").read_text())["targets"]["dev"]["resources"]["model_services"]
    assert expected_trial_entry in dev_svcs["coding_opus"]["config"]["rate_limits"]

    rendered = model_services_overlay.render_model_services_overlay(
        ENV, {"coding_opus": {"primary_model": "system.ai.databricks-claude-opus-5-5"}}
    )
    rendered_doc = yaml.safe_load(rendered)
    rendered_rls = rendered_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"]
    assert len(rendered_rls) == 3
    assert rendered_rls[2] == expected_trial_entry
    assert model_services_overlay.check_overlay(rendered_doc, ENV) == []

    # Backward compatibility: legacy 2-entry overlay (user default + probe SP only) still passes check_overlay
    legacy_doc = yaml.safe_load(rendered)
    legacy_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"] = rendered_rls[:2]
    assert model_services_overlay.check_overlay(legacy_doc, ENV) == []

    # Duplicate trial SP entry and unknown SP request variable are refused
    dup_doc = yaml.safe_load(rendered)
    dup_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"].append(dict(expected_trial_entry))
    assert any("duplicate" in p for p in model_services_overlay.check_overlay(dup_doc, ENV))

    bad_var_doc = yaml.safe_load(rendered)
    bad_var_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"][2]["requests"] = "${var.evil_rpm}"
    assert any("disallowed variable" in p or "requests" in p for p in model_services_overlay.check_overlay(bad_var_doc, ENV))

    for bad_req in (0, -5, model_services_overlay.MAX_USER_REQUESTS_PER_MINUTE + 1):
        doc = yaml.safe_load(rendered)
        doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"][0]["requests"] = bad_req
        assert any("requests" in p for p in model_services_overlay.check_overlay(doc, ENV))
    for bad_sp in (0, -1, model_services_overlay.MAX_SP_REQUESTS_PER_MINUTE + 1):
        for idx in (1, 2):
            doc = yaml.safe_load(rendered)
            doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"][idx]["requests"] = bad_sp
            assert any("requests" in p for p in model_services_overlay.check_overlay(doc, ENV))


def test_plain_yaml_checks_yml_in_overlay_root(changes) -> None:
    bad_yml = (
        "targets:\n"
        "  kit:\n"
        "    resources:\n"
        "      model_services:\n"
        "        coding_opus: &anchor\n"
        "          model_service_id: coding_opus\n"
    )
    new = {**_base_inputs(), f"bundles/core/resources/model_services_{ENV}.yml": ("100644", bad_yml.encode("utf-8"))}
    problems = changes.check_inputs(new, ENV, set(), yaml.safe_load)
    assert any("anchor" in p for p in problems)


def test_fresh_install_without_overlay_passes_cleanly(changes) -> None:
    """Fresh install / no-data case: no model_services_<env>.yml exists yet."""
    applied = _base_inputs()
    assert changes.check_inputs(applied, ENV, set(), yaml.safe_load) == []
    assert changes.report(applied, applied, ENV, load_yaml=yaml.safe_load) == []


def test_ensure_trial_rate_limit_upgrades_legacy_overlay_idempotently(model_services_overlay) -> None:
    """Verifier MUST on next5: legacy 2-entry overlays (coding_opus + D4 coding_sonnet_eval) get the
    cap-trial SP rate-limit entry on upgrade, idempotently, preserving custom entries and skipping non-coding services."""
    rendered_3 = model_services_overlay.render_model_services_overlay(
        ENV,
        {
            "coding_opus": {"primary_model": "system.ai.databricks-claude-opus-5-5"},
            "coding_sonnet_eval": {"primary_model": "system.ai.databricks-claude-sonnet-5-5"},
        },
    )
    # Build realistic legacy 2-entry prod overlay (user_default + probe SP only)
    legacy_doc = yaml.safe_load(rendered_3)
    for svc_key in ("coding_opus", "coding_sonnet_eval"):
        legacy_doc["targets"]["kit"]["resources"]["model_services"][svc_key]["config"]["rate_limits"] = (
            legacy_doc["targets"]["kit"]["resources"]["model_services"][svc_key]["config"]["rate_limits"][:2]
        )
    assert model_services_overlay.check_overlay(legacy_doc, ENV) == []

    # 1) First upgrade adds TRIAL_RATE_LIMIT_ENTRY to both coding services without mutating caller's dict
    upgraded_yml, upgraded_svcs = model_services_overlay.ensure_trial_rate_limit(legacy_doc, ENV)
    assert upgraded_svcs == ["coding_opus", "coding_sonnet_eval"]
    assert upgraded_yml is not None
    assert len(legacy_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"]) == 2

    upgraded_doc = yaml.safe_load(upgraded_yml)
    assert model_services_overlay.check_overlay(upgraded_doc, ENV) == []
    for svc_key in ("coding_opus", "coding_sonnet_eval"):
        rls = upgraded_doc["targets"]["kit"]["resources"]["model_services"][svc_key]["config"]["rate_limits"]
        assert len(rls) == 3
        assert rls[2] == model_services_overlay.TRIAL_RATE_LIMIT_ENTRY

    # 2) Second call on upgraded overlay is a strict no-op (idempotent)
    again_yml, again_svcs = model_services_overlay.ensure_trial_rate_limit(upgraded_doc, ENV)
    assert again_yml is None and again_svcs == []

    # 3) Mixed overlay: one legacy service + one service with custom integer cap-trial limit (150)
    mixed_doc = yaml.safe_load(upgraded_yml)
    mixed_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"] = (
        mixed_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"][:2]
    )
    mixed_doc["targets"]["kit"]["resources"]["model_services"]["coding_sonnet_eval"]["config"]["rate_limits"][2]["requests"] = 150
    mixed_yml, mixed_svcs = model_services_overlay.ensure_trial_rate_limit(mixed_doc, ENV)
    assert mixed_svcs == ["coding_opus"]
    assert mixed_yml is not None
    mixed_after = yaml.safe_load(mixed_yml)
    assert mixed_after["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["config"]["rate_limits"][2] == (
        model_services_overlay.TRIAL_RATE_LIMIT_ENTRY
    )
    assert mixed_after["targets"]["kit"]["resources"]["model_services"]["coding_sonnet_eval"]["config"]["rate_limits"][2]["requests"] == 150

    # 4) Invalid overlay returns (None, []) without mutating corrupt data; non-coding set pinned
    bad_doc = yaml.safe_load(rendered_3)
    bad_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["model_service_id"] = "wrong"
    assert model_services_overlay.ensure_trial_rate_limit(bad_doc, ENV) == (None, [])
    assert model_services_overlay.NON_CODING_SERVICES == frozenset({"cap_assistant", "cap_judge"})
