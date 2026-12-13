"""Unit & security tests for the adopter CI / Colima image-build script (Studio P2-2)."""

from __future__ import annotations

import hashlib
import importlib.util
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent.parent.parent
SCRIPT_PATH = REPO_ROOT / "evals" / "harbor" / "sandbox-image" / "build_custom_image.py"


def _load_script():
    if not SCRIPT_PATH.exists():
        raise ModuleNotFoundError(f"Missing adopter CI build script: {SCRIPT_PATH}")
    spec = importlib.util.spec_from_file_location("build_custom_image", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _write_pin_yaml(path: Path, *, wheel_sha: str, wheel_path: str = "/Volumes/demo_cat/cap_evals/upload_inbox/demo-1.0.0-py3-none-any.whl") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        'schema_version: "1"\n'
        'slug: "python-data"\n'
        f'base_image: "ubuntu:24.04@sha256:{"a" * 64}"\n'
        "uc_volume_wheels:\n"
        f'  - path: "{wheel_path}"\n'
        f'    sha256: "{wheel_sha}"\n'
        "apt_packages:\n"
        '  - "git"\n'
        '  - "jq"\n'
        "allowed_cli_executables:\n"
        '  - "custom-cli"\n'
        'artifact_registry_tag: "registry.example.invalid/cap/sandbox:python-data-v1"\n',
        encoding="utf-8",
    )
    return path


def test_refuses_to_run_inside_databricks_job_or_admin_app(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    mod = _load_script()
    pin = _write_pin_yaml(tmp_path / "python-data.yaml", wheel_sha="b" * 64)

    for forbidden_env in ("DATABRICKS_RUNTIME_VERSION", "DB_IS_DRIVER", "DATABRICKS_APP_NAME"):
        monkeypatch.setenv(forbidden_env, "1")
        with pytest.raises(RuntimeError, match="adopter CI|Colima|Databricks Job|cap-admin"):
            mod.build_from_pin(pin, dry_run=True)
        monkeypatch.delenv(forbidden_env, raising=False)


def test_verifies_wheel_sha256_and_fails_closed_on_mismatch(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    mod = _load_script()
    for var in ("DATABRICKS_RUNTIME_VERSION", "DB_IS_DRIVER", "DATABRICKS_APP_NAME", "SPARK_HOME"):
        monkeypatch.delenv(var, raising=False)

    wheel_bytes = b"PK\x03\x04fake-wheel-content"
    good_sha = hashlib.sha256(wheel_bytes).hexdigest()
    pin = _write_pin_yaml(tmp_path / "python-data.yaml", wheel_sha=good_sha)

    def bad_fetcher(_vol_path: str, dest: Path) -> None:
        dest.write_bytes(b"TAMPERED-WHEEL-BYTES")

    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        mod.build_from_pin(pin, dry_run=False, push=False, wheel_fetcher=bad_fetcher, cmd_runner=lambda _argv, **_kw: None)


def test_builds_and_pushes_immutable_tag_with_zero_secrets_in_argv(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    mod = _load_script()
    for var in ("DATABRICKS_RUNTIME_VERSION", "DB_IS_DRIVER", "DATABRICKS_APP_NAME", "SPARK_HOME"):
        monkeypatch.delenv(var, raising=False)

    wheel_bytes = b"PK\x03\x04verified-wheel-content"
    good_sha = hashlib.sha256(wheel_bytes).hexdigest()
    pin = _write_pin_yaml(tmp_path / "python-data.yaml", wheel_sha=good_sha)

    commands: list[list[str]] = []

    def ok_fetcher(_vol_path: str, dest: Path) -> None:
        dest.write_bytes(wheel_bytes)

    def record_cmd(argv: list[str], **_kw) -> None:
        commands.append(list(argv))

    result = mod.build_from_pin(
        pin,
        dry_run=False,
        push=True,
        wheel_fetcher=ok_fetcher,
        cmd_runner=record_cmd,
    )

    assert result["slug"] == "python-data"
    assert result["artifact_registry_tag"] == "registry.example.invalid/cap/sandbox:python-data-v1"
    assert result["pushed"] is True
    assert any(cmd[:2] == ["docker", "build"] for cmd in commands)
    assert any(cmd[:2] == ["docker", "push"] and "registry.example.invalid/cap/sandbox:python-data-v1" in cmd for cmd in commands)
    assert "FROM " in result["dockerfile"]
    assert "--no-index" in result["dockerfile"]
    # Zero token flags in any command argv
    for cmd in commands:
        joined = " ".join(cmd)
        assert "dapi" not in joined
        assert "--password" not in joined


def test_refuses_duplicate_wheel_basenames(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """P2-2 MUST-FIX #2: two Volume paths with the same wheel filename must fail closed instead of overwriting."""
    mod = _load_script()
    for var in ("DATABRICKS_RUNTIME_VERSION", "DB_IS_DRIVER", "DATABRICKS_APP_NAME", "SPARK_HOME"):
        monkeypatch.delenv(var, raising=False)

    pin = tmp_path / "python-data.yaml"
    pin.write_text(
        'schema_version: "1"\n'
        'slug: "python-data"\n'
        f'base_image: "ubuntu:24.04@sha256:{"a" * 64}"\n'
        "uc_volume_wheels:\n"
        '  - path: "/Volumes/demo_cat/cap_evals/upload_inbox/v1/demo-1.0.0-py3-none-any.whl"\n'
        f'    sha256: "{"b" * 64}"\n'
        '  - path: "/Volumes/demo_cat/cap_evals/upload_inbox/v2/demo-1.0.0-py3-none-any.whl"\n'
        f'    sha256: "{"c" * 64}"\n'
        "apt_packages: []\n"
        "allowed_cli_executables: []\n"
        'artifact_registry_tag: "registry.example.invalid/cap/sandbox:python-data-v1"\n',
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="(?i)duplicate|basename|filename"):
        mod.build_from_pin(pin, dry_run=True, cmd_runner=lambda _argv, **_kw: None)

