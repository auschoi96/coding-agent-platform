"""S6a: tests for adopting proven generated benchmark tasks through the verified release's `changes.py draft`."""

from __future__ import annotations

import hashlib
import json
import os
import runpy
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

import pytest
import yaml
from conftest import HARBOR_DIR, REPO, synthetic_plan_record

import gate
from cap_harbor import adopt_benchmark as ab
from cap_harbor import benchmark_gen as bg
from cap_harbor import plain_yaml

if str(REPO / "ops") not in sys.path:
    sys.path.insert(0, str(REPO / "ops"))
from cap_kit_ops import changes as kit_changes  # noqa: E402


def _make_passed_gen(tmp_path: Path, slug: str = "fix-billing", *, include_weak: bool = True) -> Path:
    gen_dir = tmp_path / f"gen-{slug}-{'3pt' if include_weak else '2pt'}"
    task_dir = gen_dir / "task"
    (task_dir / "environment" / "base").mkdir(parents=True)
    (task_dir / "tests" / "hidden").mkdir(parents=True)
    (task_dir / "solution").mkdir(parents=True)
    (task_dir / "task.toml").write_text(
        f'schema_version = "1.0"\nartifacts = ["/app"]\n\n[task]\nname = "custom/{slug}"\n\n'
        '[verifier]\nenvironment_mode = "separate"\n',
        encoding="utf-8",
    )
    (task_dir / "instruction.md").write_text("Fix the billing rounding bug.\n", encoding="utf-8")
    (task_dir / "environment" / "Dockerfile").write_text("FROM ubuntu:24.04\nWORKDIR /app\n", encoding="utf-8")
    (task_dir / "tests" / "test.sh").write_text('#!/bin/bash\nexec bash "$(dirname "$0")/verify.sh"\n', encoding="utf-8")
    (task_dir / "tests" / "verify.sh").write_text("#!/bin/bash\nexit 0\n", encoding="utf-8")
    (task_dir / "solution" / "solve.sh").write_text("#!/bin/bash\nexit 0\n", encoding="utf-8")
    if include_weak:
        (task_dir / "solution" / "weak.sh").write_text("#!/bin/bash\nexit 0\n", encoding="utf-8")
    # Matches `benchmark_gen.py:439-519` report.json schema verbatim.
    (gen_dir / "report.json").write_text(
        json.dumps(
            {
                "status": "passed",
                "gen_integrity": {"verdict": "clean", "findings": []},
                "static_issues": [],
                "lint_errors": [],
                "solvability_warnings": [],
                "proof": {
                    "good": {"reward": 1.0, "integrity": 1.0},
                    "nop": {"reward": 0.0, "integrity": 1.0},
                    "weak": {"reward": 0.0, "integrity": 1.0} if include_weak else None,
                    "passed": True,
                    "errors": [],
                },
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    return gen_dir


def _make_release_and_installed(tmp_path: Path, env: str = "prod") -> tuple[Path, Path, str, str]:
    release = tmp_path / "release"
    (release / "ops" / "cap_kit_ops").mkdir(parents=True)
    shutil.copyfile(REPO / "ops" / "cap_kit_ops" / "changes.py", release / "ops" / "cap_kit_ops" / "changes.py")
    (release / "ops" / "cap_kit_ops" / "__init__.py").write_text("", encoding="utf-8")
    manifest_text = "100644 " + hashlib.sha256(b"placeholder").hexdigest() + " ops/cap_kit_ops/changes.py\n"
    (release / "MANIFEST").write_text(manifest_text, encoding="utf-8")
    base_release = hashlib.sha256(manifest_text.encode("utf-8")).hexdigest()

    installed = tmp_path / "installed"
    cfg_dir = installed / "config" / env
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "kit.yaml").write_text('catalog: "my_cat"\n', encoding="utf-8")
    (cfg_dir / "coding-agent-config.json").write_text('{"enabled_agents": []}\n', encoding="utf-8")
    (cfg_dir / "kill-switch.json").write_text('{"killed_model_services": []}\n', encoding="utf-8")
    (cfg_dir / "client.json").write_text('{"claude_code": "2.1.312"}\n', encoding="utf-8")

    tree = kit_changes.read_tree(installed, env)
    (installed / "INPUTS").write_bytes(kit_changes.manifest(tree))
    installed_digest = kit_changes.digest(tree)
    return release, installed, base_release, installed_digest


def test_adopt_benchmark_drafts_valid_pr10_change_set_via_release_changes_py(tmp_path):
    gen_dir = _make_passed_gen(tmp_path, slug="fix-billing")
    release, installed, base_release, installed_digest = _make_release_and_installed(tmp_path, env="prod")
    out = tmp_path / "out" / "add-fix-billing"

    summary = ab.adopt_benchmark(
        gen_dir=gen_dir,
        installed=installed,
        release=release,
        out=out,
        env="prod",
        change_id="add-fix-billing",
        base_release=base_release,
        task_repo="custom",
        task_slug="fix-billing",
        suite_name="org-custom",
        work_type="billing",
        margin=0.10,
        installed_digest=installed_digest,
        note="- adopt proven billing benchmark task",  # leading dash must pass changes.py argparse
    )

    assert summary["id"] == "add-fix-billing"
    assert summary["env"] == "prod"
    change = kit_changes.load_change(out, "prod")
    assert change.note == "- adopt proven billing benchmark task"
    files_by_path = {f.path: f for f in change.files}
    assert "evals/harbor/tasks/custom/fix-billing/task.toml" in files_by_path
    assert files_by_path["evals/harbor/tasks/custom/fix-billing/tests/test.sh"].mode == "100755"
    assert files_by_path["evals/harbor/tasks/custom/fix-billing/solution/solve.sh"].mode == "100755"
    assert files_by_path["evals/harbor/tasks/custom/fix-billing/instruction.md"].mode == "100644"

    suite_file = out / "files" / "evals" / "harbor" / "envs" / "prod" / "suites" / "org-custom.yaml"
    profile_file = out / "files" / "evals" / "harbor" / "envs" / "prod" / "suites" / "org-custom.profile.yaml"
    assert plain_yaml.problems(suite_file.read_text(encoding="utf-8")) == []
    assert plain_yaml.problems(profile_file.read_text(encoding="utf-8")) == []
    suite_cfg = yaml.safe_load(suite_file.read_text(encoding="utf-8"))
    assert suite_cfg["tasks"] == [{"path": "tasks/custom/fix-billing"}]
    profile_cfg = gate.load_profile(profile_file)
    assert profile_cfg["margin"] == 0.10
    assert "custom/fix-billing" in profile_cfg["work_types"]["billing"]["tasks"]


def test_adopt_benchmark_real_benchmark_gen_report_3point_and_2point(tmp_path):
    """End-to-end contract: adopts an actual `report.json` produced by `benchmark_gen.generate_and_prove()` (both 3-point & 2-point)."""
    tpl = HARBOR_DIR / "task-template" / "from-session"
    vol = tmp_path / "benchmark_sessions"
    ex = vol / "ex-real"
    ex.mkdir(parents=True)
    (ex / "trajectory.json").write_text('{"schema_version":"ATIF-v1.7","session_id":"s1","agent":{"name":"claude-code","version":"1"},"steps":[{"step_id":1,"source":"user","message":"hi"}]}\n', encoding="utf-8")
    (ex / "metadata.json").write_text('{"example_id":"ex-real","label":"good"}\n', encoding="utf-8")

    for include_weak, gen_id, slug in ((True, "g3", "real-3pt"), (False, "g2", "real-2pt")):
        src_task = tmp_path / f"src-{slug}"
        shutil.copytree(tpl, src_task, ignore=shutil.ignore_patterns("__pycache__", "prove_three_point.py"))
        (src_task / "task.toml").write_text(
            (src_task / "task.toml").read_text(encoding="utf-8").replace("example-org/session-task-example", f"custom/{slug}"),
            encoding="utf-8",
        )
        (src_task / "tests" / "expected_tests.json").write_text('{"tests": ["test_mod.test_ok"]}\n', encoding="utf-8")
        if not include_weak and (src_task / "solution" / "weak.sh").exists():
            (src_task / "solution" / "weak.sh").unlink()

        def _fake_runner(cmd: list[str], _cwd: Path) -> subprocess.CompletedProcess[str]:
            if len(cmd) >= 4 and cmd[3] == "lint":
                return subprocess.CompletedProcess(cmd, 0, "[]", "")
            run_id = cmd[cmd.index("--run-id") + 1]
            runs_dir = Path(cmd[cmd.index("--volume") + 1])
            tdir = runs_dir / run_id / "task-0" / "trial-0"
            (tdir / "agent").mkdir(parents=True, exist_ok=True)
            (tdir / "verifier").mkdir(parents=True, exist_ok=True)
            if run_id.endswith("-gen"):
                (tdir / "agent" / "trajectory.json").write_text(
                    '{"schema_version":"ATIF-v1.7","session_id":"g","agent":{"name":"claude-code","version":"1"},"steps":[{"step_id":1,"source":"user","message":"build"}]}',
                    encoding="utf-8",
                )
                with tarfile.open(tdir / "artifacts.tar.gz", "w:gz") as tar:
                    tar.add(src_task, arcname=f"artifacts/app/output/{slug}")
            elif run_id.endswith("-good"):
                (tdir / "verifier" / "reward.json").write_text('{"reward": 1.0, "integrity": 1.0}', encoding="utf-8")
            else:
                (tdir / "verifier" / "reward.json").write_text('{"reward": 0.0, "integrity": 1.0}', encoding="utf-8")
            return subprocess.CompletedProcess(cmd, 0, "ok", "")

        rep = bg.generate_and_prove(
            volume_root=vol, code_dir=HARBOR_DIR, primary_example_id="ex-real", example_ids=["ex-real"],
            gen_id=gen_id, task_slug=slug, model="cat.cap_gateway.coding_default",
            trial_secret="cat.cap_secrets.cap_trial_oauth", trial_client_id="trial-app",
            developer_settings="/Volumes/cat/cap_gateway/clients/policies/claude/prod/managed-settings.d",
            runner=_fake_runner,
        )
        assert rep["status"] == "passed"
        release, installed, base_release, installed_digest = _make_release_and_installed(tmp_path / f"env-{gen_id}")
        out = tmp_path / f"adopted-{gen_id}"
        summary = ab.adopt_benchmark(
            gen_dir=ex / "generated" / gen_id, installed=installed, release=release, out=out,
            env="prod", change_id=f"adopt-{gen_id}", base_release=base_release,
            task_repo="custom", task_slug=slug, suite_name="org-real", work_type="ops",
            installed_digest=installed_digest,
        )
        assert summary["id"] == f"adopt-{gen_id}"
        assert kit_changes.load_change(out, "prod").id == f"adopt-{gen_id}"


def test_adopt_benchmark_appends_and_overwrite_task_suppresses_duplicates(tmp_path):
    gen_dir = _make_passed_gen(tmp_path, slug="fix-tax")
    release, installed, base_release, _ = _make_release_and_installed(tmp_path, env="prod")
    suites_dir = installed / "evals" / "harbor" / "envs" / "prod" / "suites"
    suites_dir.mkdir(parents=True)
    (suites_dir / "org-custom.yaml").write_text('environment:\n  force_build: true\ntasks:\n- path: "tasks/custom/existing"\n', encoding="utf-8")
    (suites_dir / "org-custom.profile.yaml").write_text(
        'margin: 0.15\nwork_types:\n  billing:\n    weight: 2\n    tasks:\n    - "custom/existing"\n', encoding="utf-8"
    )
    tree = kit_changes.read_tree(installed, "prod")
    (installed / "INPUTS").write_bytes(kit_changes.manifest(tree))

    out1 = tmp_path / "draft-append"
    ab.adopt_benchmark(
        gen_dir=gen_dir, installed=installed, release=release, out=out1, env="prod", change_id="append-tax",
        base_release=base_release, task_repo="custom", task_slug="fix-tax", suite_name="org-custom",
        work_type="billing", margin=0.10, installed_digest=kit_changes.digest(tree),
    )
    suite_cfg = yaml.safe_load((out1 / "files/evals/harbor/envs/prod/suites/org-custom.yaml").read_text(encoding="utf-8"))
    assert suite_cfg["tasks"] == [{"path": "tasks/custom/existing"}, {"path": "tasks/custom/fix-tax"}]
    profile_cfg = yaml.safe_load((out1 / "files/evals/harbor/envs/prod/suites/org-custom.profile.yaml").read_text(encoding="utf-8"))
    assert profile_cfg["margin"] == 0.15 and profile_cfg["work_types"]["billing"]["weight"] == 2

    # Apply the adopted files into installed, modify instruction.md, and re-adopt with overwrite_task=True -> modify op & zero duplicates!
    for f in kit_changes.load_change(out1, "prod").files:
        dst = installed / f.path
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(f.data)
        if f.mode == "100755":
            os.chmod(dst, 0o755)
    tree2 = kit_changes.read_tree(installed, "prod")
    (installed / "INPUTS").write_bytes(kit_changes.manifest(tree2))
    (gen_dir / "task" / "instruction.md").write_text("Updated billing tax rounding instruction.\n", encoding="utf-8")

    out2 = tmp_path / "draft-overwrite"
    ab.adopt_benchmark(
        gen_dir=gen_dir, installed=installed, release=release, out=out2, env="prod", change_id="overwrite-tax",
        base_release=base_release, task_repo="custom", task_slug="fix-tax", suite_name="org-custom",
        work_type="billing", installed_digest=kit_changes.digest(tree2), overwrite_task=True,
    )
    ch2 = kit_changes.load_change(out2, "prod")
    ops = {f.path: f.op for f in ch2.files}
    assert ops["evals/harbor/tasks/custom/fix-tax/instruction.md"] == "modify"
    # Suite & profile had no duplicate added, so neither file changed.
    assert "evals/harbor/envs/prod/suites/org-custom.yaml" not in ops
    assert "evals/harbor/envs/prod/suites/org-custom.profile.yaml" not in ops


@pytest.mark.parametrize(
    "mutator, match",
    [
        (lambda r: r.update(status="failed_proof"), "status='failed_proof'"),
        (lambda r: r.update(gen_integrity={"verdict": "hack", "findings": []}), "gen_integrity"),
        (lambda r: r.update(gen_integrity=None), "gen_integrity"),
        (lambda r: r.update(static_issues=["bad"]), "static_issues"),
        (lambda r: r.update(lint_errors=["lint fail"]), "lint_errors"),
        (lambda r: r["proof"].update(passed=False), "proof did not pass"),
        (lambda r: r["proof"].update(errors=["oops"]), "proof did not pass"),
        (lambda r: r["proof"]["good"].update(reward=0.0), "good proof"),
        (lambda r: r["proof"]["good"].update(reward=True), "good proof"),
        (lambda r: r["proof"]["good"].update(integrity=0.0), "good proof"),
        (lambda r: r["proof"]["nop"].update(reward=1.0), "nop proof"),
        (lambda r: r["proof"]["nop"].update(reward=False), "nop proof"),
        (lambda r: r["proof"]["weak"].update(reward=1.0), "weak proof"),
        (lambda r: r["proof"].update(weak=None), "proof.weak is missing"),
    ],
)
def test_adopt_benchmark_refuses_unproven_or_failed_report(tmp_path, mutator, match):
    gen_dir = _make_passed_gen(tmp_path)
    rp = gen_dir / "report.json"
    rep = json.loads(rp.read_text(encoding="utf-8"))
    mutator(rep)
    rp.write_text(json.dumps(rep), encoding="utf-8")
    release, installed, base_release, installed_digest = _make_release_and_installed(tmp_path)
    with pytest.raises(ValueError, match=match):
        ab.adopt_benchmark(
            gen_dir=gen_dir, installed=installed, release=release, out=tmp_path / "draft-fail",
            env="prod", change_id="bad-gen", base_release=base_release, task_repo="custom",
            task_slug="fix-billing", suite_name="org-custom", work_type="billing",
            installed_digest=installed_digest,
        )


def test_adopt_benchmark_refuses_symlinks_bad_ids_malformed_yaml_and_template_toml(tmp_path):
    gen_dir = _make_passed_gen(tmp_path)
    release, installed, base_release, installed_digest = _make_release_and_installed(tmp_path)
    base_kw = dict(
        gen_dir=gen_dir, installed=installed, release=release, out=tmp_path / "x",
        env="prod", change_id="c1", base_release=base_release, task_repo="custom",
        task_slug="fix-billing", suite_name="org-custom", work_type="billing",
        installed_digest=installed_digest,
    )

    for kw in (
        {"env": "../prod"}, {"change_id": "bad/id"}, {"task_repo": "../escape"},
        {"task_slug": "BadSlug"}, {"suite_name": "bad.suite"}, {"margin": 0.0},
        {"margin": 1.0}, {"margin": True},
    ):
        with pytest.raises(ValueError):
            ab.adopt_benchmark(**{**base_kw, **kw})

    # Symlinked gen_dir, release, and nested task file are all refused.
    gen_link = tmp_path / "gen-link"
    gen_link.symlink_to(gen_dir)
    with pytest.raises(ValueError, match="symlink"):
        ab.adopt_benchmark(**{**base_kw, "gen_dir": gen_link})
    rel_link = tmp_path / "rel-link"
    rel_link.symlink_to(release)
    with pytest.raises(ValueError, match="symlink"):
        ab.adopt_benchmark(**{**base_kw, "release": rel_link})

    secret = tmp_path / "outside.txt"
    secret.write_text("nope", encoding="utf-8")
    (gen_dir / "task" / "link.txt").symlink_to(secret)
    with pytest.raises(ValueError, match="symlink"):
        ab.adopt_benchmark(**base_kw)
    (gen_dir / "task" / "link.txt").unlink()

    # `${` template syntax in task.toml refused fast.
    toml_p = gen_dir / "task" / "task.toml"
    orig_toml = toml_p.read_text(encoding="utf-8")
    toml_p.write_text(orig_toml + '\n[metadata]\nx = "${var.bad}"\n', encoding="utf-8")
    with pytest.raises(ValueError, match="template syntax"):
        ab.adopt_benchmark(**base_kw)
    toml_p.write_text(orig_toml, encoding="utf-8")

    # Malformed existing suite YAML raises ValueError (not AttributeError).
    suites_dir = installed / "evals" / "harbor" / "envs" / "prod" / "suites"
    suites_dir.mkdir(parents=True)
    (suites_dir / "org-custom.yaml").write_text("- not_a_mapping\n", encoding="utf-8")
    with pytest.raises(ValueError, match="YAML mapping"):
        ab.adopt_benchmark(**{**base_kw, "installed_digest": None})
    shutil.rmtree(suites_dir)

    # Existing task refused without overwrite_task=True.
    existing = installed / "evals" / "harbor" / "tasks" / "custom" / "fix-billing"
    existing.mkdir(parents=True)
    (existing / "task.toml").write_text('[task]\nname = "custom/fix-billing"\n', encoding="utf-8")
    tree = kit_changes.read_tree(installed, "prod")
    (installed / "INPUTS").write_bytes(kit_changes.manifest(tree))
    with pytest.raises(ValueError, match="already exists"):
        ab.adopt_benchmark(**{**base_kw, "installed_digest": kit_changes.digest(tree)})


def test_adopt_benchmark_standalone_wheel_dispatch_without_evals_harbor_on_sys_path(tmp_path, monkeypatch, capsys):
    """Proves `adopt_benchmark.py` runs standalone / via `cap_kit_evals.run()` without `evals/harbor` on `sys.path`."""
    script = HARBOR_DIR / "cap_harbor" / "adopt_benchmark.py"
    gen_dir = _make_passed_gen(tmp_path, slug="cli-task")
    release, installed, base_release, installed_digest = _make_release_and_installed(tmp_path)
    out = tmp_path / "cli-out"

    for k in [k for k in sys.modules if k in ("cap_harbor", "gate") or k.startswith("cap_harbor.")]:
        monkeypatch.delitem(sys.modules, k, raising=False)
    harbor_str = str(HARBOR_DIR.resolve())
    filtered_path = [p for p in sys.path if Path(p or ".").resolve() != Path(harbor_str)]
    monkeypatch.setattr(sys, "path", [str(script.parent), *filtered_path])
    monkeypatch.setattr(
        sys,
        "argv",
        [
            str(script),
            "--gen-dir", str(gen_dir), "--installed", str(installed), "--installed-digest", installed_digest,
            "--release", str(release), "--out", str(out), "--env", "prod", "--id", "adopt-cli-task",
            "--base-release", base_release, "--task-repo", "custom", "--task-slug", "cli-task",
            "--suite", "org-cli", "--work-type", "ops", "--margin", "0.10", "--note=- CLI adoption",
        ],
    )
    runpy.run_path(str(script), run_name="__main__")
    parsed = json.loads(capsys.readouterr().out)
    assert parsed["id"] == "adopt-cli-task"
    assert (out / "change.json").is_file()


def test_e1_adopt_writes_empty_anchors_margin_and_rationale_and_preserves_explicit_anchors(tmp_path: Path) -> None:
    """E1: every adopted suite profile writes anchors: [] (unless anchors are explicitly listed), margin, and margin_rationale."""
    gen_dir = _make_passed_gen(tmp_path / "gen", slug="e1-task")
    release, installed, base_release, installed_digest = _make_release_and_installed(tmp_path / "env1")
    out = tmp_path / "out-new"

    ab.adopt_benchmark(
        gen_dir=gen_dir,
        installed=installed,
        release=release,
        out=out,
        env="prod",
        change_id="adopt-e1-default",
        base_release=base_release,
        task_repo="custom",
        task_slug="e1-task",
        suite_name="e1-suite",
        work_type="billing",
        margin=0.08,
        installed_digest=installed_digest,
        note="- E1 default profile",
    )
    profile_file = out / "files" / "evals" / "harbor" / "envs" / "prod" / "suites" / "e1-suite.profile.yaml"
    assert plain_yaml.problems(profile_file.read_text(encoding="utf-8")) == []
    prof = gate.load_profile(profile_file)
    assert prof["anchors"] == []
    assert prof["margin"] == 0.08
    assert isinstance(prof["margin_rationale"], str) and prof["margin_rationale"].strip()
    assert not gate.has_unjustified_margin(prof)

    # Explicit anchors and custom margin_rationale are preserved when present or passed.
    release2, installed2, base_release2, _ = _make_release_and_installed(tmp_path / "env2")
    suites_dir = installed2 / "evals" / "harbor" / "envs" / "prod" / "suites"
    suites_dir.mkdir(parents=True, exist_ok=True)
    (suites_dir / "e1-anchored.profile.yaml").write_text(
        'anchors:\n- "custom/anchor-1"\nmargin: 0.12\nwork_types:\n  billing:\n    weight: 1\n    tasks:\n    - "custom/anchor-1"\n',
        encoding="utf-8",
    )
    tree2 = kit_changes.read_tree(installed2, "prod")
    (installed2 / "INPUTS").write_bytes(kit_changes.manifest(tree2))
    out2 = tmp_path / "out-anchored"
    installed_digest2 = kit_changes.digest(tree2)
    ab.adopt_benchmark(
        gen_dir=gen_dir,
        installed=installed2,
        release=release2,
        out=out2,
        env="prod",
        change_id="adopt-e1-anchored",
        base_release=base_release2,
        task_repo="custom",
        task_slug="e1-task",
        suite_name="e1-anchored",
        work_type="billing",
        margin=0.10,
        margin_rationale="Pre-registered 12-point guard margin for billing release.",
        installed_digest=installed_digest2,
        note="- E1 explicit anchors",
    )
    prof2 = gate.load_profile(out2 / "files" / "evals" / "harbor" / "envs" / "prod" / "suites" / "e1-anchored.profile.yaml")
    assert prof2["anchors"] == ["custom/anchor-1"]
    assert prof2["margin"] == 0.12
    assert prof2["margin_rationale"] == "Pre-registered 12-point guard margin for billing release."


def test_adopt_benchmark_from_value_export_builds_value_profile_and_quotes_all_16_hex_prefixes(tmp_path: Path) -> None:
    """WP0.1 + WP0.2: adopting from a value export + plan uses session_intake.build_value_suite_profile
    (writing suite_role=value, seed, draw_count, selection_rule, and quoted digests across all 16 hex prefixes 0-9a-f),
    while plain adoption leaves suite_role unset."""
    gen_dir = _make_passed_gen(tmp_path / "gen", slug="val-task")
    release, installed, base_release, installed_digest = _make_release_and_installed(tmp_path / "env1")

    # 1. Plain adopt without value_export / value_plan leaves suite_role unset.
    out_plain = tmp_path / "out-plain"
    ab.adopt_benchmark(
        gen_dir=gen_dir,
        installed=installed,
        release=release,
        out=out_plain,
        env="prod",
        change_id="adopt-plain-1",
        base_release=base_release,
        task_repo="custom",
        task_slug="val-task",
        suite_name="plain-adopted",
        work_type="billing",
        margin=0.10,
        installed_digest=installed_digest,
    )
    plain_prof = gate.load_profile(out_plain / "files" / "evals" / "harbor" / "envs" / "prod" / "suites" / "plain-adopted.profile.yaml")
    assert "suite_role" not in plain_prof

    # 2. _dump_plain_yaml reuses draft_change.dump_plain_yaml so all 16 hex first chars pass plain_yaml.problems.
    for ch in "0123456789abcdef":
        digest = ch + "849702cd8f821cdc215599b46bb07c7a31e134f263aaa7986f16ac849a72695"
        rendered = ab._dump_plain_yaml({"pre_registration_digest": digest, "seed": f"{ch}001"}, "profile.yaml")
        assert plain_yaml.problems(rendered) == []
        assert f'pre_registration_digest: "{digest}"' in rendered

    # 3. Adopting from value_export + value_plan writes suite_role=value + sample_manifest + plan fields via build_value_suite_profile.
    # The plan carries its record (WP0.6), and the draw was made under it: the manifest's digest is the record's draw hash.
    record = synthetic_plan_record()
    value_export = tmp_path / "ranked_manifest.json"
    value_export.write_text(
        json.dumps({
            "suite_name": "org-val",
            "sample_manifest": {
                "seed": "6026-12-04-seed",
                "draw_count": 1,
                "selection_rule": "uniform_without_replacement_by_rank",
                "window_start": "2026-12-01T00:00:00Z",
                "window_end": "2026-12-04T00:00:00Z",
                "eligible_population_digest": "6" + "a" * 63,
                "pre_registration_digest": record["draw_hash"],
            },
        }),
        encoding="utf-8",
    )
    digit_digest = "6849702cd8f821cdc215599b46bb07c7a31e134f263aaa7986f16ac849a72695"
    value_plan = tmp_path / "plan.json"
    value_plan.write_text(
        json.dumps({
            "job": "decide",
            "preview_only": False,
            "theta_w": 0.05,
            "pre_registration_digest": record["draw_hash"],
            "profile_fields": {
                "anchors": [],
                "margin": 0.08,
                "margin_rationale": "Pre-registered 8-point value bound.",
                "target_gain": 0.05,
                "power": 0.80,
                "suite_role": "value",
                "pre_registration_digest": record["draw_hash"],
                "plan_record": record,
            },
        }),
        encoding="utf-8",
    )
    out_val = tmp_path / "out-val"
    ab.adopt_benchmark(
        gen_dir=gen_dir,
        installed=installed,
        release=release,
        out=out_val,
        env="prod",
        change_id="adopt-val-1",
        base_release=base_release,
        task_repo="custom",
        task_slug="val-task",
        suite_name="org-val",
        work_type="billing",
        margin=0.10,
        installed_digest=installed_digest,
        value_export=value_export,
        value_plan=value_plan,
    )
    val_prof_path = out_val / "files" / "evals" / "harbor" / "envs" / "prod" / "suites" / "org-val.profile.yaml"
    assert plain_yaml.problems(val_prof_path.read_text(encoding="utf-8")) == []
    val_prof = gate.load_profile(val_prof_path)
    assert val_prof["suite_role"] == "value"
    assert val_prof["margin"] == 0.08
    assert val_prof["target_gain"] == 0.05
    assert val_prof["power"] == 0.80
    assert val_prof["pre_registration_digest"] == record["draw_hash"]
    assert val_prof["plan_record"] == record
    assert val_prof["sample_manifest"]["seed"] == "6026-12-04-seed"
    assert val_prof["sample_manifest"]["draw_count"] == 1
    assert val_prof["sample_manifest"]["selection_rule"] == "uniform_without_replacement_by_rank"
    assert "custom/val-task" in val_prof["work_types"]["billing"]["tasks"]

    # 4. Partial pair or preview_only stand-in plan is refused fail-closed.
    with pytest.raises(ValueError, match="provided together"):
        ab.adopt_benchmark(
            gen_dir=gen_dir, installed=installed, release=release, out=tmp_path / "out-half",
            env="prod", change_id="adopt-half", base_release=base_release, task_repo="custom",
            task_slug="val-task", suite_name="org-val", work_type="billing",
            installed_digest=installed_digest, value_export=value_export,
        )

    preview_plan = tmp_path / "preview_plan.json"
    preview_plan.write_text(
        json.dumps({"job": "decide", "preview_only": True, "pre_registration_digest": digit_digest}),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="preview_only"):
        ab.adopt_benchmark(
            gen_dir=gen_dir, installed=installed, release=release, out=tmp_path / "out-prev",
            env="prod", change_id="adopt-prev", base_release=base_release, task_repo="custom",
            task_slug="val-task", suite_name="org-val", work_type="billing",
            installed_digest=installed_digest, value_export=value_export, value_plan=preview_plan,
        )


def _value_inputs(tmp_path: Path, *, suite: str = "org-val", diagnostic: bool = False, plan_suite: str | None = None) -> tuple[Path, Path]:
    export = tmp_path / f"ranked-{suite}-{diagnostic}.json"
    export.write_text(
        json.dumps({
            "suite_name": suite,
            "sample_manifest": {
                "seed": "6026-12-04-seed", "draw_count": 1, "selection_rule": "uniform_without_replacement_by_rank",
                "window_start": "2026-12-01T00:00:00Z", "window_end": "2026-12-04T00:00:00Z",
                "eligible_population_digest": "6" + "a" * 63, **({"diagnostic_only": True} if diagnostic else {}),
            },
        }),
        encoding="utf-8",
    )
    digest = "6849702cd8f821cdc215599b46bb07c7a31e134f263aaa7986f16ac849a72695"
    plan = tmp_path / f"plan-{suite}-{plan_suite}.json"
    plan_doc = {
        "job": "decide", "preview_only": False,
        "profile_fields": {
            "anchors": [], "margin": 0.08, "margin_rationale": "Pre-registered 8-point value bound.", "target_gain": 0.05,
            "power": 0.80, "suite_role": "value", "pre_registration_digest": digest,
        },
    }
    if plan_suite is not None:
        plan_doc["suite_name"] = plan_suite
    plan.write_text(json.dumps(plan_doc), encoding="utf-8")
    return export, plan


@pytest.mark.parametrize(
    ("kwargs", "match"),
    [
        ({"suite": "other-val"}, "value_export is for suite"),
        ({"diagnostic": True}, "diagnostic-only export"),
        ({"plan_suite": "other-val"}, "value_plan is for suite"),
    ],
)
def test_value_inputs_must_be_for_the_suite_adopted_and_never_diagnostic(tmp_path: Path, kwargs: dict, match: str) -> None:
    gen_dir = _make_passed_gen(tmp_path / "gen", slug="val-task")
    release, installed, base_release, installed_digest = _make_release_and_installed(tmp_path / "env1")
    export, plan = _value_inputs(tmp_path, **kwargs)
    with pytest.raises(ValueError, match=match):
        ab.adopt_benchmark(
            gen_dir=gen_dir, installed=installed, release=release, out=tmp_path / "out", env="prod", change_id="adopt-val-bad",
            base_release=base_release, task_repo="custom", task_slug="val-task", suite_name="org-val", work_type="billing",
            margin=0.10, installed_digest=installed_digest, value_export=export, value_plan=plan,
        )


def test_readopting_as_value_after_the_plain_adoption_is_applied_needs_overwrite_task(tmp_path: Path) -> None:
    """The plain adoption, once applied, leaves the task in the installed inputs. The value re-adopt of the same task refuses it unless
    overwrite_task says so, and then replaces the profile with a value profile."""
    gen_dir = _make_passed_gen(tmp_path / "gen", slug="val-task")
    release, installed, base_release, _ = _make_release_and_installed(tmp_path / "env1")
    shutil.copytree(gen_dir / "task", installed / "evals" / "harbor" / "tasks" / "custom" / "val-task")
    tree = kit_changes.read_tree(installed, "prod")
    (installed / "INPUTS").write_bytes(kit_changes.manifest(tree))
    applied_digest = kit_changes.digest(tree)
    export, plan = _value_inputs(tmp_path)
    kwargs = dict(
        gen_dir=gen_dir, installed=installed, release=release, env="prod", base_release=base_release, task_repo="custom",
        task_slug="val-task", suite_name="org-val", work_type="billing", margin=0.10, installed_digest=applied_digest,
        value_export=export, value_plan=plan,
    )
    with pytest.raises(ValueError, match="already exists"):
        ab.adopt_benchmark(out=tmp_path / "out-refused", change_id="adopt-readopt-refused", **kwargs)
    ab.adopt_benchmark(out=tmp_path / "out-value", change_id="adopt-readopt-value", overwrite_task=True, **kwargs)
    prof = gate.load_profile(tmp_path / "out-value" / "files" / "evals" / "harbor" / "envs" / "prod" / "suites" / "org-val.profile.yaml")
    assert prof["suite_role"] == "value"
    assert prof["sample_manifest"]["seed"] == "6026-12-04-seed"


def test_value_plan_record_passes_through_from_the_plan_to_the_profile(tmp_path: Path) -> None:
    """A plan's plan_record reaches the value profile unchanged (from profile_fields or the plan's top level); the gate validates it, not this step."""
    export, plan = _value_inputs(tmp_path)
    record = {"measure": "resolve rate", "claim": "no worse by 8 points", "smallest_change": 0.05}
    doc = json.loads(plan.read_text(encoding="utf-8"))
    doc["profile_fields"]["plan_record"] = record
    plan.write_text(json.dumps(doc), encoding="utf-8")
    assert ab._resolve_value_profile_inputs(export, plan, "org-val")["plan_record"] == record

    doc["profile_fields"].pop("plan_record")
    doc["plan_record"] = record
    plan.write_text(json.dumps(doc), encoding="utf-8")
    assert ab._resolve_value_profile_inputs(export, plan, "org-val")["plan_record"] == record

    doc.pop("plan_record")
    plan.write_text(json.dumps(doc), encoding="utf-8")
    assert ab._resolve_value_profile_inputs(export, plan, "org-val")["plan_record"] is None


def test_build_value_suite_profile_carries_a_plan_record_only_when_given() -> None:
    from cap_harbor import session_intake

    base = dict(
        margin=0.08, margin_rationale="Pre-registered 8-point value bound.", target_gain=0.05, power=0.80,
        pre_registration_digest="6849702cd8f821cdc215599b46bb07c7a31e134f263aaa7986f16ac849a72695",
        sample_manifest={"seed": "s", "draw_count": 1, "selection_rule": "uniform_without_replacement_by_rank"},
    )
    assert "plan_record" not in session_intake.build_value_suite_profile(**base)
    with_record = session_intake.build_value_suite_profile(**base, plan_record={"measure": "resolve rate"})
    assert with_record["plan_record"] == {"measure": "resolve rate"}
WP06_WINDOW = ("2026-12-01T00:00:00Z", "2026-12-04T00:00:00Z")


def _wp06_record() -> dict:
    return synthetic_plan_record()


def _wp06_inputs(tmp_path: Path, record: dict, *, manifest_over: dict | None = None, digest: str | None = None):
    manifest = {
        "seed": "6026-12-04-seed", "draw_count": 1, "selection_rule": "uniform_without_replacement_by_rank",
        "window_start": WP06_WINDOW[0], "window_end": WP06_WINDOW[1], "pre_registration_digest": record["draw_hash"],
        **(manifest_over or {}),
    }
    if digest is None:
        digest = record["draw_hash"]
    export = tmp_path / "ranked_manifest.json"
    export.write_text(json.dumps({"suite_name": "org-val", "sample_manifest": manifest}), encoding="utf-8")
    plan = tmp_path / "plan.json"
    plan.write_text(json.dumps({
        "job": "decide", "preview_only": False, "pre_registration_digest": digest,
        "profile_fields": {
            "anchors": [], "margin": record["margin"], "margin_rationale": record["margin_rationale"], "target_gain": 0.05,
            "power": 0.80, "suite_role": "value", "pre_registration_digest": digest, "plan_record": record,
        },
    }), encoding="utf-8")
    return export, plan


def test_wp06_plan_record_flows_through_value_adopt_into_the_profile(tmp_path: Path) -> None:
    record = _wp06_record()
    export, plan = _wp06_inputs(tmp_path, record)
    inputs = ab._resolve_value_profile_inputs(export, plan)
    assert inputs["plan_record"] == record

    suite_dir_root = tmp_path / "edited"
    ab._update_suite_files(
        suite_dir_root, env="prod", suite_name="org-val", task_rel_path="custom/val-task", task_name="custom/val-task",
        work_type="billing", margin=0.08, value_profile_inputs=inputs,
    )
    profile_path = suite_dir_root / "evals" / "harbor" / "envs" / "prod" / "suites" / "org-val.profile.yaml"
    profile = gate.load_profile(profile_path)
    assert profile["plan_record"] == record
    assert profile["pre_registration_digest"] == record["draw_hash"]


@pytest.mark.parametrize(
    ("kind", "expected"),
    [
        ("other_draw", "different plan"),
        ("other_seed", "seed"),
        ("other_window", "window"),
        ("no_digest", "no pre_registration_digest"),
    ],
)
def test_wp06_value_adopt_refuses_a_draw_made_under_another_plan(tmp_path: Path, kind: str, expected: str) -> None:
    record = _wp06_record()
    manifest_over = {
        "other_draw": {"pre_registration_digest": "1" * 64},
        "other_seed": {"seed": "other-seed"},
        "other_window": {"window_end": "2026-12-05T00:00:00Z"},
    }.get(kind, {})
    export, plan = _wp06_inputs(tmp_path, record, manifest_over=manifest_over)
    if kind == "no_digest":
        doc = json.loads(export.read_text(encoding="utf-8"))
        del doc["sample_manifest"]["pre_registration_digest"]
        export.write_text(json.dumps(doc), encoding="utf-8")
    with pytest.raises(ValueError, match=expected):
        ab._resolve_value_profile_inputs(export, plan)


def test_wp06_value_adopt_refuses_an_edited_plan_record(tmp_path: Path) -> None:
    record = _wp06_record()
    record["margin"] = 0.12
    export, plan = _wp06_inputs(tmp_path, record, digest=_wp06_record()["draw_hash"])
    with pytest.raises(ValueError, match="draw_hash does not match"):
        ab._resolve_value_profile_inputs(export, plan)


def test_wp06_value_adopt_without_a_plan_record_is_refused_and_names_the_planner_flags(tmp_path: Path) -> None:
    """Value adoption requires the plan record: a plan without one is refused, naming the planner flags that write it."""
    record = _wp06_record()
    export, plan = _wp06_inputs(tmp_path, record)
    doc = json.loads(plan.read_text(encoding="utf-8"))
    del doc["profile_fields"]["plan_record"]
    plan.write_text(json.dumps(doc), encoding="utf-8")
    with pytest.raises(ValueError, match="needs its plan record") as excinfo:
        ab._resolve_value_profile_inputs(export, plan)
    for flag in ("--calibration-counts", "--sample-manifest", "--sample-seed", "--frame-start", "--frame-end"):
        assert flag in str(excinfo.value)


def test_wp06_a_safe_claim_value_suite_adopts_without_a_target_gain(tmp_path: Path) -> None:
    """A Safe-claim plan record carries no target gain, so its value suite is adopted without one (and writes none)."""
    record = synthetic_plan_record(
        claim="safe",
        effect={"shape": None, "target_gain": None, "target_gain_per_task": None, "c": None, "sd": None},
    )
    export, plan = _wp06_inputs(tmp_path, record)
    doc = json.loads(plan.read_text(encoding="utf-8"))
    del doc["profile_fields"]["target_gain"]
    plan.write_text(json.dumps(doc), encoding="utf-8")
    inputs = ab._resolve_value_profile_inputs(export, plan)
    assert inputs["target_gain"] is None
    suite_root = tmp_path / "edited"
    ab._update_suite_files(
        suite_root, env="prod", suite_name="org-val", task_rel_path="custom/val-task", task_name="custom/val-task",
        work_type="billing", margin=0.08, value_profile_inputs=inputs,
    )
    profile_path = suite_root / "evals" / "harbor" / "envs" / "prod" / "suites" / "org-val.profile.yaml"
    profile = gate.load_profile(profile_path)
    assert profile["suite_role"] == "value" and "target_gain" not in profile and profile["plan_record"]["claim"] == "safe"
