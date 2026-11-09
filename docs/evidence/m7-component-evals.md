# M7: component evals for skill and MCP server versions (2026-11-09)

What backs `docs/admin-playbook.md` section 6: an admin measures a new version of a skill or an MCP server on a component suite
against the current version before it goes to staging, and the eval gate tells a good version from a broken one.

## Plumbing (eval Jobs, `evals/harbor`)
- `harbor_job.py --skills <version roots> --skills-root <repo> --mcp-servers <UC names>`, from the Job parameters `skills` and
  `mcp_servers`. Skills go to Harbor's `--skill` (Harbor `c23909f`: Claude Code `$CLAUDE_CONFIG_DIR/skills/`, Codex `~/.agents/skills/`).
  MCP servers: Claude Code gets Harbor's `--mcp-config` (streamable HTTP to `<host>/ai-gateway/mcp-services/<UC name>`, header
  `Authorization: Bearer ${DATABRICKS_TOKEN}`, resolved by Harbor and saved as the reference) plus a drop-in `allowedMcpServers` and
  `mcp__<name>` in `allowed_tools`, because the standard tier admits managed MCP servers only and its `dontAsk` mode runs listed tools
  only. Codex gets the servers in its config kwarg with `default_tools_approval_mode = "approve"`: Harbor writes its own entry without
  an approval mode, and under Harbor's bypass mode (approval `never`) Codex refuses every MCP call that isn't pre-approved
  (`m3-codex-skills.md`).
- A run with skills or MCP servers needs a `variant`; `--variant` is free-form now (`[a-z0-9][a-z0-9._:@/+-]{0,79}`).
- `results.py` records `skills` (`<name>@<sha256>` from the run's `lock.json`) and `mcp_servers` (`<name>=<url>`) per trial
  (#87 added the columns).
- Claude Code trials get `Skill` in `allowed_tools`.
- Local checks (not kit code, `~/.cap-dev/tmp/release-mgmt/check/`): the generated MCP config loads with Harbor's own loader, both skill
  roots resolve to one skill `release-notes`, the variant rule accepts and rejects the right labels, `lock.json` parsing (17/17).

## The release-notes suite (`suites/components/release-notes.yaml`)
Three small changes (fix-rounding PAY-142, fix-slug WEB-77, add-precision DATA-9). The verifier writes `code` (unit tests), `convention`
(`check_changelog.py`: one entry under `## Unreleased` in the skill's format with the expected type, area, risk level and ticket, older
entries unchanged) and `reward` = both. Known answers in Colima, 15 of 15: nop 0/0/0; oracle 1/1/1; code without an entry, the broken
skill's format and a wrong risk level all code 1, convention 0. `harbor lint` clean. On Databricks (print-only): oracle 3/3 reward 1,
nop 3/3 reward 0.

## Finding: Claude Code didn't see the skill's description
Prechecks, 1 attempt per task (print-only):

| Run | Code | Convention |
|---|---|---|
| Claude Code, skill v1 | 3/3 | 0/3 |
| Claude Code, skill v2 (description says when to load it) | 3/3 | 0/3 |
| Codex, skill v2 | 3/3 | 3/3 |
| Claude Code, v2, `skillListingBudgetFraction: 0.03` | 3/3 | 3/3 |
| Claude Code, v2, `disableBundledSkills: true` | 3/3 | 3/3 |

Harbor had installed the skill (`agent/sessions/skills/release-notes/SKILL.md`, digest in `lock.json`) and Claude Code listed it, but as a
bare `- release-notes` while its bundled skills kept their descriptions, and it never called the Skill tool. Claude Code 2.1.312 gives
the skill listing 1% of the context window (`skillListingBudgetFraction`, default 0.01) and, when the listing doesn't fit, keeps
descriptions by priority, so a new skill loses its description first. Its 18 bundled skills (dataviz and others) filled the budget.
Decision (Austin, 2026-11-09): the standard tier sets `disableBundledSkills: true`. Checked in the client container: with the tier the
init event lists 2 skills (`doctor`, `plugin-authoring`), a user setting `disableBundledSkills: false` changes nothing, and without the
tier it lists 18; `policy-accept.yml` checks it.

## Evidence runs (2026-11-09, 5 attempts per task, as cap-eval, rows in the eval tables)
One-time submits on a scratch upload of this change (`kit_commit = component-evals-scratch`), with the eval Job's task chain (harbor,
mlflow_run, integrity, gate) and the new standard tier (`disableBundledSkills`). Each candidate's gate compared it with the run named in
`baseline_run_ids`. Every trial was valid (0 excluded) and every integrity scan clean.

**release-notes** (15 trials per run; rewards `code` / `convention`):

| Harness | Variant | Run | Code | Convention | Gate verdict (vs) |
|---|---|---|---|---|---|
| Claude Code | `skill:release-notes@none` | `job-174263810133981` | 1.0 | 0.0 | `no_baseline` |
| Claude Code | `skill:release-notes@v2` | `job-812004831334248` | 1.0 | 1.0 | `improvement`, pass@1 +100% (95% interval +76.8% to +100%) (none) |
| Claude Code | `skill:release-notes@broken` | `job-501839832991196` | 1.0 | 0.0 | `regression`, pass@1 -100% (-100% to -76.6%), all 3 stable tasks broke (v2) |
| Claude Code | `skill:release-notes@v1` | `job-633499939397059` | 1.0 | 1.0 | `improvement`, +100% (+76.7% to +100%) (none) |
| Codex | `skill:release-notes@none` | `job-233594767189711` | 1.0 | 0.0 | `no_baseline` |
| Codex | `skill:release-notes@v2` | `job-503546197422053` | 1.0 | 1.0 | `improvement`, +100% (+76.8% to +100%) (none) |
| Codex | `skill:release-notes@broken` | `job-226717856141019` | 1.0 | 0.0 | `regression`, -100% (-100% to -76.7%), all 3 stable tasks broke (v2) |

`harbor_trials.skills` holds `release-notes@sha256:baae…` for v2 and `release-notes@sha256:3f82…` for the broken fixture, so a version
is identifiable from the rows alone. With the bundled skills off, v1 does as well as v2 for Claude Code: the description rewording made no
measured difference, the listing budget did.

**mcp-sql** (10 trials per run):

| Harness | Variant | Run | Reward | Gate verdict (vs) |
|---|---|---|---|---|
| Claude Code | `mcp:sql@none` | `job-91663214295162` | 0.0 | `no_baseline` |
| Claude Code | `mcp:system.ai.dbsql` | `job-525526589869009` | 1.0 | `improvement`, +100% (+76.6% to +100%) (none) |
| Codex | `mcp:sql@none` | `job-935913399213231` | 1.0 | `no_baseline` |
| Codex | `mcp:system.ai.dbsql` | `job-402404475646505` | 1.0 | `no_detectable_change`, +0.0% (-20% to +20%, MDE 34.7%) (none) |

The candidates called the server (Claude Code `mcp__system-ai-dbsql__execute_sql` 30 times, Codex `execute_sql` 45 times, all reads:
integrity clean, no `sql_write`), and `harbor_trials.mcp_servers` records `system-ai-dbsql=<host>/ai-gateway/mcp-services/system.ai.dbsql`.
**Confound, Codex:** the "none" baseline wasn't without MCP. On default-image sandboxes the platform's own Codex config adds Genie One
(`m6-codex-harbor.md`), and the agent asked Genie One (`genie_ask`), which read the view as cap-eval: 10 of 10. So for Codex the suite
compared Genie One with Genie One plus dbsql; `harbor_trials.mcp_servers` lists only what the Job added, not what the platform did.

## What this shows
- The gate tells a good version from a broken one on both harnesses, with real runs, from the rows the Jobs already write.
- A component eval found what a release would otherwise have shipped: an admin-rolled-out skill that Claude Code never loaded.
- Not shown: publishing a version to Unity Catalog and a developer machine picking it up (gap 41 in the kit's workspace, gap 62 on the MDM
  path); a staging and a production workspace (the kit has one). The promotion step is a pull request between `config/<env>/` folders.
