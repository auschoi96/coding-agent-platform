# Change an installed kit

Everything an admin can change after the install, as repository edits that ship through bundles and Terraform (`SKILL.md` rule 5; the static checks are
`install.md`, "Static checks"). `docs/admin-playbook.md` section 6 is the procedure behind most recipes here; read it before the first change.

## The recipe shape
Every recipe has two halves, each with its own Done when, read in the loop's sense (`true` means done):
- **Edit.** Done when: `true` once the repository files have the change (`grep`, `jq` on the files). This half reads the repository. When
  `false`: Say, Ask, make the edit, run the static checks, show a short diff summary, and commit after a yes. The commit's SHA goes to
  `.kit-admin/change-<name>.sha` (one line, written after the commit), because Ship compares the workspace with that commit.
- **Ship.** Done when: `true` once the change is live. This half reads the workspace, with the checks below, each comparing the live state
  with the recorded commit (`git show "$sha:<path>"`), never with the working tree or `main`. When `false`: ship it. Bundle changes are a
  two-part handoff (`SKILL.md` rule 5); Terraform changes are the Terraform handoff (`install.md`, step 6, item 4). Ship after Edit, even when Edit is `true`.
- **Check.** The named read, after the wait it needs. A `false` stops the loop.
- **Eval run.** When the environment's after-change run is on (`change_eval_pause_status: "UNPAUSED"` under `bundles.evals` in its `kit.yaml`),
  Terraform's apply of a change to what trials get starts the Claude Code eval Job by itself (Codex evals are paused). That covers the config, `client.json`, the model
  services files, and the Claude Code standard and eval tiers. Don't start one by hand as well.

  Each Job first waits up to 30 minutes for its own `bundles/evals` deployment to match the change, and fails if it doesn't. With
  `KIT_CI=github` the merge deploys it. With `KIT_CI=none` the Ship half also deploys `bundles/evals` from the same commit: put its
  two-part handoff in the same sitting as Terraform's apply, before it or right after (playbook, "Nightly canary, and runs after a
  change").

  When the after-change run is off, offer `operate.md`, "Run an eval", after the Ship.
- **Undo.** The recipe's reverse, done the same two halves.
- **Machines.** With MDM: config changes reach devices at the next daily run. The files the kit installs (the MCP allowlist, the tiers, the
  Codex catalog, the Claude Code routing file's model list) go out as an MDM package, so a model or MCP change needs a new package, and a
  version change in `client.json` is a new package. Without MDM: each developer's next `ug` launch, or the updater within 15 minutes,
  takes what Terraform publishes to the volume (`client.json` and the config); the policy files aren't on those machines.

The live reads recipes name (`sha` is the recorded commit: `sha=$(cat .kit-admin/change-<name>.sha)`):
- **Config check:** the published config equals the commit's `config/<env>/coding-agent-config.json`:
  ```bash
  keys='{default_agent, enabled_agents, mcp_servers, skills, smart_defaults} | with_entries(select(.value != null))'
  diff <(databricks api get /api/ai-gateway/v2/coding-agent-configs -p P -o json | jq -S ".coding_agent_configs[0] | $keys") <(git show "$sha:config/$KIT_ENV/coding-agent-config.json" | jq -S "$keys") && echo "no drift"
  ```
  A later change that rewrites the same keys makes this check `false`: that's a drift to read, not a bug in the check.
- **Volume:** `databricks fs cat dbfs:/Volumes/$KIT_CATALOG/cap_gateway/clients/<repo path> -p P | diff - <(git show "$sha:<repo path>")`
  prints nothing. The volume holds the repository paths Terraform publishes (`client.json`, the policy files, the Codex catalog). The admin
  can read it when they're in `model_service_users`.
- **Service:** `databricks ai-gateway get-model-service model-services/$KIT_CATALOG.cap_gateway.<name> -p P -o json`.
- **No read:** where no read exists, the recipe says so. Then the Check is the admin's own test, and the Ship half is never skipped on
  the Edit line alone.

**Before any change:**
1. Read `~/cap-values.sh` for `KIT_ENV`, `KIT_CI` and `KIT_ROLLOUT`. If there's more than one environment (`config/*/`), ask which. A
   change goes to staging first and reaches production in a second pull request (playbook section 6); offer that order.
2. Branch from an up-to-date main, and run the drift check (`operate.md`, after `git fetch origin main`). A difference means someone changed the workspace by hand, and
   shipping now would overwrite it. Show the difference and let the admin decide.

**Files by environment** (`<env>`):
- `config/<env>/coding-agent-config.json`: what `ug` gives developers (agents, models, defaults, MCP servers, skills, smart defaults).
- `config/<env>/kill-switch.json`: org services whose grants are cut (including admin-only `cap_assistant`).
- `config/<env>/client.json`: the versions developer machines get (`ug`, Claude Code, Codex, the Databricks CLI) and, without MDM, the
  Claude Code tiers (`policy_tiers`, default `["standard"]`). Terraform publishes it to `cap_gateway.clients`.
- `config/<env>/kit.yaml`: the environment's IDs at the top, and under `terraform:` who gets access, extra org services and tracing.
  Quote every value (`config/dev/kit.yaml` has a comment on each key).
- `bundles/core/resources/model_services.yml`: the kit's three developer org services plus admin-only `cap_assistant`, shared by every environment.
  `bundles/core/resources/model_services_<env>.yml`: an environment's own services.
- The developers' client files aren't edited by hand: Terraform renders them from the config and `kit.yaml`
  (`infra/terraform/workspace/modules/client-files`) and publishes them under `policies/claude/<env>/` (routing and the model list without
  MDM, the MCP allowlist), `policies/claude/tracing/<env>/` and `policies/codex/<env>/` (MCP servers, Codex's model catalog, and
  `requirements.toml`: the standard tier with the environment's MCP allowlist). Picker labels are `kit.yaml`'s `model_labels`.
  `policies/codex/standard/requirements.toml` is the shared copy of that tier: the installer's fallback when a volume has no environment
  file, and the client image's and eval trials'. The config check warns while its MCP allowlist differs from an environment's, a reminder
  that MDM machines need a new package.
- `bundles/admin/`: the command center (its permissions in `resources/app.yml`, its code in `app/`; its values, `admin_user`
  included, are `kit.yaml`'s `bundles.admin`).

## Workspace installs: the change-set loop
On a workspace install (the bootstrap notebook and `cap-deploy-<env>`; its record is `<kit_folder>/.cap-deploy/install.json`), a change
is a **change set**: the Edit half edits a downloaded copy of the installed inputs, and the Ship half is this loop, in place of a commit,
bundles and Terraform. The change set is drafted with `changes.py`, uploaded to `/Volumes/<catalog>/cap_ops/changes/<id>`, and then
planned, approved, and applied using the Command Center `Change sets` buttons (proved for same-release changes and upgrades in `docs/evidence/m17-cap-deploy.md`, "Release H"; for upgrades, the admin first runs the bootstrap notebook's mode `upgrade` with the new release's anchor, which resets the deployment Job and plans it, before approving and applying in the Command Center) or via the recovery notebook's `approve` and `apply` (`ops/recovery.py`). *(Caveat: the skill's literal `databricks fs cp` download/upload draft commands have not been run end-to-end yet; workspace proofs in releases D, E, G, and H ran the equivalent steps via the helper script.)*

**What a change set can change:**
- `config/<env>/`'s four files, always;
- under `evals/harbor/envs/<env>/`, `accepted.yaml`, `prices.yaml`, and own-work suites with their profiles, when the release doesn't
  ship that file itself;
- a new own-work task folder under `evals/harbor/tasks/<repo>/`, and a new skill version `skills/<name>/v<N>/`, when the release has no
  folder of that name.

A path the release ships, such as one of its own tasks, skill versions or `envs/` files, and anything else (`bundles/`, `infra/`,
`policies/`, the model services files), moves only with a new release. That's an upgrade: the same loop, with the new release as its
tree. An upgrade needs no input edit: draft the downloaded inputs unchanged (`--edited` a plain copy) with `--tree-release` the new
release, and the plan's change reads "upgrade only: no input changes". The same release with no edit is refused ("nothing to draft"). The draft refuses a path that would shadow the release ("would shadow the release's own files"). A download keeps no executable
bit, so an edit can't change one: a path the installed inputs list keeps its mode, and a new task file is executable when its own bit
is set.

**The agent never approves.** An approval's author is a person, a direct member of `cap-approvers-<workspace_id>-<env>`, and cap-deploy
reads that from the table's history. If you ran approve with the admin's credentials, the record would claim a review that didn't
happen. You draft the change set and explain its plan; the admin plans, approves and applies it, in the command center or the notebook
(approve, apply, approvals-table, repin), themselves, from the handoff in your reply ("Handing a step to the admin").

Done when: `true` once the install record names the change applied: its `applied_change` is the id, its `inputs_digest` is the draft's
tree digest, and, on an upgrade, `admin_code_at` is a time. When `false`, in this order:

1. **Read the record** (read-only, as the admin):
   ```bash
   databricks workspace export "$KIT_FOLDER/.cap-deploy/install.json" --format SOURCE -p P | jq '{status, release, commit, inputs_digest, approvals_table_id, applied_change, applied_at, admin_code_at}'
   ```
   - It must be `finished`.
   - With no `approvals_table_id`, the install predates the approvals table. Hand off the notebook's `approvals-table` mode first. Run
     without a word, it prints its own: "To create it, type `create approvals table for <env> on <release12>` in confirm and run
     approvals-table again."
2. **The code: the release the change moves to, verified from trusted code** (the verifier never runs from the
   release itself). For an inputs-only change that's the record's release and commit. For an upgrade alone, the admin runs the
   notebook's mode `upgrade` with the new release's published anchor: it stores the release, drafts `up-<from12>-<to12>`, plans it
   and links the command center's page, so no draft by an agent is needed. You may start that run for the admin as a one-time run
   of the notebook (`install.md`, "Optional: you fill the main notebook's inputs"): `base_parameters` `mode` `upgrade`, `release`,
   `catalog` and `env` only. Show the run's JSON first and start it only after their yes. For an upgrade with input edits, `upgrade` (or the
   recovery notebook's `prepare`) stores it first. Its anchor and commit come with the release, from the admin's Databricks account team.
   ```bash
   git worktree add "$D/trusted" <commit> && git -C "$D/trusted" rev-parse HEAD
   databricks fs ls "dbfs:/Volumes/$KIT_CATALOG/cap_ops/releases/<anchor>" -p P
   databricks fs cp "dbfs:/Volumes/$KIT_CATALOG/cap_ops/releases/<anchor>/cap-kit-<commit12>.zip" "$D/" -p P
   python3 -I "$D/trusted/evals/harbor/build_wheel.py" --verify-release "$D/cap-kit-<commit12>.zip" --expect <anchor> --into "$D/release"
   ```
   - The checkout comes from the clone this skill runs in. It must print `<commit>`.
   - The verifier must print `release <anchor> = commit <commit>, <n> files`. For an inputs-only change, that commit must equal the
     record's `commit` from step 1. Stop on anything else: a draft from other code is a refused plan run waiting to happen.
   - `$D/release` is `$R` below, and `$R` is only ever that verified folder, never a zip or a checkout. Its MANIFEST lists the
     release's own paths, which the draft checks against.
   - After the draft is uploaded (step 6), remove the checkout: `git worktree remove "$D/trusted"`.
3. **Download the installed inputs** into a new local folder, as the admin:
   - with an `inputs_digest`:
     `databricks fs cp -r "dbfs:/Volumes/$KIT_CATALOG/cap_ops/inputs/$KIT_ENV/<inputs_digest>" "$D/installed" -p P`;
   - without one (version 0), the four files go to `$D/installed/config/$KIT_ENV/`:
     `for f in kit.yaml coding-agent-config.json kill-switch.json client.json; do databricks fs cp "dbfs:/Volumes/$KIT_CATALOG/cap_ops/releases/config/$KIT_ENV/$f" "$D/installed/config/$KIT_ENV/$f" -p P; done`.
4. **Edit a copy:** `cp -R "$D/installed" "$D/edited"`, then make the recipe's edit in `$D/edited` only (Say, Ask, and a diff summary,
   as in the Edit half). YAML under `config/` and `envs/` must be plain: quote every value. Values can't hold invisible characters
   (zero-width spaces, direction controls, tag characters) or private-use characters; the check names the character's code point and its
   line. Ordinary spaces and visible letters in any language are fine.
5. **Draft it** with the release's own `changes.py`, which checks the draft as cap-deploy will and writes nothing on a refusal:
   ```bash
   python3 -I "$R/ops/cap_kit_ops/changes.py" draft --env "$KIT_ENV" --id <id> --installed "$D/installed" --installed-digest <inputs_digest> \
     --edited "$D/edited" --base-release <record release> --tree-release <release it moves to> --release "$R" --note "<one line>" --out "$D/draft"
   ```
   - `$R` is step 2's folder, and `--installed-digest` is left out for version 0.
   - The id is new: letters, digits, `.`, `_` or `-`, at most 64. The notebook's approve refuses an id the record names applied.
   - It prints the id, the base, the tree and each file's op. It checks the format, both digests, shadowing and plain YAML. Only the
     plan run checks kit.yaml's rules and the suites.
   - **A refusal** starts `changes.py:`, and writes nothing. Fix what it names, then draft again:
     - "isn't what its INPUTS lists", "INPUTS line ... isn't", or "the install record names ...": the download isn't whole, or isn't the
       record's inputs. Download them again (step 3);
     - "is the installed inputs unchanged": no edit was made;
     - "is a link", "isn't a regular file" or "isn't an input path": take it out of `$D/edited`;
     - "isn't a folder (a link to one isn't either)": pass the real folders, never a link to one;
     - "would shadow the release's own files": that path moves only with a release;
     - "is a required input": a change edits `config/<env>/`'s four files, never deletes one;
     - "YAML that isn't plain": quote the value it names;
     - "character U+XXXX (an invisible format, tag or private-use character)" on a line: delete that character (it's often pasted in
       from a chat or a document) and type the text again;
     - "exists: a draft goes to a new folder": use a new `--out`.
6. **Upload it** as the admin: `databricks fs cp -r "$D/draft" "dbfs:/Volumes/$KIT_CATALOG/cap_ops/changes/<id>" -p P`. A draft does
   nothing until a person approves it.
7. **In the command center** (cap-admin, on a release with change-set pages): hand off its page address,
   `https://<app URL>/change-sets/<id>`, never an `/api/` one (the proxy answers those with 401 before sign-in). The admin presses
   **Plan**, reads the plan, **Approve envelope `<sha12>`** (optionally with "Eval run this approval relied on": the gate `run_id` the
   admin relied on, checked to exist and kept with the approval), then **Apply**, and the page shows the result. Explain the plan's stages
   from the page's words or from the plan run's output (below). Steps 8 to 10 are the notebook's way, for an upgrade's plan, an older
   release, or when the page says "the command center can't start runs".
   **In the notebook, plan it:** hand off the notebook's `approve` with `release` (the anchor of the release it moves to), `change` (the
   id) and `warehouse` set, and `confirm` empty.
   - **What the notebook does:** it resets `cap-deploy-<env>` to that release, starts a plan run, and shows one `envelope <stage>` row per
     stage. Its `approve` TODO row ends "To approve exactly this, type `approve <id> <envelope12> after plan run <run>` in confirm and run
     approve again within 24 h."
   - **Your part:** read the plan run's own output, as the admin, and explain each stage's changes in plain words, every delete or
     replace by name, with the envelope's SHA-256. Then the admin decides. The run's ID is the one the word names.
     ```bash
     task=$(databricks jobs get-run <plan run> -p P -o json | jq -r '.tasks[0].run_id')
     databricks jobs get-run-output "$task" -p P -o json | jq -r '.logs' | grep '^{"step": "envelope"'
     ```
8. **Approve it:** the admin types that word into `confirm` and runs `approve` again. Its row ends "Run mode apply with change `<id>`
   and plan_run `<run>`."
9. **Apply it:** hand off the notebook's `apply`, with `change` and `plan_run` set as that row says. Its `apply` row is DONE when the
   record names the change.
10. **Check:** step 1's read: the record names the change, with the draft's tree digest. On an upgrade, `admin_code_at` is a time.

**When a row says something else:**
- **apply's `command center` FIX row**, "change `<id>` is applied, and the command center still runs the old code: cap-deploy's
  admin_code step above says why". The change stands applied. Its fix reads "Run apply again with the same change and plan_run: it
  deploys the command center's code alone, under the same approval".
- **A plan run that refuses the draft:** cap-deploy's `refused` row reads "rebase: this environment's inputs have changed since the
  change was drafted (another change applied first)", or "rebase: the change was drafted on release `<a>`, and this environment runs
  `<b>`". The draft no longer starts from what's installed. Draft again from step 1, under a new id.
- **`EXTERNAL_USE_SCHEMA` on `cap_obs`:** apply refuses while anyone holds it, naming them. The admin revokes it (on the schema or the
  catalog). This is the trust root: anyone with direct access to the catalog's storage (a metastore or storage-credential admin) could
  still forge an approval's history, and nothing the kit reads can rule that out.
- **A recreated approvals table:** every apply refuses it until a person re-pins it. Hand off the notebook's `repin`, whose word is
  `repin <env> <old12> to <new12>`. Approvals on the old table are gone with it.

## Models

### See what's available (menus for the recipes below)
- **Models a harness can use:** `databricks api get /api/2.1/unity-catalog/model-services -p P -o json` lists every model service with
  `supported_api_types`. Claude Code needs `anthropic/v1/messages` (offer `system.ai.claude-*`); Codex needs `codex/v1/responses` (offer
  `system.ai.gpt-*`). The kit's own services show `null` there; they're under `<catalog>.cap_gateway`. Show at most about ten names.
  Check each pick with `databricks registered-models get system.ai.databricks-<model> -p P`.
- **What each environment offers now:** the `models.model_services` list and `default_models` of each agent in the config.
- **How they're used:** requests, failures and tokens per service and agent from `$KIT_CATALOG.cap_obs.gateway_daily`; list cost from
  `cap_obs.gateway_cost_daily`; the latest eval verdict per model from `cap_evals.harbor_gate_results` (`operate.md`).

### Recipe: add a governed model (a new org service)
An org service wraps a backing model with a fallback, the kit's rate limits, the kill switch and Terraform's grants. First check that the
repository supports environment services: `grep -q '"extra_model_services"' infra/terraform/workspace/kit.tf`. If not, stop
and say the repository needs the change that added `extra_model_services` first.
- **Ask:** the harness (Claude Code or Codex); the primary backing model, from the menu; a fallback (recommended: yes, a model of the same API generation, so it
  accepts what clients send the primary: an older model of the same family can refuse Claude Code's adaptive thinking, gap 80. Prove it
  first with one adaptive-thinking request to its `system.ai` service. Without one, requests fail when the primary is unavailable, as in the kit's `coding_opus` in dev, which has none by choice); the
  short name (`coding_<something>`: lowercase letters, digits, underscores); a one-line description; whether it's a default (Claude Code
  has `default_model` and the per-family slots `default_opus_model`, `default_sonnet_model`, `default_haiku_model`).
- **Say:** the service is created and owned by `cap-ci`, for good (gap 46). Its grants come from Terraform. It costs nothing until used.
  Undo: remove the access half first (`kit.yaml`, the config, the drop-in and the catalog), then delete the service, which is final: a new
  one under the same name needs every grant again. To stop it now without deleting, use the kill switch (`operate.md`).

**Half 1, the service.**
- **Edit:** an environment's own service needs a bundle target named after it (gap 78): if the environment has none yet, add a target
  `<env>` to each of the four `bundles/<bundle>/databricks.yml`, copied from target `kit` (same `root_path`, so its state stays put; the
  bundle values then deploy `-t <env>`, and stop if only some bundles have it). Then add the service to
  `bundles/core/resources/model_services_<env>.yml` (create the file if needed) under `targets: <env>: resources: model_services:`. `model_services_dev.yml` is the worked example. Keep the same `parent` and `rate_limits` block, set
  `model_service_id` to the short name, and put the destinations in `routing` (leave out `fallback` if there's none). Done when: `true`
  once the file names `<name>`.
- **Ship:** a bundle handoff for `bundles/core` (`SKILL.md` rule 5). The plan should add one service and change nothing else. Done when: `true`
  once `databricks ai-gateway get-model-service model-services/$KIT_CATALOG.cap_gateway.<name> -p P` answers (the service live).

**Half 2, access and the client lists.** Only after half 1's Ship check is `true`.
- **Edit:** add the short name to `terraform.extra_model_services` in `kit.yaml`, and a picker label that names the backing model to
  `model_labels` (`<name>: "…"`; without one the pickers show the name). Add `$KIT_CATALOG.cap_gateway.<name>` to the harness's
  `models.model_services` in the config, and to its defaults if chosen: the Claude Code drop-in and the Codex catalog follow the config.
  For Codex, the service's backing model needs a catalog entry in `infra/terraform/workspace/modules/client-files/templates/codex-models/`
  (`<model>.json.tftpl`; the kit includes `databricks-gpt-6-2-sol`, `databricks-gpt-6-1-sol` and `databricks-gpt-6-3-astra`). Without one, Terraform's plan stops and names the service: copy an
  existing entry for the new model (a repository change, so git mode), and the admin checks its reasoning levels. Done when: `true` once
  the config and `kit.yaml` name `<name>`.
- **Ship:** Terraform (config and grants). Without MDM, the volume then publishes the drop-in and the catalog. With MDM, they go in a new
  package (see "Machines" in the recipe shape): MDM machines don't read the volume, so a new Codex model reaches `model-catalog.json` only
  through that package. Done when: `true` once the config check prints `no drift` and, without MDM, the volume's
  `policies/claude/<env>/managed-settings.d/50-cap-gateway.json` and `policies/codex/<env>/model-catalog.json` name `<name>`
  (`databricks fs cat dbfs:/Volumes/$KIT_CATALOG/cap_gateway/clients/<path> -p P | grep -qF <name>`). With MDM, the admin confirms the
  package's contents (no read).
- **Check:** the admin's gateway call to `<name>` as a member of `KIT_DEVELOPERS` (a fraction of a cent). No read shows the EXECUTE grants,
  so this call is the only proof developers can use it. For an eval before half 2, offer `operate.md`, "Run an eval".

### Recipe: change an org service's backing model
- **Edit:** the service's destinations and `comment` in `model_services.yml`, and its label in `kit.yaml`'s `model_labels` if it names
  the model. A Codex service's new backing model needs its catalog entry (the recipe above). Done when: `true` once `grep` finds the new
  model in those files.
- **Say:** the change reaches every environment at its next `bundles/core` deploy, because the file is shared. To stage it, add a new
  service for staging instead (the recipe above), and ship this when every environment should change.
- **Ship:** a bundle handoff for `bundles/core` (`SKILL.md` rule 5). The service must update in place, not be deleted and recreated (a
  recreated service loses its grants until Terraform runs again): the plan's `recreate` line stops the handoff. Done when: `true` once the
  service's `.config.routing` (from the service read above) names the new model; the field is the bundle's `routing` key, so check it once
  against the live response. Then the labels ship: without MDM, with the config and volume checks above; with MDM, a package with the changed Codex
  catalog (see "Machines").
- **Check:** the same read, after the wait.

### Offer a `system.ai` model directly
Put `system.ai.<model>` in the harness's lists (the config, and for Claude Code the drop-in, for Codex the catalog) without a wrapper.
Warn first: the kill switch can't stop it, it has no kit rate limit, every account user with `system.ai` access can call it anyway, and
the kit hasn't tested a direct entry in a client list. The static checks skip direct entries. Ask before doing it; the default is no.

### Recipe: change what a harness shows, or its defaults
- **Edit:** the agent's `models.model_services` and `default_models` in the config (labels in `kit.yaml`'s `model_labels`); Claude Code's
  drop-in and Codex's catalog follow the config when Terraform renders them. Done when: `true` once the config matches what the admin
  wants.
- **Ship:** Terraform (config), then, without MDM, the volume; with MDM, a package (see "Machines"). Done when: `true` once the config check
  prints `no drift` and, without MDM, the volume's drop-in and catalog list the same models as the config. The list is applied by the client only; it limits nothing on the server (playbook section 3, gap 45).
- **Check:** the same reads, and `ug configure` has run on a test machine since the change (`operate.md`, "When something breaks").

### Recipe: remove a model
Reverse order of adding. **Edit:** take it out of the config, the drop-in, the catalog and `extra_model_services`; done when `grep` finds
none. **Ship:** Terraform and the volume; done when the config check and the volume diffs are clean. Then, if the service should go too,
delete it from `model_services_<env>.yml` and ship `bundles/core` (a bundle handoff). Deleting a service is final: done when
`get-model-service` answers not found, and only after the admin's explicit yes. To stop a model now without deleting anything, use the kill
switch (`operate.md`).

### Recipe: rate limits
- **Edit:** `user_requests_per_minute` (default `120` for developer org services) or `assistant_requests_per_minute` (default `30` for `cap_assistant`) under `bundles.core` in the environment's `kit.yaml` (a quoted number). Done when: `true` once
  `yq '.bundles.core.user_requests_per_minute' config/<env>/kit.yaml` (or `.bundles.core.assistant_requests_per_minute`) prints the admin's number. Leave the root default alone. The model services also support per-group and per-principal limits (playbook
  section 3); the kit sets only the per-user limit, so a finer one is a change to `model_services.yml`, offered as its own choice.
- **Ship:** a bundle handoff for `bundles/core` (`SKILL.md` rule 5). Done when: `true` once the service read below shows the admin's number. A
  change took 80 to 115 seconds to take effect in the kit's test.
- **Check:** after the wait, read the limit back: `databricks ai-gateway get-model-service model-services/$KIT_CATALOG.cap_gateway.coding_default
  -p P -o json | jq '[.config.rate_limits[]? | select(.key == "RATE_LIMIT_KEY_USER_DEFAULT") | .requests]'` shows the new number (the limits
  are under `config`, as the bundle's `rate_limits` block in `bundles/core/resources/model_services.yml` sets them).

## Access

### Recipe: who may call the models
- **Edit:** `terraform.model_service_users` in `kit.yaml` (account groups or users). Each gets `EXECUTE` on every org service the kill
  switch doesn't list. Done when: `true` once that list equals the admin's answer (`yq` the file).
- **Ship:** Terraform (`install.md`, step 6, item 4), then quickstart step 4's `USE CATALOG` block, as cap-ci. Terraform doesn't grant
  `USE CATALOG` on the catalog, and without it the new group can't reach the services. Done when: `true` once the grant is live. Read it with
  `databricks grants get-effective model_service $KIT_CATALOG.cap_gateway.<name> -p P -o json` (the securable type is `model_service`):
  it lists EXECUTE for each principal, so the change's group or user must appear there. It is read-only.
- **Check:** a call from a member this change adds, a fraction of a cent. Run it before the apply too: it must be refused then, so the call
  can't pass for someone who already had access. Name the member and both results.

### Recipe: who reads the results
- **Edit:** `terraform.obs_readers` and `terraform.eval_readers` in `kit.yaml`: who sees the dashboards, alerts and eval results. Add an
  account group of platform admins for production (`infra/terraform/workspace/README.md`, "Identities"). Eval reviewers
  (`integrity_reviewers`, `session_reviewers` under `bundles.evals` in `kit.yaml`) read developers' prompts, so ask before adding one. Done
  when: `true` once the lists equal the admin's answer.
- **Ship:** Terraform, then quickstart step 4's `USE CATALOG` block, as cap-ci (Terraform doesn't grant `USE CATALOG` on the catalog).
  Done when: `true` once `databricks grants get-effective table $KIT_CATALOG.cap_obs.gateway_requests --principal <group> -p P` shows
  `SELECT` for the group, and `databricks grants get-effective catalog $KIT_CATALOG --principal <group> -p P` shows `USE_CATALOG` (or
  `ALL_PRIVILEGES`).
- **Not here:** different models for different groups. The kit's Terraform grants every listed principal every service, so it can't yet.
  Say so, and don't grant by hand (`SKILL.md` rules 3 and 4).

### Restrict direct calls to `system.ai`
A metastore admin's job (playbook section 3, steps 1 to 5). Not tested on `system.ai` itself. Prepare the steps for the admin to rehearse,
offer the kit's `terraform.grant_policies` (in `kit.yaml`) for step 3, and warn that the revoke also removes the Genie One MCP server's access unless it's
re-granted (playbook section 3, step 2). No Done when: it's the admin's, and there's no read the kit can run. Ask before preparing anything.

## Harnesses

### Recipe: enable or disable a harness, or change the default
- **Edit:** `enabled_agents` and `default_agent` in the config (only `CODING_AGENT_CLAUDE_CODE` and `CODING_AGENT_CODEX`). Done when:
  `true` once they match the admin's answer.
- **Say:** a disabled harness's folders stay under `policies/` (the static checks read them). With MDM, its files stay on machines until
  an MDM package removes them. Without MDM, the installer keeps installing both harnesses and their files.
- **Ship:** Terraform, then, without MDM, the volume; with MDM, a package (see "Machines"). Done when: `true` once the config check prints
  `no drift`, and without MDM the volume diffs for the policy files print nothing.
- **Check:** `jq -r '.enabled_agents[].agent' config/$KIT_ENV/coding-agent-config.json` shows the admin's list, and the config check.

### Per-harness settings
In that agent's `config`: `http_headers` (a map sent with every request), `smart_routing` (`{"enabled": true}`), `tracing`
(`{"enabled": true}`: the gateway's own trace export, which the kit has never turned on in its tests and which needs the workspace's
tracing configuration, a metastore admin's), and `agent_native_config`:
- Claude Code (`CODING_AGENT_CLAUDE_CODE`): `{"claude_code": {"managed_settings": {...}}}` (rendered by Terraform into
  `52-cap-agent-native.json` on the clients volume and copied into Claude Code eval trials).
- Codex (`CODING_AGENT_CODEX`): `{"codex": {"config": {...}, "requirements": {...}}}` (`config` rendered into
  `policies/codex/<env>/config.toml` → `/etc/codex/config.toml`; `requirements` merged into
  `policies/codex/<env>/requirements.toml` → `/etc/codex/requirements.toml`; both carried into Codex eval trials).
Nothing new to turn on: the **Unity Gateway Managed Configuration** preview is already a kit prerequisite (`docs/prerequisites.md`).
The legacy flat `agent_native_settings` key is refused with a migration message. Unity Gateway reserved keys, active
conditionally reserved keys, kit-owned policy scalars/tables, expanding Claude arrays (`permissions.allow`,
`allowedMcpServers`, `strictKnownMarketplaces`, etc.), Codex numbers with `|v| > 2^53 - 1`, Codex tables deeper than 3 levels,
Codex arrays of tables (such as `remote_sandbox_config` and `network_proxy.header_injections`), Codex requirements legacy
aliases (`feature_requirements`, `experimental_network`), and unknown or mistyped Codex requirements keys (checked against
the pinned Codex 0.166.0 schema at every nesting level) are refused at validation time so admin settings cannot loosen the
kit's policy tiers or break Codex startup. On developer machines, `clients/install.sh` also pre-checks staged `config.toml`
with the pinned Codex binary before writing any Codex policy file and keeps previous settings untouched on failure. Deny
lists (`permissions.deny`, etc.) are append-only and allowed. Say the kit hasn't tested `http_headers`, `smart_routing`, or
`tracing` before adding one. Ship Terraform (or a governed change set), then run the config check.

## MCP servers

### Recipe: add one
- **Edit:** the config's `mcp_servers.names` (the full name); Claude Code's allowlist, Codex's server table and Codex's allowlist
  (`policies/codex/<env>/requirements.toml`, `[mcp_servers.<dashed>.identity]` with `command = "ug"`) follow the config when Terraform
  renders them, for this environment only. `<dashed>` is the full name with dots replaced by dashes (`system.ai.genie_one_mcp` becomes
  `system-ai-genie_one_mcp`). Done when: `true` once the config holds the dotted name (`grep -qF "<full name>"`). The config keeps the
  dotted name only.
- **Before editing, ask, with the menu:** `databricks ai-gateway list-mcp-services --parent schemas/system.ai -p P -o json | jq -r '.[].name'`,
  and the admin's own schemas (`--parent schemas/<catalog>.<schema>`). Confirm the pick with `databricks ai-gateway get-mcp-service
  mcp-services/<full name> -p P`. The kit makes no MCP grants, so a `system.ai` server is open to every account user unless `system.ai` is
  locked down, not only to `KIT_DEVELOPERS`. A server of the admin's own needs its grants where it's defined. Say two more things before
  the pick: every server's tools load into every developer's sessions (more context per request), and
  some `system.ai` servers are third-party connectors (Slack, Gmail, Google Calendar and Drive, Microsoft 365, Atlassian, GitHub) that
  each developer signs in to with their own account, which may need the organization's compliance review. Offer to measure it first
  (playbook section 6; `operate.md`, "Run an eval"), and run it only after a yes.
- **Ship:** Terraform, then the volume. Done when: `true` once the config check prints `no drift` (`mcp_servers`), the volume's
  `55-cap-mcp.json`, `managed_config.toml` and `policies/codex/<env>/requirements.toml` name the server. With MDM, a new package built
  from that `requirements.toml`, pointed at the shared `ug` (`perl -pe 's#^command = "ug"$#command = "/usr/local/bin/ug"#'`, quickstart
  step 8's MDM table), or Codex disables the server. On the MDM path Claude Code gets only servers backed by a connection (gap 59).
- **Check:** the same reads, after the wait.

### Recipe: remove one (the MCP kill)
- **Edit:** take it out of the config; the allowlists and Codex's server table follow the config. Done when: `true` once `grep` doesn't
  find it in the config.
- **Ship:** Terraform, then the volume. Done when: `true` once the config check prints `no drift` and the volume's `55-cap-mcp.json`,
  `managed_config.toml` and `policies/codex/<env>/requirements.toml` no longer name it. With MDM, a new package. Without
  MDM, the developer's next `ug` launch (or the updater, within 15 minutes) runs `ug configure`; there's no allowlist on those machines.
- **Check:** the same reads.

## Skills

### Recipe: add a skill version
- **Say:** a skill version is a folder, `skills/<name>/v<N>/<name>/SKILL.md` (`skills/README.md`), published to Unity Catalog as the skill
  `$KIT_CATALOG.cap_skills_stable.<name>-v<N>` (`cap_skills_beta` for a beta channel) and named in the config's `skills.names`. Say these
  three things before anything else:
  - **Storage:** the upload fails on a Default Storage catalog (gap 41: `501 … not supported for this skill's storage location`).
    Pre-flight check 3 can't tell the two kinds apart, so ask the admin how the kit catalog was made. On Default Storage, stop here:
    the skill goes on the open list. On a catalog with customer storage, the publish steps below and the reader grants have worked;
    a developer's `ug configure` installing the skill is untested.
  - **Readers:** Terraform gives `model_service_users` and `cap-probe` `USE_SCHEMA` and `READ_VOLUME` on both skills schemas, which
    covers every version published there. The config names the skill for everyone, but anyone outside `model_service_users` can't
    download it without the same two grants and `USE_CATALOG`. Without `READ_VOLUME` the files look missing ("no such directory",
    "file does not exist"), not forbidden.
  - **Characters:** a skill's files can't hold direction controls, tag characters or private-use characters. Joiners and other
    invisible marks that some languages need are allowed, and the approval card shows each one as a visible red code (for example
    `U+200C`) so you can see it before you approve.
  - **Beta to stable:** to give a beta version to everyone, change its name in `skills.names` from `<catalog>.cap_skills_beta.<name>-v<N>`
    to `<catalog>.cap_skills_stable.<name>-v<N>` by a change set: the apply publishes the same folder to the stable schema, which
    `model_service_users` read. The beta copy stays, since a published version can't change; out of `skills.names`, nobody is given it.
  - **Machines:** skills don't reach MDM machines (gap 62). Without MDM, the updater's `ug configure` installs the published config's
    skills within 15 minutes.
- **Ask:** the skill's name and content (from the admin); whether to measure it first (a component task, `evals-reference.md`).
- **Edit:** a new version is a copy of the latest, edited, under `skills/`. Done when: `true` once the folder is in the repository.
- **Publish:** on governed workspace installs (`cap-deploy` `apply` mode), adding `skills/<name>/v<N>/` and naming
  `$KIT_CATALOG.$SCHEMA.<name>-v<N>` in `config/<env>/coding-agent-config.json` `skills.names` includes `create skills.<fqn>` in the
  signed plan envelope (showing the bundle's deterministic SHA-256 content digest and escaping any allowed invisible Unicode characters as
  `<U+XXXX>` in the change report) and publishes + finalizes the skill automatically before Terraform updates `coding-agent-config.json`.
  In a manual `cap-ci` terminal (which owns the skills schemas), the Databricks CLI runs the same three steps (`create-skill`, `fs cp`
  through `dbfs:/Skills/…`, and `finalize-skill`). With `NAME`, `V` and `SCHEMA` filled in:
  ```bash
  NAME=release-notes V=2 SCHEMA=cap_skills_stable
  databricks ai-gateway create-skill schemas/$KIT_CATALOG.$SCHEMA $NAME-v$V -o json | jq -r .name
  databricks fs cp -r --overwrite skills/$NAME/v$V/$NAME dbfs:/Skills/$KIT_CATALOG/$SCHEMA/$NAME-v$V; echo "upload exit: $?"
  databricks ai-gateway finalize-skill skills/$KIT_CATALOG.$SCHEMA.$NAME-v$V -o json | jq -c '{name, bundle_name, description}'
  ```
  A failed manual upload leaves an empty skill: `databricks ai-gateway delete-skill
  skills/$KIT_CATALOG.$SCHEMA.$NAME-v$V`. Done when, in the same terminal (`cap-ci` owns the schema, so it can read the skill at once):
  `databricks ai-gateway get-skill skills/$KIT_CATALOG.$SCHEMA.$NAME-v$V -o json | jq -r .bundle_name` prints the skill's name.
  Untested in the kit as `cap-ci` and in `cap_skills_*` (tried as a catalog owner in a scratch schema, `docs/evidence/m15-skill-readers.md`).
- **No unpublish & rollback:** published Unity Catalog skill versions cannot be unpublished or modified in place (`cap-deploy` verifies
  the finalized skill's content digest against `skills/<name>/v<N>/` and refuses mismatches with `publish a new version`). To roll back a
  skill change, either point `coding-agent-config.json` `skills.names` back to an earlier version (`<name>-v<N-1>`, or remove the entry)
  or publish a new version (`v<N+1>`).
- **Ship:** `skills.names` in the config, then Terraform (it publishes the config; the reader grants are already there). Done when:
  `true` once the config check prints `no drift` (`skills`).
- **Check:** the config check, then a developer's `ug configure` lists the skill. Untested in the kit (a developer's `ug configure`
  installing a published skill hasn't run).

## External providers

### Recipe: a new model provider (a spike first)
- **Say:** not tested by the kit. The docs show no tested path for an external provider. Gap 66 notes one `ug` model-source path that
  changes how the Claude Code picker is built. Don't write files for it.
- **Ask:** whether to run a spike first, in staging, against one service, with the loop's Done when and Check for that service. Default: a
  spike, not a deploy.
- **No Done when:** there's no read for an external provider, and the spike has no end state the kit can check. The spike's written result
  (what worked, what didn't, and a gap if it needs a feature Databricks lacks) is its output. Only then do the recipes above apply, for the
  spiked path.

## Smart defaults and spend limits (account admin)
- **Smart defaults** (the config's `smart_defaults`): a `budget_id` and `tiers`, each with `spending_percentage` (a fraction from 0 to 1,
  not a percent), `recommended_agent` and `recommended_model`. They need a budget, which an account admin creates. Untested in the kit.
  Done when: `true` once the config check prints `no drift`, which includes `smart_defaults`.
- **Spend limits:** `infra/terraform/account` (one Unity Gateway budget, monthly, USD at list price). The kit only plans and validates it.
  Prepare the values and the plan for an account admin to apply; the admin's own steps are in "Things only a person can do". No read
  exists in the kit for the budget.

## Policy tiers and tracing

### Recipe: the strict tier
- **Edit:** `"policy_tiers": ["standard", "strict"]` in `client.json`. With MDM, scope the drop-in to the chosen machines in the MDM. Done
  when: `true` once `grep` finds `"strict"` there.
- **Say:** the strict tier is `policies/claude/strict/managed-settings.d/70-cap-strict.json`. Without MDM there's no per-machine choice:
  every machine of the environment gets it.
- **Ship:** Terraform publishes `client.json` and the drop-in. Done when: `true` once the volume's `client.json` and the strict drop-in
  match the repository (the volume diffs print nothing). With MDM, the admin confirms the package's scope: no read.
- **Check:** the same volume reads. Without MDM the strict tier doesn't reach machines: it's an MDM package.

### Recipe: MLflow tracing of Claude Code sessions
Prompts and responses in full. Playbook section 5 lists what to settle first. Ask before any step. No Done when: the kit has no read of
the row filter or the readers, so the admin confirms each step.
1. Create the row filter's function once, as the admin, after a yes (`infra/terraform/workspace/README.md`, "Trace row filter"):
   `CREATE FUNCTION $KIT_CATALOG.cap_traces.cap_trace_hide_rows() RETURNS BOOLEAN RETURN FALSE` through the SQL statements API, then give
   `cap-ci` `EXECUTE` on it (the README asks for that grant; catalog `MANAGE` doesn't include it). This is one of the setup grants rule 4
   allows.
2. In `kit.yaml`, under `terraform:`: `trace_row_filter_function`, `trace_readers` (who may read every session; owners and admins aren't
   exempt), and `trace_writers` (whose sessions are traced). A non-empty `trace_writers` fails the plan without the function.
3. Ship Terraform, then the tracing drop-ins from `policies/claude/tracing/` to those people's machines (its README covers the plugin
   fetch). Without MDM, `"tracing"` in `client.json`'s `policy_tiers` puts the drop-ins on every machine of the environment, not only the
   writers'; the installer doesn't fetch the plugin.
- **Check:** writers can't read their own traces (by design), and nothing deletes old ones yet. Say so.

## The command center

### Recipe: who may open it
- **Edit:** `command_center_group` at the top of the environment's `kit.yaml`: one workspace group, which gets `CAN_USE` on the command
  center and on `cap-evals` (cap-deploy refuses a name the workspace can't see, a per-bundle value, `users` and `account users`). For one
  user, `admin_user` under `bundles.admin` opens the app only; without `CAN_USE` on `cap-evals`, which the group's entry gives, its queries
  fail. Never add an entry to `resources/app.yml` or `sql_warehouses.yml` by hand: a change set can't edit them, and a grant made
  in the UI disappears at the bundle's next deploy, which writes the whole list.
  A viewer who isn't a workspace admin also needs `CAN_READ` on `KIT_FOLDER` (quickstart step 6, "Command center"). Done when: `true`
  once `grep` finds the admin's value in `kit.yaml`.
- **Ship:** a bundle handoff for `bundles/core` and `bundles/admin`, which both read the key (`SKILL.md` rule 5). Done when: `true` once
  `databricks apps get-permissions cap-admin -p P -o json` lists the principal and, for a group, `databricks warehouses get-permissions
  <cap-evals id> -p P -o json` lists it with `CAN_USE` (the id from `databricks warehouses list -p P -o json`; check each shape once).
- **Check:** the viewer opens the app.

### Recipe: a page or a query
That's code, so it has no recipe. Follow `bundles/admin/README.md`, "Changing it". After a query change, the admin regenerates the committed
result types with their own profile (the app's service principal can't read the tables). With `KIT_CI=github` the pull request runs the
app's checks (`admin-app.yml`).

### Shipping and recreating
- `bundles.yml` deploys `bundles/admin` and then runs `bundle run cap_admin`, which ships the code. From a `cap-ci` terminal, hand over
  both: a deploy alone ships new code only when the app's settings change.
- Recreating or renaming the app gives it a new service principal: ship `bundles/admin` first, set `admin_app_name` to the name if it
  changed, then Terraform, so the read-only grants follow.

## Alerts, evals and client versions

### Recipe: usage alerts
- **Edit:** `alert_pause_status` and the thresholds (`success_slo`, `ttfb_p95_ms`, `usage_freshness_minutes`, `runaway_requests_per_hour`)
  under `bundles.telemetry` in the environment's `kit.yaml` (quoted). Done when: `true` once `yq '.bundles.telemetry'` on that file shows
  the admin's answer.
- **Say:** turning them on costs warehouse time (about 146 DBU a day on a Small warehouse in the kit's own workspace; the starter warehouse
  is Small). Move `KIT_WAREHOUSE_ID` to a 2X-Small first.
- **Ship:** a bundle handoff for `bundles/telemetry` (`SKILL.md` rule 5). Done when: `true` once
  `databricks alerts-v2 list-alerts -p P -o json | jq -r '[.[] | select(.display_name | test("^\\[cap\\] (Gateway|No gateway|A requester)")) | .schedule.pause_status] | unique'`
  shows the admin's answer. Those are the five telemetry alerts (names starting `[cap] Gateway`, `[cap] No gateway` and `[cap] A requester`);
  the eval alerts aren't in this check.
- **Check:** `operate.md`'s status report.

### Recipe: the nightly run and the after-change run
- **Nightly run** (the default suite, `suites/calibrated.yaml`): **Edit:** `canary_pause_status` and `canary_cron` under
  `bundles.evals` in the environment's `kit.yaml`. The default suite needs no task images: each trial replays its task's Dockerfile, so Sandboxes need outbound access to the
  Ubuntu package archive. It ships paused, so turning it on is the admin's acceptance of its cost: keep it paused until quickstart step
  6's two oracle checks pass, ask, and say what it costs (about $4.30 a night at
  list price, Claude Code only: Codex evals are paused, playbook section 7). Done when: `true` once `grep` finds the admin's answer. **Ship:** a bundle handoff for `bundles/evals`. Done when: `true` once
  `databricks jobs get <job ID> -p P -o json | jq -r .settings.schedule.pause_status` shows the admin's answer for
  `cap-harbor-regression` (the Codex Job has no schedule while its evals are paused; check the field once against the live response).
- **After-change run:** the Job `cap-evals-on-change` starts the Claude Code eval Job on its default suite after an applied change (playbook,
  "Nightly canary, and runs after a change"). First check this kit version has it: `[ -f bundles/evals/resources/on_change.yml ] && echo
  true`. If not, the admin starts runs by hand after each change (`operate.md`, "Run an eval"), and you say so.
  - **Edit:** `change_eval_pause_status` under `bundles.evals` in the environment's `kit.yaml` (it ships paused). Done when: `true` once
    `yq '.bundles.evals.change_eval_pause_status'` on that file prints the admin's answer.
  - **Say:** each run after a change costs about what a night does. With it unpaused, every change in this file ships with an eval run
    ("The recipe shape", "Eval run"). With `KIT_CI=none`, every such change then also deploys `bundles/evals`.
  - **Ship:** a bundle handoff for `bundles/evals`. Done when: `true` once
    `databricks jobs list --name cap-evals-on-change -p P -o json | jq -r '.[0].settings.trigger.pause_status'` shows the admin's answer
    (check the field once against the live response).
- **Your own tasks**, for what the admin's coding agents do (their merged pull requests, a public benchmark for a work type, their own MCP
  servers and skills): `evals.md`. It builds the suite and its profile with the admin and sets the environment's `eval_suite`; changes
  to an existing suite are `evals-adjust.md`. Don't improvise tasks here.
- **Reviewers:** `integrity_reviewers` and `session_reviewers` under `bundles.evals`, and `terraform.eval_readers`, all in `kit.yaml`.
  Ask first: reviewers read developers' prompts and replies. Done when: the admin's saved bundle plan after the deploy shows no change (no
  read exists for the variable itself).

### Recipe: harness and `ug` versions
Playbook section 6, "Change a harness or `ug` version". **Edit:** `config/<env>/client.json` (staging first), and the copies the static
checks name: for the admin's environment, `claude_code_version` and `codex_version` under `bundles.evals` in its `kit.yaml` (or the bundle's
defaults). The
check also fails when the pinned Claude Code, Codex or Databricks CLI is older than the pinned `ug`'s minimum, because `ug` would upgrade it
by itself. Offer a newer version, not a way around the check. Leave the kit's own copies alone (`config/dev`, `clients/Dockerfile`,
`evals/harbor/harbor_job.py`, `docs/toolchain.md`, quickstart step 8, and the workflows' `databricks/setup-cli` commits): they belong to the
kit's own release, not to an install. For a new Codex version, the model catalog may need rebuilding (`policies/codex/README.md`, "Model
catalog"). Done when: `true` once the static checks pass with the new versions.
- **Ship:** a bundle handoff for `bundles/evals` (`SKILL.md` rule 5), then Terraform (it publishes `client.json`). Done when: `true` once the
  volume's `client.json` matches the repository. Stage it first: each machine's updater installs the new versions within 15 minutes of
  Terraform's apply. With the after-change run on, that apply starts the Claude Code eval Job ("The recipe shape", "Eval run"). Otherwise run it
  by hand (`operate.md`).
- **Without MDM,** nothing to hand over for the machines; ask the admin to check a pilot machine's updater log (`operate.md`, "When
  something breaks"). **With MDM,** a handoff: a package with the harnesses and the Databricks CLI at the new versions (and, for a new
  `ug_mdm.commit`, the pinned script in the MDM policy, both checksums computed again from the reviewed script).
