---
name: kit-evals
description: Build, adjust and explain the coding-agent platform kit's evals for an organization's own use case, on behalf of a workspace
  admin. Use when an admin asks to make evals for what their coding agents do; to add eval tasks from their merged pull requests, a
  public benchmark, or their own MCP servers and skills; to weigh work types or change the gate's thresholds and anchors; to add, retire
  or recalibrate tasks; to change which suite the nightly and after-change runs use; or to read what an eval verdict means. Interviews the
  admin, picks task sources, writes the suite and its profile, and prepares the runs that prove and calibrate them.
---

# kit-evals (Claude Code entry point)

The skill lives in `.agents/skills/kit-evals/`, where Codex and other harnesses find it too. Read
`.agents/skills/kit-evals/SKILL.md` from the repository root and follow it; the files it names (`build.md`, `adjust.md`) are in the same
folder, and it builds on `.agents/skills/kit-admin/SKILL.md`. Keep the description above identical to that file's.
