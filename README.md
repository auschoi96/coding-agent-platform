# Coding-Agent Platform Kit

A reusable template that gives an enterprise the coding-agent experience Databricks gives its own engineers through Isaac, for any harness, governed end to end on Databricks.

![Architecture](docs/architecture.png)

- **Harnesses:** any harness `ug` launches (Claude Code, Codex, Copilot CLI, Cursor Agent, Gemini CLI, OpenCode, Kilo, Pi), governed to the depth each one supports. A harness counts as Isaac-grade when it passes Isaac's 14-item new-agent checklist.
- **Fleet control plane:** Unity Gateway (models, MCP services, skills, grants, rate limits, budgets, smart routing) plus the managed coding-agent config, rolled out with `ug`'s official MDM bootstrap.
- **Policy:** each harness's native managed settings, delivered as MDM configuration profiles on macOS and managed files on Linux. The kit never edits the keys `ug` owns.
- **Infrastructure as code:**
  - Terraform: SPs, grants, policies, and the coding-agent config (through the open-source `restful` provider).
  - DABs: UC, gateway, observability and skills-sync resources.
- **Cloud sessions and automations:** managed Omnigent on Databricks Sandbox hosts, the equivalent of Isaac Web, scheduled tasks and the Slack bot.
- **Evaluation:**
  - Harbor and `claude plugin eval` as runners, graded by the tasks' own tests, with fixed-rule integrity scans and mechanical quality checks (no LLM judges);
  - managed MLflow: a run per eval job, verifier rewards on the traces, and an evaluation dataset with a Review Queue for human review of suspicious trials;
  - a skill that turns merged pull requests into Harbor tasks (`evals/harbor/skills/task-from-pr`).
- **Observability:**
  - usage system tables;
  - OpenTelemetry traces through the Unity Gateway OTLP endpoint into Unity Catalog;
  - SQL alerts and dashboards;
  - scheduled probes;
  - `ug doctor` / `ug status` for debugging.
- **No custom code:** the kit is configuration, IaC, CI workflows, SQL, skills and docs on managed Databricks services and open-source projects. The one code exception is `evals/harbor/`, which runs Harbor evals on Databricks: a serverless Job orchestrates, and each trial runs in its own Databricks Sandbox. Gaps are tracked in a gap register.

Status: under construction. See `docs/` for the architecture, toolchain, and verification evidence, and `docs/admin-playbook.md` for running the kit (a draft covering what is built so far).

The diagram source is `docs/architecture.svg` (edit it directly). Re-export the PNG with headless Chrome:

```
chrome-headless-shell --headless --hide-scrollbars --window-size=2400,1650 --force-device-scale-factor=2 \
  --screenshot=docs/architecture.png "file://$PWD/docs/architecture.svg"
```
