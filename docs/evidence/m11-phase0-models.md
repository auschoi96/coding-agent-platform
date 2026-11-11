# Evidence: more Claude Code models in the dev workspace, without code (2026-11-10)

Goal: let developers choose models other than `coding_default` and `coding_fast` in Claude Code, without the admin UI.
The admin added Opus 5.5 and kept `coding_default` as the default. Older versions were dropped ("we should be using the latest models"), and
the new service has no fallback, so it never answers with an older model.

Sources: the coding-agent config schema ([docs](https://docs.databricks.com/aws/en/ai-gateway/coding-agent-config-schema), updated
2026-10-30) and the `ug` source at `databricks-unity-gateway@41eb5b5` (local snapshot). The dev workspace, read-only
(`GET /api/2.1/unity-catalog/model-services/...`, `GET /api/ai-gateway/v2/coding-agent-configs`).

## What the source says, and why the change looks like this
- **Keep a static list.** The config takes one model source per agent: `model_services`, `model_provider_service` or
  `unity_catalog_location` (`managed_config.py` L102-161). `ug` writes `availableModels`, `enforceAvailableModels: true` and a
  replacing `modelPicker` only for a static list (`agents/claude.py` L692-704). A location or provider uses gateway discovery for the
  picker and writes no `availableModels` (`cli.py` L3975-3985). Either way the list is applied on the client only (gap 45).
- **Keep the model keys in the routing drop-in (the path without MDM).** A bare `claude` takes its model and family defaults from
  `policies/claude/<env>/managed-settings.d/50-cap-gateway.json` (`m1-client-e2e.md`), and its managed `availableModels` is the only
  model list it has. The client applies it to the picker, but `--model` got past it in `-p` mode (`m1-client-e2e.md`): UC `EXECUTE`
  is what enforces. `ug`'s picker label for an org service is its full name title-cased, because `model_picker_label` strips only
  `system.ai.` (`string_utils.py` L29-46). Cost: every model change needs the drop-in pushed to machines without MDM.
- **When a change reaches a machine:** on its next `ug configure`. "A launch never refreshes it: an admin's later edit reaches a
  machine when the developer re-runs `ug configure`" (`managed_config.py` L11-14, `refresh_managed_config`). The docs say a launch picks
  a change up "in a few minutes"; the source says otherwise. On MDM machines that means the next daily run.
- **Backing model:** `system.ai.claude-opus-5-5` routes to `models/system.ai.databricks-claude-opus-5-5` and lists `anthropic/v1/messages`
  (read 2026-11-10). It's the newest Opus in `system.ai`; Sonnet 5.5 and Haiku 5.5, behind `coding_default` and `coding_fast`, are the
  newest of theirs. There's no Fable model in `system.ai` yet.

## The change
| PR | What | Plan as `cap-ci` |
|---|---|---|
| #89 | `bundles/core/resources/model_services_dev.yml`: `coding_opus` (Claude Opus 5.5, no fallback) under `targets.dev` (a dev choice, not a kit default), with the existing rate limits. The first version added three older pinned versions too; they were dropped before merge | 1 to add (`coding_opus`), 0 to change, 0 to delete, 19 unchanged (CI run `42894809670`; merged as `1aa33c5`) |
| PR 2 | Terraform `extra_model_services` (grants follow, and the kill switch can list them) and `developer_owned_model_services` (dev's three developer-owned services get no `model_service_users` grant, because `cap-ci` can't grant on them, gap 46); dev `model_service_users` names the developer again; the config's Claude Code list plus `default_opus_model = coding_opus`; the same list in the dev drop-in; a `config-check.yml` step that keeps them equal; a quickstart step that strips the dev extras from an adopter's copy | 5 to add (4 `EXECUTE`, 1 `USE_SCHEMA`), 1 to change (the config), 0 to destroy (dflook plan on #90; merged as `7aecaca`) |

## Checks before merge
- `terraform validate` and `fmt -check -recursive`: clean on PR 2's files. #89's `bundle validate --strict` and plan ran in its CI
  as `cap-ci`: run `42894809670` for the merged version (telemetry 0 changes; evals 3 in-place Job updates, the per-commit
  `${bundle.git.commit}` parameter), run `42880191296` for the four-service first version (4 to add).
- DAB merge: an included file's `targets.dev.resources` merges with `databricks.yml`'s (CLI v1.23.0 `loader/process_include.go`,
  `libs/dyn/merge`); run `42880191296`'s plan kept the dev Postgres role (19 unchanged).
- The new `config-check.yml` step passes on the real files and on a copy with a `[1m]` suffix or a `unity_catalog_location` (skipped),
  and fails on a copy with a model missing from `availableModels`, a default that isn't in the list, or an unlisted
  `CLAUDE_CODE_SUBAGENT_MODEL`.
- The quickstart's strip step, run on copies of PR 2's dev files, gives back `main`'s config and drop-in byte for byte, and runs
  without error on a config in location mode.

## After merge (2026-11-10)
- **#89 deploy** (run `42895109756`): `coding_opus` created; the post-deploy plans are empty (core 20, telemetry 8, evals 16 unchanged).
- **#90 apply** (run `42911287409`): "Apply complete! Resources: 5 added, 1 changed, 0 destroyed." Bundles deploy `42911287353`: the
  post-deploy plans are empty. A second Terraform plan as `cap-ci` on `main` (`7aecaca`): "No changes", exit 0.
- **Published config, read back** (`update_time` 2026-11-10T22:06:36Z): Claude Code `coding_default`, `coding_fast`, `coding_opus`;
  defaults `default_model` and `default_sonnet_model` = `coding_default`, `default_haiku_model` = `coding_fast`, `default_opus_model` =
  `coding_opus`; Codex unchanged (`coding_codex`).
- **Gateway call** to `coding_opus` as the developer (`EXECUTE` through `model_service_users`): 200, the reply "ok".
- **CI on #90:** probes and policy-accept failed on the first run because the self-hosted runner's laptop went to sleep mid-job (the
  runner lost contact, and the corporate PyPI mirror timed out while `ug` installed). Both passed on re-run; config-check, bundles and
  terraform-workspace passed the first time.
- **Eval:** a 1-attempt `cap-harbor-regression` with `model=anthropic/<catalog>.cap_gateway.coding_opus`, run `851611675939602`:
  SUCCESS, every task. 4 of 4 trials reward 1.0 (`hello-world`, `cap-fix-median`, `fix-git`, `large-scale-text-editing`), all valid,
  0 excluded. Gate `no_baseline` (a new slot), pass@1 1.0; primary model `claude-opus-5-5` on every trial. The gateway rows show 2
  model 400s (the known one-per-session `apiKeyHelper` 400 on default-image Sandboxes), 0 429s, 0 5xx; 188k tokens per success.
  Integrity: 4 clean. The suite is a smoke suite that the other models pass too, so this shows the service works in a Sandbox, not
  that it ranks above them. Run `975663483944649` was started without the
  `anthropic/` prefix and cancelled after 34 s: its harbor task ended `USER_CANCELED` and every later task was skipped. It recorded no
  trials, because `harbor_job.py` appends to the results table only after the volume copy, and the run has no `job-975663483944649`
  folder in `harbor_runs`.
- **Not tested:** whether Claude Code resolves the `opus` alias to `coding_opus` when `availableModels` lists only full IDs (needs a
  client session), and a non-MDM machine picking up the new routing file.
