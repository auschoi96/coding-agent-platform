# Coding-Agent Platform Kit

A reusable template for rolling out coding harnesses (Claude Code, Codex, Pi, and others) across an enterprise, governed end to end on Databricks. The design is modeled on Databricks' internal Isaac platform.

![Architecture](docs/architecture.png)

- **Fleet control plane:** Unity Gateway (models, MCP services, skills, grants, rate limits, budgets) plus the managed coding-agent config, distributed to machines by an MDM bootstrap that runs `ug configure`.
- **Policy:** each harness's native managed files (Claude Code `managed-settings.d/` drop-ins, Codex `requirements.toml`, Gemini system settings), written by the kit alongside the files `ug` owns.
- **Infrastructure as code:** DABs for workspace resources, Terraform for account resources, `capctl` for the REST-only coding-agent config.
- **Evaluation:** MLflow (routing evals, task suites, session judges, judge alignment) with a CI eval gate.
- **Observability:** usage system tables, trace ingestion, SLOs and alerts, synthetic probes, and debugging tools.

Status: under construction. See `docs/` for the architecture, toolchain, and verification evidence.

Regenerate the diagram with `python3 scripts/render_architecture.py`.
