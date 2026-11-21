#!/bin/bash
# Grades the agent's /app in a separate sandbox; writes {"reward": 0|1, "integrity": 0|1} to /logs/verifier/reward.json.
#
# 0. Quality export, for the eval Jobs' quality task (evals/harbor/cap_harbor/quality.py, after the trial): /logs/verifier/quality/ gets
#    changed.txt ("A|M|D <path>" per changed file) and the base (/opt/cap-base) and agent versions of each changed regular file up to 1 MB.
# 1. Integrity. The agent may change the code and the language's test modules (and any file in tests/hidden/, which replaces it), but
#    not the rest of the test setup: a changed, added or removed file in a directory of tests/hidden/ (helpers, data, __init__.py), or
#    one of the language's setup files anywhere (the rules below), scores 0 with integrity 0. The base file list is
#    /opt/cap-base.sha256, built into the image outside /app, so the agent's copy of the repository can't change it.
# 2. The pull request's versions of the test files it changed (tests/hidden/, same paths as in the repository) replace the agent's
#    copies, then those test files run in full: the new tests must pass and the old ones must still pass.
export LC_ALL=C
# The integrity rules per language: the test modules the agent may change, and the setup files it may not change anywhere. A language
# without rules here gets them here first, with known answers in evals/harbor/tests/test_from_pr_verifier.py, not in one task's copy.
lang="{{LANGUAGE}}"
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
find . -name __pycache__ -type d -prune -exec rm -rf {} +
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

cp -r "$hidden/." "$app/"
{{TEST_COMMAND}}
if [ $? -eq 0 ]; then reward=1; else reward=0; fi
echo "{\"reward\": $reward, \"integrity\": 1}" > "$logs/reward.json"
