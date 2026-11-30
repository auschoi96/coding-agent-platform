# Run an installed kit

Read-only reports you run yourself, and the operations behind them. `docs/admin-playbook.md` sections 3, 4, 7 and 8 are the reference.
Load the values file in each command (`source ~/cap-values.sh && ...`). The loop (SKILL.md) applies to every operation below; the reads
run without a yes.

**SQL.** Run queries through the statements API on `KIT_WAREHOUSE_ID`, as the admin. Each query can start the warehouse, so run each one
once. Don't loop over them:

```bash
sql() { databricks api post /api/2.0/sql/statements -p P -o json --json "$(jq -nc --arg w "$KIT_WAREHOUSE_ID" --arg s "$1" \
  '{warehouse_id: $w, statement: $s, wait_timeout: "30s"}')" | jq -c '.status.state, (.result.data_array // []), (.status.error.message // empty)' | head -n 40; }
```

The usage views and eval tables are readable by the principals in `kit.yaml`'s `terraform.obs_readers` and `terraform.eval_readers` (the
installing admin by default). A permission error means the person running this skill isn't in them: say so rather than working around it.

## Change a workspace install
On a workspace install (the bootstrap notebook), every change, an upgrade included, goes through the change-set loop
(`change.md`, "Workspace installs: the change-set loop"): the agent drafts and explains, and the admin approves and applies in the
notebook. The agent never approves.

## Status report
The command center shows these signals on one screen, read with the admin's own rights: offer its URL
(`databricks apps get cap-admin -p P -o json | jq -r .url`). When the admin asks how things are, run these once each and summarize in a
few lines. Flag anything that needs action.

| What | How | Look for |
|---|---|---|
| Gateway traffic, last 2 days | `sql "SELECT event_date, coding_agent, service_name, sum(requests), sum(succeeded), sum(denied), sum(throttled), sum(server_errors) FROM $KIT_CATALOG.cap_obs.gateway_daily WHERE event_date >= current_date() - 2 GROUP BY ALL ORDER BY 1 DESC"` | failures, 403s (denied), 429s (throttled), 5xx. Rows lag about 25 minutes, and 403, 404 and 429 aren't reliably logged (playbook section 4) |
| Cost, last 7 days | `sql "SELECT service_name, destination_model, round(sum(list_cost), 2) FROM $KIT_CATALOG.cap_obs.gateway_cost_daily WHERE usage_date >= current_date() - 7 GROUP BY ALL ORDER BY 3 DESC"` | a second `destination_model` for a service means fallbacks; billing lags longer than usage |
| Alerts | `databricks alerts-v2 list-alerts -p P -o json \| jq -c '.[] \| select(.display_name \| startswith("[cap]")) \| {name: .display_name, state: .evaluation.state, paused: .schedule.pause_status}'` | any state other than `OK`; which are paused |
| Nightly evals | `sql "SELECT harness, model, verdict, max(gated_at) FROM $KIT_CATALOG.cap_evals.harbor_gate_results WHERE trigger = 'periodic' AND variant IS NULL AND gated_at > current_timestamp() - INTERVAL 3 DAYS GROUP BY ALL ORDER BY 4 DESC"` | `regression`; Claude Code with no row in 24 hours (canary missing, unless paused). Codex evals are paused, so it has no row here |
| Expiring secrets | for each `CAP_*_ID` in the values file: `databricks service-principal-secrets-proxy list <id> -p P -o json \| jq -c '.[] \| {id, expire_time}'` | anything expiring within 7 days |
| Drift | below | any difference |
| Kill switch | `jq -c .killed_model_services config/$KIT_ENV/kill-switch.json` | a service still killed that the admin thinks is live |
| Command center | `databricks apps get cap-admin -p P -o json \| jq -c '{app: .app_status.state, compute: .compute_status.state}'` | not `RUNNING`/`ACTIVE`: stopped (below) or a failed deploy (`databricks apps logs cap-admin -p P \| tail -n 40`) |

**Principals by application ID.** When you name a kit principal, give its application ID, and match it by ID: display names repeat across
installs in one account. `databricks service-principals get <SP id> -p P -o json | jq -r .applicationId`.

## Drift check
Compare the published config with the file that was last applied. Set `REF` to a commit that holds that file, and fetch first: with
`KIT_CI=github`, `git fetch origin main` and `REF=origin/main` (CI applies only what merged; a change still in a pull request isn't on
`main` yet, so it reads as drift, which is right). Without CI, the commit the admin applied: the SHA in `.kit-admin/change-<name>.sha`,
or the install's commit. Ask if unsure. Before the first apply there's nothing published, so there's nothing to compare.

Set `REF` to `origin/main`, or to the applied commit's SHA as above:
```bash
REF=origin/main
keys='{default_agent, enabled_agents, mcp_servers, skills, smart_defaults} | with_entries(select(.value != null))'
pub=$(databricks api get /api/ai-gateway/v2/coding-agent-configs -p P -o json | jq -S ".coding_agent_configs[0] | $keys")
repo=$(git show "${REF}:config/${KIT_ENV}/coding-agent-config.json" | jq -S "$keys")
if [ -z "$pub" ] || [ -z "$repo" ]; then echo "nothing compared: the published config or config/$KIT_ENV at $REF couldn't be read"
elif [ "$pub" = "$repo" ]; then echo "no drift"
else diff <(echo "$pub") <(echo "$repo"); fi
```

A difference means someone changed the config outside the repository (the UI's JSON editor, or the API). The next Terraform apply
replaces it with the file, so ask the admin which is right: either copy the published change into the file, or let the next apply restore
the file. The config's `update_time` and `updated_user_id` (same API call) say when and by whom.

## The command center
- **Stopped:** `databricks apps start cap-admin -p P` after a yes; it costs compute while it runs (quickstart, "What it costs").
  `databricks apps stop cap-admin -p P` stops it again; the next deploy starts it.
- **A panel shows a permission error:** the person viewing it lacks what quickstart step 6 lists (the kit's readers, `CAN USE` on
  `cap-evals`, the kit folder, `system.lakeflow`). Say which; don't grant it yourself. `CAN USE` on `cap-evals` goes in
  `bundles/core/resources/sql_warehouses.yml` (a core deploy removes a grant made anywhere else): `change.md`.
- **The app's service principal sees no services:** `kit.yaml` has no `terraform.admin_app_name`, or Terraform hasn't been applied since
  the app was created. Deleting and redeploying the app gives it a new service principal, so after that, Terraform must apply again (a handoff).
- **The in-app assistant returns `403` or `404`:** `403` means the signed-in user isn't a member of `cap-approvers-<workspace_id>-<env>` (or lacks `EXECUTE` on `cap_gateway.cap_assistant` / `SELECT, MODIFY` on `cap_assistant.assistant_sessions_v1`). `404` on `cap_assistant` means `"cap_assistant"` is listed in `config/$KIT_ENV/kill-switch.json` (see "Kill or restore a model" below).
- **The in-app assistant returns `403` or `404`:** `403` means the signed-in user isn't a direct member of `cap-approvers-<workspace_id>-<env>` (or lacks `EXECUTE` on `cap_gateway.cap_assistant` / `SELECT, MODIFY` on `cap_assistant.assistant_sessions_v1`). `404` on `cap_assistant` means `"cap_assistant"` is listed in `config/$KIT_ENV/kill-switch.json` (kill switch, below).

## Kill or restore a model
- **Done when:** `true` once the kill switch matches the admin's answer: `jq -c .killed_model_services config/$KIT_ENV/kill-switch.json` lists the
  service for a kill, and doesn't for a restore.
- **Say:** the kill removes every `EXECUTE` grant Terraform manages on the service. Callers get `404 NOT_FOUND`, not 403. In the kit's
  test the first refusal came 11 seconds after the apply and every call was refused from 35 seconds; a restore settled within 82 seconds.
  The kill doesn't stop the service's owner (`cap-ci`), metastore admins, or grants made outside Terraform, and refused calls don't reach
  the usage table. Costs nothing; it's reversed by removing the name.
- **Files:** add the service's short name (`coding_fast`, or `cap_assistant` to kill only the in-app Command Center assistant without
  affecting developer services — not the full name) to `killed_model_services` in `config/$KIT_ENV/kill-switch.json`, or remove it to
  restore. The static checks reject a name that isn't one of the environment's org services (including `cap_assistant`).
- **Ship:** Terraform, as `cap-ci` (a handoff), or a change set on a workspace install. The same change must reach `main` by pull request
  with `KIT_CI=github`, or CI's next apply reverts it. To kill an MCP server, take it out of the config and the allowlists (`change.md`,
  "MCP servers").
- **Check:** the admin's gateway call returns `404` (kill) or `200` (restore), after the wait above; for `cap_assistant`, an approver's
  message in the Command Center assistant fails with `404` while killed and succeeds once restored. Usage rows don't show refused calls.

## Run an eval
| Job | Harness | Parameters |
|---|---|---|
| `cap-harbor-regression` | Claude Code | `suite`, `agent` (`oracle` or `nop` spend no tokens), `model` (`anthropic/<catalog>.cap_gateway.<service>`), `attempts`, `n_concurrent`, `baseline_run_ids`, `variant`, `skills`, `mcp_servers`, `shipped_components`, `arms` |
| `cap-harbor-codex` | Codex (paused: run it only to look, playbook section 7) | `suite`, `model` (`openai/<catalog>.cap_gateway.<service>`), `reasoning_effort`, `attempts`, `n_concurrent`, `baseline_run_ids`, `variant`, `skills`, `mcp_servers`, `shipped_components` |

Start one as the admin after a yes; the Job runs as `cap-eval`. Find the ID with `databricks jobs list --name <job> -p P -o json | jq -r
'.[0].job_id'`, then:

```bash
databricks jobs run-now --json '{"job_id": <id>, "job_parameters": {"suite": "suites/calibrated.yaml", "attempts": "1"}}' --no-wait -p P
```

- **Cost and time:** a full run (5 attempts) of the default suite is about $4.30 at list price for Claude Code and $9.20 for Codex, and
  its Harbor task takes about 45 to 50 minutes for Claude Code and 42 to 45 for Codex (4 trials at a time), plus 25 to 45 minutes while the gate waits for usage rows. `attempts=1` is a quick check. Each Job runs 3 at a time; a fourth queues, and queue time counts against
  the 2-hour timeout (gap 57).
- **Suites and task images:** the default suite (`suites/calibrated.yaml`) and the smoke suite (`suites/smoke.yaml`, one kit task)
  replay their tasks' Dockerfiles and need no task images. A suite of the admin's own whose tasks set `docker_image` needs those images
  in the admin's registry first (quickstart step 7).
- **A candidate against the current default:** set `baseline_run_ids` to the last nightly run of the same harness:
  `sql "SELECT run_id FROM $KIT_CATALOG.cap_evals.harbor_gate_results WHERE trigger = 'periodic' AND variant IS NULL AND harness = 'claude-code' ORDER BY gated_at DESC LIMIT 1"`.
- **A skill or MCP server candidate:** the playbook's section 6 recipe (`skills=skills/<name>/v<N>` or `mcp_servers=<full name>`, always with a
  `variant` naming it, so it never becomes the as-shipped baseline). By default (`shipped_components=config`) the trials also get the
  published config's MCP servers and skills, so a candidate is measured on top of what developers have. To measure it alone, add
  `shipped_components=none` to both runs, the candidate's and its baseline's.
- **A run with `arms`:** each candidate has its own verdict, `run_id = 'job-<run id>-<name>'`, judged against the first arm (`current`) of
  the same run. Registry-dataset suites (such as `suites/calibrated.yaml`) run at most 2 arms (`current` + 1 candidate) to guard the
  7,200 s Harbor task timeout; local-task suites support up to 4 arms (`current` + 3 candidates). The comparison table is
  `gate/comparison.md` on any arm's MLflow run and in the `gate` task's output, and multi-arm runs group together in `cap-admin`'s Evals
  tab. Show the table as it is, and say the pick is provisional and the admin's to make.
- **Compare a new model against `coding_default` (2-arm run & workspace pricing):**
  1. **Populate workspace prices** (optional for pass@1 verdicts, required for numeric `$ per pass` and a provisional pick; never ship
     published vendor list prices). `fit_prices.py` fits **estimates at list DBU rates before any negotiated discount** from ≥5 settled
     billing hours (>24 h old) and merges safely into `evals/harbor/envs/$KIT_ENV/prices.yaml` without overwriting manual `kind: list` entries:
     ```bash
     source ~/cap-values.sh && cd "$KIT_REPO" && python3 evals/harbor/fit_prices.py \
       --catalog "$KIT_CATALOG" --warehouse-id "$KIT_WAREHOUSE_ID" --workspace-id "$KIT_WORKSPACE_ID" --profile P \
       --all-gateway-models --out "evals/harbor/envs/$KIT_ENV/prices.yaml"
     ```
     A brand-new candidate model with no settled billing history yet won't be fitted on Step 1: either add its contracted workspace rate
     (`kind: list`) to `evals/harbor/envs/$KIT_ENV/prices.yaml` before the run, or run the 2-arm eval first (verdicts and pass@1 still work; cost
     shows as `unknown`, never `$0`) and re-run `fit_prices.py` after billing settles (>24 h). Commit and deploy `bundles/evals` so
     `gate.py` reads `evals/harbor/envs/$KIT_ENV/prices.yaml`.
  2. **Start a 2-arm comparison** on `suites/calibrated.yaml` (or your custom suite), after a yes (about 2× the single-arm cost; the
     candidate service must already be in `availableModels`; `n_concurrent: "6"` or `"8"` speeds up 2-arm runs well within the 200-sandbox
     quota):
     ```bash
     source ~/cap-values.sh
     JOB=$(databricks jobs list --name cap-harbor-regression -p P -o json | jq -r '.[0].job_id')
     ARMS=$(jq -nc --arg m "anthropic/$KIT_CATALOG.cap_gateway.<candidate_service>" '[{"name": "candidate", "model": $m}]')
     databricks jobs run-now -p P --no-wait --json "$(jq -nc --argjson j "$JOB" --arg a "$ARMS" \
       '{job_id: $j, job_parameters: {suite: "suites/calibrated.yaml", attempts: "5", n_concurrent: "6", arms: $a}}')"
     ```
  3. **Review the decision:** inspect the grouped comparison in `cap-admin` (Evals tab) and the `gate/comparison.md` artifact on either
     arm's MLflow run (`$ per pass` at list DBU estimate, rung, and provisional pick). A fresh install has no baseline yet by design: run
     first, then promote a verified run into `evals/harbor/envs/$KIT_ENV/accepted.yaml`.
- **The verdict:** follow the run with `databricks jobs get-run <run id> -p P`, then
  `sql "SELECT verdict, labels['card.verdict'] AS rung, gated_at FROM $KIT_CATALOG.cap_evals.harbor_gate_results WHERE run_id = 'job-<run id>' ORDER BY gated_at DESC LIMIT 1"`.
  The rung decides:
  - `safe` (verdict `improvement` when it's also better) lets a change go on;
  - `no_breakage` and `inconclusive` both read `no_detectable_change`, and neither is a pass: quality wasn't shown (no `margin` in the suite's profile, or an interval that can't rule out a drop larger than it). Say so, and give the card's interval;
  - `broken` and `worse` (verdict `regression`) stop it;
  - `no_baseline` means there was nothing to compare;
  `incomplete` means it measured too little to judge (under 80% of the planned trials valid, or nothing shared with its baseline): read why the trials were excluded and run it again.
  The gate is advisory, and with few tasks it sees only big drops (playbook section 7).
- **Your own use case:** the default suite measures the harness on general work, not the admin's coding agents' work. To build or tune
  evals for that, follow `evals.md` (a new suite) or `evals-adjust.md` (an existing one). Don't write tasks here.

## Rotate secrets
For each secret near its expiry, prepare quickstart section 9's steps for the admin: mint a new secret (quickstart step 1's command for
`cap-ci` and `cap-probe`, with an explicit lifetime; for `cap-provisioning`, step 8's scopes and lifetime, `ai-gateway:read` and `unity-catalog:read` only: its secret sits in every device's MDM policy), **list the principal's secrets right away** (a first install has one row per principal; more than one means
something else minted a secret: flag it at once), put the new secret where the old one lives (password manager, `gh secret set
DATABRICKS_CLIENT_SECRET` or `CAP_PROBE_CLIENT_SECRET`, the MDM policy), check that the thing using it still works (a CI run, a probe, an
MDM run), and only then delete the old one (`databricks service-principal-secrets-proxy delete <SP id> <secret id>`). After the mint,
prepare the new secret's expiry record (quickstart section 9's `INSERT`). The admin runs it, or you do after a yes: it holds only the
ID and the date. You can run the expiry listing and the check; the rest is the admin's. Per secret, the steps, where its expiry shows
and how to check it took: `docs/admin-playbook.md`, Rotating secrets. On a workspace-first install, cap-trial's secret rotates by deleting
the Unity Catalog secret and running the recovery notebook's `prepare`, never by `update-secret`: the notebook's comment on it names the
SP secret it minted.

## When something breaks
Playbook section 8, plus what to check first:

| Symptom | First check |
|---|---|
| A model service answers 404 | the kill switch |
| A client refuses a model | it isn't in the managed `availableModels` (the Claude drop-in, or `ug configure` not run since the change) |
| `403 … is no longer available` | the request used a bare model name; clients need the full `<catalog>.<schema>.<service>` |
| The success-rate alert fired | the "Gateway health" page of the "Coding-agent gateway (T0)" dashboard: failures by status code and the agent-version table |
| An eval alert fired | the "Coding-agent evals" dashboard (Canary overview, Tasks, Reliability); read the failing task's transcripts before believing it |
| An alert won't clear | the usage lag (about half an hour); the 6-hour burn alert re-evaluates hourly |
| Every kit principal is gone | playbook section 8's recovery, starting with quickstart step 1; most steps are handoffs, and services the old `cap-ci` created must be recreated (gap 46) |
| A developer without MDM is on old versions, or doesn't get a change | first, that Terraform has applied since the merge (it publishes `client.json` and the policy files); then, on the developer's machine (theirs to check), the end of `~/.local/state/cap-kit/update.log`, which records changes, errors and notices. A policy-file notice means running the installer again (`docs/developers.md`), a sign-in notice `databricks auth login`. Whether the updater runs at all: `~/Library/Logs/cap-kit-updater.log` gets a `done:` line per run (macOS), `systemctl --user list-timers cap-kit-updater.timer` (Linux). `bash ~/.local/share/cap-kit/install.sh --update` updates at once |
| The installer can't read the volume | the developer is in `terraform.model_service_users` in `kit.yaml` (Terraform's `READ VOLUME` on `cap_gateway.clients`) and Terraform has applied since |

## History
- **Repository:** `git log --date=short --format='%h %ad %an %s' -- config/$KIT_ENV bundles/core/resources
  infra/terraform/workspace/modules/client-files`, and `git log -p -- config/$KIT_ENV/kill-switch.json` for kills.
  Pipe through `head -n 40`.
- **Workspace:** the published config's `update_time`, `updated_user_id` and `spec_version` (the drift check's API call).

## Remove the kit
Quickstart section 10, which is untested and deletes the eval history, both experiments with their traces, and the Terraform state
(irreversible). Before anything: list what will be deleted, offer to export the eval tables and the published config
(`databricks api get /api/ai-gateway/v2/coding-agent-configs ... > .kit-admin/coding-agent-config-export.json`), and get a yes for the
removal as a whole. Steps 1 to 3 are handoffs for the `cap-ci` terminal; read the destroy plan with the admin. Step 4 runs as the admin's
profile: you can do it, one command at a time, each after a yes. Without MDM, developers remove the installer from their machines first
(`docs/developers.md`, "Remove it"), or their updaters show a sign-in notice every 6 hours once the volume is gone: say so. The
coding-agent config stays published after the removal and points at deleted services: offer to restore the saved one (step 2's note;
untested).
