"""Pin parity for the M6 cap-kit shared base image (evals/kit-tests/tasks/cap-kit/base-image/Dockerfile).

Fails if the base image's pinned tool or Python dependency versions drift from .github/workflows/ops-tests.yml,
.github/workflows/evals-tests.yml, bundles/evals/resources/jobs.yml, or ops/cap_kit_ops/tools.json.
"""

import json
import re
import tarfile
import tomllib

import gate
import yaml
from conftest import HARBOR_DIR, REPO

BASE_DOCKERFILE = REPO / "evals" / "kit-tests" / "tasks" / "cap-kit" / "base-image" / "Dockerfile"
SUITE_YAML = REPO / "evals" / "kit-tests" / "suites" / "cap-kit.yaml"
PROFILE_YAML = REPO / "evals" / "kit-tests" / "suites" / "cap-kit.profile.yaml"
OPS_TESTS_YML = REPO / ".github" / "workflows" / "ops-tests.yml"
EVALS_TESTS_YML = REPO / ".github" / "workflows" / "evals-tests.yml"
JOBS_YML = REPO / "bundles" / "evals" / "resources" / "jobs.yml"
TOOLS_JSON = REPO / "ops" / "cap_kit_ops" / "tools.json"
SOURCE_REPO = "https://github.com/auschoi96/coding-agent-platform"
BASE_IMAGE_REF = "cap-kit/py312-base:2026-11-28"
LEAK_RE = re.compile(r"#\d{3}\b|pull/\d+|test_bootstrap\.py|test_deploy\.py|test_gate|test_integrity|test_build_wheel")


def _dockerfile_args(text: str) -> dict[str, str]:
    args: dict[str, str] = {}
    for m in re.finditer(r'^ARG\s+([A-Z0-9_]+)=(?:"([^"]+)"|(\S+))\s*$', text, re.MULTILINE):
        args[m.group(1)] = m.group(2) if m.group(2) is not None else m.group(3)
    return args


def _pkg_pin(text: str, pkg: str) -> str:
    matches = sorted(set(re.findall(rf"\b{re.escape(pkg)}==([0-9A-Za-z._-]+)", text)))
    assert len(matches) == 1, f"expected one {pkg}== pin, got {matches}"
    return matches[0]


def _harbor_pin(text: str) -> str:
    matches = sorted(set(re.findall(r"harbor\s*@\s*git\+https://github\.com/harbor-framework/harbor@[0-9a-f]{40}", text)))
    assert len(matches) == 1, f"expected one harbor git SHA pin, got {matches}"
    return matches[0]


def test_cap_kit_base_image_pins_match_ci_and_jobs():
    args = _dockerfile_args(BASE_DOCKERFILE.read_text())
    ops_yml = OPS_TESTS_YML.read_text()
    evals_yml = EVALS_TESTS_YML.read_text()
    jobs_yml = JOBS_YML.read_text()
    tools = json.loads(TOOLS_JSON.read_text())

    # Terraform pin matches ops-tests.yml and ops/cap_kit_ops/tools.json (including SHA-256).
    tf_matches = sorted(set(re.findall(r"terraform_version:\s*([0-9.]+)", ops_yml)))
    assert tf_matches == [args["TERRAFORM_VERSION"]], f"ops-tests.yml terraform {tf_matches} != base {args['TERRAFORM_VERSION']}"
    assert args["TERRAFORM_VERSION"] == tools["terraform"]["version"]
    assert args["TERRAFORM_SHA256"] == tools["terraform"]["sha256"]

    # Python package pins match ops-tests.yml.
    for arg_name, pkg in [
        ("PYTEST_VERSION", "pytest"),
        ("RUFF_VERSION", "ruff"),
        ("DATABRICKS_SDK_VERSION", "databricks-sdk"),
        ("PYYAML_VERSION", "pyyaml"),
    ]:
        assert args[arg_name] == _pkg_pin(ops_yml, pkg), f"{pkg}: base {args[arg_name]} != ops-tests.yml"

    # Python package pins and Harbor git SHA match evals-tests.yml.
    assert args["HARBOR_PIN"] == _harbor_pin(evals_yml)
    for arg_name, pkg in [
        ("LITELLM_VERSION", "litellm"),
        ("DATABRICKS_SDK_VERSION", "databricks-sdk"),
        ("PYTEST_VERSION", "pytest"),
        ("RUFF_VERSION", "ruff"),
    ]:
        assert args[arg_name] == _pkg_pin(evals_yml, pkg), f"{pkg}: base {args[arg_name]} != evals-tests.yml"

    # Harbor, litellm, and databricks-sdk pins match bundles/evals/resources/jobs.yml.
    assert args["HARBOR_PIN"] == _harbor_pin(jobs_yml)
    assert args["LITELLM_VERSION"] == _pkg_pin(jobs_yml, "litellm")
    assert args["DATABRICKS_SDK_VERSION"] == _pkg_pin(jobs_yml, "databricks-sdk")

    # litellm is hash-pinned and the base Dockerfile enforces a build-failing .pth guard.
    assert re.fullmatch(r"[0-9a-f]{64}", args["LITELLM_SHA256"])
    assert re.fullmatch(r"[0-9a-f]{64}", args["LITELLM_ARM64_SHA256"])
    base_text = BASE_DOCKERFILE.read_text()
    assert "sha256sum -c -" in base_text and "find /opt/cap-venv -name '*.pth'" in base_text


def test_cap_kit_suite_profile_and_task_metadata():
    suite = yaml.safe_load(SUITE_YAML.read_text())
    profile = gate.load_profile(PROFILE_YAML)
    assert profile["margin"] == 0.10

    names: list[str] = []
    for item in suite["tasks"]:
        tdir = (HARBOR_DIR / item["path"]).resolve()
        assert tdir.is_dir(), f"missing task dir: {item['path']}"
        toml = tomllib.loads((tdir / "task.toml").read_text())
        name = toml["task"]["name"]
        names.append(name)
        meta = toml["metadata"]
        assert meta.get("kit_repo") is True, f"{name}: kit_repo must be true"
        assert meta.get("source_repo") == SOURCE_REPO, f"{name}: source_repo mismatch"
        dockerfile = (tdir / "environment" / "Dockerfile").read_text()
        assert f"FROM {BASE_IMAGE_REF}" in dockerfile, f"{name}: Dockerfile must use FROM {BASE_IMAGE_REF}"
        instr = (tdir / "instruction.md").read_text()
        assert not LEAK_RE.search(instr), f"{name}: instruction.md leaks PR # or test name"

    canaries = gate.canaries_of(profile, names)
    assert canaries == {"cap-kit/canary-release-anchor"}
    non_canary = [n for n in names if n not in canaries]
    assert len(non_canary) == 20
    work_types, unassigned = gate.work_types_of(profile, non_canary)
    assert not unassigned, f"unassigned tasks in cap-kit.profile.yaml: {unassigned}"
    assert set(work_types) == {"ops-bootstrap", "ops-deploy", "evals-gate", "evals-integrity-and-release"}


def test_cap_kit_archives_exclude_forbidden_paths_and_real_kit_yaml():
    forbidden = ("docs/evidence/", "docs/plan.md", "evals/kit-tests/", "AGENTS.md", ".claude/", ".git/")
    placeholder_uuid = re.compile(r"^00000000-0000-0000-0000-00000000000[0-9]$")
    dev_real_values: set[str] = set()
    dev_kit = REPO / "config" / "dev" / "kit.yaml"
    if dev_kit.is_file():
        dev_cfg = yaml.safe_load(dev_kit.read_text()) or {}
        for key in ("workspace_id", "account_id", "warehouse_id"):
            val = dev_cfg.get(key)
            if isinstance(val, str) and val:
                dev_real_values.add(val)
        for key, val in dev_cfg.items():
            if key.endswith("_client_id") and key != "ci_client_id" and isinstance(val, str) and val:
                dev_real_values.add(val)
        for email in re.findall(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+", dev_kit.read_text()):
            dev_real_values.add(email)

    tasks_root = REPO / "evals" / "kit-tests" / "tasks" / "cap-kit"
    tars = sorted(tasks_root.glob("pr-*/environment/repo.tar.gz"))
    assert len(tars) == 20
    for tar_path in tars:
        toml = tomllib.loads((tar_path.parents[1] / "task.toml").read_text())
        is_ops = "ops" in toml["metadata"]["tags"]
        with tarfile.open(tar_path, "r:gz") as tf:
            for member in tf.getmembers():
                assert not any(member.name == f.rstrip("/") or member.name.startswith(f) for f in forbidden), (
                    f"{tar_path}: forbidden path {member.name}"
                )
                if re.fullmatch(r"config/[^/]+/kit\.yaml", member.name):
                    assert is_ops, f"{tar_path}: evals archive must not contain {member.name}"
                    text = tf.extractfile(member).read().decode("utf-8")
                    emails = re.findall(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+", text)
                    assert all(e.endswith("@example.invalid") for e in emails), (
                        f"{tar_path}: {member.name} has non-placeholder emails: {emails}"
                    )
                    cfg = yaml.safe_load(text) or {}
                    assert cfg.get("workspace_id") == "1111111111111111", f"{tar_path}: real workspace_id"
                    assert cfg.get("warehouse_id") == "0000000000000000", f"{tar_path}: real warehouse_id"
                    assert cfg.get("account_id") == "00000000-0000-0000-0000-000000000000", f"{tar_path}: real account_id"
                    for key, val in cfg.items():
                        if key.endswith("_client_id") and key != "ci_client_id":
                            assert isinstance(val, str) and placeholder_uuid.fullmatch(val), (
                                f"{tar_path}: {key} not a placeholder UUID: {val!r}"
                            )
                    for real_val in dev_real_values:
                        assert real_val not in text, f"{tar_path}: {member.name} leaked real dev config value"
