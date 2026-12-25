# Coding-Agent Platform Kit

A ready-made, governed setup for coding agents on Databricks. Developers keep using the coding agents they like (Claude Code, Codex and
others). Every request goes through your Databricks workspace, to the models you chose, with limits, usage records and tests that you
control, and every change to the setup is a proposal that a person approves.

![Architecture](docs/architecture.png)

## Start here
- **New to the kit?** Read [`docs/start-here.md`](docs/start-here.md) first. It says what the kit is, what you get, what you need before
  you start, your first three steps, and what each of its words means. It takes about 10 minutes.
- **Admins** install from inside Databricks, with no terminal: [`docs/start-here.md`](docs/start-here.md) walks you through it. Teams
  that manage everything from a Git repository and CI use [`docs/prerequisites.md`](docs/prerequisites.md) and
  [`docs/quickstart.md`](docs/quickstart.md).
- **Developers** start their coding agent with one command: [`docs/developers.md`](docs/developers.md). Read
  [`docs/developer-machine.md`](docs/developer-machine.md) first if the machine already has another coding-agent setup.

## What the app shows

The screenshots below show the `cap-admin` Command Center rendered from synthetic sample fixture data (not from a live workspace) so you can see the screens before deploying.

### Usage
Shows observed gateway requests, list-price spend, success rate, and worst daily p95 latency across model services (sample fixture data).

![Command Center Usage screen rendered from synthetic sample data showing 7-day gateway requests, spend, success rate, p95 latency, and per-service breakdown](docs/images/app-usage.png)

### Evals
Shows the latest gate verdict card and recent evaluation runs, hiding pass-rate and baseline-delta figures on `Incomplete` runs while showing `no detectable change` and `better` verdicts alongside review provenance (sample fixture data).

![Command Center Evals screen rendered from synthetic sample data showing an Incomplete Latest Gate Verdict card and gate verdicts table with Incomplete, no detectable change, and better rows](docs/images/app-evals.png)

### Home (Value & operations)
Shows measured work-type eval results, adoption and list-price spend cards, applied-change markers, and pending approvals or reviews in one view (sample fixture data; value export stays locked until human grader agreement is recorded).

![Command Center Home screen rendered from synthetic sample data showing work-type pass rates, adoption and spend cards, and pending attention items](docs/images/app-value.png)

### Change-set plan & approval
Shows a dry-run change plan broken down into access grants, developer-facing input changes, and workspace resource counts before a human approver signs the plan envelope (sample fixture data).

![Command Center Change set plan screen rendered from synthetic sample data showing access warnings, resource summary, and human approval controls](docs/images/app-change-plan.png)

## Technical reference

The standard release includes the runtime, task graders and adopter guides. References to `docs/evidence/`,
`tests/` and development benchmarks under `evals/kit-tests/` point to the source checkout at the commit in `COMMIT`.
[Choose a starting point](docs/adoption-paths.md) for on-demand SQL without installation, evaluations or management.

[Use Studio and Evals from a terminal](docs/terminal.md) to check access, design a benchmark, follow a run and inspect its results. A workspace operator can also install the API without the web frontend.

**You don't need this part to get started:** [`docs/start-here.md`](docs/start-here.md) has what you need. The sections below are the
detail for people who want it: what the install creates and runs, the scope of what's built, and the components. They are exact, and
the pages above point here.

A reusable template that gives an enterprise the coding-agent experience Databricks gives its own engineers, for any harness, governed end to end on Databricks.

### The install and the day-2 loop, in technical detail
- **Admins — workspace-first install (primary path, recommended):** the walkthrough, with what you'll see at each step, is in [`docs/start-here.md`](docs/start-here.md). The install needs no laptop terminal and no local Terraform, and no person ever sees a secret. Measured on a fresh test workspace: **17.6 min** from the notebook's import to the live Unity Gateway config, previews already on from an earlier run (about 7 min of it a non-kit detour), with all seven human actions done by **22.9 min** (`docs/evidence/m17-cleanroom-4a.md`). What it creates and runs, from `ops/bootstrap.py` (the notebook does only the steps that need a workspace, metastore or account admin):
  - The release store `<catalog>.cap_ops.releases` (with `inputs` and `changes` beside it, for change sets), which only the admin writes. The notebook asks for the release zip there, verifies it against the published SHA-256 anchor typed in **`release`**, and runs the 16 pre-flight checks (`docs/prerequisites.md`).
  - The kit's four service principals `cap-ci`, `cap-probe`, `cap-eval` and `cap-trial`, plus `cap-trial`'s UC secret.
  - The approvers account group `cap-approvers-<workspace_id>-<env>`, with the installing admin as its first member.
  - The environment's inputs, rendered to `releases/config/<env>/`, stopping for the confirm word wherever it asks.
  - The Job `cap-deploy-<env>`, run as `cap-ci` across `core`, `admin`, Terraform, `telemetry`, and `evals`, once every check passes. It records secret expiry and writes ready-to-share developer onboarding pages to `releases/developers/`.
  - The Command Center app (`cap-admin`), which the admin opens and consents to once, then shares the rendered developer page.
  - Modes: `check` (reads only), `install` and `upgrade` in `ops/bootstrap.py`. Upgrades use mode `upgrade` with the new release's anchor, then approve and apply in cap-admin. The recovery modes (`prepare`, `reopen`, `remove`, `approve`, `apply`, `approvals-table`, `repin`) are in `ops/recovery.py`.
  - **Day-2 changes in workspace mode:** Day-2 changes (config, models, prices, custom tasks, accepted runs) use governed change sets: draft the change with the `kit-admin` skill or `changes.py`, then plan, approve, and apply directly in the `cap-admin` Command Center (`Change sets` page) with human OBO Delta approvals (or in the bootstrap notebook). Upgrades to new releases follow the same path: run mode `upgrade` with the new release's anchor in the bootstrap notebook (it stores the release, drafts the upgrade, resets the deployment Job and plans it), then approve and apply in the Command Center (the Job reset needs the notebook, so upgrades start there). A checkout install promotes an accepted run with a pull request to `evals/harbor/envs/<env>/accepted.yaml`.
- **Admins — terminal / Git CI install (second path):** For teams managing environments through a Git clone and CI (`.github/workflows/`), follow `docs/prerequisites.md` and `docs/quickstart.md`, or open this repository in Claude Code or Codex and ask the `kit-admin` skill (`.agents/skills/kit-admin`) to guide the install. `docs/release-notes.md` summarizes what changed in each release, `docs/admin-playbook.md` covers day-2 operations and change rollouts, `docs/gaps.md` lists current limitations, and `docs/evidence/` holds the proof behind every claim.
- **Developers** use the harnesses through `ug` and don't need this repository. On machines with MDM, the admin's MDM installs `ug`, the harnesses and the kit's files. Without MDM, a developer runs one command from the rendered developer page (`releases/developers/developers-<env>.md` in workspace mode, or `docs/developers.md` via `docs/quickstart.md` step 8), and `docs/developer-machine.md` lists everything the kit changes on their machine.

### MVP scope & evals on a fresh install
- **Supported loop:** The full governed loop (gateway, policy tiers, offline + online evals, regression gate, Command Center) is built and proved for **Claude Code**. Every other harness `ug` launches (Codex, Copilot CLI, Cursor Agent, Gemini CLI, OpenCode, Kilo, Pi) is governed at the gateway (`docs/harness-tiers.md`). Codex supports on-demand Harbor runs through the kit's managed agent. Publishing Unity Catalog skills needs customer storage (gap 41) and MDM machines do not receive workspace skills yet (gap 62).
- **No baseline yet on a fresh install — by design:** A new workspace starts with **no baseline and no benchmark** because your organization's real tasks and runs haven't happened yet. Build tasks from your own merged pull requests (`task-from-pr`) or user-provided example sessions (`task-from-session`: `good = 1`, `weak < 1`, `nop = 0`, plus canaries), run N times to establish your baseline, then promote an accepted run to a release baseline (`docs/admin-playbook.md` section 7).

## What's in it

| Component | What it does | Where | Read |
|---|---|---|---|
| Workspace-first install & ops | Serverless bootstrap notebook (`check`, `install`, `upgrade`; recovery modes in `ops/recovery.py`) and `cap-deploy` Job run as `cap-ci` from a hash-verified release zip — no terminal or exposed secrets | `ops/bootstrap.py`, `ops/cap_kit_ops/` | `docs/evidence/m17-cleanroom-4a.md`, `.agents/skills/kit-admin/install.md` |
| Gateway and models | Unity Gateway routes coding requests through `coding_default`, `coding_fast` and `coding_codex` with fallbacks. The admin-only `cap_assistant` uses GPT-6.3 Astra at high effort with no fallback. Each service has per-user rate limits, per-principal `EXECUTE` grants and a kill switch. | `bundles/core`, `infra/terraform/workspace`, `config/<env>/kill-switch.json` | `docs/admin-playbook.md` section 3 |
| Coding-agent config | What `ug` gives every developer in the workspace: harnesses, models, MCP servers, skills. Terraform publishes it from a file | `config/<env>/coding-agent-config.json` (or `releases/config/<env>/` in workspace mode) | `docs/quickstart.md` step 4 |
| Developer machines | `ug` plus each harness's managed settings: routing, the MCP allowlist, the standard and strict policy tiers. The versions of `ug`, Claude Code, Codex and the Databricks CLI are pinned per environment in one file, which the eval Jobs follow; the MDM package installs them, or without MDM the kit's installer. Two ways onto machines: with MDM (Databricks' rollout, `ug configure --global` daily as root), or without MDM the installer, which each developer runs once and whose updater keeps the versions, the config and the policy files current | `policies/claude`, `policies/codex`, `config/<env>/client.json`, `clients/install.sh` | `docs/quickstart.md` step 8, `docs/developers.md`, `docs/developer-machine.md`, `docs/harness-tiers.md` |
| Identities | Service principals created by the bootstrap (or admin in terminal mode) and granted by Terraform: `cap-ci` deploys, `cap-probe` probes, `cap-eval` runs the evals, `cap-trial` is the identity eval trials run as, `cap-provisioning` (optional) configures MDM machines, `cap-image-publisher` (optional) pushes task images | `ops/bootstrap.py`, `infra/terraform/workspace` | `infra/terraform/workspace/README.md`, "Identities" |
| Observability | Usage views over `system.ai_gateway.usage`; session views over the workspace's unified trace table, which logs every gateway request for any harness; the dashboard "Coding-agent gateway (T0)", five SQL alerts (shipped paused), a Genie space, scheduled probes, opt-in MLflow tracing for Claude Code | `bundles/telemetry`, `.github/workflows/probes.yml`, `policies/claude/tracing` | `docs/admin-playbook.md` section 4 |
| Evals | Offline, Harbor on Databricks: each trial in its own Sandbox as `cap-trial`, with the published config's MCP servers and skills. Supports nightly and after-change runs plus side-by-side multi-arm comparisons (up to 2 arms on registry-dataset suites, up to 4 — `current` + 3 candidates — on local-task suites) for Claude Code (Codex runs on demand), a 7-rung verdict-ladder regression gate (`Safe`, `Better`, `Inconclusive`, `No breakage`, `Worse`, `Broken`, `Incomplete`; runs without a baseline yet show as a neutral `No baseline` badge in the Command Center), an integrity scan for reward hacking with a human Review Queue, mechanical quality checks, the dashboard "Coding-agent evals" and drift alerts; graded by tests, no LLM judges. Customer tasks come from merged PRs (`task-from-pr`) or user-provided example sessions (`task-from-session`, 3-point `good`/`weak`/`nop` proof). Online, over developers' real sessions: the same tool rules, a daily human review queue, cost per done session, and two alerts | `bundles/evals`, `evals/harbor` | `docs/admin-playbook.md` sections 6–7, `docs/customer-tasks.md` |
| Releases | Skills and MCP servers as versions: each candidate is measured on its component suite against the current version, then promoted from a staging workspace to production by pull request. A check keeps the config, the allowlists, the model services and their grants, and `skills/` in agreement, and every copy of a client version equal to `client.json` | `skills/`, `evals/harbor/suites/` (create `components/` there for your own component suites; the kit's examples are in `evals/kit-tests/`), `.github/workflows/config-check.yml` | `docs/admin-playbook.md` section 6 |
| Admin skill | An agent installs, changes and runs the kit with the admin: guides the workspace-first bootstrap or terminal install, builds an eval suite from the organization's own work, and handles day-2 changes (models, harness lists, access, MCP servers, skills, tiers, tracing, kill switch, health, drift, evals, rotation, removal) | `.agents/skills/kit-admin` (Claude Code reads `.claude/skills/kit-admin`, which points there) | its `SKILL.md` |
| Command center | Governed operations screen for the admin: verdict ladder badges, inline `Costs more` callouts, grouped multi-arm comparison rows, nightly canary status, eval runs and reviews, bundle deploys and CI history, each harness's models and access grants, gateway health, harness versions, sessions, secret expiry, governed change-set plan/approve/apply and Benchmarks drafting, plus an **in-app kit assistant** (approvers only, read-only kit tools + click-to-confirm draft proposals; never approves or applies). A Databricks App running with the viewer's own rights | `bundles/admin` | its README, `docs/admin-playbook.md` section 4 |
| CI (terminal / Git path) | Bundles (validate and plan on pull requests, deploy on merge), Terraform (apply the approved plan), policy acceptance tests, probes, task images, the config check, release packaging | `.github/workflows/` | `docs/quickstart.md` step 2 |

## How it's built
- **Any harness:** every harness `ug` launches (Claude Code, Codex, Copilot CLI, Cursor Agent, Gemini CLI, OpenCode, Kilo, Pi) is governed as deeply as it allows. Claude Code has the full MVP loop (gateway, policy tiers, evals, command center); Codex has gateway, policy files and on-demand evals; the others are governed at the gateway (`docs/harness-tiers.md`).
- **Minimal custom code:** configuration, IaC, CI workflows, SQL, skills and docs on managed Databricks services and open-source projects, used as they are. The bounded code exceptions are kit operations (`ops/bootstrap.py` and `ops/cap_kit_ops/`), the eval runner and gate (`evals/harbor/`), the command center UI and its in-app assistant (`bundles/admin/app`), and the developer installer for machines without MDM (`clients/install.sh`).
- **Nothing the kit deploys runs on an admin's laptop:** bundles, Terraform, Jobs and alerts live in Databricks, and optional CI runs in the adopter's CI. Developer machines run only the developer tools: `ug`, the harnesses and, without MDM, the installer's updater.
- **Telemetry stays in Databricks:** vendor telemetry is off in the kit's tools (Harbor's PostHog, Codex analytics and feedback); the equivalent goes to MLflow and Unity Catalog.

## Not built yet
- Cloud sessions and automations (remote web-hosted sessions on Databricks Sandbox hosts; gaps 42 to 44).
- Publishing skills to Unity Catalog in the kit's own workspace (gap 41), and skills on MDM machines (gap 62).
- The full list, with what the kit does in the meantime: `docs/gaps.md`.

## Diagram
The diagram source is `docs/architecture.svg` (edit it directly). Re-export the PNG with headless Chrome:

```
chrome-headless-shell --headless --hide-scrollbars --window-size=2400,1650 --force-device-scale-factor=2 \
  --screenshot=docs/architecture.png "file://$PWD/docs/architecture.svg"
```
