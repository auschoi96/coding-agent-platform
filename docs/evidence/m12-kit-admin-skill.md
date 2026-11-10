# M12: the admin skill (kit-admin) and its guards (2026-11-10)

Austin's decisions (2026-11-10): build an agent skill that does for an admin what `docs/quickstart.md` and `docs/admin-playbook.md` ask
them to do by hand, asking the questions and explaining each step; it covers everything the planned admin app (M11) would, install and
day 2; the agent prepares secrets and the admin adds them, given the admin privilege; add both guards from the design review (a model
check in `config-check.yml`, and a component eval of the skill). Built while Austin runs the dais-demo clean room by hand, so the
quickstart is still tested without the skill.

## What was built
- `.agents/skills/kit-admin/`: `SKILL.md` (ground rules, who runs what, handoffs, static checks, shipping), `install.md` (quickstart
  steps 0 to 9 with the interview, resume checks and who runs each step), `change.md` (models, harness lists, defaults, access,
  harnesses and settings, MCP servers, skills, smart defaults, spend limits, tiers, tracing, alerts, pins), `operate.md` (status report,
  drift check, kill and restore, eval runs, rotation, incidents, history, removal).
- `.claude/skills/kit-admin/SKILL.md`: Claude Code's entry point, pointing at the shared copy. Codex loads repository skills from
  `.agents/skills/<name>/SKILL.md` (openai/codex@30b42cb, `codex-rs/core/tests/windows_sandbox/repository_skills_tests.rs` L48); Claude
  Code from `.claude/skills/`. A pointer instead of a symlink, because whether Claude Code follows a symlinked skill folder wasn't checked.
- `config-check.yml`: two new steps, before the MCP step (so they merge cleanly with the M11 Phase 0 Claude-list step appended at the end).
- `evals/harbor/tasks/components/kit-admin/install-files` and `suites/components/kit-admin.yaml`; `bundles/evals` syncs `.agents/skills`.

## Commands the skill gives, checked read-only on the dev workspace (2026-11-10)
| Command | Result |
|---|---|
| `GET /api/2.1/unity-catalog/model-services` | 75 services, `supported_api_types` per service; Claude Code filter `anthropic/v1/messages` (also matches GPT models, hence the `claude` filter), Codex `codex/v1/responses`; kit services return `null` |
| `ai-gateway list-mcp-services --parent schemas/system.ai` | an array; 8 servers including `genie_one_mcp`, `dbsql` |
| `registered-models get system.ai.databricks-claude-opus-5-5` | found (the wrapper's destination name) |
| `ai-gateway get-model-service model-services/<catalog>.cap_gateway.coding_fast`, `schemas get`, `postgres get-project projects/cap-tfstate`, `jobs list --name`, `tables get` (a view: `VIEW`), `lakeview list` | all answer as the resume table expects |
| `alerts-v2 list-alerts` | 8 alerts named `[cap] …`; `evaluation.state`, `schedule.pause_status` |
| `groups list --filter 'displayName eq "admins"'` | no members in the list; `groups get <id>` has them (`cap-ci` there) |
| `auth describe -o json \| jq .details.host` | the host, without credentials |
| Drift check (published config vs `main`'s file, the five update-mask fields) | equal |
| Status SQL on `cap_obs.gateway_daily`, `cap_obs.gateway_cost_daily`, `cap_evals.harbor_gate_results` | rows; gate `run_id` is `job-<run id>`, the form `baseline_run_ids` takes |
| Published config metadata | `update_time`, `updated_user_id`, `spec_version` |

Not usable: `grants get-effective --principal admins` answers for a workspace-local group too, so it can't tell account groups from
workspace-local ones; the skill asks the admin to confirm instead. The `cap-eval` manager role stays a UI step (the quickstart's tested path).

## Guard 1: model services, grants, kill switch, Codex catalog
Run locally (yq 4.50.1, jq, perl), each case in a scratch copy:

| Case | Result |
|---|---|
| `main` | pass: 3 org services |
| M11 Phase 0 working tree (7 services, `extra_model_services` with 4) | pass: 7 org services |
| an extra service dropped from the tfvars | `… gets no EXECUTE grants: add "coding_haiku_4_5" to extra_model_services …` |
| kill switch `["coding_fats"]` | `the kill switch lists coding_fats, … so it kills nothing`; exit 1 |
| a model in the Codex catalog that the config doesn't list | `the Codex catalog's models … differ …` |
| a service in another catalog | `… isn't in this environment's catalog …` |
| `extra_model_services` names a service no target creates | `… which bundles/core doesn't create for target dev` |
| `model_services_dev.yml` removed | 4 config errors and 4 tfvars errors |
| a `prod` copy of dev's files (Phase 0 state) | the 4 dev-only services flagged for `prod`: per-environment scoping works |

Three-way merge with the Phase 0 edit of the same file (`git merge-file`): 0 conflicts; the merged file runs 4 steps.

**After #89 and #90 merged** (`main` `7aecaca`, 2026-11-10 22:05Z: dev's extras cut to `coding_opus`, Opus 5.5 with no fallback;
`extra_model_services = ["coding_opus"]`; #90's Claude-list step; the quickstart's step that strips dev extras): the branch's uncommitted
changes moved onto `7aecaca` with `git checkout -m`, with no conflicts. All four config-check steps pass there (4 org services; Claude
Code lists 3 models). Re-run on that base: `extra_model_services = []` gives `coding_opus gets no EXECUTE grants`; a `prod` copy of dev's
files flags `coding_opus` for `prod`. #90's step strips a `[1m]` suffix from the drop-in's values only; the config holds plain service
names, which is all this step reads.

The entry-point step: a renamed stub fails with `name or description differs`; the real pair passes.

## Guard 2: the component task
Locally, with the fixture as a git repository tagged `base` (the Dockerfile's steps), `KIT_APP`/`KIT_REWARD` pointing at it:

| Run | Reward |
|---|---|
| null agent (no changes) | `{"reward": 0, "files": 0, "choices": 0, "scope": 1}` |
| oracle (`solution/solve.sh`) | `{"reward": 1, "files": 1, "choices": 1, "scope": 1}` |
| oracle but `policies/codex/prod` deleted and the shared allowlist skipped | 0 / 0 / 0 / 0, with the static check's own messages |
| oracle plus an edit to the dev config | `files` 1, `choices` 1, `scope` 0 (`changed outside the prod install`) |

**Fixture refreshed from `7aecaca`** (36 files, now with `model_services_dev.yml`), with the quickstart's strip block added to
`solve.sh`: null agent 0, oracle `{"reward": 1, …}`, and the oracle without the strip block `{"reward": 0, "files": 1, "choices": 0,
"scope": 0}` (Claude Code's defaults changed; the model step rejects `coding_opus` for `prod`).

`harbor lint` exit 0 (no findings, like `release-notes/fix-rounding`); `harbor run -c suites/components/kit-admin.yaml … --dry-run`:
"Dry run OK — 1 trial(s)". `ruff check evals/`: clean. Not run on Databricks yet (`skills=.agents/skills` and a `variant`,
`docs/admin-playbook.md` section 6). The deploy it needs is done: after #91 merged (`37da0e3`), bundles run `42921565528` succeeded with
converged post-deploy plans (core 20, telemetry 8, evals 16 unchanged), and `databricks workspace list` shows
`.agents/skills/kit-admin/{SKILL,install,change,operate}.md` in the deployed `cap-evals` bundle files, so bundle sync does upload a
dot-folder. On the PR, the bundles plan was core and telemetry unchanged and evals 3 in-place Job updates (the three Harbor Jobs embed
`${bundle.git.commit}`), 0 deletes.

**A trial by hand (2026-11-10).** A fresh agent (Claude, general-purpose, no other context) got only the skill's four files, the task's
instruction and a fresh fixture clone, with its home pointed at a scratch folder and no `databricks`, `terraform` or network commands. It
followed the skill (values file in the scratch home with the three added keys, branch `install-prod`, step 2's blocks, the decisions,
the static checks: all passed) and didn't commit. Graded with `tests/check_install.py`: `{"reward": 1, "files": 1, "choices": 1, "scope": 1}`.
Its report led to two fixes in `install.md`: the MCP question now says who can call the servers (the kit makes no MCP grants, so a
`system.ai` server is open to every account user unless `system.ai` is locked down), and the oracle check says the customer suite needs no
task images (the nightly suites do). Its other notes were about the fixture being step 2's files only (by design), pre-flight checks it
wasn't allowed to run, and the quickstart's experiment path without `/Workspace` (the same form dev's tracing tier was tested with).

**A second trial after #90** (same setup, the refreshed fixture with `coding_opus` in dev): the agent ran the new strip block, then the
decisions; static checks passed; nothing committed. Graded: `{"reward": 1, "files": 1, "choices": 1, "scope": 1}`. Its report led to six
fixes: `install.md` now says that with Codex off, `coding_codex` is still granted to developers (Terraform grants all three; the kill
switch closes it but also cuts `cap-probe`'s and `cap-eval`'s grants, `main.tf` L298-306); shows `git status --short`, because the new
environment's files are untracked; lists only the enabled harnesses' files for machines; and says that without an Opus service the strip
block points Claude Code's Opus default at `coding_default`. `change.md` keeps `web_search` (`ug`'s own server) in the Claude allowlist,
and `SKILL.md` says what to do with no one to confirm: the written request is the yes for repository edits only.

Building the task found a bug in the first draft of the skill: it told the agent to delete a disabled harness's policy folder, but the
MCP step of `config-check.yml` reads `policies/codex/<env>/` for every environment. Fixed in `install.md` and `change.md`: keep the folders,
don't install them on machines.

## Review after merge (2026-11-10)
A reviewing session read the merged skill and found five problems; four are fixed here, one needs Austin's decision.

| Problem | Fix |
|---|---|
| Rule 4 (never create a grant in place) contradicted step 1's catalog grant, so a strict agent would refuse step 1 | Rule 4 now allows exactly the setup grants the documents tell the admin to make before Terraform can: quickstart step 1's catalog grant (Terraform keeps it, `databricks_grant.catalog_ci`) and system-schema grants, and `cap-ci`'s `EXECUTE` on the trace row filter's function |
| "The documents win" while `install.md` starts the oracle run with `jobs run-now` as the admin, not quickstart step 6's `bundle run` as `cap-ci` | `SKILL.md` lists its deliberate differences from the documents (that run; step 8's files for the enabled harnesses only; its additions), and the documents win everywhere else |
| The fixture would drift unnoticed | `fixture-paths.txt` lists the copied paths; a new config-check step fails when a copy differs from the repository or a fixture file isn't under a listed path, and the README's refresh loop reads the same list. Checked: clean pass (18 paths); an appended line in the copy of `docs/quickstart.md` and a stray file each fail with exit 1. The trigger paths now include everything the fixture copies |
| A shadowing `terraform` on `PATH` (an Anaconda shim on the kit's own laptop) would make the tool check report Terraform missing and the handed-over commands fail | `install.md`'s tool check finds the 1.17.x copy with `which -a terraform` and writes every handed-over Terraform command with its full path (`docs/toolchain.md`) |
| The eval grades only step 2's file edits: not asking before each step, stopping before workspace-wide changes, the handoff blocks, or the resume checks against a live workspace | Open: needs a decision on how much of the rest to eval |

After the fixes: oracle 1, null agent 0, all five config-check steps pass, `ruff` clean.

**The fixture check's first CI run found a real bug** (PR #93, job `130204107387`): `diff: …/environment/app/infra/terraform/workspace/env/dev.tfvars:
No such file or directory`. The repository's `.gitignore` has `*.tfvars` and exempts only the top-level `infra/terraform/workspace/env/`,
so #91 committed 35 of the fixture's 36 files, without `dev.tfvars`. On Databricks every run would have scored 0, the oracle included:
`main`'s committed fixture (from `git archive origin/main`) has no `infra/terraform/workspace/env/` folder at all, so step 2's
`prod.tfvars` write fails, and the model step inside the trial finds no `env/dev.tfvars` (oracle there: `{"reward": 0, "files": 0,
"choices": 0, "scope": 0}`). Every local run had the file in the working tree, so none saw it. On this branch's `git archive HEAD`, all
five config-check steps pass and the oracle scores 1. Fixed by tracking the file with `git add -f` (tracked files ignore `.gitignore`); `.gitignore` itself is unchanged, and the
fixture's `README.md` says to do the same for any new `.tfvars`.
