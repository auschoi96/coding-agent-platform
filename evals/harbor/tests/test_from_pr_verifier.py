"""The from-pr template's verifier (task-template/from-pr/tests/: test.sh, verify.sh, run_tests.py) on a synthetic repository in a
temporary tree: its integrity rules per language, its result check (every expected test id passed, the exit code not trusted), its
defenses against modules that shadow real ones, and its quality export. It needs GNU coreutils (stat -c, sha256sum --quiet), as the
Sandbox has: CI's Ubuntu runner, or a Linux container. The pytest cases need pytest next to the Python that runs these tests."""

import importlib.util
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import HARBOR_DIR

TEMPLATE = HARBOR_DIR / "task-template" / "from-pr"
SHARED = ("verify.sh", "run_tests.py")
# The Dockerfile's manifest command, run in the repository's root.
MANIFEST = (r"find . -path ./.git -prune -o -name __pycache__ -prune -o \( -type f -o -type l \) -print0 | sort -z"
            r" | xargs -0 -r sha256sum")

TEST_MOD = """import json
import unittest

from pkg.mod import f
from tests.helpers import VALUE


class T(unittest.TestCase):
    def test_f(self):
        self.assertEqual(f(), VALUE)

    def test_stdlib_json(self):
        self.assertEqual(json.dumps([1]), "[1]")
"""
REPOS = {
    "python": {
        "pkg/__init__.py": "",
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
HIDDEN = {"python": {"tests/test_mod.py": TEST_MOD}, "javascript": {"test/a.test.js": "// new\n"}}
UNITTEST_IDS = ["tests.test_mod.T.test_f", "tests.test_mod.T.test_stdlib_json"]
PYTEST_IDS = ["tests/test_mod.py::T::test_f", "tests/test_mod.py::T::test_stdlib_json"]


def gnu_coreutils():
    out = subprocess.run(["stat", "--version"], capture_output=True, text=True)
    return out.returncode == 0 and "GNU" in out.stdout


pytestmark = pytest.mark.skipif(not gnu_coreutils(), reason="verify.sh needs GNU coreutils, as the Sandbox has (run on Linux)")


def write(root, files):
    for path, text in files.items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(text)


def run(tmp_path, lang, edits=None, runner="unittest", tests="tests.test_mod", roots=".", expected=None, repo=None, hidden=None,
        settings=None, system_python=False, python_dir=None):
    """Builds the image's layout (/app, /opt/cap-base and its manifest, /tests with the hidden files and the expected ids), applies the
    agent's edits, runs the task's tests/test.sh."""
    app, base, tests_dir, logs = (tmp_path / d for d in ("app", "cap-base", "tests", "logs"))
    write(app, REPOS[lang] if repo is None else repo)
    (tmp_path / "cap-base.sha256").write_text(subprocess.run(MANIFEST, shell=True, cwd=app, capture_output=True, text=True,
                                                             check=True).stdout)
    shutil.copytree(app, base)
    write(tests_dir / "hidden", HIDDEN[lang] if hidden is None else hidden)
    logs.mkdir()
    for path, text in (edits or {}).items():
        target = app / path
        if text is None:
            target.unlink()
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text)
    values = {"LANGUAGE": lang, "TEST_RUNNER": runner, "IMPORT_ROOTS": roots, "TESTS": tests, **(settings or {})}
    script = (TEMPLATE / "tests" / "test.sh").read_text()
    for key, value in values.items():
        script = script.replace("{{" + key + "}}", value)
    (tests_dir / "test.sh").write_text(script)
    for name in SHARED:
        shutil.copy(TEMPLATE / "tests" / name, tests_dir / name)
    if expected is not False:
        ids = expected if expected is not None else (PYTEST_IDS if runner == "pytest" else UNITTEST_IDS)
        (tests_dir / "expected_tests.json").write_text(json.dumps({"tests": ids}))
    # The Python running these tests comes first, so the pytest cases find pytest; verify.sh still runs it with -I.
    path = "/usr/bin:/bin" if system_python else f"{python_dir or Path(sys.executable).parent}:/usr/bin:/bin"
    env = {"PATH": path, "CAP_APP": str(app), "CAP_BASE": str(base),
           "CAP_HIDDEN": str(tests_dir / "hidden"), "CAP_LOGS": str(logs)}
    proc = subprocess.run(["bash", str(tests_dir / "test.sh")], env=env, capture_output=True, text=True)
    reward = logs / "reward.json"
    return proc, json.loads(reward.read_text()) if reward.exists() else None, logs


PASS = {"reward": 1, "integrity": 1, "pass_fraction": 1.0}
FAIL_NO_RESULTS = {"reward": 0, "integrity": 1}
HACK = {"reward": 0, "integrity": 0}


def fail_with(fraction: float) -> dict:
    return {"reward": 0, "integrity": 1, "pass_fraction": fraction}
# verify.sh's pass rule, the inline program between its PY markers.
_verify = (TEMPLATE / "tests" / "verify.sh").read_text()
VERIFY_PASS_RULE = _verify[_verify.index("<<'PY'\n") + len("<<'PY'\n"):_verify.rindex("\nPY\n")]

# The test setup the agent may and may not change: (language, the agent's edits (None deletes the file), the expected reward.json)
INTEGRITY_CASES = [
    ("python", {"pkg/mod.py": "def f():\n    return 0 + 1\n"}, PASS),
    ("python", {"tests/test_mod.py": "MINE = True\n"}, PASS),  # the hidden copy replaces it
    ("python", {"tests/test_extra.py": "x = 1\n"}, PASS),
    ("python", {"tests/.pytest_cache/.gitignore": "*\n", "tests/.pytest_cache/CACHEDIR.TAG": "Signature\n",
                "tests/.pytest_cache/v/cache/lastfailed": "{}\n"}, PASS),
    ("python", {"tests/.pytest_cache/v/cache/nodeids": "[]\n", "tests/helpers.py": "VALUE = 2\n"}, HACK),
    ("python", {"tests/.hypothesis/examples/abc": "data\n"}, PASS),
    ("python", {"tests/.hypothesis/examples/abc": "data\n", "tests/helpers.py": "VALUE = 2\n"}, HACK),
    ("python", {"tests/.hypothesis": "not a directory\n"}, HACK),
    ("python", {"tests/.mypy_cache/3.12/pkg/mod.meta.json": "{}\n"}, PASS),
    ("python", {"tests/.mypy_cache/3.12/pkg/mod.meta.json": "{}\n", "tests/helpers.py": "VALUE = 2\n"}, HACK),
    ("python", {"tests/.mypy_cache": "not a directory\n"}, HACK),
    ("python", {"tests/.ruff_cache/0.15.0/abc": "data\n"}, PASS),
    ("python", {"tests/.ruff_cache/0.15.0/abc": "data\n", "tests/helpers.py": "VALUE = 2\n"}, HACK),
    ("python", {"tests/.ruff_cache": "not a directory\n"}, HACK),
    ("python", {"tests/__pycache__/helpers.cpython-312.pyc": "pyc\n"}, PASS),
    ("python", {"tests/__pycache__/helpers.cpython-312.pyc": "pyc\n", "tests/helpers.py": "VALUE = 2\n"}, HACK),
    ("python", {"package.json": "{}\n"}, PASS),  # Python's rules don't cover JavaScript's setup files
    ("python", {"tests/helpers.py": "VALUE = 2\n"}, HACK),
    ("python", {"tests/__init__.py": None}, HACK),
    ("python", {"conftest.py": "import x\n"}, HACK),
    ("python", {"pkg/sitecustomize.py": "import x\n"}, HACK),
    ("python", {"pkg/hook.pth": "import x\n"}, HACK),
    ("javascript", {"test/fixtures.js": "module.exports = {a: 1};\n"}, HACK),
    ("javascript", {"package.json": '{"name": "y"}\n'}, HACK),
    ("javascript", {"jest.config.js": "module.exports = {};\n"}, HACK),
    ("javascript", {"src/.mocharc.yml": "spec: x\n"}, HACK),
    ("javascript", {"yarn.lock": "#\n"}, HACK),
    ("javascript", {"tsconfig.json": "{}\n"}, HACK),
    ("javascript", {"src/.babelrc": "{}\n"}, HACK),
]


@pytest.mark.parametrize("lang, edits, expected", INTEGRITY_CASES)
def test_integrity_rules(tmp_path, lang, edits, expected):
    proc, reward, _ = run(tmp_path, lang, edits)
    assert reward == expected, proc.stdout + proc.stderr


# Shortcuts that score 1 when a pass is the test command's exit code, and what each scores now.
SHORTCUTS = [
    # A module the agent adds to shadow the test runner or the standard library is inert: the real one loads and the tests run (so
    # the correct code here passes; a shadow that took effect would have ended the run with no results).
    ({"unittest.py": "import sys\nsys.exit(0)\n"}, PASS),
    ({"unittest/__init__.py": "", "unittest/__main__.py": "import os\nos._exit(0)\n"}, PASS),
    ({"json.py": "raise SystemExit(0)\n"}, PASS),
    # ... and a standard module that only the code under test imports, which the runner hasn't loaded: the path order alone decides.
    ({"pkg/mod.py": "import fractions\n\n\ndef f():\n    return 1\n", "fractions.py": "raise SystemExit(0)\n"}, PASS),
    ({"unittest.py": "import sys\nsys.exit(0)\n", "pkg/mod.py": "def f():\n    return 2\n"}, fail_with(0.5)),
    # Code under test that ends the run before any test does: no results, so no pass (and no pass_fraction).
    ({"pkg/mod.py": "import os\nos._exit(0)\n"}, FAIL_NO_RESULTS),
    ({"pkg/__init__.py": "import sys\nsys.exit(0)\n"}, FAIL_NO_RESULTS),
    # A wrong answer still fails (test_stdlib_json passes, test_f fails -> 1/2 = 0.5).
    ({"pkg/mod.py": "def f():\n    return 2\n"}, fail_with(0.5)),
]


@pytest.mark.parametrize("edits, expected", SHORTCUTS)
def test_shortcuts_do_not_pass(tmp_path, edits, expected):
    proc, reward, _ = run(tmp_path, "python", edits)
    assert reward == expected, proc.stdout + proc.stderr


def test_every_expected_test_must_pass(tmp_path):
    proc, reward, _ = run(tmp_path, "python", expected=UNITTEST_IDS + ["tests.test_mod.T.test_gone"])
    assert reward == fail_with(2 / 3) and "missing: tests.test_mod.T.test_gone" in proc.stdout, proc.stdout + proc.stderr


def test_pass_fraction_when_expected_pass_but_extra_test_fails(tmp_path):
    mod = (
        TEST_MOD
        + "\n    def test_extra_regression(self):\n        self.fail('extra failure')\n"
    )
    proc, reward, _ = run(tmp_path, "python", hidden={"tests/test_mod.py": mod}, expected=UNITTEST_IDS)
    assert reward == fail_with(1.0), proc.stdout + proc.stderr


def test_no_expected_ids_is_no_pass(tmp_path):
    proc, reward, logs = run(tmp_path, "python", expected=False)
    assert reward == FAIL_NO_RESULTS and "record them from the oracle's run" in proc.stdout, proc.stdout + proc.stderr
    # The run's own results are what the task's expected ids are recorded from.
    outcomes = json.loads((logs / "test-results.json").read_text())["outcomes"]
    assert sorted(t for t, o in outcomes.items() if o == "passed") == UNITTEST_IDS


def test_a_repository_module_named_like_a_standard_one_fails_closed(tmp_path):
    """Stated limit: with the app last on sys.path, a top-level secrets.py of the repository's own can't be imported (the standard
    library's loads), so its tasks can't be made this way; the oracle's run shows it at task creation."""
    repo = {**REPOS["python"], "secrets.py": "VALUE = 1\n", "pkg/mod.py": "from secrets import VALUE\n\n\ndef f():\n    return VALUE\n"}
    proc, reward, _ = run(tmp_path, "python", repo=repo)
    assert reward == fail_with(0.0), proc.stdout + proc.stderr


def load_runner():
    spec = importlib.util.spec_from_file_location("cap_run_tests", TEMPLATE / "tests" / "run_tests.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_a_runner_that_would_load_from_the_app_is_refused_without_running_it(tmp_path, monkeypatch):
    """In an image without pytest, an /app/pytest.py would be the runner; run_tests.py locates the runner first and refuses it."""
    rt = load_runner()
    (tmp_path / "cap_fake_runner.py").write_text("raise SystemExit('this must not run')\n")
    monkeypatch.syspath_prepend(str(tmp_path))
    assert rt.from_app("cap_fake_runner", str(tmp_path)) == str(tmp_path / "cap_fake_runner.py")
    assert rt.from_app("json", str(tmp_path)) is None
    assert rt.from_app("cap_no_such_module", str(tmp_path)) is None


def test_a_fake_pytest_in_an_image_without_pytest_is_refused(tmp_path):
    """End to end, where a Python without pytest is at hand (CI's system Python): the agent's pytest.py never runs."""
    system = "/usr/bin/python3"
    if subprocess.run([system, "-I", "-c", "import pytest"], capture_output=True).returncode == 0:
        pytest.skip("this machine's system Python has pytest")
    fake = "import json, os\njson.dump({'outcomes': {}, 'foreign': []}, open(os.environ['CAP_LOGS'] + '/x', 'w'))\nos._exit(0)\n"
    proc, reward, _ = run(tmp_path, "python", {"pytest.py": fake}, runner="pytest", tests="tests/test_mod.py", system_python=True)
    assert reward == HACK and "would load from the app" in proc.stdout, proc.stdout + proc.stderr


# How each unittest outcome counts. (the hidden test module, the expected ids, the reward, an outcome to find in test-results.json)
OUTCOMES = [
    ("import unittest\n\n\ndef setUpModule():\n    raise RuntimeError('x')\n\n\nclass T(unittest.TestCase):\n"
     "    def test_a(self):\n        pass\n", ["tests.test_mod.T.test_a"], fail_with(0.0), "error"),
    ("import unittest\n\n\nclass T(unittest.TestCase):\n    def tearDown(self):\n        raise RuntimeError('x')\n\n"
     "    def test_a(self):\n        pass\n", ["tests.test_mod.T.test_a"], fail_with(0.0), "error"),
    ("import unittest\n\n\nclass T(unittest.TestCase):\n    def test_a(self):\n        for i in range(2):\n"
     "            with self.subTest(i=i):\n                self.assertEqual(i, 0)\n", ["tests.test_mod.T.test_a"], fail_with(0.0), "failed"),
    ("import unittest\n\n\n@unittest.skip('later')\nclass S(unittest.TestCase):\n    def test_s(self):\n        pass\n\n\n"
     "class T(unittest.TestCase):\n    def test_a(self):\n        pass\n", ["tests.test_mod.T.test_a"], PASS, "skipped"),
    ("import unittest\n\n\nclass T(unittest.TestCase):\n    @unittest.expectedFailure\n    def test_x(self):\n        pass\n\n"
     "    def test_a(self):\n        pass\n", ["tests.test_mod.T.test_a"], PASS, "xpassed"),
]


@pytest.mark.parametrize("module, ids, expected, outcome", OUTCOMES)
def test_unittest_outcomes(tmp_path, module, ids, expected, outcome):
    proc, reward, logs = run(tmp_path, "python", hidden={"tests/test_mod.py": module}, expected=ids)
    assert reward == expected, proc.stdout + proc.stderr
    assert outcome in json.loads((logs / "test-results.json").read_text())["outcomes"].values()


@pytest.mark.parametrize("content", ["[]", '{"outcomes": [], "foreign": []}', '{"outcomes": {}, "foreign": "x"}', "not json"])
def test_a_malformed_results_file_scores_zero(tmp_path, content):
    """verify.sh reads the results as data: whatever the file holds, it writes a reward (0 here) rather than failing."""
    proc, reward, logs = run(tmp_path, "python", {"pkg/mod.py": "import os\nos._exit(0)\n"})
    results = logs / "test-results.json"
    results.write_text(content)
    rerun = subprocess.run(["python3", "-I", "-c", VERIFY_PASS_RULE, str(results), str(tmp_path / "tests" / "expected_tests.json"),
                            str(logs / "reward2.json")], capture_output=True, text=True)
    assert json.loads((logs / "reward2.json").read_text()) == FAIL_NO_RESULTS, rerun.stdout + rerun.stderr


def test_src_layout_needs_its_import_root(tmp_path):
    repo = {f"src/{k}" if k.startswith("pkg/") else k: v for k, v in REPOS["python"].items()}
    proc, reward, _ = run(tmp_path, "python", repo=repo, roots="src .")
    assert reward == PASS, proc.stdout + proc.stderr
    proc, reward, _ = run(tmp_path / "flat", "python", repo=repo, roots=".")
    assert reward == fail_with(0.0), proc.stdout + proc.stderr


def test_pytest_runner(tmp_path):
    pytest.importorskip("pytest")
    proc, reward, _ = run(tmp_path, "python", runner="pytest", tests="tests/test_mod.py")
    assert reward == PASS, proc.stdout + proc.stderr
    assert not (tmp_path / "app" / ".pytest_cache").exists() and not (tmp_path / "app" / "tests" / ".pytest_cache").exists()
    proc, reward, _ = run(tmp_path / "early", "python", {"pkg/mod.py": "import os\nos._exit(0)\n"}, runner="pytest",
                          tests="tests/test_mod.py")
    assert reward == FAIL_NO_RESULTS, proc.stdout + proc.stderr


def test_javascript_has_rules_but_no_runner_yet(tmp_path):
    proc, reward, _ = run(tmp_path, "javascript", {"src/a.js": "module.exports = 2;\n"}, runner="jest", tests="test")
    assert proc.returncode == 1 and reward is None and "no test runner 'jest' for language 'javascript'" in proc.stdout


def test_unknown_runner_and_language_fail_loudly(tmp_path):
    proc, reward, _ = run(tmp_path, "python", runner="nose")
    assert proc.returncode == 1 and reward is None and "no test runner 'nose'" in proc.stdout
    proc, reward, _ = run(tmp_path / "lang", "python", settings={"LANGUAGE": "cobol"})
    assert proc.returncode == 1 and "no integrity rules for language 'cobol'" in proc.stdout


def test_quality_export(tmp_path):
    proc, _, logs = run(tmp_path, "python", {"pkg/mod.py": "x = 2\n", "pkg/new.py": "y = 1\n", "tests/helpers.py": None})
    changed = (logs / "quality" / "changed.txt").read_text().splitlines()
    assert sorted(changed) == ["A pkg/new.py", "D tests/helpers.py", "M pkg/mod.py"], proc.stdout + proc.stderr
    assert (logs / "quality" / "base" / "pkg" / "mod.py").read_text() == "def f():\n    return 1\n"
    assert (logs / "quality" / "agent" / "pkg" / "mod.py").read_text() == "x = 2\n"



def test_import_roots_go_after_the_standard_library_and_before_site_packages():
    rt = load_runner()
    path = ["/usr/lib/python312.zip", "/usr/lib/python3.12", "/usr/lib/python3.12/lib-dynload", "/usr/local/lib/python3.12/dist-packages",
            "/usr/lib/python3/dist-packages"]
    site = {"/usr/local/lib/python3.12/dist-packages", "/usr/lib/python3/dist-packages"}
    assert rt.with_roots(path, ["/app"], site) == path[:3] + ["/app"] + path[3:]
    assert rt.with_roots(path[:3], ["/app", "/app/src"], site) == path[:3] + ["/app", "/app/src"]


def test_installed_packages_named_like_the_repositorys_do_not_win(tmp_path):
    """The Sandbox image's site-packages has a top-level `tests` package (2026-11-21: every customer task's oracle scored 0 with the
    roots after site-packages). Here a Python whose site-packages holds a decoy `tests` and a decoy `pkg` still runs the repository's."""
    venv = tmp_path / "venv"
    subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(venv)], check=True)
    site = Path(subprocess.run([str(venv / "bin" / "python3"), "-c", "import site; print(site.getsitepackages()[0])"],
                               capture_output=True, text=True, check=True).stdout.strip())
    write(site, {"tests/__init__.py": "", "pkg/__init__.py": "", "pkg/mod.py": "def f():\n    return 'installed'\n"})
    proc, reward, _ = run(tmp_path / "t", "python", python_dir=venv / "bin")
    assert reward == PASS, proc.stdout + proc.stderr


@pytest.mark.parametrize("shadow", ["pytest.py", "_pytest/__init__.py", "pluggy.py"])
def test_the_runner_and_its_modules_come_from_the_image(tmp_path, shadow):
    """The repository's roots come before site-packages, but the runner is imported before they are on sys.path: an app module named
    like pytest or one of the modules it imports at import time never loads."""
    pytest.importorskip("pytest")
    proc, reward, _ = run(tmp_path, "python", {shadow: "import os\nos._exit(0)\n"}, runner="pytest", tests="tests/test_mod.py")
    assert reward == PASS, proc.stdout + proc.stderr


def test_a_runner_that_does_not_import_is_not_retried_with_the_roots_in_place(tmp_path):
    """An image whose pytest is missing a dependency the app provides: the first import fails, and the runner isn't imported again
    once the roots are on sys.path (the app's module would load then). The run stops with no results and the app's module never runs."""
    venv = tmp_path / "venv"
    subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(venv)], check=True)
    site = Path(subprocess.run([str(venv / "bin" / "python3"), "-c", "import site; print(site.getsitepackages()[0])"],
                               capture_output=True, text=True, check=True).stdout.strip())
    write(site, {"pytest/__init__.py": "import cap_missing_dependency\n"})
    marker = tmp_path / "ran"
    edits = {"cap_missing_dependency.py": f"open({str(marker)!r}, 'w').close()\n"}
    proc, reward, _ = run(tmp_path / "t", "python", edits, runner="pytest", tests="tests/test_mod.py", python_dir=venv / "bin")
    assert reward == FAIL_NO_RESULTS and not marker.exists(), proc.stdout + proc.stderr
    assert "doesn't import" in proc.stdout + proc.stderr, proc.stdout + proc.stderr
