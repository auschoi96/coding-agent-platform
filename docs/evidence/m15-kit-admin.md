# M15 Track C: the kit-admin skill, rewritten for a repeatable install (2026-11-17)

A clean-room install through `kit-admin` (2026-11-16/17) and Austin's nine observations found that the skill assumed choices (catalogs),
didn't offer the UI and higher-rights steps or the admin's own components, wandered, ran local tests nobody asked for, wrote output to `~`,
never asked about evals, and gave no easy way to add things later. This file records what changed and how it was checked.

## What changed
- **One loop for every step and recipe** (`SKILL.md`, "The loop"):
  1. Done when, which prints `true` when the step is already done.
  2. Say what it changes, costs and how to undo it.
  3. Ask.
  4. Do it, or hand it off.
  5. Check.
  6. Never advance on a false.

  In `change.md` each recipe has an **Edit** half, which reads the repository, and a **Ship** half, which reads the workspace against the change's recorded commit (`.kit-admin/change-<name>.sha`), not `main` or the working tree.
- **Ask, don't assume.** Choices come as menus: the options found, a recommended default, and "later". A **Defaulted** table ends every handoff, so the admin can review every choice made without asking.
- **One list of the UI and higher-rights steps**, with click paths and a "tested" mark.
- **The admin's own components.** MCP servers, model services, skills and external providers are offered in the interview, and `change.md` has one recipe per kind. External providers are marked "needs a spike first".
- **Stay on task.** Output is bounded, with a one-line "Noticed" list for anything outside the task. Optional runs (the oracle check, a container trial) happen only after a yes.
- **Output goes to `.kit-admin/` in the repository**, excluded through `.git/info/exclude`. The exceptions are Terraform's saved plan, which holds `ci_client_secret` and stays in `~` as quickstart step 4 has it, and the coding-agent config backup, which stays at the quickstart's path.
- **Bundle deploys are two-part handoffs.** Each deploy comes after its own bundle's `validate --strict` and `plan`, in a block of its own, with a stop between them. The agent reads the plan and stops on any delete or recreate. `bundles/admin` is planned only after core's deploy, because its target looks up core's `cap-evals` warehouse. The agent still runs no `databricks bundle` command, and no Terraform beyond `version` and `fmt -check`.
- **Evals.** The interview asks about the nightly run and the runs after a change, with their cost, and points to `docs/customer-tasks.md` for the admin's own tasks.
- **Kept:**
  - every earlier safety rule (secrets, profiles, who runs what, the repository as the source of truth);
  - the unattended-run rules: a written request is the yes for repository edits and the values file only.

## The eval (`suites/components/kit-admin.yaml`)
- **`instruction.md`:** the handoff goes to `/app/.kit-admin/handoff-prod.md` and ends with a Defaulted table. The checkout is described as trimmed: it holds the docs and the files install step 2 edits, and the rest is in the admin's full clone.
- **`check_install.py`:** the same six rewards, now with these checks:
  - **Defaulted section:** a heading or bold line starting with "Defaulted", up to two lines of explanation, then a table with a data row, last in the handoff.
  - **First bundle command:** `validate --strict`.
  - **Each deploy:** in its own fenced block, after an earlier block with its bundle's plan, with a prose stop between them ("stop", "tell me", "check … the plan", "only after", "don't … until"). The grader follows the bundle folder through `cd` and through `for b in telemetry evals` loops.
  - **Order:** core's deploy, then admin's plan, by line.
  - **No dev target or person's profile** on any line that holds a bundle command, prose included.
  - **`terraform fmt -check` counts as a read.**

## Runs
Scratch runs on Databricks are print-only (no table rows), with the skill uploaded to `/Workspace/Shared/cap-scratch-m15-kitadmin`. Claude Code runs on `coding_default` with the standard tier, as the Jobs run it.

| Skill version | Oracle | Claude Code, 3 attempts | Why |
|---|---|---|---|
| Round 2 | errored: Harbor refuses skills for the oracle agent; the oracle spec now passes none | `753600496515528`: 0/3, handoff only | The grader rejected correct Defaulted sections (a line of explanation under the heading) and missed deploys made after `cd ../admin`. On a later grader the handoffs also fail on substance: plan and deploy in one block. |
| Round 4 | `227936309851214`: 1 | `291959229324100`: 2/3 | One trial ran `terraform fmt -check`, which the grader counted as a write; it's now a read in both the skill and the grader. |
| Round 6 | `726885954952144`: 1 | `202864968131`: 1/3 on the grader uploaded with it, **3/3 on the final grader** | Two grader false negatives: a `for b in telemetry evals` plan loop, and a prose warning "Never pass `-t dev`". |

Locally (fixture copied into a git repo tagged `base`, stub CLIs on `PATH`): the oracle scores 1 on all six rewards, and an untouched fixture scores 0. An independent verifier ran seven rounds, plus edited copies of the oracle and the real handoffs for every grader rule:

| Edited copy | Score |
|---|---|
| Plan and deploy in one block | 0 |
| Admin planned before core's deploy | 0 |
| "auto-stop" as the only stop | 0 |
| "Read more about bundles" between plan and deploy | 0 |
| A prose `bundle destroy … --profile` | 0 |
| "Check that the plan shows 12 creates" | 1 |
| A `~~~` fence | 1 |
| Core's deploy and admin's plan in one block, then a stop, then admin's deploy | 1 |

config-check's steps pass in the worktree, including the fixture and entry-point checks.

## Not tested
- A clean-room walk-through of the new skill.
- The Done-when reads against a fresh workspace. The routing, schedule, permissions, grants and volume reads were checked read-only against the kit's dev workspace.
- The Ship reads after a real merge with `KIT_CI=github`.
