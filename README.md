# Coding-Agent Platform Kit

A reusable template that gives an enterprise the coding-agent experience Databricks gives its own engineers through Isaac, for any harness, governed end to end on Databricks.

![Architecture](docs/architecture.png)

## Start here
- **Admins** install and run the kit in their Databricks workspace: the org model services, the coding-agent config, what goes on
  developers' machines (policy files and pinned versions), telemetry and evals. The rest of this README is for them. To install it, start
  with `docs/prerequisites.md` and `docs/quickstart.md` (a draft until the first install in a fresh workspace), or open the repository in
  Claude Code or Codex and ask the agent to install the kit: the admin skill follows the same guide with you. `docs/admin-playbook.md`
  covers running the kit and rolling out changes, `docs/gaps.md` what it can't do yet, and `docs/evidence/` the verification behind each
  claim.
- **Developers** use the harnesses through `ug` and don't need this repository. On machines with MDM, the admin's MDM installs `ug`, the
  harnesses and the kit's files. Without MDM, a developer runs one command that installs them at the admin's versions and keeps them
  current: `docs/developers.md`, which the admin sends with the workspace's values (`docs/quickstart.md` step 8), and
  `docs/developer-machine.md`, everything the kit changes on their machine.

## What's in it

| Component | What it does | Where | Read |
|---|---|---|---|
| Gateway and models | Org model services behind Unity Gateway, with fallbacks and per-user rate limits; `EXECUTE` grants per principal; a kill switch that revokes them | `bundles/core`, `infra/terraform/workspace`, `config/<env>/kill-switch.json` | `docs/admin-playbook.md` section 3 |
| Coding-agent config | What `ug` gives every developer in the workspace: harnesses, models, MCP servers, skills. Terraform publishes it from a file | `config/<env>/coding-agent-config.json` | `docs/quickstart.md` step 4 |
| Developer machines | `ug` plus each harness's managed settings: routing, the MCP allowlist, the standard and strict policy tiers. The versions of `ug`, Claude Code, Codex and the Databricks CLI are pinned per environment in one file, which the eval Jobs follow; the MDM package installs them, or without MDM the kit's installer. Two ways onto machines: with MDM (Databricks' rollout, `ug configure --global` daily as root), or without MDM the installer, which each developer runs once and whose updater keeps the versions, the config and the policy files current | `policies/claude`, `policies/codex`, `config/<env>/client.json`, `clients/install.sh` | `docs/quickstart.md` step 8, `docs/developers.md`, `docs/harness-tiers.md` |
| Identities | Service principals the admin creates and Terraform grants: `cap-ci` deploys, `cap-probe` probes, `cap-eval` runs the evals, `cap-provisioning` (optional) configures MDM machines, `cap-image-publisher` (optional) pushes task images | `infra/terraform/workspace` | its README, "Identities" |
| Observability | Usage views over `system.ai_gateway.usage`; session views over the workspace's unified trace table, which logs every gateway request for any harness; the dashboard "Coding-agent gateway (T0)", five SQL alerts (shipped paused), a Genie space, scheduled probes, opt-in MLflow tracing for Claude Code | `bundles/telemetry`, `.github/workflows/probes.yml`, `policies/claude/tracing` | `docs/admin-playbook.md` section 4 |
| Evals | Offline, Harbor on Databricks: each trial in its own Sandbox, with the published config's MCP servers and skills. A nightly canary and after-change runs for Claude Code (Codex evals are paused: its trials measure the platform's Codex config), an advisory regression gate, an integrity scan for reward hacking with a human Review Queue, mechanical quality checks, the dashboard "Coding-agent evals" and drift alerts; graded by tests, no LLM judges. Customer tasks come from merged pull requests. Online, over developers' real sessions: the same tool rules (credential touches, loops, tool errors, denials), a daily human review queue, the cost per session and per done session, and two alerts | `bundles/evals`, `evals/harbor` | `docs/admin-playbook.md` section 7, `docs/customer-tasks.md` |
| Releases | Skills and MCP servers as versions: each candidate is measured on its component suite against the current version, then promoted from a staging workspace to production by pull request. A check keeps the config, the allowlists, the model services and their grants, and `skills/` in agreement, and every copy of a client version equal to `client.json` | `skills/`, `evals/harbor/suites/` (create `components/` there for your own component suites; the kit's examples are in `evals/kit-tests/`), `.github/workflows/config-check.yml` | `docs/admin-playbook.md` section 6 |
| Admin skill | An agent installs, changes and runs the kit with the admin: it asks the questions, explains each step, runs what an agent may (repository edits, read-only checks, writes as the admin after a yes) and prepares the rest for the admin to run (every secret, every `cap-ci` step). It covers the install, an eval suite built with the admin from the organization's own work, and every later change: models, harness lists, access, MCP servers, skills, tiers, tracing, kill switch, health, drift, evals, rotation, removal | `.agents/skills/kit-admin` (Claude Code reads `.claude/skills/kit-admin`, which points there); its component suite `evals/kit-tests/suites/components/kit-admin.yaml` (the kit's own dev only) | its `SKILL.md` |
| Command center | One read-only screen for the admin: the nightly canary, eval runs and reviews, what each bundle deployed and the CI history, each harness's models and who can call each service, gateway health, harness versions, sessions, secret expiry and what changed. A Databricks App that reads with the viewer's own rights | `bundles/admin` | its README |
| CI | Bundles (validate and plan on pull requests, deploy on merge), Terraform (apply the approved plan), policy acceptance tests, probes, task images, the config check | `.github/workflows/` | `docs/quickstart.md` step 2 |

## How it's built
- **Any harness:** every harness `ug` launches (Claude Code, Codex, Copilot CLI, Cursor Agent, Gemini CLI, OpenCode, Kilo, Pi) is governed as deeply as it allows. Claude Code and Codex have kit policy tiers and evals; the others are governed at the gateway (`docs/harness-tiers.md`).
- **No custom code:** configuration, IaC, CI workflows, SQL, skills and docs on managed Databricks services and open-source projects, used as they are. The code exceptions are `evals/harbor/`, which runs Harbor on Databricks and the online review Job, the command center's read-only UI (`bundles/admin/app`), and the developer installer for machines without MDM (`clients/install.sh`).
- **Nothing the kit deploys runs on an admin's laptop:** bundles, Terraform, Jobs and alerts live in Databricks, and CI runs in the adopter's CI. Developer machines run only the developer tools: `ug`, the harnesses and, without MDM, the installer's updater.
- **Telemetry stays in Databricks:** vendor telemetry is off in the kit's tools (Harbor's PostHog, Codex analytics and feedback); the equivalent goes to MLflow and Unity Catalog.

## Not built yet
- Cloud sessions and automations (the Isaac Web counterpart on Databricks Sandbox hosts; gaps 42 to 44).
- Gateway OTLP traces: the Unity Gateway trace path has never been turned on in the kit's tests; Claude Code traces come from the opt-in MLflow tracing tier.
- Publishing skills to Unity Catalog in the kit's own workspace (gap 41), and skills on MDM machines (gap 62).
- The full list, with what the kit does in the meantime: `docs/gaps.md`.

## Diagram
The diagram source is `docs/architecture.svg` (edit it directly). Re-export the PNG with headless Chrome:

```
chrome-headless-shell --headless --hide-scrollbars --window-size=2400,1650 --force-device-scale-factor=2 \
  --screenshot=docs/architecture.png "file://$PWD/docs/architecture.svg"
```
