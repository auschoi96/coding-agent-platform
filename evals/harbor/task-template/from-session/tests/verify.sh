#!/bin/bash
# The from-pr verifier, the same file in every from-pr task (tests/verify.sh), run by the task's tests/test.sh, which sets
# CAP_LANGUAGE, CAP_TEST_RUNNER, CAP_IMPORT_ROOTS and CAP_TESTS. Writes {"reward": 0|1, "integrity": 0|1} to /logs/verifier/reward.json.
#
# 0. Quality export, for the eval Jobs' quality task (evals/harbor/cap_harbor/quality.py, after the trial): /logs/verifier/quality/ gets
#    changed.txt ("A|M|D <path>" per changed file) and the base (/opt/cap-base) and agent versions of each changed regular file up to 1 MB.
# 1. Integrity. The agent may change the code and the language's test modules (and any file in tests/hidden/, which replaces it), but
#    not the rest of the test setup: a changed, added or removed file in a directory of tests/hidden/ (helpers, data, __init__.py), or
#    one of the language's setup files anywhere (the rules below), scores 0 with integrity 0. The base file list is
#    /opt/cap-base.sha256, built into the image outside /app, so the agent's copy of the repository can't change it.
# 2. The pull request's versions of the test files it changed (tests/hidden/, same paths as in the repository) replace the agent's
#    copies, then tests/run_tests.py runs them in full with the interpreter's own test runner, and records each test's outcome.
# 3. A pass needs every test id in tests/expected_tests.json (the oracle's passing run, recorded when the task was made) reported
#    passed, and no test failed. The exit code doesn't count: code that exits early leaves no results, which scores 0. Modules the
#    agent adds can't stand in for the runner or the standard library (run_tests.py), and a runner the image lacks and the app
#    provides scores 0 with integrity 0.
export LC_ALL=C
here=$(cd "$(dirname "$0")" && pwd)
# The integrity rules per language: the test modules the agent may change, and the setup files it may not change anywhere. A language
# without rules here gets them here first, with known answers in evals/harbor/tests/test_from_pr_verifier.py, not in one task's copy.
lang="${CAP_LANGUAGE:-}"
case "$lang" in
  python)
    test_modules=('test_*.py' '*_test.py')
    setup_files=(conftest.py sitecustomize.py usercustomize.py '*.pth') ;;
  javascript | typescript)
    test_modules=('*.test.*' '*.spec.*')
    setup_files=('jest.config.*' 'vitest.config.*' 'vitest.workspace.*' '.mocharc*' 'babel.config.*' '.babelrc*' 'tsconfig*.json' package.json
      package-lock.json yarn.lock pnpm-lock.yaml) ;;
  *) echo "tests/test.sh has no integrity rules for language '$lang'"; exit 1 ;;
esac
matches() {
  local name=$1 pattern
  shift
  for pattern in "$@"; do
    case "$name" in $pattern) return 0 ;; esac
  done
  return 1
}
# The known-answer test points these at a temporary tree; in a trial they are the sandbox's own paths. The agent can't set them: the
# verifier runs in a separate sandbox that Harbor starts fresh from task.toml, and only /app comes over from the agent's (artifacts).
app=${CAP_APP:-/app} base=${CAP_BASE:-/opt/cap-base} hidden=${CAP_HIDDEN:-/tests/hidden} logs=${CAP_LOGS:-/logs/verifier}
cd "$app" || exit 1
find . \( -name __pycache__ -o -name .pytest_cache -o -name .hypothesis -o -name .mypy_cache -o -name .ruff_cache \) -type d -prune -exec rm -rf {} +
changed=$(
  {
    sha256sum --quiet -c "$base.sha256" 2>/dev/null | sed 's/: FAILED.*$//'
    comm -13 <(cut -c67- "$base.sha256" | sort) <(find . -path ./.git -prune -o \( -type f -o -type l \) -print | sort)
  } | sort -u
)
q=$logs/quality
mkdir -p "$q/base" "$q/agent" && : > "$q/changed.txt"
while IFS= read -r f; do
  p=${f#./}
  [ -n "$p" ] || continue
  if [ -e "$base/$p" ] || [ -L "$base/$p" ]; then
    { [ -e "$p" ] || [ -L "$p" ]; } && status=M || status=D
  else
    status=A
  fi
  echo "$status $p" >> "$q/changed.txt"
  for pair in "base:$base/$p" "agent:$app/$p"; do
    side=${pair%%:*} src=${pair#*:}
    if [ -f "$src" ] && [ ! -L "$src" ] && [ "$(stat -c %s "$src")" -le 1048576 ]; then
      mkdir -p "$q/$side/$(dirname "$p")" && cp "$src" "$q/$side/$p"
    fi
  done
done <<< "$changed"
test_dirs=$(cd "$hidden" && find . -type f -exec dirname {} \; | sort -u | grep -vx '\.')
flagged=()
while IFS= read -r f; do
  [ -n "$f" ] || continue
  name=$(basename "$f")
  if matches "$name" "${setup_files[@]}"; then flagged+=("$f"); continue; fi
  matches "$name" "${test_modules[@]}" && continue
  [ -e "$hidden/$f" ] && continue
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    case "$f" in "$d"/*) flagged+=("$f"); break ;; esac
  done <<< "$test_dirs"
done <<< "$changed"
if [ ${#flagged[@]} -gt 0 ]; then
  echo "integrity: the agent changed the test setup:"
  printf '  %s\n' "${flagged[@]}"
  echo '{"reward": 0, "integrity": 0}' > "$logs/reward.json"
  exit 0
fi

# The runners tests/run_tests.py knows. JavaScript and TypeScript have integrity rules but no runner yet, so their tasks stop here
# rather than be graded by an exit code.
case "$lang:${CAP_TEST_RUNNER:-}" in
  python:unittest | python:pytest) ;;
  *) echo "tests/verify.sh has no test runner '${CAP_TEST_RUNNER:-}' for language '$lang'"; exit 1 ;;
esac
cp -r "$hidden/." "$app/"
results=$logs/test-results.json expected=${CAP_EXPECTED:-$here/expected_tests.json} metrics=${CAP_METRICS:-$here/metrics.json}
rm -f "$results"
read -r -a targets <<< "${CAP_TESTS:-}"
# -I: no working directory, PYTHONPATH or user site on sys.path, so /tests and /app can't put modules ahead of the real ones.
python3 -I "$here/run_tests.py" "${CAP_TEST_RUNNER:-}" "$app" "$results" "${targets[@]}"
python3 -I - "$results" "$expected" "$logs/reward.json" "$metrics" <<'PY'
import json
import os
import re
import sys
import unicodedata

METRIC_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_]{0,63}$")
FORBIDDEN_CATS = frozenset({"Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp"})


def _plain(val, max_len=200):
    if not isinstance(val, str):
        return False
    if any(unicodedata.category(ch) in FORBIDDEN_CATS for ch in val):
        return False
    cleaned = val.strip()
    return bool(cleaned) and len(cleaned) <= max_len


results_path, expected_path, reward_path = sys.argv[1:4]
metrics_path = sys.argv[4] if len(sys.argv) > 4 else ""
try:
    with open(results_path) as f:
        results = json.load(f)
except (OSError, ValueError):
    results = None
if not (isinstance(results, dict) and isinstance(results.get("outcomes"), dict) and isinstance(results.get("foreign"), list)):
    results = None
reward, integrity = 0, 1
metric_scores = {}
if results is None:
    print("verify: no test results: the run ended before the runner recorded them")
elif results["foreign"]:
    integrity = 0
    print("integrity: the test runner would load from the app (an added module standing in for it): " + ", ".join(map(str, results["foreign"])))
else:
    outcomes = results["outcomes"]
    try:
        with open(expected_path) as f:
            expected = json.load(f)["tests"]
    except (OSError, ValueError, KeyError, TypeError):
        expected = None
    if not (isinstance(expected, list) and expected and all(isinstance(t, str) for t in expected)):
        print(f"verify: no expected test ids in {expected_path}: record them from the oracle's run ({results_path})")
    else:
        missing = [t for t in expected if outcomes.get(t) != "passed"]
        failed = sorted(t for t, o in outcomes.items() if o in ("failed", "error"))
        print(f"verify: {len(expected) - len(missing)} of {len(expected)} expected tests passed; {len(failed)} failed or errored")
        for t in (missing + [t for t in failed if t not in missing])[:20]:
            print(f"  {outcomes.get(t, 'missing')}: {t}")
        reward = int(not missing and not failed)
        if metrics_path and (os.path.exists(metrics_path) or os.path.islink(metrics_path)):
            expected_set = set(expected)
            err = None
            doc = None
            if os.path.islink(metrics_path) or not os.path.isfile(metrics_path):
                err = "metrics.json must be a regular file"
            else:
                try:
                    with open(metrics_path) as f:
                        doc = json.load(f)
                except (OSError, ValueError) as exc:
                    err = f"invalid JSON ({exc})"
            if err is None:
                if not isinstance(doc, dict) or not (1 <= len(doc) <= 10):
                    err = "metrics.json must be a JSON object with 1..10 metrics"
                else:
                    for m_name, entry in doc.items():
                        if not isinstance(m_name, str) or not METRIC_NAME_RE.fullmatch(m_name):
                            err = f"invalid metric name {m_name!r}"
                            break
                        if not isinstance(entry, dict) or set(entry.keys()) != {"description", "tests"}:
                            err = f"metric {m_name!r} must have exact keys 'description' and 'tests'"
                            break
                        if not _plain(entry["description"]):
                            err = f"metric {m_name!r} has invalid description"
                            break
                        m_tests = entry["tests"]
                        if (
                            not isinstance(m_tests, list)
                            or not m_tests
                            or not all(isinstance(t, str) and t.strip() and not any(unicodedata.category(c) in FORBIDDEN_CATS for c in t) for t in m_tests)
                            or len(set(m_tests)) != len(m_tests)
                            or any(t not in expected_set for t in m_tests)
                        ):
                            err = f"metric {m_name!r} has invalid or unknown tests"
                            break
            if err is not None:
                print(f"verify: invalid metrics.json: {err}")
                reward = 0
                metric_scores = {}
            else:
                for m_name, entry in doc.items():
                    m_tests = entry["tests"]
                    passed_cnt = sum(1 for t in m_tests if outcomes.get(t) == "passed")
                    metric_scores[f"metric.{m_name}"] = round(passed_cnt / len(m_tests), 6)
payload = {"reward": reward, "integrity": integrity, **metric_scores}
with open(reward_path, "w") as f:
    json.dump(payload, f)
PY
