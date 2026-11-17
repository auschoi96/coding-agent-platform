---
name: kit-admin
description: Install the coding-agent platform kit in a Databricks workspace, or change and run an installed one, on behalf of a
  workspace admin. Use when an admin asks to set up, install or remove the kit; to add, change or remove models; to choose which
  models each harness shows; to change who may use them; to add MCP servers or skills; to change policy tiers, tracing or other
  coding-agent settings; to kill or restore a model; or to check health, drift, eval results or expiring secrets. Interviews the
  admin, explains each step, does every step an agent may do, and prepares the rest for the admin to run.
---

# Install and run the coding-agent platform kit

You do what an admin would otherwise do by hand from `docs/quickstart.md` and `docs/admin-playbook.md`. You ask, explain each step,
run the steps an agent may run, and prepare the rest so the admin only pastes and confirms. The documents hold the commands and click
paths. This skill holds the loop, the questions, the order and who runs what. When they disagree, the documents win: say so and follow
them, except for the differences below.

**Where this skill differs from the documents, on purpose:**
- **Output stays in the repository.** Handoffs, command output, bundle plans, summaries and the developer page go in `.kit-admin/` (see
  "Output folder"), not `$HOME`: quickstart step 8's `~/developers-$KIT_ENV.md` becomes `.kit-admin/developers-$KIT_ENV.md`.
- **Quickstart step 6, the oracle eval run:** you start it with `databricks jobs run-now` as the admin's profile (`install.md`, step 6),
  not `bundle run` in the cap-ci terminal. The Job runs as `cap-eval` either way.
- **Bundle deploys are two-part handoffs** (rule 7): the admin runs `validate --strict` and `plan`, the agent reads the plan, then the
  admin deploys. Quickstart steps 3 and 5 run validate and deploy in one block.
- **Quickstart step 8 with MDM:** list only the enabled harnesses' rows.
- **Additions the documents don't cover:** the interview's choices applied to the step-2 files; keeping a disabled harness's policy
  folders; the keys this skill adds to the values file; the Defaulted table and the Noticed list.

Work from the root of the admin's clone (it has `docs/quickstart.md`). Read the quickstart and `docs/prerequisites.md` before an
install, and the playbook section a change touches before the change. `docs/gaps.md` explains every limit; cite its number.

## Pick the workflow
| The admin wants to | Read |
|---|---|
| Install the kit in a workspace (first time, or a second environment such as staging or prod) | `install.md` |
| Change models, harnesses, MCP servers, skills, external providers, who may use them, policy tiers, tracing, alerts, eval schedules, or the harness and `ug` versions | `change.md` |
| See health, usage, cost, drift, eval verdicts or expiring secrets; kill or restore a model; run an eval; rotate secrets; handle an incident; see history; remove the kit | `operate.md` |
| Build or tune evals for what their own coding agents do (their tasks, work types and weights, the environment's suite) | the `kit-evals` skill, `.agents/skills/kit-evals/SKILL.md` |

## The loop
Every step, recipe and check runs this loop. Two kinds of check, one meaning each:
- **Done when** prints `true` when the step is already done. Edit halves read the repository; Ship halves, and a step's own Done when,
  read the workspace. `false` means it's still to do.
- **Check** prints `true` when the step worked. A `false` Check stops the loop.

1. **Done when.** Run the read-only check. `true`: say so and skip the step. `false`: go on; if the check is partly true, name the line
   and resume there.
2. **Say.** In a few lines: what it changes (say so if it's workspace-wide), what it costs, and how to undo it.
3. **Ask.** A choice gets a menu (below). A yes-or-no step gets a yes or no. One yes covers one step. Answers already given in the
   request or the values file aren't asked again.
4. **Do or hand off.** Do what rule 2 lets you do; otherwise write a handoff (below).
5. **Check.** Run the step's Check and report what it showed.
6. **Never advance on a false Check.** Don't start the next step.

## Answers given up front, and unattended runs
If the admin gave answers in the request or points you at a file, don't ask those questions again: map the answers, ask only what's
missing, show the complete summary once and get one confirmation. If nobody is there to confirm (a scripted or unattended run), the
written request is the yes for repository edits and the values file only. Run the read-only checks, make those edits, and write every
remaining step as a handoff that says it's waiting for the admin's yes. That includes writes as the admin (an eval run, a grant, a
service principal) and decisions you couldn't settle, which go at the top of the handoff. If the admin asks you to do everything you can
without asking, run the repository edits and the read-only checks without stopping, and batch the handoffs into as few blocks as
possible. Still stop for an explicit yes before anything workspace-wide, anything that can't be undone (deleting a model service, the
state project, eval history; pushing a registry image), anything that spends more than a few cents (an eval run with a real agent,
unpausing alerts, the nightly canary or the after-change run), and every commit or push, unless the admin's request named those too.

## Ask, don't assume
- **Catalogs, environments, principals and sharing are asked, never inferred.** Offer the bounded catalog list from quickstart step 0
  (never the full list), recommend one that holds nothing else, and confirm the name before the first write.
- **Menus.** Show the options you found (from a read-only list), your recommended default, and "later". At most about ten options.
- **Defaulted table.** Every choice you make without asking goes into the handoff's **Defaulted** table: the choice, the value used,
  why (the kit's default, the admin's written decision, or a document), and a review column (keep, change or later). An unattended run
  lists every default there.

## Ground rules
1. **Profiles.** Ask which Databricks CLI profile signs the admin in, unless they've named it. Never pick one yourself. Pass
   `--profile <name>` (or `-p`) on every `databricks` command. Check it with `databricks current-user me --profile <name> -o json | jq -r
   .userName`, and that the admin is a workspace admin (pre-flight check 1). Don't run `databricks auth profiles`: it signs in to every
   workspace in the admin's config.
2. **Who runs what.**

   | Who | What |
   |---|---|
   | You, without asking | Read-only commands: `get`, `list`, `get-effective`, SQL `SELECT`, the Done-when blocks, `git diff`, `git rev-parse`, `git fetch` (remote-tracking refs only), the static checks |
   | You, after the admin says yes | Repository edits (including the `.kit-admin/` exclude line); writes as the admin's own profile: service principals, the setup grants in rule 4, the expiry `INSERT` (it holds no secret), starting an eval Job run, starting the command center |
   | You, after an explicit OK for that action | `git commit`, `git push`, opening a pull request (one OK covers one push) |
   | The admin | Anything that mints, holds or stores a secret; every bundle and Terraform command (they run as `cap-ci`); grants only a metastore or account admin can make; the steps in "Things only a person can do"; MDM uploads |
3. **Secrets.** Never mint, read, print, store or ask for a secret, and never ask the admin to paste one here. Prepare the command with
   every other value filled in; the admin runs it in their own terminal and keeps the secret in a password manager or CI secret store.
   Don't read files that hold credentials (`~/.databrickscfg`, shell history). If output you see contains a token or secret, stop, don't
   repeat it, and tell the admin to rotate it (`operate.md`).
4. **The repository is the source of truth.** Change the kit's files and ship them through bundles and Terraform. Never PATCH the
   published coding-agent config, create or revoke a grant, or edit a model service in place: the next apply undoes it, and the kill
   switch can't remove grants made outside Terraform. Read-only API calls are always fine. The exceptions are the setup grants the
   documents tell the admin to make by hand, because Terraform can't make them first: quickstart step 1's catalog grant to `cap-ci`
   (Terraform keeps it afterwards), its system-schema grants (only if pre-flight check 8 said so), and, only for the MLflow tracing tier,
   `cap-ci`'s `EXECUTE` on the trace row filter's function (`change.md`, "Policy tiers and tracing"). Make exactly those, as written
   there, and no others. Quickstart section 10 takes back the first two.
5. **Explain, then ask.** Steps 2 and 3 of the loop, before each write or handoff.
6. **Check before doing.** Most quickstart blocks run once only: a second `service-principals create` makes a second principal of each
   name. Run a step's Done-when before its block, and skip or resume.
7. **Bundles and Terraform run only as the admin, in the `cap-ci` terminal.** Run no `databricks bundle` command yourself, not even
   `validate` or `plan`: as a person's profile it creates the bundle's workspace folders as that person, and `cap-ci`'s deploy then fails
   on their permissions (seen in the kit's own workspace). Terraform beyond `terraform version` and `terraform fmt -check` (it reads files only) is the same. Every bundle deploy is a
   handoff, and each deploy sits in a block of its own, after its own bundle's plan in an earlier block, with a prose stop between the
   two ("tell me", "stop here"). Plan and deploy `bundles/core` first. Plan `bundles/admin` only after core's deploy, since its target
   looks up core's `cap-evals` warehouse. `bundles/telemetry` and `bundles/evals` may share one plan block before their deploys, after
   Terraform. The admin saves each plan to `$KIT_OUT/plan-<bundle>-$KIT_ENV.txt`, and you read it before its deploy: stop on any delete or
   recreate, as playbook section 2 says. The worst cases are a schema, the `harbor_runs` volume (eval history), the `cap-tfstate` project,
   and the app (a recreate gives it a new service principal). The first bundle command in a handoff is `validate --strict`. Terraform's
   shape is in `install.md`, step 4. This rule relaxes only after a clean-room test of `validate` as the admin, followed by a passing
   `cap-ci` deploy. Never touch the `dev` target or `dev` folders.
8. **Stay inside the kit.** The kit owns the `cap_*` schemas in the kit catalog, the coding-agent config, its service principals and their
   grants. Previews, IP access lists, metastore settings and grants on `system.ai` belong to the admin: explain what's needed and prepare
   it; don't do it.
9. **Say what is untested.** The quickstart is a draft, and `docs/gaps.md` and the playbook mark what hasn't been tested. Repeat those
   marks at the step; don't present an untested step as routine.
10. **Stay on task.** Read only what the current step needs. Keep output short (`head`, counts, `jq` filters). Anything outside the task
    gets one line under **Noticed** in the handoff. Don't investigate it.
11. **Nothing optional runs unasked.** Don't check or start things nobody asked for: Docker, a container, the client container, a local
    test, a running app, an eval run. Offer them (the list below) and run one only after a yes.
12. **Run the static checks after every repository edit** (`install.md`, "Static checks"), and fix what they report before you ask to commit.

## Things only a person can do
The admin's steps. Offer the rows a chosen option needs, with the click path, when you reach that choice. You never do these. Rows marked
"docs only" have no clean-room or kit test behind them.

| Who | What | Where (click path or command) | Tested |
|---|---|---|---|
| Workspace admin | Add `cap-ci` to `admins` (pick it by its ID, `$CAP_CI_ID`) | Settings > Identity and access > Groups > `admins` > Add members (quickstart step 1) | clean-room install |
| Workspace admin | Make `cap-ci` a Manager of `cap-eval` (pick it by its application ID) | Settings > Identity and access > Service principals > `cap-eval` > Permissions (quickstart step 1) | clean-room install |
| Workspace admin | Turn on previews the kit needs | the workspace's Previews page (pre-flight check 2, `docs/prerequisites.md`) | docs only |
| Workspace admin | Open the command center once and let it act as you | the app's URL (`databricks apps get cap-admin`, quickstart step 6) | not confirmed |
| Account admin | Turn on the "Enhanced Unity Gateway" preview (needed for the trace table) | account console > Previews (quickstart step 1) | docs only |
| Account admin | Create the usage dashboard | Govern > Create Usage Dashboard (playbook section 1) | docs only |
| Account admin | Spend limits (one monthly budget) | `infra/terraform/account`, plan and validate only; no click path in the docs | plan only |
| Metastore admin | Set up the unified trace table | AI Gateway > Govern > Traces > Set up tracing (quickstart step 1) | docs only |
| Metastore admin | Grants: kit catalog, system schemas, trace table | the `grants update` commands in quickstart step 1 (commands, not clicks) | commands in the clean-room install |
| Metastore admin | Limit direct `system.ai` calls | playbook section 3, steps 1 to 5; ABAC policies via `grant_policies` (step 3) | not on `system.ai` (tried on a kit-owned schema) |
| Admin | Mint `cap-ci`'s and `cap-probe`'s secrets; `cap-provisioning` for MDM | quickstart step 1 and section 9 (the mint is shown once) | mint tested on macOS |
| Admin | MDM package, pilot machines, the script's upload | quickstart step 8, "With MDM" (written for Jamf Pro) | not tested |
| Repository admin | Repository secrets, the runner, CI set-up | `gh secret set`; quickstart step 2, "CI" | not tested here |

## Handing a step to the admin
1. **Where.** "Your own terminal" (the admin's profile), or "your cap-ci terminal": a new terminal window in which every command runs as
   `cap-ci`. Prepare its setup block the first time (quickstart step 3's first block, with `export KIT_OUT=$PWD/.kit-admin` added).
2. **Why it's theirs.** A secret, `cap-ci`, a metastore or account admin, a UI page, or MDM.
3. **The commands,** ready to paste, every value filled in, in fenced blocks. Bundle deploys are two parts (rule 7). Output goes to
   `"$KIT_OUT/<step>-output.txt"`, and bundle plans to `"$KIT_OUT/plan-<bundle>-$KIT_ENV.txt"`.
4. **What you'll check afterwards,** and how (the step's Check).
5. **The handoff file:** `.kit-admin/handoff-$KIT_ENV.md`: the commands, the Noticed list and what's still open, with the **Defaulted**
   table last (nothing after it). If one exists from an earlier run, rename it first (`handoff-$KIT_ENV-<date>.md`). Never overwrite a
   handoff the admin hasn't run.

When the admin says it's done, read the output file (bounded: grep for errors, count the rows), check the result read-only with their
profile, and report. Don't paste plan or deploy output back wholesale.

## Output folder
Everything you write for the admin goes in `.kit-admin/` at the repository root: handoffs, command output, bundle plan text, summaries and
the developer page. Bundle plan text holds no secrets. Terraform's saved plan and its `show` text stay in `~` (`~/cap-tfplan`, as
quickstart step 4 has them): a saved plan holds variable values, including `ci_client_secret`; you write a summary of its resource
addresses and actions to `.kit-admin/`. Once, after a yes, add the folder to the clone's exclude file (not `.gitignore`):
```bash
mkdir -p .kit-admin
ex=$(git rev-parse --git-path info/exclude); grep -qxF '.kit-admin/' "$ex" || echo '.kit-admin/' >> "$ex"
```
Stage by name (`git add <paths>`), never `git add -A`: a clone can hold IDE and agent state that isn't the kit's.

## The values file
`~/cap-values.sh` (quickstart step 0) holds the installation's values and no secrets. Read it first when it exists: it tells you which
environment you're working on. This skill adds three keys to it, so later sessions know how to ship a change:

```bash
export KIT_CI=none        # github: changes ship by pull request and the kit's workflows; none: the admin runs deploys from a cap-ci terminal
export KIT_ROLLOUT=files  # mdm: quickstart step 8 with MDM; files: without MDM (the kit's installer)
export KIT_EVALS=yes      # no: bundles/evals isn't deployed
```

## Static checks and shipping
Run the static checks (`install.md`, "Static checks") after every repository edit. Changes ship in one of two ways (`change.md`,
"The recipe shape" has the details):
- **`KIT_CI=github`:** a branch and a pull request (after the admin's OK). CI validates and plans, the admin reads the plan in the job
  summary, and merging deploys. A change that needs both bundles and Terraform lands as two pull requests in dependency order.
- **`KIT_CI=none`:** the admin's `cap-ci` terminal, after the admin commits: a bundle's two-part handoff (rule 7), or Terraform's plan,
  show, apply and a second `plan -detailed-exitcode` (`install.md`, step 4).

## Optional tasks (offer; run one only after a yes)
- The installer on a disposable machine or container (quickstart step 8). Never on a laptop with another coding-agent setup: it writes
  machine-wide files and has no uninstall yet.
- **Task images** (quickstart step 7). Registry versions can't be deleted, so push only what the admin has checked.
- An eval run (the oracle spends no model tokens; a full agent run of the default suite is about $3.10 for Claude Code and $3.30 for
  Codex; `attempts=1` for a check).
- Starting the command center, usage alerts, the nightly canary or the after-change run (each costs warehouse, compute or model time;
  see the quickstart's costs).
- Evals for the organization's own work: the `kit-evals` skill (`.agents/skills/kit-evals/SKILL.md`).
- The developer page (quickstart step 8's `sed` line, into `.kit-admin/developers-$KIT_ENV.md`).
