# Coding-Agent Platform Kit

A reusable template that gives an enterprise the coding-agent experience Databricks gives its own engineers through Isaac, for any harness, governed end to end on Databricks.

![Architecture](docs/architecture.png)

## What's in it

| Component | What it does | Where | Read |
|---|---|---|---|
| Gateway and models | Org model services behind Unity Gateway, with fallbacks and per-user rate limits; `EXECUTE` grants per principal; a kill switch that revokes them | `bundles/core`, `infra/terraform/workspace`, `config/<env>/kill-switch.json` | `docs/admin-playbook.md` section 3 |
| Coding-agent config | What `ug` gives every developer in the workspace: harnesses, models, MCP servers, skills. Terraform publishes it from a file | `config/<env>/coding-agent-config.json` | `docs/quickstart.md` step 4 |
| Developer machines | `ug` plus each harness's managed settings: routing, the MCP allowlist, the standard and strict policy tiers. Two ways onto machines: with MDM (Databricks' rollout, `ug configure --global` daily as root) or without | `policies/claude`, `policies/codex` | `docs/quickstart.md` step 8, `docs/harness-tiers.md` |
| Identities | Service principals the admin creates and Terraform grants: `cap-ci` deploys, `cap-probe` probes, `cap-eval` runs the evals, `cap-provisioning` (optional) configures MDM machines, `cap-image-publisher` (optional) pushes task images | `infra/terraform/workspace` | its README, "Identities" |
| Observability | Usage views over `system.ai_gateway.usage`, the dashboard "Coding-agent gateway (T0)", five SQL alerts (shipped paused), a Genie space, scheduled probes, opt-in MLflow tracing for Claude Code | `bundles/telemetry`, `.github/workflows/probes.yml`, `policies/claude/tracing` | `docs/admin-playbook.md` section 4 |
| Evals | Harbor on Databricks: each trial in its own Sandbox. A nightly canary for Claude Code and Codex, an advisory regression gate, an integrity scan for reward hacking with a human Review Queue, mechanical quality checks, the dashboard "Coding-agent evals" and drift alerts; graded by tests, no LLM judges. Customer tasks come from merged pull requests | `bundles/evals`, `evals/harbor` | `docs/admin-playbook.md` section 7, `docs/customer-tasks.md` |
| Releases | Skills and MCP servers as versions: each candidate is measured on its component suite against the current version, then promoted from a staging workspace to production by pull request. A check keeps the config, the allowlists and `skills/` in agreement | `skills/`, `evals/harbor/suites/components`, `.github/workflows/config-check.yml` | `docs/admin-playbook.md` section 6 |
| CI | Bundles (validate and plan on pull requests, deploy on merge), Terraform (apply the approved plan), policy acceptance tests, probes, task images, the config check | `.github/workflows/` | `docs/quickstart.md` step 2 |

## How it's built
- **Any harness:** every harness `ug` launches (Claude Code, Codex, Copilot CLI, Cursor Agent, Gemini CLI, OpenCode, Kilo, Pi) is governed as deeply as it allows. Claude Code and Codex have kit policy tiers and evals; the others are governed at the gateway (`docs/harness-tiers.md`).
- **No custom code:** configuration, IaC, CI workflows, SQL, skills and docs on managed Databricks services and open-source projects, used as they are. The one code exception is `evals/harbor/`, which runs Harbor on Databricks.
- **Nothing the kit deploys runs on a laptop:** bundles, Terraform, Jobs and alerts live in Databricks, and CI runs in the adopter's CI.
- **Telemetry stays in Databricks:** vendor telemetry is off in the kit's tools (Harbor's PostHog, Codex analytics and feedback); the equivalent goes to MLflow and Unity Catalog.

## Not built yet
- Cloud sessions and automations (the Isaac Web counterpart on Databricks Sandbox hosts; gaps 42 to 44).
- Gateway OTLP traces: the Unity Gateway trace path has never been turned on in the kit's tests; Claude Code traces come from the opt-in MLflow tracing tier.
- Publishing skills to Unity Catalog in the kit's own workspace (gap 41), and skills on MDM machines (gap 62).
- The full list, with what the kit does in the meantime: `docs/gaps.md`.

## Start here
To install it, start with `docs/prerequisites.md` and `docs/quickstart.md` (a draft until the first install in a fresh workspace). `docs/admin-playbook.md` covers running the kit and rolling out changes, `docs/gaps.md` what it can't do yet, and `docs/evidence/` the verification behind each claim.

The diagram source is `docs/architecture.svg` (edit it directly). Re-export the PNG with headless Chrome:

```
chrome-headless-shell --headless --hide-scrollbars --window-size=2400,1650 --force-device-scale-factor=2 \
  --screenshot=docs/architecture.png "file://$PWD/docs/architecture.svg"
```
