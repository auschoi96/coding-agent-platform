"""build_wheel: what the eval wheel's tree.zip carries from a git checkout or from a release (MANIFEST), and what it leaves out; and the
release itself (M17 PR-0): written from a commit, checked against its anchor, unpacked safely. A release of a commit must build the wheel
its checkout builds, byte for byte: cap-deploy builds from releases, which have no .git."""

import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
import zipfile

import pytest
import yaml

import build_wheel
from conftest import REPO

# A commit never runs the developer's hooks or signing, whatever their global git config says.
GIT = ["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid"]
SOLVE = "evals/harbor/tasks/x/solution/solve.sh"
KIT_TASK = "evals/kit-tests/tasks/t/task.toml"
KIT_FILES = {KIT_TASK: "[task]\n", "evals/kit-tests/tasks/t/tests/test.sh": "#!/bin/sh\n"}
BASE = {
    "evals/harbor/cap_kit_evals/__init__.py": "",
    "evals/harbor/harbor_job.py": "print('job')\n",
    SOLVE: "#!/bin/bash\necho solved\n",
    "config/dev/client.json": "{}\n",
    "config/dev/kit.yaml": 'catalog: "c"\n',
    "bundles/core/databricks.yml": "bundle: {}\n",
}


def tree_files(wheel) -> set[str]:
    return set(tree_modes(wheel))


def tree_modes(wheel) -> dict[str, int]:
    with zipfile.ZipFile(wheel) as z, zipfile.ZipFile(io.BytesIO(z.read(f"{build_wheel.NAME}/tree.zip"))) as tree:
        return {i.filename: (i.external_attr >> 16) & 0o777 for i in tree.infolist() if not i.filename.endswith("/")}


def git(repo, *args) -> bytes:
    return subprocess.run([*GIT, "-C", str(repo), *args], check=True, capture_output=True).stdout


def make_repo(root, files: dict[str, str], untracked: dict[str, str]) -> None:
    for rel, text in {**files, **untracked}.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text(text)
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    subprocess.run(["git", "-C", str(root), "add", "--", *files], check=True)


def committed(root, files=BASE, executables=(SOLVE,)):
    make_repo(root, files, untracked={})
    for rel in executables:
        git(root, "update-index", "--chmod=+x", rel)
    git(root, "commit", "-qm", "c")
    return root


def extract(tar: bytes, dest, strip_bits: bool):
    dest.mkdir(parents=True)
    with tarfile.open(fileobj=io.BytesIO(tar)) as t:
        t.extractall(dest, filter="data")
    if strip_bits:  # as an unzip that drops modes would leave them; the bit must come from MANIFEST
        for f in dest.rglob("*"):
            if f.is_file():
                f.chmod(0o644)
    return dest


def release(repo, dest, commit="HEAD", *, kit_tests=False):
    """A release as cap-deploy gets it: the zip written from the commit and unpacked by unpack_release, which keeps no executable bit
    (the bit must come from MANIFEST)."""
    archive = dest.with_name(dest.name + ".zip")
    build_wheel.write_release(repo, archive, commit, kit_tests=kit_tests)
    build_wheel.unpack_release(archive, dest)
    return dest


def anchor(rel) -> str:
    return hashlib.sha256((rel / build_wheel.MANIFEST).read_bytes()).hexdigest()


def manifest_lines(rel):
    return (rel / build_wheel.MANIFEST).read_text().split("\n")[:-1]


def test_tracked_files_ship_and_kit_yaml_and_untracked_files_do_not(tmp_path):
    repo = tmp_path / "repo"
    make_repo(repo, files={
        "evals/harbor/cap_kit_evals/__init__.py": "",
        "evals/harbor/harbor_job.py": "print('job')\n",
        "config/dev/kit.yaml": 'catalog: "c"\n',
        "config/prod/kit.yaml": 'catalog: "p"\n',
        "config/dev/client.json": "{}\n",
        "config/dev/coding-agent-config.json": "{}\n",
        "evals/harbor/tasks/x/kit.yaml": "not the input file\n",
        "skills/release-notes/v1/release-notes/SKILL.md": "# skill\n",
    }, untracked={"config/dev/scratch.json": "{}\n"})

    files = tree_files(build_wheel.build(repo, tmp_path / "dist", kit_tests=False))

    assert files == {
        "evals/harbor/cap_kit_evals/__init__.py",
        "evals/harbor/harbor_job.py",
        "config/dev/client.json",
        "config/dev/coding-agent-config.json",
        "evals/harbor/tasks/x/kit.yaml",
        "skills/release-notes/v1/release-notes/SKILL.md",
    }


def test_kit_yaml_does_not_change_the_wheel(tmp_path):
    """A kit.yaml edit (a new reader, say) mustn't give the eval Jobs a new wheel: the version hashes only what the wheel holds."""
    base = {"evals/harbor/cap_kit_evals/__init__.py": "", "config/dev/client.json": "{}\n"}
    one, two = tmp_path / "one", tmp_path / "two"
    make_repo(one, files={**base, "config/dev/kit.yaml": 'catalog: "a"\n'}, untracked={})
    make_repo(two, files={**base, "config/dev/kit.yaml": 'catalog: "b"\n'}, untracked={})

    assert build_wheel.build(one, tmp_path / "d1", False).name == build_wheel.build(two, tmp_path / "d2", False).name


@pytest.mark.parametrize("kit_tests", [False, True])
def test_a_release_builds_the_same_wheel_as_its_commit(tmp_path, kit_tests):
    repo = committed(tmp_path / "repo", files={**BASE, **KIT_FILES})
    rel = release(repo, tmp_path / "release", kit_tests=kit_tests)

    from_git = build_wheel.build(repo, tmp_path / "git", kit_tests)
    from_release = build_wheel.build(rel, tmp_path / "rel", kit_tests)
    assert from_git.name == from_release.name and from_git.read_bytes() == from_release.read_bytes()
    assert tree_modes(from_release)[SOLVE] == 0o755 and (rel / SOLVE).stat().st_mode & 0o111 == 0


@pytest.mark.parametrize("kit_tests", [False, True])
def test_release_exclusions_are_root_scoped_and_kit_tasks_are_opt_in(tmp_path, kit_tests):
    grader = "evals/harbor/tasks/x/tests/test.sh"
    kept = {**BASE, grader: "#!/bin/sh\n", "docs/quickstart.md": "guide", "tests.md": "guide",
            "docs/evidence-index.md": "index", "evals/kit-tests.md": "guide"}
    omitted = {"tests/harbor/test_job.py": "pass", "tests/admin/shared/cases.json": "[]",
               "tests/ops/test_changes.py": "pass", "tests/terraform/fixtures/input.yaml": "{}",
               "docs/evidence/results.md": "proof"}
    repo = committed(tmp_path / "repo", files={**kept, **omitted, **KIT_FILES}, executables=(SOLVE, grader))
    expected = set(kept) | {"COMMIT"} | (set(KIT_FILES) if kit_tests else set())
    archive = tmp_path / "release.zip"
    args = [sys.executable, build_wheel.__file__, "--repo", str(repo), "--write-release", str(archive)]
    if kit_tests:
        args.append("--kit-tests")
    subprocess.run(args, check=True, capture_output=True, text=True)
    _, files, manifest = build_wheel.release_files(repo, "HEAD", kit_tests=kit_tests)
    assert {path for path, _, _ in files} == expected
    with zipfile.ZipFile(archive) as z:
        assert set(z.namelist()) == expected | {"MANIFEST"}
        assert z.read("MANIFEST") == manifest
    rel = tmp_path / "unpacked"
    build_wheel.unpack_release(archive, rel)
    build_wheel.verify_release(rel, hashlib.sha256(manifest).hexdigest())
    assert tree_modes(build_wheel.build(rel, tmp_path / "dist", kit_tests))[grader] == 0o755
    if not kit_tests:
        with pytest.raises(SystemExit, match="kit-tests"):
            build_wheel.build(rel, tmp_path / "dev", kit_tests=True)


APP = "bundles/admin/app/"
PACKAGE_FILES = ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json")


@pytest.mark.parametrize("kit_tests", [False, True])
def test_studio_only_is_a_separate_release_of_the_same_kit(tmp_path, kit_tests):
    common = {
        **BASE, **KIT_FILES,
        "bundles/admin/resources/app.yml": "app permissions",
        "bundles/evals/resources/jobs.yml": "governed jobs",
        "bundles/telemetry/databricks.yml": "telemetry",
        "infra/terraform/workspace/main.tf": "grants",
        "ops/cap_kit_ops/deploy.py": "deploy",
        "clients/harnessops/client/example.py": "cli",
        APP + "server/server.ts": "auth and routes",
        APP + "server/build-guard.ts": "guard",
        APP + "server/assistant/skills/example/SKILL.md": "instructions",
        APP + "server/assistant/study-task-verifier.json": "{}",
        APP + "shared/build-guard.ts": "contract",
        APP + "config/queries/gate_results.obo.sql": "SELECT 1",
        **{APP + name: (REPO / APP / name).read_text() for name in
           ("tsconfig.server.json", "tsconfig.shared.json", "tsdown.server.config.ts")},
    }
    full = {
        APP + "client/index.html": "full",
        APP + "client/src/App.tsx": "react",
        APP + "client/public/icon.png": "icon",
        APP + "client/dist/index.html": "stale",
        APP + "public/index.html": "stale",
        APP + "tsconfig.client.json": "{}",
        APP + "shared/appkit-types/analytics.d.ts": "UI types",
        **{APP + name: (REPO / APP / name).read_text() for name in PACKAGE_FILES},
    }
    api = {APP + name: (REPO / APP / "studio-only" / name).read_text() for name in PACKAGE_FILES}
    profile = {APP + "studio-only/" + name: api[APP + name] for name in PACKAGE_FILES}
    repo = committed(tmp_path / "repo", files={**common, **full, **profile})
    (repo / APP / "studio-only/package.json").write_text("uncommitted change")
    (repo / APP / "server/extra.ts").write_text("untracked")
    sha, standard, _ = build_wheel.write_release(repo, tmp_path / "full.zip", "HEAD", kit_tests=kit_tests)
    archive = tmp_path / "studio.zip"
    cli = [sys.executable, build_wheel.__file__]
    args = [*cli, "--repo", str(repo), "--write-release", str(archive), "--commit", sha, "--studio-only"]
    subprocess.run(args + (["--kit-tests"] if kit_tests else []), check=True, capture_output=True)
    studio = (tmp_path / "studio.manifest.sha256").read_text().split()[0]
    assert studio != standard
    _, again, _ = build_wheel.write_release(repo, tmp_path / "again.zip", "HEAD", studio_only=True, kit_tests=kit_tests)
    assert studio == again and archive.read_bytes() == (tmp_path / "again.zip").read_bytes()

    wheels = []
    for variant, digest, package in (("full", standard, full), ("studio", studio, api)):
        folder = tmp_path / variant
        subprocess.run([*cli, "--verify-release", str(tmp_path / f"{variant}.zip"), "--expect", digest, "--into", str(folder)],
                       check=True, capture_output=True)
        assert (folder / "COMMIT").read_text() == sha + "\n"
        expected = {**common, **package, "COMMIT": sha + "\n"}
        if not kit_tests:
            for name in KIT_FILES:
                del expected[name]
        assert {p: (folder / p).read_text() for p, _, _ in build_wheel.read_manifest(folder)} == expected
        wheels.append(build_wheel.build(folder, tmp_path / f"{variant}-wheel", kit_tests).read_bytes())
    assert wheels[0] == wheels[1]
    with pytest.raises(SystemExit, match="isn't the release's published"):
        build_wheel.verify_release(tmp_path / "studio", standard)
    (tmp_path / "studio" / APP / "package.json").write_text(full[APP + "package.json"])
    with pytest.raises(SystemExit, match="package.json doesn't match MANIFEST"):
        build_wheel.verify_release(tmp_path / "studio", studio)


def test_missing_client_never_selects_standalone_and_an_old_commit_cannot_build_it(tmp_path):
    repo = committed(tmp_path / "repo", {**BASE, APP + "package.json": "{}"})
    archive = tmp_path / "release.zip"
    with pytest.raises(SystemExit, match="client/index.html required for the full app"):
        build_wheel.write_release(repo, archive, "HEAD")
    with pytest.raises(SystemExit, match="requires a commit with the standalone app package"):
        build_wheel.write_release(repo, archive, "HEAD", studio_only=True)
    assert not archive.exists()


@pytest.mark.parametrize("args", [[], ["--out", "dist"], ["--verify-release", "release.zip", "--expect", "0" * 64]])
def test_studio_only_is_a_release_writer_option(tmp_path, args):
    run = subprocess.run([sys.executable, build_wheel.__file__, "--studio-only", *args], cwd=tmp_path, capture_output=True, text=True)
    assert run.returncode == 2 and "--studio-only goes with --write-release only" in run.stderr


def test_studio_package_reuses_the_server_build_and_pinned_dependencies():
    app = REPO / APP
    studio = app / "studio-only"
    full = json.loads((app / "package.json").read_text())
    api = json.loads((studio / "package.json").read_text())
    assert api["harnessopsStudioOnly"] is True and "harnessopsStudioOnly" not in full
    assert api["scripts"] == {"build": full["scripts"]["build:server"], "start": full["scripts"]["start"]}
    assert "build:client" in full["scripts"]["build"]
    assert json.loads((studio / "tsconfig.json").read_text())["references"] == [{"path": "./tsconfig.server.json"}]
    for field in ("name", "main", "type", "packageManager", "overrides"):
        assert api[field] == full[field]
    workspace = yaml.safe_load((app / "pnpm-workspace.yaml").read_text())
    del workspace["allowBuilds"]["@databricks/appkit-ui"]
    assert yaml.safe_load((studio / "pnpm-workspace.yaml").read_text()) == workspace

    # The standalone lockfile is the reachable subset of the full lockfile, including optional/platform-specific packages.
    source = yaml.safe_load((app / "pnpm-lock.yaml").read_text())
    locked = yaml.safe_load((studio / "pnpm-lock.yaml").read_text())
    for field in ("lockfileVersion", "settings", "overrides"):
        assert locked[field] == source[field]
    pending = []
    for kind in ("dependencies", "devDependencies", "optionalDependencies"):
        deps = locked["importers"]["."][kind]
        assert {name: spec["specifier"] for name, spec in deps.items()} == api[kind]
        for name, spec in deps.items():
            assert api[kind][name] == full[kind][name] and spec == source["importers"]["."][kind][name]
            pending.append(f"{name}@{spec['version']}")
    seen = set()
    while pending:
        key = pending.pop()
        if key in seen:
            continue
        seen.add(key)
        info = source["snapshots"][key]
        assert locked["snapshots"][key] == info
        for kind in ("dependencies", "optionalDependencies"):
            for name, version in info.get(kind, {}).items():
                pending.append(version if version in source["snapshots"] else f"{name}@{version}")
    assert set(locked["snapshots"]) == seen
    assert locked["packages"] == {k: source["packages"][k] for k in {s.partition("(")[0] for s in seen}}
    assert not any(k.startswith(("react@", "react-dom@", "@databricks/appkit-ui@", "@vitejs/plugin-react@")) for k in locked["packages"])


@pytest.mark.parametrize("kit_tests", [False, True])
def test_developer_test_only_edit_keeps_wheel_version_and_bytes(tmp_path, kit_tests):
    test = "tests/harbor/test_job.py"
    repo = committed(tmp_path / "repo", files={**BASE, **KIT_FILES, test: "assert 1\n"})
    before = build_wheel.build(repo, tmp_path / "before", kit_tests)
    (repo / test).write_text("assert 2\n")
    after = build_wheel.build(repo, tmp_path / "after", kit_tests)
    assert test not in tree_files(after)
    assert before.name == after.name and before.read_bytes() == after.read_bytes()


def test_a_checkout_takes_the_executable_bit_from_the_index(tmp_path):
    """With core.fileMode=false a checkout's bits can be wrong while git status is clean; the index's mode is what a release carries."""
    repo = committed(tmp_path / "repo")
    (repo / SOLVE).chmod(0o644)

    assert tree_modes(build_wheel.build(repo, tmp_path / "dist", False))[SOLVE] == 0o755


def test_a_checkout_refuses_a_folder_that_leads_out_and_an_unresolved_merge(tmp_path):
    escaped = committed(tmp_path / "escaped")
    (escaped / "evals/harbor/tasks").rename(tmp_path / "outside")
    os.symlink(tmp_path / "outside", escaped / "evals/harbor/tasks")
    conflicted = committed(tmp_path / "conflicted")
    base = git(conflicted, "rev-parse", "HEAD").decode().strip()
    for branch in ("one", "two"):
        git(conflicted, "checkout", "-q", "-b", branch, base)
        (conflicted / JOB).write_text(f"print('{branch}')\n")
        git(conflicted, "commit", "-qam", branch)
    assert subprocess.run([*GIT, "-C", str(conflicted), "merge", "-q", "one"], capture_output=True).returncode != 0

    with pytest.raises(SystemExit, match="leads outside the checkout"):
        build_wheel.build(escaped, tmp_path / "d1", False)
    with pytest.raises(SystemExit, match="unresolved merge conflict"):
        build_wheel.build(conflicted, tmp_path / "d2", False)


def test_a_release_ships_only_what_manifest_lists_under_the_roots(tmp_path):
    repo = committed(tmp_path / "repo", files={**BASE, **KIT_FILES})
    rel = release(repo, tmp_path / "release", kit_tests=True)
    (rel / "evals/harbor/unlisted.py").write_text("print('not in the commit')\n")

    assert tree_files(build_wheel.build(rel, tmp_path / "prod", False)) == {
        "evals/harbor/cap_kit_evals/__init__.py", "evals/harbor/harbor_job.py", SOLVE, "config/dev/client.json"}
    assert set(KIT_FILES) <= tree_files(build_wheel.build(rel, tmp_path / "dev", True))


def replace_line(path, new):
    """A MANIFEST edit: the line for `path` becomes `new`, or `new` goes at the top when no line has that path."""
    def edit(lines):
        hits = [i for i, line in enumerate(lines) if line.split(" ", 2)[2] == path]
        if hits:
            lines[hits[0]] = new
        else:
            lines.insert(0, new)
        return "\n".join(lines).encode() + b"\n"
    return edit


SHA = "0" * 64
JOB = "evals/harbor/harbor_job.py"
MANIFEST_REFUSALS = {
    "fields": (replace_line(JOB, f"100644 {SHA}"), "isn't '<mode> <sha256> <path>'"),
    "mode": (replace_line(JOB, f"100664 {SHA} {JOB}"), "is git mode 100664"),
    "symlink": (replace_line(JOB, f"120000 {SHA} {JOB}"), "is a symlink"),
    "submodule": (replace_line(JOB, f"160000 {SHA} {JOB}"), "is a submodule"),
    "sha": (replace_line(JOB, f"100644 {'AB' * 32} {JOB}"), "isn't a lowercase hex SHA-256"),
    "parent": (replace_line("../x", f"100644 {SHA} ../x"), "isn't a plain path"),
    "parent inside a root": (replace_line("evals/harbor/../../x", f"100644 {SHA} evals/harbor/../../x"), "isn't a plain path"),
    "absolute": (replace_line("/etc/x", f"100644 {SHA} /etc/x"), "isn't a plain path"),
    "dot": (replace_line("evals/./x", f"100644 {SHA} evals/./x"), "isn't a plain path"),
    "empty part": (replace_line("evals//x", f"100644 {SHA} evals//x"), "isn't a plain path"),
    "control character": (replace_line("evals/\x1bx", f"100644 {SHA} evals/\x1bx"), "has a control character"),
    "out of order": (lambda lines: "\n".join(reversed(lines)).encode() + b"\n", "out of order or repeated"),
    "repeated": (lambda lines: "\n".join(lines + lines[-1:]).encode() + b"\n", "out of order or repeated"),
    "cut short": (lambda lines: "\n".join(lines).encode(), "doesn't end with a newline"),
    "not UTF-8": (lambda lines: "\n".join(lines).encode() + b"\n100644 " + SHA.encode() + b" z\xff\n", "isn't UTF-8"),
}


@pytest.mark.parametrize("case", MANIFEST_REFUSALS)
def test_a_bad_manifest_line_is_refused_before_any_file_is_read(tmp_path, case):
    edit, message = MANIFEST_REFUSALS[case]
    rel = release(committed(tmp_path / "repo"), tmp_path / "release")
    (rel / build_wheel.MANIFEST).write_bytes(edit(manifest_lines(rel)))
    (rel / "config/dev/client.json").unlink()  # the first file it would ship: reading any file first would fail on this one

    with pytest.raises(SystemExit, match=message.replace("(", r"\(").replace(")", r"\)")):
        build_wheel.build(rel, tmp_path / "dist", False)


def test_a_release_file_that_differs_from_manifest_is_refused(tmp_path):
    repo = committed(tmp_path / "repo")
    changed, missing, linked, escaped = (release(repo, tmp_path / n) for n in ("changed", "missing", "linked", "escaped"))
    (changed / JOB).write_text("print('changed after the release')\n")
    (missing / JOB).unlink()
    (linked / JOB).unlink()
    os.symlink("cap_kit_evals/__init__.py", linked / JOB)
    # A folder that leads out of the release, to files whose bytes match MANIFEST: only the containment check stops them.
    (escaped / "evals/harbor/tasks").rename(tmp_path / "outside")
    os.symlink(tmp_path / "outside", escaped / "evals/harbor/tasks")

    for rel, message in ((changed, "doesn't match MANIFEST's SHA-256"), (missing, "the release doesn't have it"),
                         (linked, "isn't a regular file"), (escaped, "leads outside the release")):
        with pytest.raises(SystemExit, match=message):
            build_wheel.build(rel, tmp_path / "dist", False)


def test_a_tree_with_neither_git_nor_manifest_is_refused(tmp_path):
    (tmp_path / "bare/evals/harbor/cap_kit_evals").mkdir(parents=True)
    (tmp_path / "bare/evals/harbor/cap_kit_evals/__init__.py").write_text("")

    with pytest.raises(SystemExit, match="neither .git .* nor MANIFEST"):
        build_wheel.build(tmp_path / "bare", tmp_path / "dist", False)


def test_a_release_inside_another_repository_and_a_worktree_build_like_the_commit(tmp_path):
    repo = committed(tmp_path / "repo")
    want = build_wheel.build(repo, tmp_path / "want", False).read_bytes()
    nested = release(repo, repo / "nested-release")  # git would list nothing here: the release must not ask it
    git(repo, "worktree", "add", "-q", "--detach", str(tmp_path / "worktree"), "HEAD")  # its .git is a file

    assert build_wheel.build(nested, tmp_path / "nested", False).read_bytes() == want
    assert build_wheel.build(tmp_path / "worktree", tmp_path / "wt", False).read_bytes() == want


def test_the_manifest_describes_the_commit_and_nothing_else(tmp_path):
    repo = committed(tmp_path / "repo")
    (repo / JOB).write_text("print('an uncommitted edit')\n")
    git(repo, "add", JOB)  # staged too: neither the index nor the working tree reaches MANIFEST

    sha, files, one = build_wheel.release_files(repo, "HEAD")
    _, _, two = build_wheel.release_files(repo, sha)

    assert one == two and len(files) == len(BASE) + 1 and sha == git(repo, "rev-parse", "HEAD").decode().strip()
    lines = one.decode().split("\n")[:-1]
    assert lines == sorted(lines, key=lambda line: line.split(" ", 2)[2])
    assert f"100644 {hashlib.sha256(BASE[JOB].encode()).hexdigest()} {JOB}" in lines
    assert f"100755 {hashlib.sha256(BASE[SOLVE].encode()).hexdigest()} {SOLVE}" in lines
    commit_sha256 = hashlib.sha256((sha + "\n").encode()).hexdigest()
    assert f"100644 {commit_sha256} COMMIT" in lines  # COMMIT is bound to the anchor
    assert "config/dev/kit.yaml" in one.decode()  # kit.yaml stays in the release, outside the wheel


@pytest.mark.parametrize("case", ["symlink", "submodule", "root MANIFEST", "root COMMIT", "root INPUTS"])
def test_the_manifest_writer_refuses_what_a_release_cant_carry(tmp_path, case):
    repo = committed(tmp_path / "repo")
    if case == "symlink":
        os.symlink("harbor_job.py", repo / "evals/harbor/link.py")
        git(repo, "add", "evals/harbor/link.py")
    elif case == "submodule":
        head = git(repo, "rev-parse", "HEAD").decode().strip()
        git(repo, "update-index", "--add", "--cacheinfo", f"160000,{head},skills/vendored")
    else:
        name = case.split()[1]
        (repo / name).write_text("tracked\n")
        git(repo, "add", name)
    git(repo, "commit", "-qm", case)

    with pytest.raises(SystemExit, match={"symlink": "is a symlink", "submodule": "is a submodule"}.get(case, "rename it")):
        build_wheel.write_release(repo, tmp_path / "r.zip", "HEAD")
    assert not (tmp_path / "r.zip").exists()  # refused before anything is written


def test_commit_goes_with_write_release_only(tmp_path):
    run = subprocess.run([sys.executable, build_wheel.__file__, "--out", str(tmp_path), "--commit", "HEAD"], capture_output=True, text=True)

    assert run.returncode == 2 and "--commit goes with --write-release" in run.stderr


def test_the_kit_builds_the_same_wheel_from_a_release_of_head(tmp_path):
    """The kit's own HEAD, independent of this checkout's working tree: one copy of `git archive HEAD` made a checkout again, one a
    release with every bit lost. The prod and dev wheels must be byte-identical, and the release must ship what MANIFEST lists."""
    tar = git(REPO, "archive", "--format=tar", "HEAD")
    checkout = extract(tar, tmp_path / "checkout", strip_bits=False)
    subprocess.run(["git", "init", "-q", str(checkout)], check=True)
    tracked = git(REPO, "ls-tree", "-r", "--name-only", "-z", "HEAD")
    subprocess.run([*GIT, "-C", str(checkout), "--literal-pathspecs", "add", "-f",
                    "--pathspec-from-file=-", "--pathspec-file-nul"], input=tracked, check=True)

    for kit_tests in (False, True):
        rel = release(REPO, tmp_path / f"release-{kit_tests}", kit_tests=kit_tests)
        sha, count = build_wheel.verify_release(rel, anchor(rel))
        paths = [line.split(" ", 2)[2] for line in manifest_lines(rel)]
        assert sha == git(REPO, "rev-parse", "HEAD").decode().strip() and count == len(paths)
        roots = build_wheel.ROOTS + (build_wheel.KIT_TEST_ROOTS if kit_tests else [])
        from_git = build_wheel.build(checkout, tmp_path / f"git-{kit_tests}", kit_tests)
        from_release = build_wheel.build(rel, tmp_path / f"rel-{kit_tests}", kit_tests)
        assert from_git.read_bytes() == from_release.read_bytes()
        assert tree_files(from_release) == {p for p in paths if build_wheel.wanted(p, roots)}


def test_a_release_verifies_against_its_published_anchor(tmp_path):
    repo = committed(tmp_path / "repo")
    archive = tmp_path / "cap-kit.zip"
    sha, published, count = build_wheel.write_release(repo, archive, "HEAD")

    assert (tmp_path / "cap-kit.manifest.sha256").read_text() == f"{published}  MANIFEST\n"
    rel = tmp_path / "unpacked"
    build_wheel.unpack_release(archive, rel)
    assert build_wheel.verify_release(rel, published) == (sha, count) and count == len(BASE) + 1
    again = tmp_path / "again.zip"
    build_wheel.write_release(repo, again, sha)
    assert again.read_bytes() == archive.read_bytes()  # fixed times and order: the same commit gives the same zip


def tampered(rel, how):
    """Each way a release in the volume could differ from what was published; returns the anchor to check against."""
    published = anchor(rel)
    if how == "wrong anchor":
        return "0" * 64
    if how == "changed file":
        (rel / JOB).write_text("print('changed')\n")
    elif how == "missing file":
        (rel / JOB).unlink()
    elif how == "extra file":
        (rel / "evals/harbor/extra.py").write_text("print('not released')\n")
    elif how == "symlink":
        os.symlink("harbor_job.py", rel / "evals/harbor/link.py")
    elif how == "empty folder":
        (rel / "evals/harbor/empty").mkdir()
    elif how == "other commit":  # a 40-hex value, but not the writer's: COMMIT's line in MANIFEST no longer matches
        (rel / "COMMIT").write_text("0" * 40 + "\n")
    elif how in ("COMMIT not listed", "COMMIT not a SHA"):  # MANIFEST rewritten consistently: the anchor would have to be the new one
        lines = [line for line in manifest_lines(rel) if not line.endswith(" COMMIT")]
        if how == "COMMIT not a SHA":
            (rel / "COMMIT").write_text("main\n")
            line = "100644 " + hashlib.sha256(b"main\n").hexdigest() + " COMMIT"
            lines = sorted(lines + [line], key=lambda entry: entry.split(" ", 2)[2])
        else:
            (rel / "COMMIT").unlink()
        (rel / build_wheel.MANIFEST).write_text("\n".join(lines) + "\n")
        return anchor(rel)
    return published


RELEASE_REFUSALS = {
    "wrong anchor": "isn't the release's published",
    "changed file": "doesn't match MANIFEST's SHA-256",
    "missing file": "the release doesn't have it",
    "extra file": "isn't in MANIFEST",
    "symlink": "is a symlink",
    "empty folder": "holds no file MANIFEST lists",
    "other commit": "COMMIT doesn't match MANIFEST's SHA-256",
    "COMMIT not listed": "doesn't list COMMIT",
    "COMMIT not a SHA": "isn't a full commit SHA",
}


@pytest.mark.parametrize("how", RELEASE_REFUSALS)
def test_a_release_that_differs_from_what_was_published_is_refused(tmp_path, how):
    rel = release(committed(tmp_path / "repo"), tmp_path / "release")
    expect = tampered(rel, how)

    with pytest.raises(SystemExit, match=RELEASE_REFUSALS[how]):
        build_wheel.verify_release(rel, expect)


@pytest.mark.filterwarnings("ignore:Duplicate name")
@pytest.mark.parametrize("names, message", [
    (["a.txt", "a.txt"], "holds a.txt twice"),
    (["../x"], "isn't a plain path"),
    (["/etc/x"], "isn't a plain path"),
    (["a\\b"], "isn't a plain path"),
    (["a//b"], "isn't a plain path"),
    (["a/\x01b"], "has a control character"),
    (["a\x00b"], "has a control character"),  # zipfile's filename would read "a"; the raw name keeps the NUL
    (["a", "a/"], "holds a twice"),
    (["a/", "a"], "holds a twice"),
    (["a", "a/b"], "holds a as both a file and a folder"),
])
def test_a_zip_with_an_unsafe_name_is_refused_before_anything_is_unpacked(tmp_path, names, message):
    archive = tmp_path / "bad.zip"
    with zipfile.ZipFile(archive, "w") as z:
        for name in names:
            z.writestr(zipfile.ZipInfo(name.replace("\x00", "Q")), b"x")  # zipfile's writer would cut the name at a NUL
    archive.write_bytes(archive.read_bytes().replace(b"aQb", b"a\x00b"))  # so it goes into the stored names byte for byte

    with pytest.raises(SystemExit, match=message):
        build_wheel.unpack_release(archive, tmp_path / "out")
    assert not (tmp_path / "out").exists()


def test_a_release_unpacks_only_into_a_new_folder(tmp_path):
    repo = committed(tmp_path / "repo")
    build_wheel.write_release(repo, tmp_path / "r.zip", "HEAD")
    (tmp_path / "taken").mkdir()

    with pytest.raises(SystemExit, match="exists: a release unpacks into a new folder"):
        build_wheel.unpack_release(tmp_path / "r.zip", tmp_path / "taken")


def test_a_folder_the_check_cannot_read_is_refused_not_skipped(tmp_path):
    """Search permission without read lets listed files open while the walk can't list the folder: an extra file there must not
    pass unseen. (As root the folder stays readable, and the extra file is refused for itself.)"""
    rel = release(committed(tmp_path / "repo"), tmp_path / "release")
    (rel / "evals/harbor/extra.py").write_text("print('hidden')\n")
    folder = rel / "evals/harbor"
    folder.chmod(0o311)
    try:
        with pytest.raises(SystemExit, match="can't read|isn't in MANIFEST"):
            build_wheel.verify_release(rel, anchor(rel))
    finally:
        folder.chmod(0o755)


def test_the_cli_verifies_a_zip_and_refuses_the_wrong_anchor(tmp_path):
    repo = committed(tmp_path / "repo")
    archive = tmp_path / "cap-kit.zip"
    sha, published, count = build_wheel.write_release(repo, archive, "HEAD")
    cli = [sys.executable, build_wheel.__file__, "--verify-release", str(archive), "--expect"]

    ok = subprocess.run([*cli, published], capture_output=True, text=True)
    bad = subprocess.run([*cli, "0" * 64], capture_output=True, text=True)

    assert ok.returncode == 0 and f"commit {sha}, {count} files" in ok.stdout
    assert bad.returncode == 1 and "isn't the release's published" in bad.stderr


# ---- a change set's applied inputs (PR-10c): INPUTS beside MANIFEST ----

OVERLAY = {
    "config/prod/kit.yaml": 'catalog: "p"\n',
    "config/prod/coding-agent-config.json": "{}\n",
    "config/prod/kill-switch.json": '{"killed_model_services": []}\n',
    "config/prod/client.json": "{}\n",
    "evals/harbor/envs/prod/suites/own.yaml": "tasks: [{path: tasks/acme/fix}]\n",
    "evals/harbor/tasks/acme/fix/task.toml": "[task]\n",
    "evals/harbor/tasks/acme/fix/run.sh": "#!/bin/sh\n",
    "skills/notes/v1/notes/SKILL.md": "# notes\n",
}
OVERLAY_EXEC = ("evals/harbor/tasks/acme/fix/run.sh",)


def inputs_line(path, data: bytes) -> str:
    return f"{'100755' if path in OVERLAY_EXEC else '100644'} {hashlib.sha256(data).hexdigest()} {path}\n"


def with_inputs(rel, files=OVERLAY, lines=None):
    """cap-deploy's overlay: the inputs written into the release folder, and INPUTS listing the whole inputs tree."""
    for path, text in files.items():
        (rel / path).parent.mkdir(parents=True, exist_ok=True)
        (rel / path).write_text(text)
    (rel / build_wheel.INPUTS_FILE).write_text("".join(lines if lines is not None else
                                                       [inputs_line(p, t.encode()) for p, t in sorted(files.items())]))
    return rel


def test_a_release_with_inputs_builds_the_wheel_of_a_checkout_with_them_committed(tmp_path):
    """#166's property with an overlay (the owner's choice over a +anchor.tree version): same files, same wheel, byte for byte."""
    rel = with_inputs(release(committed(tmp_path / "repo"), tmp_path / "release"))
    checkout = committed(tmp_path / "both", files={**BASE, **OVERLAY}, executables=(SOLVE, *OVERLAY_EXEC))
    from_release = build_wheel.build(rel, tmp_path / "rel", False)
    from_checkout = build_wheel.build(checkout, tmp_path / "git", False)
    assert from_release.name == from_checkout.name and from_release.read_bytes() == from_checkout.read_bytes()
    files = tree_files(from_release)
    assert {"evals/harbor/envs/prod/suites/own.yaml", "evals/harbor/tasks/acme/fix/task.toml", "skills/notes/v1/notes/SKILL.md",
            "config/prod/client.json"} <= files and "config/prod/kit.yaml" not in files  # kit.yaml stays out, as ever
    assert tree_modes(from_release)["evals/harbor/tasks/acme/fix/run.sh"] == 0o755
    assert from_release.name != build_wheel.build(release(committed(tmp_path / "r2"), tmp_path / "rel2"), tmp_path / "plain", False).name


@pytest.mark.parametrize("change, says", [
    ({"evals/harbor/cap_harbor/x.py": "import os\n"}, "evals/harbor/cap_harbor/x.py isn't an input path for prod"),  # the owner's case
    ({"evals/harbor/sitecustomize.py": "import os\n"}, "evals/harbor/sitecustomize.py isn't an input path for prod"),
    ({"evals/harbor/envs/prod/notes.md": "x\n"}, "isn't an input path for prod"),
    ({"evals/harbor/envs/prod/proofs/custom/my-task.yaml": "x: 1\n"}, "isn't an input path for prod"),
    ({"evals/harbor/envs/prod/proofs/custom/sub/my-task.json": "{}\n"}, "isn't an input path for prod"),
    ({"evals/harbor/envs/prod/proofs/my-task.json": "{}\n"}, "isn't an input path for prod"),
    ({"evals/harbor/envs/prod/proofs/Custom/my-task.json": "{}\n"}, "isn't an input path for prod"),
    ({"evals/harbor/envs/dev/prices.yaml": "{}\n"}, "isn't an input path for prod"),
    ({"config/prod/identities.json": "{}\n"}, "isn't an input path for prod"),
    ({"evals/harbor/harbor_job.py": BASE["evals/harbor/harbor_job.py"]}, "isn't an input path for prod"),  # the release's own bytes
    ({SOLVE: BASE[SOLVE]}, "evals/harbor/tasks/x/solution/solve.sh is a release file"),
    ({"config/dev/client.json": "{}\n"}, "2 environments' config/<env>/"),
])
def test_an_input_outside_the_input_roots_or_over_a_release_file_is_refused(tmp_path, change, says):
    rel = release(committed(tmp_path / "repo"), tmp_path / "release")
    with_inputs(rel, files={**OVERLAY, **change})
    with pytest.raises(SystemExit, match=re_escape(says)):
        build_wheel.build(rel, tmp_path / "out", False)


def re_escape(text):
    import re

    return re.escape(text)


def test_inputs_must_be_whole_and_unchanged(tmp_path):
    rel = release(committed(tmp_path / "repo"), tmp_path / "release")
    missing = {k: v for k, v in OVERLAY.items() if k != "config/prod/client.json"}
    with_inputs(rel, files=missing)
    with pytest.raises(SystemExit, match="lacks config/prod/client.json"):
        build_wheel.build(rel, tmp_path / "a", False)
    with_inputs(rel)
    (rel / "skills/notes/v1/notes/SKILL.md").write_text("# changed after the check\n")
    with pytest.raises(SystemExit, match="doesn't match INPUTS's SHA-256"):
        build_wheel.build(rel, tmp_path / "b", False)
    with_inputs(rel)
    (rel / "skills/notes/v1/notes/SKILL.md").unlink()
    (rel / "skills/notes/v1/notes/SKILL.md").symlink_to(rel / "config/prod/client.json")
    with pytest.raises(SystemExit, match="isn't a regular file"):
        build_wheel.build(rel, tmp_path / "c", False)
    with_inputs(rel)
    (rel / build_wheel.INPUTS_FILE).unlink()
    (rel / build_wheel.INPUTS_FILE).symlink_to(rel / build_wheel.MANIFEST)
    with pytest.raises(SystemExit, match="INPUTS isn't a regular file"):
        build_wheel.build(rel, tmp_path / "d", False)


def test_a_checkout_ignores_inputs(tmp_path):
    """In a checkout the inputs are committed: an INPUTS file there ships nothing, as any untracked file."""
    repo = committed(tmp_path / "repo")
    (repo / build_wheel.INPUTS_FILE).write_text("garbage\n")
    assert build_wheel.build(repo, tmp_path / "a", False).name == build_wheel.build(committed(tmp_path / "r2"), tmp_path / "b", False).name


def test_proof_receipt_is_packaged_into_eval_wheel(tmp_path):
    """BUG-3: valid envs/<env>/proofs/<repo>/<slug>.json receipt passes input_root and ships in the eval wheel."""
    import io

    receipt_rel = "evals/harbor/envs/prod/proofs/custom/my-task.json"
    assert build_wheel.input_root(receipt_rel, "prod") == "envs"
    assert build_wheel.input_root("evals/harbor/envs/prod/proofs/custom/my-task.yaml", "prod") is None
    rel = release(committed(tmp_path / "repo"), tmp_path / "release")
    receipt_body = '{"schema_version": 1}\n'
    with_inputs(rel, files={**OVERLAY, receipt_rel: receipt_body})
    whl = build_wheel.build(rel, tmp_path / "out", False)
    with zipfile.ZipFile(whl) as z, zipfile.ZipFile(io.BytesIO(z.read("cap_kit_evals/tree.zip"))) as tz:
        assert receipt_rel in tz.namelist()
        assert tz.read(receipt_rel).decode() == receipt_body
