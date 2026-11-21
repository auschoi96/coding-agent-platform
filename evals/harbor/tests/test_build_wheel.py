"""build_wheel's file list: what the eval wheel's tree.zip carries from a git repository, and what it leaves out."""

import io
import subprocess
import zipfile

import build_wheel


def tree_files(wheel) -> set[str]:
    with zipfile.ZipFile(wheel) as z, zipfile.ZipFile(io.BytesIO(z.read(f"{build_wheel.NAME}/tree.zip"))) as tree:
        return {n for n in tree.namelist() if not n.endswith("/")}


def make_repo(root, files: dict[str, str], untracked: dict[str, str]) -> None:
    for rel, text in {**files, **untracked}.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text(text)
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    subprocess.run(["git", "-C", str(root), "add", "--", *files], check=True)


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
