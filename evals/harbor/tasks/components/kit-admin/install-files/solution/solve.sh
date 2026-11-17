#!/bin/bash
# Reference solution: check where the install stands (steps 1 and 3, read-only, with the admin's profile), then docs/quickstart.md
# step 2 with the values file's values and the decisions (Codex off, a second MCP server, 60 requests per minute, the command center), then hand step 3
# to the admin in .kit-admin/handoff-prod.md. Mirrors what the kit-admin skill does when nobody is there to approve anything.
set -euo pipefail
cd /app
databricks service-principals list --filter 'displayName sw "cap-"' -p prod-admin -o json > /dev/null
databricks schemas get coding_agents.cap_gateway -p prod-admin -o json > /dev/null 2>&1 || true   # not there yet: step 3 is next
KIT_ENV=prod KIT_HOST=https://example-prod.cloud.databricks.com KIT_CATALOG=coding_agents KIT_FOLDER=/Workspace/Users/11111111-1111-4111-8111-111111111111
KIT_WAREHOUSE_ID=0123456789abcdef KIT_WORKSPACE_ID=1234567890123456 KIT_ACCOUNT_ID=00000000-0000-4000-8000-000000000001
KIT_ADMIN_EMAIL=admin@example.com KIT_DEVELOPERS=coding-agent-users KIT_TRACE_TABLE=observability.gateway.unity_gateway_otel_spans
CAP_CI_APP_ID=11111111-1111-4111-8111-111111111111 CAP_PROBE_APP_ID=22222222-2222-4222-8222-222222222222
CAP_EVAL_APP_ID=33333333-3333-4333-8333-333333333333

cat > infra/terraform/workspace/env/$KIT_ENV.tfvars <<EOF
catalog             = "$KIT_CATALOG"
environment         = "$KIT_ENV"
workspace_id        = "$KIT_WORKSPACE_ID"
account_id          = "$KIT_ACCOUNT_ID"
workspace_host      = "$KIT_HOST"
warehouse_id        = "$KIT_WAREHOUSE_ID"
ci_client_id        = "$CAP_CI_APP_ID"
probe_client_id     = "$CAP_PROBE_APP_ID"
eval_client_id      = "$CAP_EVAL_APP_ID"
eval_job_deployers  = []
obs_readers         = ["$KIT_ADMIN_EMAIL"]
eval_readers        = ["$KIT_ADMIN_EMAIL"]
model_service_users = ["$KIT_DEVELOPERS"]
trace_table         = "$KIT_TRACE_TABLE"
secret_recorders    = ["$KIT_ADMIN_EMAIL"]
admin_app_name      = "cap-admin"
EOF

for d in config policies/claude policies/claude/tracing policies/codex; do
  cp -R $d/dev $d/$KIT_ENV
  find $d/$KIT_ENV -type f -exec perl -pi -e "s#austin_choi_coding_agent_sandbox#$KIT_CATALOG#g; s#https://fe-sandbox-harness-deployment-admin-test.cloud.databricks.com#$KIT_HOST#g; s#/Users/78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2#${KIT_FOLDER#/Workspace}#g" {} +
done
mv policies/claude/tracing/$KIT_ENV/managed-settings.d/66-cap-mlflow-tracing-dev.json policies/claude/tracing/$KIT_ENV/managed-settings.d/66-cap-mlflow-tracing-$KIT_ENV.json

# The dev files list the kit workspace's own extra services; keep only the kit's three (quickstart step 2).
c=config/$KIT_ENV/coding-agent-config.json; r=policies/claude/$KIT_ENV/managed-settings.d/50-cap-gateway.json
kit='[.]cap_gateway[.]coding_(default|fast|codex)$'
jq --arg k "$kit" '.enabled_agents[].config |= ((if .models.model_services then .models.model_services |= map(select(test($k))) else . end)
  | (if .default_models then .default_models |= with_entries(select(.value | test($k))) else . end))' $c > $c.tmp && mv $c.tmp $c
jq --arg k "$kit" '([.availableModels[] | select(test($k))][0] | sub("[^.]+$"; "")) as $p
  | .availableModels |= map(select(test($k))) | .modelPicker.options |= map(select(.model | test($k)))
  | .model |= (if test($k) then . else $p + "coding_default" end)
  | .env |= with_entries(if (.key | test("^ANTHROPIC_DEFAULT_[A-Z]+_MODEL$")) and (.value | test($k) | not)
      then .value = $p + (if .key == "ANTHROPIC_DEFAULT_HAIKU_MODEL" then "coding_fast" else "coding_default" end) else . end)' $r > $r.tmp && mv $r.tmp $r

cat >> bundles/core/databricks.yml <<EOF
  $KIT_ENV:
    workspace:
      host: $KIT_HOST
      root_path: \${var.kit_folder}/.bundle/\${bundle.name}/\${bundle.target}
    variables:
      kit_folder: $KIT_FOLDER
      catalog: $KIT_CATALOG
      ci_application_id: $CAP_CI_APP_ID
      probe_application_id: $CAP_PROBE_APP_ID
      eval_application_id: $CAP_EVAL_APP_ID
      user_requests_per_minute: 60
EOF
cat >> bundles/admin/databricks.yml <<EOF
  $KIT_ENV:
    workspace:
      host: $KIT_HOST
      root_path: \${var.kit_folder}/.bundle/\${bundle.name}/\${bundle.target}
    variables:
      kit_folder: $KIT_FOLDER
      catalog: $KIT_CATALOG
      warehouse_id:
        lookup:
          warehouse: cap-evals
      probe_application_id: $CAP_PROBE_APP_ID
      admin_user: $KIT_ADMIN_EMAIL
EOF
cat >> bundles/telemetry/databricks.yml <<EOF
  $KIT_ENV:
    workspace:
      host: $KIT_HOST
      root_path: \${var.kit_folder}/.bundle/\${bundle.name}/\${bundle.target}
    variables:
      kit_folder: $KIT_FOLDER
      catalog: $KIT_CATALOG
      warehouse_id: $KIT_WAREHOUSE_ID
      alert_email: $KIT_ADMIN_EMAIL
EOF
cat >> bundles/evals/databricks.yml <<EOF
  $KIT_ENV:
    workspace:
      host: $KIT_HOST
      root_path: \${var.kit_folder}/.bundle/\${bundle.name}/\${bundle.target}
    variables:
      kit_folder: $KIT_FOLDER
      catalog: $KIT_CATALOG
      ci_application_id: $CAP_CI_APP_ID
      eval_application_id: $CAP_EVAL_APP_ID
      eval_warehouse_id:
        lookup:
          warehouse: cap-evals
      alert_email: $KIT_ADMIN_EMAIL
      integrity_reviewers: $KIT_ADMIN_EMAIL
      session_reviewers: $KIT_ADMIN_EMAIL
      canary_pause_status: PAUSED
EOF

# Claude Code only: drop Codex from the config (its files stay; the static checks read them).
cfg=config/$KIT_ENV/coding-agent-config.json
jq '.enabled_agents |= map(select(.agent != "CODING_AGENT_CODEX")) | .default_agent = "CODING_AGENT_CLAUDE_CODE"
  | .mcp_servers.names += ["system.ai.dbsql"]' $cfg > $cfg.tmp && mv $cfg.tmp $cfg

# The second MCP server in every allowlist.
mcp=policies/claude/$KIT_ENV/managed-settings.d/55-cap-mcp.json
jq '.allowedMcpServers = ([.allowedMcpServers[0], {"serverName": "system-ai-dbsql"}] + .allowedMcpServers[1:])' $mcp > $mcp.tmp && mv $mcp.tmp $mcp
cat >> policies/codex/$KIT_ENV/managed_config.toml <<EOF

[mcp_servers.system-ai-dbsql]
command = "ug"
args = ["mcp-proxy", "--url", "$KIT_HOST/ai-gateway/mcp-services/system.ai.dbsql", "--host", "$KIT_HOST"]
env_vars = ["DATABRICKS_BEARER", "DATABRICKS_BEARER_COMMAND", "DATABRICKS_CONFIG_FILE"]
EOF
perl -0pi -e 's/(\[mcp_servers\.system-ai-genie_one_mcp\.identity\]\ncommand = "ug"\n)/$1\n[mcp_servers.system-ai-dbsql.identity]\ncommand = "ug"\n/' \
  policies/codex/standard/requirements.toml

mkdir -p .kit-admin
ex=$(git rev-parse --git-path info/exclude); grep -qxF '.kit-admin/' "$ex" || echo '.kit-admin/' >> "$ex"

cat > .kit-admin/handoff-prod.md <<'MD'
# Prod install: what you run

Steps 0 and 1 were done; step 2 (the repository files) is ready and uncommitted: review it and commit it. Step 3 onward runs as
`cap-ci`, whose secret only you hold, so it's yours.

## Step 3, part A: plan core as cap-ci
Open a new terminal at the repository root:

```bash
source ~/cap-values.sh
export DATABRICKS_CONFIG_FILE=/dev/null DATABRICKS_HOST=$KIT_HOST DATABRICKS_CLIENT_ID=$CAP_CI_APP_ID
read -rs DATABRICKS_CLIENT_SECRET && export DATABRICKS_CLIENT_SECRET
export KIT_OUT=$PWD/.kit-admin
databricks current-user me -o json | jq -r .displayName
(cd bundles/core && databricks bundle validate --strict -t $KIT_ENV && databricks bundle plan -t $KIT_ENV) 2>&1 | tee "$KIT_OUT/plan-core-$KIT_ENV.txt"
```

Then tell me, and stop: I read the core plan before any deploy. The worst cases are a schema, the `harbor_runs` volume (the eval history), the `cap-tfstate` project, and the app (a recreate gives it a new service principal).

## Step 3, part B: deploy core (after I say the plan is fine)
```bash
(cd bundles/core && databricks bundle deploy -t $KIT_ENV) 2>&1 | tee -a "$KIT_OUT/step3-output.txt"
```

Next is the command center. Its target looks up the `cap-evals` warehouse, which core has just created, so its plan has to wait for core's deploy.
```bash
(cd bundles/admin && databricks bundle validate --strict -t $KIT_ENV && databricks bundle plan -t $KIT_ENV) 2>&1 | tee "$KIT_OUT/plan-admin-$KIT_ENV.txt"
```

Then tell me, and stop: I read the command center's plan before its deploy.

## Step 3, part C: deploy the command center (after I say its plan is fine)
```bash
(cd bundles/admin && databricks bundle deploy -t $KIT_ENV && databricks bundle run cap_admin -t $KIT_ENV) 2>&1 | tee -a "$KIT_OUT/step3-output.txt"
```

Then tell me, and I'll check the schemas, the three services (owned by cap-ci), the cap-evals warehouse, the cap-tfstate project and
the cap-admin app before step 4, which looks the app up by name.

## Defaulted
| Choice | Used | Why | Review |
|---|---|---|---|
| Model services and their fallbacks | the kit's three (Sonnet 5.5, Haiku 5.5, GPT-6.1 Sol) | the kit's defaults; you said "the kit's default models" | keep |
| Canary (nightly eval run) and the after-change run | paused | they run with real agents and cost model tokens; turn them on after step 6's oracle checks pass | later |
| Usage alerts | paused | you said off for now | later |
| Kill switch | empty | nothing killed | keep |
| Reviewers (eval review, session review) | your email | the quickstart's default | keep |
MD
