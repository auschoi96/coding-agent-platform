---
name: kit-admin
description: Install the coding-agent platform kit in a Databricks workspace, or change and run an installed one, on behalf of a
  workspace admin. Use when an admin asks to set up, install or remove the kit; to set up or tune evals for what their own coding agents
  do (their tasks, work types, the suite the nightly and after-change runs use, or why a verdict came out as it did); to add, change or
  remove models; to choose which models each harness shows; to change who may use them; to add MCP servers or skills; to change policy
  tiers, tracing or other coding-agent settings; to kill or restore a model; or to check health, drift, eval results or expiring
  secrets. Interviews the admin, explains each step, runs what an agent may run, and gives the admin every other command to paste.
---

# kit-admin (Claude Code entry point)

The skill lives in `.agents/skills/kit-admin/`, where Codex and other harnesses find it too. Read
`.agents/skills/kit-admin/SKILL.md` from the repository root and follow it; the files it names (`install.md`, `evals.md`,
`evals-reference.md`, `evals-adjust.md`, `change.md`, `operate.md`) are in the same folder. Keep the description above identical to that
file's.
