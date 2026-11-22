"""build_wheel's file list: what the eval wheel's tree.zip carries from a git checkout or from a release (MANIFEST), and what it leaves
out. A release of a commit must build the wheel its checkout builds, byte for byte: cap-deploy builds from releases, which have no .git."""

import hashlib
import io
import os
import subprocess
import sys
import tarfile
import zipfile

import pytest

import build_wheel
from conftest import REPO

# A commit never runs the developer's hooks or signing, whatever their global git config says.
GIT = ["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid"]
SOLVE = "evals/harbor/tasks/x/solution/solve.sh"
BASE = {
    "evals/harbor/cap_kit_evals/__init__.py": "",
    "evals/harbor/harbor_job.py": "print('job')\n",
    SOLVE: "#!/bin/bash\necho solved\n",
    "config/dev/client.json": "{}\n",
    "config/dev/kit.yaml": 'catalog: "c"\n',
    "evals/kit-tests/tasks/t/task.toml": "[task]\n",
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


def release(repo, dest, commit="HEAD"):
    """What PR-0's release carries: `git archive` of the commit, with every executable bit lost, plus the commit's MANIFEST."""
    out = extract(git(repo, "archive", "--format=tar", commit), dest, strip_bits=True)
    build_wheel.write_manifest(repo, out / build_wheel.MANIFEST, commit)
    return out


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


def test_a_release_builds_the_same_wheel_as_its_commit(tmp_path):
    repo = committed(tmp_path / "repo")
    rel = release(repo, tmp_path / "release")

    for kit_tests in (False, True):
        from_git = build_wheel.build(repo, tmp_path / f"git-{kit_tests}", kit_tests)
        from_release = build_wheel.build(rel, tmp_path / f"rel-{kit_tests}", kit_tests)
        assert from_git.name == from_release.name and from_git.read_bytes() == from_release.read_bytes()
    assert tree_modes(from_release)[SOLVE] == 0o755 and (rel / SOLVE).stat().st_mode & 0o777 == 0o644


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
    rel = release(committed(tmp_path / "repo"), tmp_path / "release")
    (rel / "evals/harbor/unlisted.py").write_text("print('not in the commit')\n")

    assert tree_files(build_wheel.build(rel, tmp_path / "prod", False)) == {
        "evals/harbor/cap_kit_evals/__init__.py", "evals/harbor/harbor_job.py", SOLVE, "config/dev/client.json"}
    assert "evals/kit-tests/tasks/t/task.toml" in tree_files(build_wheel.build(rel, tmp_path / "dev", True))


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
    one, two = tmp_path / "one", tmp_path / "two"

    sha, count = build_wheel.write_manifest(repo, one, "HEAD")
    build_wheel.write_manifest(repo, two, sha)

    assert one.read_bytes() == two.read_bytes() and count == len(BASE) and sha == git(repo, "rev-parse", "HEAD").decode().strip()
    lines = one.read_text().split("\n")[:-1]
    assert lines == sorted(lines, key=lambda line: line.split(" ", 2)[2])
    assert f"100644 {hashlib.sha256(BASE[JOB].encode()).hexdigest()} {JOB}" in lines
    assert f"100755 {hashlib.sha256(BASE[SOLVE].encode()).hexdigest()} {SOLVE}" in lines
    assert "config/dev/kit.yaml" in one.read_text()  # every tracked file: the roots and filters apply when a release is built


@pytest.mark.parametrize("case", ["symlink", "submodule", "root MANIFEST"])
def test_the_manifest_writer_refuses_what_a_release_cant_carry(tmp_path, case):
    repo = committed(tmp_path / "repo")
    if case == "symlink":
        os.symlink("harbor_job.py", repo / "evals/harbor/link.py")
        git(repo, "add", "evals/harbor/link.py")
    elif case == "submodule":
        head = git(repo, "rev-parse", "HEAD").decode().strip()
        git(repo, "update-index", "--add", "--cacheinfo", f"160000,{head},skills/vendored")
    else:
        (repo / "MANIFEST").write_text("tracked\n")
        git(repo, "add", "MANIFEST")
    git(repo, "commit", "-qm", case)

    with pytest.raises(SystemExit, match={"symlink": "is a symlink", "submodule": "is a submodule", "root MANIFEST": "rename it"}[case]):
        build_wheel.write_manifest(repo, tmp_path / "MANIFEST", "HEAD")


def test_commit_goes_with_write_manifest_only(tmp_path):
    run = subprocess.run([sys.executable, build_wheel.__file__, "--out", str(tmp_path), "--commit", "HEAD"], capture_output=True, text=True)

    assert run.returncode == 2 and "--commit goes with --write-manifest" in run.stderr


def test_the_kit_builds_the_same_wheel_from_a_release_of_head(tmp_path):
    """The kit's own HEAD, independent of this checkout's working tree: one copy of `git archive HEAD` made a checkout again, one a
    release with every bit lost. The prod and dev wheels must be byte-identical, and the release must ship what MANIFEST lists."""
    tar = git(REPO, "archive", "--format=tar", "HEAD")
    checkout = extract(tar, tmp_path / "checkout", strip_bits=False)
    subprocess.run(["git", "init", "-q", str(checkout)], check=True)
    git(checkout, "add", "-A", "-f")
    rel = extract(tar, tmp_path / "release", strip_bits=True)
    build_wheel.write_manifest(REPO, rel / build_wheel.MANIFEST, "HEAD")
    paths = [line.split(" ", 2)[2] for line in manifest_lines(rel)]

    for kit_tests in (False, True):
        roots = build_wheel.ROOTS + (build_wheel.KIT_TEST_ROOTS if kit_tests else [])
        from_git = build_wheel.build(checkout, tmp_path / f"git-{kit_tests}", kit_tests)
        from_release = build_wheel.build(rel, tmp_path / f"rel-{kit_tests}", kit_tests)
        assert from_git.read_bytes() == from_release.read_bytes()
        assert tree_files(from_release) == {p for p in paths if build_wheel.wanted(p, roots)}
