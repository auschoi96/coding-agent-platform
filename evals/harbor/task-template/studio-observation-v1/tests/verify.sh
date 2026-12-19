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
  echo '{"reward": 0, "integrity": 0, "studio_incomplete": 1}' > "$logs/reward.json"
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
rm -f "$results" "$logs/metric-values.json" "$logs/metric-provenance.json"
read -r -a targets <<< "${CAP_TESTS:-}"
# -I: no working directory, PYTHONPATH or user site on sys.path, so /tests and /app can't put modules ahead of the real ones.
python3 -I "$here/run_tests.py" "${CAP_TEST_RUNNER:-}" "$app" "$results" "${targets[@]}"
python3 -I - "$results" "$expected" "$logs/reward.json" "$metrics" <<'PY'
import json
import math
import os
import re
import sys
import unicodedata

METRIC_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_]{0,63}$")
FORBIDDEN_CATS = frozenset({"Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp"})
VALID_KINDS = ("gating", "side", "continuous")
VALID_DIRS = ("higher_is_better", "lower_is_better")
VALID_SOURCES = ("tests", "collector")
VALID_PROVENANCES = ("in-container", "parent-process", "oracle-recomputed")
GATING_PROVENANCES = ("parent-process", "oracle-recomputed")
V2_ENTRY_KEYS = frozenset({"description", "kind", "direction", "range", "unit", "tests", "source", "gating_threshold", "provenance"})


def _plain(val, max_len=200):
    if not isinstance(val, str):
        return False
    if any(unicodedata.category(ch) in FORBIDDEN_CATS for ch in val):
        return False
    cleaned = val.strip()
    return bool(cleaned) and len(cleaned) <= max_len


def _finite_num(val):
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    fval = float(val)
    return fval if math.isfinite(fval) else None


def _parse_metrics(doc, expected_set):
    if not isinstance(doc, dict):
        return None, False, "metrics.json must be a JSON object"
    if "schema_version" not in doc:
        if not (1 <= len(doc) <= 10):
            return None, False, "metrics.json must be a JSON object with 1..10 metrics"
        parsed = {}
        for m_name, entry in doc.items():
            if not isinstance(m_name, str) or not METRIC_NAME_RE.fullmatch(m_name):
                return None, False, f"invalid metric name {m_name!r}"
            if not isinstance(entry, dict) or set(entry.keys()) != {"description", "tests"}:
                return None, False, f"metric {m_name!r} must have exact keys 'description' and 'tests'"
            if not _plain(entry["description"]):
                return None, False, f"metric {m_name!r} has invalid description"
            m_tests = entry["tests"]
            if (
                not isinstance(m_tests, list)
                or not m_tests
                or not all(isinstance(t, str) and t.strip() and not any(unicodedata.category(c) in FORBIDDEN_CATS for c in t) for t in m_tests)
                or len(set(m_tests)) != len(m_tests)
                or any(t not in expected_set for t in m_tests)
            ):
                return None, False, f"metric {m_name!r} has invalid or unknown tests"
            parsed[m_name] = {
                "kind": "gating",
                "direction": "higher_is_better",
                "range": [0.0, 1.0],
                "source": "tests",
                "tests": m_tests,
                "gating_threshold": None,
            }
        return parsed, False, None

    sv = doc.get("schema_version")
    if isinstance(sv, bool) or sv != 2:
        return None, True, f"unsupported schema_version {sv!r}"
    if set(doc.keys()) != {"schema_version", "metrics"}:
        return None, True, "metrics.json v2 must have exact top-level keys 'schema_version' and 'metrics'"
    raw_metrics = doc["metrics"]
    if not isinstance(raw_metrics, dict) or not (1 <= len(raw_metrics) <= 10):
        return None, True, "metrics.json v2 'metrics' must be an object with 1..10 metrics"
    parsed = {}
    for m_name, entry in raw_metrics.items():
        if not isinstance(m_name, str) or not METRIC_NAME_RE.fullmatch(m_name):
            return None, True, f"invalid metric name {m_name!r}"
        if not isinstance(entry, dict) or not set(entry.keys()).issubset(V2_ENTRY_KEYS):
            return None, True, f"metric {m_name!r} has invalid keys"
        if "description" not in entry or "kind" not in entry:
            return None, True, f"metric {m_name!r} requires 'description' and 'kind'"
        if not _plain(entry["description"]):
            return None, True, f"metric {m_name!r} has invalid description"
        kind = entry["kind"]
        if not isinstance(kind, str) or kind not in VALID_KINDS:
            return None, True, f"metric {m_name!r} has invalid kind {kind!r}"
        direction = entry.get("direction", "higher_is_better")
        if not isinstance(direction, str) or direction not in VALID_DIRS:
            return None, True, f"metric {m_name!r} has invalid direction {direction!r}"
        raw_rng = entry.get("range", [0.0, 1.0])
        if not isinstance(raw_rng, list) or len(raw_rng) != 2:
            return None, True, f"metric {m_name!r} range must be [min, max]"
        lo, hi = _finite_num(raw_rng[0]), _finite_num(raw_rng[1])
        if lo is None or hi is None or not (lo < hi):
            return None, True, f"metric {m_name!r} range must satisfy finite min < max"
        if "unit" in entry and entry["unit"] is not None and not _plain(entry["unit"], max_len=16):
            return None, True, f"metric {m_name!r} has invalid unit"
        raw_source = entry.get("source")
        if raw_source is not None and (not isinstance(raw_source, str) or raw_source not in VALID_SOURCES):
            return None, True, f"metric {m_name!r} has invalid source {raw_source!r}"
        raw_prov = entry.get("provenance")
        if raw_source == "collector":
            if "tests" in entry:
                return None, True, f"metric {m_name!r} with source='collector' must not declare 'tests'"
            if raw_prov is not None and (not isinstance(raw_prov, str) or raw_prov not in VALID_PROVENANCES):
                return None, True, f"metric {m_name!r} has invalid provenance {raw_prov!r}"
            eff_prov = raw_prov or "in-container"
            if kind == "gating" and eff_prov not in GATING_PROVENANCES:
                return None, True, f"metric {m_name!r}: kind='gating' with source='collector' requires provenance in {list(GATING_PROVENANCES)}; {eff_prov!r} is refused"
            gating_thr = None
            if "gating_threshold" in entry and entry["gating_threshold"] is not None:
                if kind != "gating":
                    return None, True, f"metric {m_name!r} gating_threshold requires kind='gating'"
                thr = _finite_num(entry["gating_threshold"])
                if thr is None or not (lo <= thr <= hi):
                    return None, True, f"metric {m_name!r} gating_threshold {entry['gating_threshold']!r} outside [{lo}, {hi}]"
                gating_thr = thr
            parsed[m_name] = {
                "kind": kind,
                "direction": direction,
                "range": [lo, hi],
                "source": "collector",
                "provenance": eff_prov,
                "tests": [],
                "gating_threshold": gating_thr,
            }
        else:
            if "tests" not in entry:
                return None, True, f"metric {m_name!r} must declare 'tests' or source='collector'"
            if raw_prov is not None:
                return None, True, f"metric {m_name!r} provenance requires source='collector'"
            if "gating_threshold" in entry and entry["gating_threshold"] is not None:
                return None, True, f"metric {m_name!r} gating_threshold requires source='collector'"
            if [lo, hi] != [0.0, 1.0]:
                return None, True, f"metric {m_name!r} test-based fraction requires range [0.0, 1.0]"
            m_tests = entry["tests"]
            if (
                not isinstance(m_tests, list)
                or not m_tests
                or not all(isinstance(t, str) and t.strip() and not any(unicodedata.category(c) in FORBIDDEN_CATS for c in t) for t in m_tests)
                or len(set(m_tests)) != len(m_tests)
                or any(t not in expected_set for t in m_tests)
            ):
                return None, True, f"metric {m_name!r} has invalid or unknown tests"
            parsed[m_name] = {
                "kind": kind,
                "direction": direction,
                "range": [lo, hi],
                "source": "tests",
                "tests": m_tests,
                "gating_threshold": None,
            }
    return parsed, True, None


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
        expected_set = set(expected)
        parsed_metrics = None
        is_v2 = False
        err = None
        if metrics_path and (os.path.exists(metrics_path) or os.path.islink(metrics_path)):
            if os.path.islink(metrics_path) or not os.path.isfile(metrics_path):
                err = "metrics.json must be a regular file"
            else:
                try:
                    with open(metrics_path) as f:
                        raw_doc = json.load(f)
                except (OSError, ValueError) as exc:
                    err = f"invalid JSON ({exc})"
                else:
                    parsed_metrics, is_v2, err = _parse_metrics(raw_doc, expected_set)
        missing = [t for t in expected if outcomes.get(t) != "passed"]
        failed = sorted(
            t for t, o in outcomes.items()
            if o in ("failed", "error") or (o == "missing_observation" and t not in expected_set)
        )
        print(f"verify: {len(expected) - len(missing)} of {len(expected)} expected tests passed; {len(failed)} failed or errored")
        for t in (missing + [t for t in failed if t not in missing])[:20]:
            print(f"  {outcomes.get(t, 'missing')}: {t}")
        if err is not None:
            print(f"verify: invalid metrics.json: {err}")
            reward = 0
            metric_scores = {}
        else:
            if is_v2 and parsed_metrics is not None:
                gating_owned = {t for spec in parsed_metrics.values() if spec["kind"] == "gating" for t in spec["tests"]}
                non_gating_only = {
                    t for spec in parsed_metrics.values() if spec["kind"] in ("side", "continuous") for t in spec["tests"]
                } - gating_owned
                from collections import Counter
                owners = Counter(t for spec in parsed_metrics.values() for t in spec["tests"])
                side_only = {t for spec in parsed_metrics.values() if spec["kind"] == "side"
                             for t in spec["tests"] if owners[t] == 1}
                required = [outcomes.get(t) for t in expected_set - non_gating_only]
                failed_unexpected = [t for t in failed if t not in expected_set]
                if not required:
                    print("verify: at least one required test is needed for a reward")
                reward = int(bool(required) and all(o == "passed" for o in required) and not failed_unexpected)
                # A zero reward alone cannot distinguish a failed assertion from an incomplete run.
                # Include unclaimed expected IDs and count shared required tests only once.
                if (
                    gating_owned and not failed_unexpected
                    and all(spec["source"] == "tests" for spec in parsed_metrics.values())
                    and all(o in ("passed", "failed") for o in required)
                ):
                    metric_scores["required_failures"] = required.count("failed")
            else:
                reward = int(not missing and not failed)

            if parsed_metrics is not None:
                collector_specs = {k: v for k, v in parsed_metrics.items() if v["source"] == "collector"}
                collector_vals = {}
                val_err = None
                if collector_specs:
                    vals_path = os.path.join(os.path.dirname(reward_path), "metric-values.json")
                    if os.path.islink(vals_path) or not os.path.isfile(vals_path):
                        val_err = f"missing collector values file {vals_path}"
                    else:
                        try:
                            with open(vals_path) as f:
                                raw_vals = json.load(f)
                        except (OSError, ValueError) as exc:
                            val_err = f"invalid metric-values.json ({exc})"
                        else:
                            if not isinstance(raw_vals, dict):
                                val_err = "metric-values.json must be a JSON object"
                            else:
                                for m_name, spec in collector_specs.items():
                                    if m_name not in raw_vals:
                                        val_err = f"missing collector metric value {m_name!r}"
                                        break
                                    fval = _finite_num(raw_vals[m_name])
                                    lo, hi = spec["range"]
                                    if fval is None or not (lo <= fval <= hi):
                                        val_err = f"collector metric {m_name!r} value {raw_vals[m_name]!r} outside [{lo}, {hi}]"
                                        break
                                    collector_vals[m_name] = round(fval, 6)
                if val_err is None and any(s["kind"] == "gating" for s in collector_specs.values()):
                    prov_path = os.path.join(os.path.dirname(reward_path), "metric-provenance.json")
                    if os.path.islink(prov_path) or not os.path.isfile(prov_path):
                        val_err = f"missing runtime provenance file {prov_path} for gating collector metric"
                    else:
                        try:
                            with open(prov_path) as f:
                                runtime_prov = json.load(f)
                        except (OSError, ValueError) as exc:
                            val_err = f"invalid metric-provenance.json ({exc})"
                        else:
                            if not isinstance(runtime_prov, dict):
                                val_err = "metric-provenance.json must be a JSON object"
                            else:
                                for m_name, spec in collector_specs.items():
                                    if spec["kind"] != "gating":
                                        continue
                                    got_prov = runtime_prov.get(m_name)
                                    if got_prov != spec["provenance"] or got_prov not in GATING_PROVENANCES:
                                        val_err = (
                                            f"gating collector metric {m_name!r} provenance mismatch: "
                                            f"expected {spec['provenance']!r}, got {got_prov!r}"
                                        )
                                        break
                if val_err is not None:
                    print(f"verify: invalid metric values: {val_err}")
                    reward = 0
                    metric_scores = {}
                else:
                    collector_prov = {}
                    for m_name, spec in parsed_metrics.items():
                        if spec["source"] == "collector":
                            val = collector_vals[m_name]
                            metric_scores[f"metric.{m_name}"] = val
                            prov = spec.get("provenance") or "in-container"
                            collector_prov[m_name] = prov
                            print(f"verify: collector metric {m_name!r} provenance={prov}")
                            if spec["kind"] == "gating" and spec.get("gating_threshold") is not None:
                                thr = spec["gating_threshold"]
                                ok_thr = (val >= thr) if spec["direction"] == "higher_is_better" else (val <= thr)
                                if not ok_thr:
                                    print(f"verify: gating collector metric {m_name!r} value {val} missed threshold {thr} ({spec['direction']})")
                                    reward = 0
                        else:
                            m_tests = spec["tests"]
                            if is_v2 and spec["kind"] in ("side", "continuous"):
                                observed = [outcomes.get(t) for t in m_tests]
                                # No numeric score for an incomplete measurement. An
                                # error or a shared ID cannot justify a missing marker:
                                # without a score or a marker the proof must fail.
                                if any(o not in ("passed", "failed", "missing_observation") for o in observed):
                                    continue
                                if "missing_observation" in observed:
                                    if spec["kind"] == "side" and side_only.issuperset(m_tests):
                                        metric_scores[f"missing_observation.{m_name}"] = 1.0
                                    continue
                            passed_cnt = sum(1 for t in m_tests if outcomes.get(t) == "passed")
                            metric_scores[f"metric.{m_name}"] = round(passed_cnt / len(m_tests), 6)
                    if collector_prov:
                        prov_path = os.path.join(os.path.dirname(reward_path), "metric-provenance.json")
                        with open(prov_path, "w") as f:
                            json.dump(collector_prov, f, sort_keys=True)
# Keep a diagnostic reward for review, but never let a broken control
# establish that the grader works. The raw trial reader also sees this
# when a loader error prevented *all* test IDs from being recorded.
if (
    "required_failures" not in metric_scores
    or any(f"metric.{m}" not in metric_scores and f"missing_observation.{m}" not in metric_scores
           for m in parsed_metrics)
    or (not reward and not any(spec["kind"] == "gating" and metric_scores[f"metric.{m}"] < 1
                               for m, spec in parsed_metrics.items()))
):
    metric_scores["studio_incomplete"] = 1
payload = {"reward": reward, "integrity": integrity, **metric_scores}
with open(reward_path, "w") as f:
    json.dump(payload, f)
PY
