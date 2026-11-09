# Coding-Agent Platform Kit

A reusable template that gives an enterprise the coding-agent experience Databricks gives its own engineers through Isaac, for any harness, governed end to end on Databricks.

![Architecture](docs/architecture.png)

- **Harnesses:** any harness `ug` launches (Claude Code, Codex, Copilot CLI, Cursor Agent, Gemini CLI, OpenCode, Kilo, Pi), governed to the depth each one supports (`docs/harness-tiers.md`). A harness counts as Isaac-grade when it passes Isaac's 14-item new-agent checklist.
- **Fleet control plane:** Unity Gateway (models, MCP services, skills, grants, rate limits, budgets, smart routing) plus the managed coding-agent config. Two ways onto developer machines (`docs/quickstart.md` step 8): with MDM, Databricks' rollout, where a daily MDM policy runs `ug configure --global` as root with a read-only provisioning SP, so a published config change reaches every device the next day; without MDM, the kit's managed files plus a per-user `ug`.
- **Policy:** each harness's native managed settings, installed as managed files (`policies/claude`, `policies/codex`). The kit never edits the keys `ug` owns.
- **Infrastructure as code:**
  - Terraform: SPs, grants, policies, and the coding-agent config (through the open-source `restful` provider).
  - DABs: UC, gateway, observability and skills-sync resources.
- **Cloud sessions and automations (optional, not built):** managed Omnigent on Databricks Sandbox hosts would be the equivalent of Isaac Web, scheduled tasks and the Slack bot; it has no automations yet (gaps 42 to 44).
- **Evaluation:**
  - Harbor as the runner, graded by the tasks' own tests, with fixed-rule integrity scans and mechanical quality checks (no LLM judges);
  - managed MLflow: a run per eval job, verifier rewards on the traces, and an evaluation dataset with a Review Queue for human review of suspicious trials;
  - a skill that turns merged pull requests into Harbor tasks (`evals/harbor/skills/task-from-pr`).
- **Observability:**
  - usage system tables;
  - OpenTelemetry traces through the Unity Gateway OTLP endpoint into Unity Catalog;
  - SQL alerts and dashboards;
  - scheduled probes;
  - `ug doctor` / `ug status` for debugging.
- **No custom code:** the kit is configuration, IaC, CI workflows, SQL, skills and docs on managed Databricks services and open-source projects. The one code exception is `evals/harbor/`, which runs Harbor evals on Databricks: a serverless Job orchestrates, and each trial runs in its own Databricks Sandbox. Known gaps are in `docs/gaps.md`.

Status: under construction. To install it, start with `docs/prerequisites.md` and `docs/quickstart.md` (a draft until the first install in a fresh workspace). `docs/admin-playbook.md` covers running the kit, `docs/gaps.md` what it can't do yet, and `docs/evidence/` the verification behind each claim.

The diagram source is `docs/architecture.svg` (edit it directly). Re-export the PNG with headless Chrome:

```
chrome-headless-shell --headless --hide-scrollbars --window-size=2400,1650 --force-device-scale-factor=2 \
  --screenshot=docs/architecture.png "file://$PWD/docs/architecture.svg"
```
