# M17 clean room 4a: the workspace-first install on a fresh workspace (2026-11-25 to 2026-11-27)

**Claim:** on a fresh FE workspace, an admin installs the kit from the workspace alone, with the bootstrap notebook and cap-deploy run
as cap-ci through a Job. There's no terminal, and no person sees a secret. The Unity Gateway config goes live within the plan's
20-minute target.

**Result:**
- **First run (releases `b5b8ac9`, `5f63d00` and `766bec7`, then `cb6fb34` for #221's proof):** four blocks, six frictions and two
  nits.
  - The four blocks, three of the frictions and one nit were fixed by reviewed, merged PRs.
  - The table error (its cause is below), two other frictions and one nit are the four follow-ups at the end.
- **Timed re-run (release `d7e7361`, after the notebook's own removal):** it had no blocks. The config was live **17.6 minutes**
  after the notebook's import, and every human action was done at 22.9 minutes.

## Setup
- **The workspace:** `fe-sandbox-harness-sandbox-test` (ID 7474655965767547, AWS us-west-2), on the shared FE metastore, which
  `account users` owns.
- **The rest:** environment `prod`, the vending SP's catalog `harness_sandbox_test_catalog` (storage root set), the starter
  warehouse, typed.
- **The trace table:** the account's shared `uaigw_shared_traces.traces.unity_gateway_otel_spans`, outside the kit's catalog (the
  M17 exception in AGENTS.md).
- **Releases:**
  - each built by `build_wheel.py --write-release` from a main commit;
  - checked with `--verify-release` against its anchor;
  - the notebook imported is the release's own `ops/bootstrap.py`;
  - the admin uploaded the zip and typed the anchor.
- **Severities follow clean room 3:**
  - **block:** the install stopped until a person acted;
  - **friction:** it worked, but cost a detour or a guess;
  - **nit;**
  - **finding.**

## The first run (2026-11-25)
| # | Severity | What happened | Fixed by |
|---|---|---|---|
| 1 | block | Run interactively, the notebook made no widgets, so the admin typed values in by hand (a friction, folded in here). Every earlier proof ran it as a one-time job with `base_parameters`. | #216: a widgets cell of its own, with the notebook's own `dbutils` |
| 2 | block | The self-check refused the release's own notebook. The UI import adds an environment block after line 1 and turns the `# MAGIC %python` cell into a plain one, while the earlier proofs imported with the CLI's SOURCE format. | #218: `same_notebook` undoes exactly those two changes, checked against this run's export |
| 3 | block (operations) | The command center's secrets card had no expiry for cap-trial's secret, so its warning could never fire. | #221: the expiry goes into `cap_obs.secret_expiry` (prepare, and install's end), through the typed warehouse |
| 4 | block (target) | The plan's seventh action, "share the developer page", had no page in workspace mode. | #225: install's end writes `developers-<env>.md` and `developer-machine-<env>.md` to `releases/developers/` |
| 5 | friction | A missing warehouse stopped prepare only after it had made the SPs, grants and secret. | #223: the warehouse is checked before any write past the volume, so before the identities |
| 6 | friction | A re-import resets every widget. | #223: the header says so |
| 7 | nit | An anchor pasted with a trailing `.` was refused without naming the character. | #223: the stop names a stray that isn't hex, and counts a hex one |
| 8 | friction | The first Terraform apply failed five managed tables with only "statement failed to execute: FAILED". The create-only retry made them, and the final plan was empty. | Cause found (below); surfacing the error is follow-up 3 |
| 9 | friction | The command center's Scheduled probes card read "never" in red: probes run from GitHub CI, which a workspace-mode install doesn't have. | Follow-up 2 |
| 10 | friction | The Latest deploys card read "No deploy recorded yet": it reads `cap_obs.ci_runs`, which only the GitHub workflows write. | Follow-up 1 |
| 11 | nit | On a re-run, pre-flight 6 says to save the published config, which is by then the kit's own. | Follow-up 4 |

Also proved on this workspace for the first time:
- #201's stale `yes`, which accepted nothing;
- the word gate on a first kit.yaml naming an outside table;
- cap-deploy's table retry from scratch;
- #221's row, read back.

The command center loaded as the admin.

## The removal (2026-11-26, release `766bec7`, the one the record names)
- **The dry run:** remove's dry run `286898118036872` succeeded in 44 s. It listed:
  - evals 24, telemetry 8, admin 2 and core 19;
  - Terraform's 10 kept addresses (`state rm`) and the rest destroyed;
  - the `cap-tfstate` purge, and the record.

  It deleted nothing.
- **The removal:** with the word, run `181556293857822` succeeded in 100 s. Read back afterwards:
  - the record gone;
  - no apps, eval Jobs, dashboards, alerts, Genie spaces, experiments or Lakebase projects (the Job `cap-deploy-prod` stays, as
    `REMOVAL_LEAVES` says);
  - the bundle roots gone (their empty parent folders stay in cap-ci's home).
- **Then by hand, as `REMOVAL_LEAVES` lists, one go each:**
  1. cap-ci's four catalog privileges revoked (before the SP, or the grant stays under its application ID);
  2. the Job deleted;
  3. `cap_secrets` and `cap_ops` dropped;
  4. the four SPs deleted.

  Only `information_schema` stayed in the catalog.
- **What stays:**
  - the published coding-agent config (its API has no DELETE);
  - cap-ci's old home folder;
  - the admin's imported `bootstrap*` notebooks;
  - the previews, left on.

## The timed re-run (2026-11-27, release `d7e7361`, anchor `ff56505f333e…`)
| Step (UTC) | Time | Notes |
|---|---|---|
| Import the notebook | 02:59:07 | The clock starts. The import made a timestamped copy beside the old notebook. |
| Prepare 1 | 03:00:39 | `cap_ops` and `releases` made; no zip yet |
| Upload, then prepare 2 | 03:01:13 to ~03:02 | Release checked, notebook OK, pre-flight 16 of 16. The four SPs, admins, roles, grants and cap-trial's secret made (DONE). Stopped for the word: the config drops `coding_opus`, and kit.yaml names the outside table. |
| (a detour, not kit work) | ~03:02 to ~03:09 | |
| Prepare 3, with the word | 03:10:05 | The four inputs written |
| Install | 03:11:56 to 03:17:35 | Run `271966494056805` succeeded in 326 s (below), then the expiry row and the developer pages |
| **Unity Gateway config live** | **03:16:43** | **17.6 min.** Terraform imported and replaced the published config. One call to `coding_fast` answered at about 03:20. |
| Command center | by 03:21 | Consent, then Overview loaded |
| Developer page shared | 03:21:58 | Downloaded from the volume, byte-equal to the stored page. 22.9 min in all. |

**The install run:**
- **core:** 20 creates;
- **admin:** 2, with the app ACTIVE and its deployment SUCCEEDED;
- **Terraform:** the config import, then 98 creates and 1 update, **applied on the first try**. Query history holds no failed
  statement for cap-ci, and the final plan is empty;
- **catalog access:** already held;
- **telemetry:** 8;
- **evals:** 24;
- **the record:** finished.

**Checked afterwards (2026-11-27, about 03:35Z):** `coding_default` (Anthropic route) and `coding_codex` (OpenAI-compatible route)
each answered one call. `cap_traces.agent_turns`, `cap_obs.agent_requests`, `agent_sessions` and `gateway_requests` were readable
as the admin (counts only). So every part of the run sheet's "live" holds, though only the config and `coding_fast` were checked at
17.6 min.

**Against the targets:**
- **About 20 minutes:** met, at 17.6 min to the live config. That counts about 7 minutes of detour. The previews weren't repeated,
  since they were on from the first run, where turning them on took 2 minutes. With those added back, it's still under 20.
- **No terminal, and no secret a person sees:** met. cap-trial's secret was minted into UC, and cap-ci needs none.
- **Seven human actions:**
  1. the previews (carried over);
  2. the metastore grants: none were needed, since on FE `account users` already reads `system.*` and the shared table (every
     access row ALREADY);
  3. the import and upload;
  4. the notebook runs;
  5. the install, the admin's own trigger;
  6. the command center;
  7. the developer page.

## The table error (the first run's item 8)
Query history outlives the SP, and it has the warehouse's own error for 17:43:20-21Z on 2026-11-25:
- **The error:** each of the five tables' `CREATE OR REPLACE TABLE` (`secret_expiry`, `ci_runs`, `harbor_integrity`, `harbor_trials`,
  `harbor_quality`) failed with `[UC_HIVE_METASTORE_DISABLED_EXCEPTION] The operation attempted to use Hive Metastore…`, though the
  names were fully qualified.
- **What succeeded:** `harbor_gate_results` and every `CREATE VIEW` in the same second.
- **The window:** all five failed within 1.2 s (17:43:20.3 to 21.6). `harbor_gate_results` succeeded 0.16 s after the
  last one.
- **The retry:** each statement was byte-identical (same SHA-256) on the same warehouse. Run about 21 s later, it created all five.
  The catalog was about 2 h old.
- **The re-run:** none of it happened again.
- **Clean room 3 (2026-11-18, another fresh FE workspace):** all six managed tables failed with the same provider message, the views
  were created, and a second apply made them all (`docs/evidence/m17-cap-deploy.md`). There was no error text then.

So it's a transient platform error on new workspaces, not the kit's SQL (gap 82). The first apply on `harness-deployment-v4`
(#185, a workspace about a day old) created all six tables with no retry.

The provider reports only "statement failed to execute: FAILED". `catalog/resource_sql_table.go:535` at v1.140.0, the pinned
version, returns `fmt.Errorf("statement failed to execute: %s", sqlRes.Status.State)` and drops the statement's error.

## Not proved here
- **The grant paths.** cap-ci already read `system.ai_gateway`, `system.billing` and the shared trace table through `account users`,
  and the admin already read `system.lakeflow`. So the notebook's step 1 grants, for an outside table and for `system.*`, ran only
  against the fakes. They need a metastore where `account users` can't read them.
- **The print-the-SQL branch for an admin who isn't a metastore admin.** FE metastores are owned by `account users`.
- **The previews step, timed again.**

## Follow-ups (Austin, 2026-11-25: after the re-run)
1. cap-deploy's runs in `cap_obs.ci_runs`, so the Latest deploys card shows a workspace-mode install.
2. A workspace-mode probes card: "never" in red reads as broken where no probes are set up (M16 PR-O's daily probe Job).
3. The table error's text: after a failed apply, show cap-ci's failed statements on the warehouse from query history, with their
   error class and table, never the statement text.
4. Pre-flight 6 on a re-run: the published config is this install's own, so "save it first" misleads.

**Nits from the re-run:**
- ~~the rendered developer page still says the admin fills its values in~~ dropped (#230): it opens "Your admin sends it with
  three values filled in", which is true of the rendered page;
- a UI import beside an existing notebook makes a timestamped copy.

## Follow-up 2: the Scheduled probes card in workspace mode
**Claim:** a workspace-mode install, which runs no probes, no longer shows a red "never". Probes that stop still show red, for a
month after their last request.
- **The query:** `probe_freshness.obo.sql`'s window is now 30 days (`event_date >= current_date() - 30`, was 3), and it adds
  `probe_requests`, cap-probe's requests in it.
- **Why 30 days** (the verifier, then the owner's rule): a probe that stops leaves no usage rows at all.
  - An expired or wrong secret fails the token mint before any gateway call (`probes.yml`).
  - A revoked grant's 403 or 404 isn't logged (gap 32).
  - A runner that's down sends nothing.

  So "zero requests" over 3 days couldn't tell "not set up" from "stopped".
- **The types:** `analytics.d.ts` gains the column by hand, against AGENTS.md's regenerate rule, because the developer's login to dev
  had expired. The edit follows the generator's own convention for a BIGINT (`/** @sqlType BIGINT */` and `number`, as at its other
  BIGINT columns). The card reads it through `n()`, which takes the string the SQL API returns as well. Regenerate with the next
  query change.
- **The card** (`probeStatus` in `client/src/lib/format.ts`):
  - **grey "no probes set up":** zero cap-probe requests in 30 days, with "not set up here (probes run from CI, probes.yml), or
    stopped for a month";
  - **red "none in 30 days":** requests but no 2xx in the window, naming the count;
  - **otherwise by the last 2xx's age, as before:** green under 2 h, amber under 6 h, else red ("7 days ago" for a probe that
    stopped a week ago).

  A missing count reads red, not grey. The card's source line names the 30-day window and says grey means none in 30 days, so
  grey doesn't read as "fine".
- **Tests:** `format.test.ts` covers each case, including the count as a string, one request, and a probe that stopped a week ago.
  The app's typecheck, lint, 22 tests and format pass.
- **Read on `harness-sandbox-test` (2026-11-27):** the 30-day query returned `last_probe_ok` null, `probe_requests` `'0'` (a
  string) and `last_usage_row` 03:37:30Z, which is the grey case.
- **UI proof:**
  - **Green:** Austin looks at dev's card after the merge's deploy, since dev runs probes.
  - **Grey:** only the query read and the unit tests. `harness-sandbox-test` runs release `d7e7361`'s app, and a bootstrap only
    creates, so its app takes this change only after a removal and a fresh install, or with apply mode (PR-2b).
- **Limits:**
  - a git-mode install whose probes have been silent for more than 30 days reads grey;
  - a wrong `probe_client_id` reads grey from the start.
- **Cost:** the card's query scans 30 days of `gateway_requests` instead of 3.
