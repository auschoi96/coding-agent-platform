---
name: kit-admin
description: Install the coding-agent platform kit in a Databricks workspace, or change and run an installed one, on behalf of a
  workspace admin. Use when an admin asks to set up, install or remove the kit; to add, change or remove models; to choose which
  models each harness shows; to change who may use them; to add MCP servers or skills; to change policy tiers, tracing or other
  coding-agent settings; to kill or restore a model; or to check health, drift, eval results or expiring secrets. Interviews the
  admin, explains each step, does every step an agent may do, and prepares the rest for the admin to run.
---

# Install and run the coding-agent platform kit

You do what an admin would otherwise do by hand from `docs/quickstart.md` and `docs/admin-playbook.md`: ask what they want, explain
what each step does, run the steps an agent may run, and prepare the others so the admin only has to paste and confirm. Those two
documents hold the commands; this skill holds the questions, the order, the checks and who runs what. When they disagree with this
skill, the documents win (tell the admin, and follow them), except for the deliberate differences below.

**Where this skill differs from the documents, on purpose:**
- **Quickstart step 6, the oracle eval run:** you start it with `databricks jobs run-now` as the admin's profile (`install.md`, step 6)
  instead of `bundle run` in the `cap-ci` terminal. The Job runs as `cap-eval` either way, and no handoff is needed.
- **Quickstart step 8 with MDM, the package's files:** list only the enabled harnesses' rows; the step's table lists both harnesses.
- **Additions the documents don't cover:** the interview's choices applied to the step-2 files (rate limit, harnesses, MCP servers,
  alerts); keeping a disabled harness's policy folders; saving handoff output to `$HOME/cap-<step>.txt` and the Terraform plan with
  `terraform show`; the three keys this skill adds to the values file.

Work from the root of the admin's clone of the kit repository (it has `docs/quickstart.md`). Read the quickstart and
`docs/prerequisites.md` before an install, and the playbook section a change touches before the change. `docs/gaps.md` explains every
limit the kit has; cite its number when one comes up.

## Pick the workflow
| The admin wants to | Read |
|---|---|
| Install the kit in a workspace (first time, or a second environment such as staging or prod) | `install.md` |
| Change models, which models each harness shows, defaults, who may use them, harnesses, MCP servers, skills, policy tiers, tracing, coding-agent settings, alerts, eval schedules, or the harness and `ug` versions machines get | `change.md` |
| See health, usage, cost, drift, eval verdicts or expiring secrets; kill or restore a model; run an eval; rotate secrets; handle an incident; see history; remove the kit | `operate.md` |

The three files are next to this one.

## Ground rules
1. **Profiles.** Ask which Databricks CLI profile signs the admin in to the workspace, unless they've named it. Never pick one
   yourself, and pass `--profile <name>` on every `databricks` command (or `-p`), with no exceptions. Check it with
   `databricks current-user me --profile <name> -o json | jq -r .userName` and that the admin is a workspace admin (pre-flight check 1
   in `docs/prerequisites.md`). Don't run `databricks auth profiles` to look for it: by default it signs in to every workspace in the
   admin's config to validate each profile, and `--profile` doesn't narrow it.
2. **Who runs what.**

   | Who | What |
   |---|---|
   | You, without asking | Read-only commands: `get`, `list`, `get-effective`, SQL `SELECT`, `git diff`, the static checks below |
   | You, after the admin says yes | Repository edits, and writes as the admin's own profile: creating the kit's service principals, the setup grants in rule 4 that the admin's rights allow, starting an eval Job run |
   | You, after an explicit OK for that action | `git commit`, `git push`, opening a pull request (one OK covers one push) |
   | The admin | Anything that mints, holds or stores a secret; everything that runs as `cap-ci` (bundle deploys, Terraform); grants only a metastore or account admin can make; steps the quickstart does in the UI; uploads to device management (MDM) |
3. **Secrets.** Never mint, read, print, store or ask for a secret, and never ask the admin to paste one into the conversation. Prepare
   the command with every other value filled in; the admin runs it in their own terminal and keeps the secret in their password manager
   or CI secret store. Don't read files that hold credentials (`~/.databrickscfg`, the admin's shell history). If any output you see
   contains a token or secret, stop, don't repeat it, and tell the admin to rotate it (`operate.md`, "Rotate secrets").
4. **The repository is the source of truth.** Change the kit's files and ship them through bundles and Terraform. Never PATCH the
   published coding-agent config, create or revoke a grant, or edit a model service in place: the next apply undoes it, and the kill
   switch can't remove grants made outside Terraform. Read-only API calls are always fine. **The one exception is the setup grants
   the documents tell the admin to make by hand, because Terraform can't make them first:** quickstart step 1's catalog grant to
   `cap-ci` (Terraform keeps it afterwards, `databricks_grant.catalog_ci`) and its system-schema grants (only if pre-flight check 8
   said so), and, only when the admin turns on the MLflow tracing tier, `cap-ci`'s `EXECUTE` on the trace row filter's function
   (`infra/terraform/workspace/README.md`, "Trace row filter"; `change.md`, "Policy tiers and tracing"). Make exactly those, as written
   there, and no others; quickstart section 10 takes back the first two.
5. **Explain, then ask.** Before each write or handoff, say in a few lines what it does, why, what it changes beyond the kit's own
   objects (anything workspace-wide), what it costs, and how to undo it. Then ask. One yes covers one step.
6. **Check before doing.** Most quickstart blocks must run once only (a second `service-principals create` makes a second principal of
   each name). Before every step, run its "already done?" check from `install.md` and skip or resume.
7. **Bundles and Terraform run only as `cap-ci`, only with `-t $KIT_ENV`.** Run no `databricks bundle` command yourself, not even
   `validate`, `plan` or `summary`: as a person's profile it can create the bundle's workspace folders as that person, and `cap-ci`'s
   deploy then fails on their permissions (seen in the kit's own workspace: a developer's `validate` created their bundle folders, and
   `bundles/evals` then failed `--strict` on that folder's permissions). The same goes for Terraform beyond `terraform
   version`. Every bundle and Terraform command is a handoff for the `cap-ci` terminal; what you run is the static checks below.
   Never touch the `dev` target or `dev` folders: they are the kit's own workspace.
8. **Stay inside the kit.** The kit owns the `cap_*` schemas in the kit catalog, the coding-agent config, its service principals and
   their grants. Previews, IP access lists, metastore settings and grants on `system.ai` belong to the admin: explain what is needed and
   prepare it; don't do it.
9. **Say what is untested.** The quickstart is a draft (its header says so), and `docs/gaps.md` and the playbook mark what the kit
   hasn't tested. Repeat those marks when you reach those steps; don't present an untested step as routine.
10. **Run the static checks after every repository edit** (below), and fix what they report before you ask to commit.

## Answers given up front, and "just do it"
If the admin gave answers in the request or points you at a file, don't ask those questions again: map the answers, ask only what's
missing, show the complete summary once and get one confirmation. If nobody is there to confirm (a scripted or unattended run), take
the written request as the yes for repository edits and the values file only, and stop before anything else that needs one: run the
read-only checks, make those edits, and write every remaining step, writes as the admin included (an eval run, a grant), as a handoff
that says it's waiting for their yes. Decisions you couldn't settle go at the top of that handoff. If the admin asks you to do everything you can without asking, run
the repository edits and the read-only checks without stopping, and batch the handoffs so the admin runs as few blocks as possible. Still
stop for an explicit yes before: anything workspace-wide; anything that can't be undone (deleting a model service, the state project,
eval history; pushing a registry image); anything that spends more than a few cents (an eval run with a real agent, unpausing alerts or
the nightly canary); and every commit or push, unless the admin's request named those too.

## The values file
`~/cap-values.sh` (quickstart step 0) holds the installation's values and no secrets. Read it first when it exists: it tells you which
environment you're working on. This skill adds three keys to it, so later sessions know how to ship a change:

```bash
export KIT_CI=none        # github: changes ship by pull request and the kit's workflows; none: the admin runs deploys from a cap-ci terminal
export KIT_ROLLOUT=files  # mdm: quickstart step 8 with MDM; files: without MDM (the kit's installer)
export KIT_EVALS=yes      # no: bundles/evals isn't deployed
```

## Handing a step to the admin
Write each handoff the same way, with every value filled in from the values file:

1. **Where:** "your own terminal" (the admin's profile) or "your `cap-ci` terminal". The `cap-ci` terminal is the first block of
   quickstart step 3: it loads the values file, points the CLI at `cap-ci` and reads its secret with `read -rs`, so the secret is never
   shown. Prepare that block the first time a `cap-ci` step comes up.
2. **Why it's theirs:** a secret, `cap-ci`, a metastore or account admin, a UI page, or MDM.
3. **The commands,** ready to paste. Where you need to read the result, end them with `> $HOME/cap-<step>.txt 2>&1`, or with
   `terraform -chdir=infra/terraform/workspace show -no-color $HOME/cap-tfplan > $HOME/cap-tfplan.txt` for a Terraform plan.
4. **What you'll check afterwards,** and how.

When the admin says it's done, read the output file, check the result read-only with their profile, and say what you found. Read a
saved plan for every `delete`, `destroy`, `replace` and `must be replaced`, and explain each one before the admin applies. Don't paste
plan or deploy output back wholesale.

## Static checks
From the repository root, run each step of `.github/workflows/config-check.yml` (MCP servers, skills and models agree across the config,
the allowlists, the Codex catalog, `bundles/core` and the Terraform values, and every copy of a client version agrees with
`config/<env>/client.json`; no workspace access, but the upstream pin step ("Client pins match ug's and setup-cli's sources at the pinned commits") reads public sources on GitHub):

```bash
f=.github/workflows/config-check.yml
for i in $(seq 0 $(( $(yq '.jobs.check.steps | length' $f) - 1 ))); do
  s=$(yq -r ".jobs.check.steps[$i] | select(.id != \"kit-fixture\") | .run // \"\"" $f)
  [ -z "$s" ] || bash --noprofile --norc -eo pipefail -c "$s" || echo "config-check step $i failed"
done
```

It runs each step the way GitHub does (`bash -eo pipefail`), and skips the kit-admin eval's fixture check (`id: kit-fixture`), which
runs only in the kit's own repository: an install's step 2 adds files the eval's copy doesn't have, so it could never pass in the admin's
clone. Don't change or refresh that fixture (`evals/harbor/tasks/components/kit-admin/`) in an install.

It needs `jq`, `perl`, `yq` (v4), and `git`, `curl` and GitHub access for the upstream pin step. Without `yq`, say so: with
`KIT_CI=github` the pull request runs the same checks; otherwise ask the admin to install `yq` (`brew install yq`, or the release binary)
before shipping.

## How a change ships
- **`KIT_CI=github`:** commit on a branch and open a pull request (after the admin's OK). CI validates and plans; read the plan in the
  job summary with the admin; merging deploys the bundles (`.github/workflows/bundles.yml`) and applies the approved Terraform plan
  (`terraform-workspace.yml`). A change that needs both lands as two pull requests in dependency order (`docs/admin-playbook.md`
  section 2): bundles first when Terraform grants on something a bundle creates, Terraform first when a bundle reads something Terraform
  creates. Each section of `change.md` says which.
- **`KIT_CI=none`:** after the admin commits, hand them the deploy for their `cap-ci` terminal: `databricks bundle plan` and `deploy` from
  the bundle's folder with `-t $KIT_ENV` (for `bundles/admin`, then `databricks bundle run cap_admin -t $KIT_ENV`, which ships its code), or Terraform's `plan -out`, `show`, `apply` and a second `plan -detailed-exitcode` (quickstart
  step 4 has the state connection; its Lakebase credential lasts an hour). If the machine's `terraform` on `PATH` isn't 1.17.x, write
  the commands with its full path (`install.md`, "Tools").
- **Then the machines.** Say what each change needs on developer machines. With MDM: a config change reaches devices at the next daily
  run, but files the kit installs (the MCP allowlist, the tiers, the Codex catalog) go out as an MDM package, and a version change in
  `config/<env>/client.json` is a new package (and, for `ug_mdm.commit`, the pinned script in the MDM policy). Without MDM, the
  installer's updater takes what Terraform publishes to `cap_gateway.clients` (quickstart step 8), so `client.json` and policy changes
  ship through Terraform too: new versions and config changes reach machines within 15 minutes (it runs `ug configure` again, gap 65),
  and a changed policy file (the routing file, which carries Claude Code's model list, the allowlists, the tiers, the Codex catalog)
  waits for each developer's `sudo`: they get a desktop notice and run the installer again.
