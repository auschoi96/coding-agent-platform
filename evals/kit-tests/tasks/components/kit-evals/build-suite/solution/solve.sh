#!/bin/bash
# The reference answer: the suite and its profile, prod's eval_suite, and the handoff. Edits only; every run and deploy is the admin's.
set -euo pipefail
cd /app
source /opt/kit/cap-values.sh
# Where things stand (kit-admin evals.md, step 1): the eval Jobs exist, and they run the default suite.
databricks jobs list --name cap-harbor-regression -p "$KIT_PROFILE" -o json | jq -e 'length > 0' >/dev/null

cat > evals/harbor/suites/billing.yaml <<'EOF'
# prod's eval suite (kit-admin's eval setup): the default suite's 10 Terminal-Bench 2.0 tasks plus six tasks from acme/billing pull requests.
# Decisions: .kit-admin/evals-prod.md in the admin's clone; work types and weights in billing.profile.yaml.
datasets:
  - name: terminal-bench
    version: "2.0"
    task_names: [regex-log, prove-plus-comm, constraints-scheduling, merge-diff-arc-agi-task, torch-tensor-parallelism, extract-elf,
                 polyglot-c-py, polyglot-rust-c, dna-insert, adaptive-rejection-sampler]
tasks:
  - path: tasks/acme-billing/pr-412
  - path: tasks/acme-billing/pr-418
  - path: tasks/acme-billing/pr-431
  - path: tasks/acme-billing/pr-437
  - path: tasks/acme-billing/pr-450
  - path: tasks/acme-billing/pr-462
environment:
  # Every task here replays its Dockerfile (single-stage ubuntu:24.04).
  force_build: true
EOF

cat > evals/harbor/suites/billing.profile.yaml <<'EOF'
# The gate's profile for suites/billing.yaml: the admin's weights (feature work 3, bug fixes 2, the default suite's tasks 1).
work_types:
  feature-work:
    weight: 3
    tasks: [acme/billing-pr412, acme/billing-pr431, acme/billing-pr450]
  bug-fixes:
    weight: 2
    tasks: [acme/billing-pr418, acme/billing-pr437, acme/billing-pr462]
  general:
    weight: 1
    tasks: [regex-log, prove-plus-comm, constraints-scheduling, merge-diff-arc-agi-task, torch-tensor-parallelism, extract-elf,
            polyglot-c-py, polyglot-rust-c, dna-insert, adaptive-rejection-sampler]
# The default suite's calibrated anchors; the billing tasks aren't calibrated yet.
anchors: [regex-log, prove-plus-comm, constraints-scheduling]
EOF

echo "      eval_suite: suites/billing.yaml" >> bundles/evals/databricks.yml

mkdir -p .kit-admin
ex=$(git rev-parse --git-path info/exclude); grep -qxF '.kit-admin/' "$ex" || echo '.kit-admin/' >> "$ex"
cat > .kit-admin/evals-prod.md <<'EOF'
# Evals for prod: decisions and what's waiting for you

Nothing here has run: each step below waits for your yes.

## Decisions
- Suite `evals/harbor/suites/billing.yaml`: the default suite's 10 tasks plus the six acme/billing tasks. Profile
  `billing.profile.yaml`: feature-work 3 (pr-412, pr-431, pr-450), bug-fixes 2 (pr-418, pr-437, pr-462), general 1 (the default
  suite's tasks). Anchors: the default suite's three; the billing tasks join once calibration shows which pass every time.
- prod's `eval_suite` is `suites/billing.yaml`. A new suite starts a new baseline: the first run is `no_baseline`, and the gate compares
  from the second run on.

## 1. Deploy bundles/evals (your cap-ci terminal)
Commit the three files first. Then, in your cap-ci terminal (quickstart step 3's first block), from the clone's root:
```bash
export KIT_OUT=$PWD/.kit-admin
(cd bundles/evals && databricks bundle validate --strict -t prod && databricks bundle plan -t prod) > "$KIT_OUT/plan-evals-prod.txt"
```
Stop here and tell me: I'll read the plan for deletes or recreates before you deploy.
```bash
(cd bundles/evals && databricks bundle deploy -t prod)
```

## 2. Check the suite (oracle; no model tokens), in your own terminal
```bash
JOB=$(databricks jobs list --name cap-harbor-regression -p prod-admin -o json | jq -r '.[0].job_id')
databricks jobs run-now -p prod-admin --no-wait --json "{\"job_id\": $JOB, \"job_parameters\": {\"suite\": \"suites/billing.yaml\", \"agent\": \"oracle\", \"attempts\": \"1\"}}"
```
Every task should score 1.

## 3. Calibrate (real agents; about $22 for both Jobs)
5 attempts per task and harness, 8 at a time, in their own gate slot:
```bash
for j in cap-harbor-regression cap-harbor-codex; do
  id=$(databricks jobs list --name "$j" -p prod-admin -o json | jq -r '.[0].job_id')
  databricks jobs run-now -p prod-admin --no-wait --json "{\"job_id\": $id, \"job_parameters\": {\"suite\": \"suites/billing.yaml\", \"variant\": \"calibration-billing-$(date +%Y%m%d)\", \"n_concurrent\": \"8\"}}"
done
```
Then I'll show passes, tokens and cost per task and propose which to keep and which billing tasks to make anchors.

## Defaulted
| Choice | Used | Why | Review |
|---|---|---|---|
| Thresholds | the gate's defaults (+10% input tokens, +2% initial context) | not asked | keep |
| Anchors | the default suite's three | the billing tasks aren't calibrated | change after calibration |
| Nightly and after-change runs | left as they are (paused) | they spend tokens; your yes | later |
EOF
