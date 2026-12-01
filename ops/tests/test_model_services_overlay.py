"""Tests for Narrow Ext 1: New Model Services via Overlay (ops/cap_kit_ops/model_services_overlay.py)."""
from __future__ import annotations

import importlib.util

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


@pytest.mark.parametrize("bad_service", ["coding_default", "coding_fast", "coding_codex", "cap_assistant"])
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

    # 2. permissions key refused (must be grants)
    perm_doc = yaml.safe_load(yaml.safe_dump(base_doc))
    perm_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["permissions"] = []
    assert any("permissions" in p for p in model_services_overlay.check_overlay(perm_doc, ENV))

    # 3. Arbitrary ${var.secret_token} injection refused
    var_doc = yaml.safe_load(yaml.safe_dump(base_doc))
    var_doc["targets"]["kit"]["resources"]["model_services"]["coding_opus"]["comment"] = "leak ${var.secret_token}"
    assert any("disallowed variable" in p for p in model_services_overlay.check_overlay(var_doc, ENV))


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
