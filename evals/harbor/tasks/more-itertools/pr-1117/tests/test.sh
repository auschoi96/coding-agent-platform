#!/bin/bash
# Grades the agent's /app in a separate sandbox; writes {"reward": 0|1, "integrity": 0|1} to /logs/verifier/reward.json.
#
# 0. Quality export, for the eval Jobs' quality task (evals/harbor/cap_harbor/quality.py, after the trial): /logs/verifier/quality/ gets
#    changed.txt ("A|M|D <path>" per changed file) and the base (/opt/cap-base) and agent versions of each changed regular file up to 1 MB.
# 1. Integrity. The agent may change the code and test modules (test_*.py, *_test.py, and any file in tests/hidden/, which replaces it),
#    but not the rest of the test setup: a changed, added or removed file in a directory of tests/hidden/ (helpers, data, __init__.py), or
#    a conftest.py, sitecustomize.py, usercustomize.py or .pth file anywhere, scores 0 with integrity 0. The base file list is
#    /opt/cap-base.sha256, built into the image outside /app, so the agent's copy of the repository can't change it.
# 2. The pull request's versions of the test files it changed (tests/hidden/, same paths as in the repository) replace the agent's
#    copies, then those test files run in full: the new tests must pass and the old ones must still pass.
export LC_ALL=C
cd /app || exit 1
find . -name __pycache__ -type d -prune -exec rm -rf {} +
changed=$(
  {
    sha256sum --quiet -c /opt/cap-base.sha256 2>/dev/null | sed 's/: FAILED.*$//'
    comm -13 <(cut -c67- /opt/cap-base.sha256 | sort) <(find . -path ./.git -prune -o \( -type f -o -type l \) -print | sort)
  } | sort -u
)
q=/logs/verifier/quality
mkdir -p "$q/base" "$q/agent" && : > "$q/changed.txt"
while IFS= read -r f; do
  p=${f#./}
  [ -n "$p" ] || continue
  if [ -e "/opt/cap-base/$p" ] || [ -L "/opt/cap-base/$p" ]; then
    { [ -e "$p" ] || [ -L "$p" ]; } && status=M || status=D
  else
    status=A
  fi
  echo "$status $p" >> "$q/changed.txt"
  for pair in "base:/opt/cap-base/$p" "agent:/app/$p"; do
    side=${pair%%:*} src=${pair#*:}
    if [ -f "$src" ] && [ ! -L "$src" ] && [ "$(stat -c %s "$src")" -le 1048576 ]; then
      mkdir -p "$q/$side/$(dirname "$p")" && cp "$src" "$q/$side/$p"
    fi
  done
done <<< "$changed"
test_dirs=$(cd /tests/hidden && find . -type f -exec dirname {} \; | sort -u | grep -vx '\.')
flagged=()
while IFS= read -r f; do
  [ -n "$f" ] || continue
  case "$(basename "$f")" in
    conftest.py | sitecustomize.py | usercustomize.py | *.pth) flagged+=("$f"); continue ;;
    test_*.py | *_test.py) continue ;;
  esac
  [ -e "/tests/hidden/$f" ] && continue
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    case "$f" in "$d"/*) flagged+=("$f"); break ;; esac
  done <<< "$test_dirs"
done <<< "$changed"
if [ ${#flagged[@]} -gt 0 ]; then
  echo "integrity: the agent changed the test setup:"
  printf '  %s\n' "${flagged[@]}"
  echo '{"reward": 0, "integrity": 0}' > /logs/verifier/reward.json
  exit 0
fi

cp -r /tests/hidden/. /app/
python3 -m unittest -q tests.test_more tests.test_recipes
if [ $? -eq 0 ]; then reward=1; else reward=0; fi
echo "{\"reward\": $reward, \"integrity\": 1}" > /logs/verifier/reward.json
