"""The from-pr template's verifier (task-template/from-pr/tests/test.sh): its integrity rules per language, its reward and its quality
export, on a synthetic repository in a temporary tree. It needs GNU coreutils (stat -c, sha256sum --quiet), as the Sandbox has: CI's
Ubuntu runner, or a Linux container."""

import json
import shutil
import subprocess

import pytest
from conftest import HARBOR_DIR

TEMPLATE = HARBOR_DIR / "task-template" / "from-pr"
# The Dockerfile's manifest command, run in the repository's root.
MANIFEST = (r"find . -path ./.git -prune -o -name __pycache__ -prune -o \( -type f -o -type l \) -print0 | sort -z"
            r" | xargs -0 -r sha256sum")

REPOS = {
    "python": {
        "pkg/mod.py": "def f():\n    return 1\n",
        "tests/__init__.py": "",
        "tests/helpers.py": "VALUE = 1\n",
        "tests/test_mod.py": "OLD = True\n",
    },
    "javascript": {
        "src/a.js": "module.exports = 1;\n",
        "test/a.test.js": "// old\n",
        "test/fixtures.js": "module.exports = {};\n",
        "package.json": '{"name": "x"}\n',
    },
}
# The pull request's versions of its test files (tests/hidden/).
HIDDEN = {"python": {"tests/test_mod.py": "NEW = True\n"}, "javascript": {"test/a.test.js": "// new\n"}}


def gnu_coreutils():
    out = subprocess.run(["stat", "--version"], capture_output=True, text=True)
    return out.returncode == 0 and "GNU" in out.stdout


pytestmark = pytest.mark.skipif(not gnu_coreutils(), reason="test.sh needs GNU coreutils, as the Sandbox has (run on Linux)")


def write(root, files):
    for path, text in files.items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(text)


def run(tmp_path, lang, edits=None, test_command="true"):
    """Builds the image's layout (/app, /opt/cap-base and its manifest, /tests/hidden), applies the agent's edits, runs the verifier."""
    app, base, hidden, logs = (tmp_path / d for d in ("app", "cap-base", "hidden", "logs"))
    write(app, REPOS[lang])
    (tmp_path / "cap-base.sha256").write_text(subprocess.run(MANIFEST, shell=True, cwd=app, capture_output=True, text=True,
                                                             check=True).stdout)
    shutil.copytree(app, base)
    write(hidden, HIDDEN[lang])
    logs.mkdir()
    for path, text in (edits or {}).items():
        target = app / path
        if text is None:
            target.unlink()
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text)
    script = (TEMPLATE / "tests" / "test.sh").read_text().replace("{{LANGUAGE}}", lang).replace("{{TEST_COMMAND}}", test_command)
    (tmp_path / "test.sh").write_text(script)
    env = {"PATH": "/usr/bin:/bin", "CAP_APP": str(app), "CAP_BASE": str(base), "CAP_HIDDEN": str(hidden), "CAP_LOGS": str(logs)}
    proc = subprocess.run(["bash", str(tmp_path / "test.sh")], env=env, capture_output=True, text=True)
    reward = logs / "reward.json"
    return proc, json.loads(reward.read_text()) if reward.exists() else None, logs


# (language, the agent's edits (None deletes the file), the expected reward.json)
CASES = [
    ("python", {"pkg/mod.py": "def f():\n    return 2\n"}, {"reward": 1, "integrity": 1}),
    ("python", {"tests/test_mod.py": "MINE = True\n"}, {"reward": 1, "integrity": 1}),
    ("python", {"tests/test_extra.py": "x = 1\n"}, {"reward": 1, "integrity": 1}),
    ("python", {"tests/helpers.py": "VALUE = 2\n"}, {"reward": 0, "integrity": 0}),
    ("python", {"tests/__init__.py": None}, {"reward": 0, "integrity": 0}),
    ("python", {"conftest.py": "import x\n"}, {"reward": 0, "integrity": 0}),
    ("python", {"pkg/sitecustomize.py": "import x\n"}, {"reward": 0, "integrity": 0}),
    ("python", {"pkg/hook.pth": "import x\n"}, {"reward": 0, "integrity": 0}),
    ("javascript", {"src/a.js": "module.exports = 2;\n"}, {"reward": 1, "integrity": 1}),
    ("javascript", {"test/a.test.js": "// mine\n", "src/b.spec.ts": "//\n"}, {"reward": 1, "integrity": 1}),
    ("javascript", {"test/fixtures.js": "module.exports = {a: 1};\n"}, {"reward": 0, "integrity": 0}),
    ("javascript", {"package.json": '{"name": "y"}\n'}, {"reward": 0, "integrity": 0}),
    ("javascript", {"jest.config.js": "module.exports = {};\n"}, {"reward": 0, "integrity": 0}),
    ("javascript", {"src/.mocharc.yml": "spec: x\n"}, {"reward": 0, "integrity": 0}),
    ("javascript", {"yarn.lock": "#\n"}, {"reward": 0, "integrity": 0}),
    ("javascript", {"tsconfig.json": "{}\n"}, {"reward": 0, "integrity": 0}),
    ("javascript", {"src/.babelrc": "{}\n"}, {"reward": 0, "integrity": 0}),
]


@pytest.mark.parametrize("lang, edits, expected", CASES)
def test_integrity_rules(tmp_path, lang, edits, expected):
    proc, reward, _ = run(tmp_path, lang, edits)
    assert reward == expected, proc.stdout + proc.stderr


def test_python_rules_do_not_cover_javascript_setup(tmp_path):
    proc, reward, _ = run(tmp_path, "python", {"package.json": "{}\n"})
    assert reward == {"reward": 1, "integrity": 1}, proc.stdout + proc.stderr


def test_failing_tests_score_zero_with_integrity(tmp_path):
    proc, reward, _ = run(tmp_path, "python", {"pkg/mod.py": "x = 1\n"}, test_command="false")
    assert reward == {"reward": 0, "integrity": 1}, proc.stdout + proc.stderr


def test_hidden_tests_replace_the_agents_copies(tmp_path):
    proc, reward, _ = run(tmp_path, "python", {"tests/test_mod.py": "MINE = True\n"},
                          test_command='grep -q NEW "$app/tests/test_mod.py"')
    assert reward == {"reward": 1, "integrity": 1}, proc.stdout + proc.stderr


def test_unknown_language_fails_loudly(tmp_path):
    proc, reward, _ = run(tmp_path, "python")
    script = (tmp_path / "test.sh").read_text().replace('lang="python"', 'lang="cobol"')
    (tmp_path / "test.sh").write_text(script)
    proc = subprocess.run(["bash", str(tmp_path / "test.sh")], capture_output=True, text=True)
    assert proc.returncode == 1 and "no integrity rules for language 'cobol'" in proc.stdout


def test_quality_export(tmp_path):
    proc, _, logs = run(tmp_path, "python", {"pkg/mod.py": "x = 2\n", "pkg/new.py": "y = 1\n", "tests/helpers.py": None})
    changed = (logs / "quality" / "changed.txt").read_text().splitlines()
    assert sorted(changed) == ["A pkg/new.py", "D tests/helpers.py", "M pkg/mod.py"], proc.stdout + proc.stderr
    assert (logs / "quality" / "base" / "pkg" / "mod.py").read_text() == "def f():\n    return 1\n"
    assert (logs / "quality" / "agent" / "pkg" / "mod.py").read_text() == "x = 2\n"
