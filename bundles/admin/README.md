# bundles/admin: the command center

A Databricks App (`cap-admin`) that puts the kit's state on one screen for the admin: evals, deployments, models and access, the fleet,
and what changed. It's the kit's one custom-code UI. Its writes are strictly governed: planning, approving, and
applying change sets drafted by the kit-admin agent or `changes.py` with human OBO Delta approvals, uploading, ingesting, and
generating session benchmarks through the Benchmarks wizard, and an approver-only **in-app kit assistant** (`app/server/assistant/`,
`app/client/src/components/AssistantDrawer.tsx`).

Built with AppKit 0.84.0 (TypeScript, React): `app/server/` holds the API routes, `app/config/queries/*.obo.sql` the warehouse
queries, and `app/client/src/pages/` the nine pages: `Value` (the first), `Overview`, `Evals`, `Fleet`, `Parts` (Parts & access; `/models`
opens its Models tab), `Change sets`, `Benchmarks`, `Deployments` and `Changes`. The Evals page renders the 7-rung verdict ladder (`Safe`, `Better`, `Inconclusive`, `No breakage`, `Worse`, `Broken`,
`Incomplete`; runs without a baseline show a neutral `No baseline` badge). Each verdict displays its first reason and comparison details.

## Who it reads as

| What | Read as | How |
|---|---|---|
| Every table and view (`cap_evals`, `cap_obs`, `system.lakeflow`) | The signed-in admin | `*.obo.sql` queries through the app's `sql` scope, on the `cap-evals` warehouse |
| The published coding-agent config | The signed-in admin | `ai-gateway` scope (it has no read-only form; the app only reads) |
| Each bundle's deployment state in `kit_folder` | The signed-in admin | `workspace.workspace:read` scope |
| Session, task & skill uploads | The signed-in approver | `files.files` OBO scope: PUT uploads to `cap_evals.upload_inbox` (`_staging`, `_tasks_staging`, `_skills_staging`; no volume grants on the app SP) |
| In-app kit assistant (`cap_gateway.cap_assistant`, `cap_assistant.assistant_sessions_v1`) | The signed-in approver | Strictly OBO via `ai-gateway` and `sql` scopes (never as the app's SP) |
| Blind human review (`/review`: `cap_evals.faithfulness_review`, `cap_evals.faithfulness_answers`) | The signed-in reviewer (`cap-reviewers-<workspace_id>-<env>`) | Strictly OBO via `sql` scope (`is_account_group_member` checked first); `cap_evals.faithfulness_item_meta` is read strictly server-side as the app SP outside `asUser` |
| The kit's model services, their routing and limits, who can call them (effective `EXECUTE`/`ALL_PRIVILEGES`, direct or inherited); kit SP names | The app's service principal | Its read-only grants (`USE_CATALOG`, `USE_SCHEMA`, `READ_METADATA` on `cap_gateway`), from `infra/terraform/workspace` once `admin_app_name = "cap-admin"` |

The app's service principal runs no queries and has no warehouse permission (an app resource would add it to the warehouse's
permissions, which `bundles/core` manages). Its route exists because an app's user token can't reach the Unity Catalog APIs: `unity-catalog` isn't a valid app
scope (confirmed 2026-11-11). Anyone who can open the app sees what that route returns, so `CAN_USE` goes only to `admin_user`, to
`kit.yaml`'s `command_center_group` (a workspace group; default `admins`) and to workspace admins, who can open it anyway. The group can open
the command center, read and draft; starting benchmark Jobs and launches needs an approver (direct membership of `cap-approvers-<workspace_id>-<env>`). To trigger benchmark intake and generation Jobs (`cap_benchmark_intake` and `cap_benchmark_generate`), the app's service principal belongs to the workspace group `cap-benchmark-runners-${var.environment}`, which holds `CAN_MANAGE_RUN` strictly on those two Jobs.

## Change sets: plan, approve and apply

The **Change sets** page lists what's drafted in `/Volumes/<catalog>/cap_ops/changes/`. One change set's page shows its plan in plain
words and its envelope hash, then three buttons:

| Button | What it does | As whom |
|---|---|---|
| Plan | Starts a plan run of `cap-deploy-<env>` for the change (`mode=plan`). The run prints cap-deploy's `card`: whether the envelope can be approved, each stage's changes, deletes and replaces, and access changes, and the approvers | The app's service principal (`CAN_MANAGE_RUN` on that Job, which the notebook grants) |
| Approve | Re-reads the plan run, its envelope and its card, then inserts the approval into `cap_obs.change_approvals_v1`, bound to the plan run and envelope hash it showed | The signed-in admin: the row's author in Delta history is you, and cap-deploy's apply counts it only if you're a direct member of the approvers group |
| Apply | Starts `cap-deploy-<env>` in `mode=apply` with the change and the approved plan run. cap-deploy checks the approval and the envelope again, as cap-ci | The app's service principal |

- **What the app can't do:** its service principal can't reset, update or re-permission the Job (403), and cap-deploy refuses it
  bootstrap, remove and approvals-table: those run only while one person owns the Job alone, which the notebook arranges for each.
- **An upgrade** (a change to another release) is planned in the notebook (`approve` with no word), which resets the Job to that release.
  Then it's approved and applied here.
- **When the buttons can't start runs** (the notebook's last install, remove or approvals-table run took the app's run rights away and
  didn't give them back), run install or approvals-table in the notebook.
- **Links:** hand out page addresses (`/change-sets/<id>`), never `/api/...` ones. The Apps proxy answers an `/api/` path with 401 before
  you've signed in, instead of the sign-in page.

## In-app kit assistant

The top-bar `Assistant` button (`Cmd+K`) opens a collapsible assistant drawer for members of `cap-approvers-<workspace_id>-<env>`:
- **Dedicated gateway service** — Study Studio, general admin chat, troubleshooting, change-set drafts and read-only subagents all use `<catalog>.cap_gateway.cap_assistant`. The assistant requests high reasoning effort on every call. The service routes only to GPT-6.3 Astra and has no fallback. It defaults to 30 requests per minute per user, has its own kill switch in `config/<env>/kill-switch.json` and stays out of developer coding-agent configs.
- **Isolated runtime:** Runs in an isolated subprocess behind a `127.0.0.1` loopback broker with zero `DATABRICKS_*` or OBO credentials in the child environment and zero shell, filesystem, or web tools.
- **Tools and draft proposals** — The assistant reads kit data on behalf of the signed-in approver. It can propose study steps and prepare draft change sets. Only **Confirm & Draft** starts the draft job. The assistant cannot approve or apply changes.
- **Session storage:** Persisted in `<catalog>.cap_assistant.assistant_sessions_v1` with a mandatory `lower(owner_user) = lower(current_user())` Unity Catalog row filter and Delta commit-author verification. Expired sessions are hidden on read; **Delete conversation** removes the row (Delta keeps history until `VACUUM`).
- **Gateway traces:** Because calls route through Unity Gateway, prompts and replies are logged in the unified trace table (`cap_traces.agent_turns`, `model_service = 'cap_assistant'`), readable by `transcript_readers`.

## What the viewing admin needs

`SELECT` on the kit's views and tables (membership in Terraform's `obs_readers` and `eval_readers`), `SELECT` on `system.lakeflow`
(Job runs), `CAN_USE` on the `cap-evals` warehouse and on this app, and read access to `kit_folder` (bundle state). Workspace admins have
both through `admins`. For anyone else, name a workspace group in `config/<env>/kit.yaml`'s `command_center_group` (default `admins`): `bundles/core`
and this bundle give it `CAN_USE` on the warehouse and the app (core's deploys remove grants made elsewhere, so don't add them by hand). A panel whose source the admin
can't read shows the error; the other panels still load.

To plan, approve and apply change sets, an admin also needs: direct membership of the approvers account group `cap-approvers-<workspace_id>-<env>` (its SELECT and MODIFY on the approvals table come with it), and `READ VOLUME` on `cap_ops.changes`. The notebook's approve needs the same. The volume's owner, the admin who ran prepare, has it already.

## Blind human review (`/review`)

Human faithfulness reviews use the dedicated UC account group `cap-reviewers-<workspace_id>-<env>` (configured via `CAP_REVIEWERS_GROUP`, defaulting to `cap-reviewers-<workspace_id>-<env>` from `CAP_WORKSPACE_ID` and `CAP_BUNDLE_TARGET`):

- **Membership first, then item metadata:** `/api/cc/review/*` checks OBO `is_account_group_member(:group)` before reading any review tables or calling the SP metadata reader. While the group does not exist yet (before Release Y apply), or for a non-member (including an approver who is not in `cap-reviewers-<workspace_id>-<env>`), `/api/cc/review/sitting` returns `403 not_reviewer` and `/api/cc/review/summary` returns `isReviewer: false` with zero pending count so Home shows no review prompt. Only a confirmed member whose server-side `faithfulness_item_meta` read fails sees `503` ("Reviews aren't available right now").
- **Strict blinding:** strict blinding needs a reviewers group with no workspace admins, no `eval_readers`, and no owner of the review-key secret (`cap_faithfulness_hmac`), because those roles can read the underlying eval tables or metadata directly.
- **App and warehouse access:** reviewers need `CAN_USE` on both `cap-admin` and the `cap-evals` SQL warehouse, plus `SELECT` on `cap_evals.faithfulness_review` and `SELECT` + `MODIFY` on `cap_evals.faithfulness_answers` (and zero grants on `cap_evals.faithfulness_item_meta`).

## Evals: Incomplete runs and MCP replay reasons

Whenever the gate marks a run `Incomplete` (including awaiting or expired integrity review, trial gaps, or MCP replay issues; a run with no baseline yet reads `No baseline` and keeps its pass rate), the app shows the verdict, the reasons, the review provenance, and the valid-trials count — and no effect figure of any kind (no pass rate, baseline delta, confidence interval, detectable-change figure, cost per pass, or per-run metric scores).

When a suite replays recorded MCP tool calls and the replay checks haven't finished yet or flag a replay problem, the gate marks the run `Incomplete` (blocking Change Approve) and hides all effect figures as above. Next steps by reason: for **live-escape unchecked**, the check for live MCP calls hasn't run yet because the gateway logs (or the calls view) hadn't caught up, so this says nothing about whether the replay was clean — re-run (repair) the gate task later; for **cassette expired**, the 30-day recordings were deleted, so record fresh sessions and re-run; for **replay divergence**, check whether unmatched-call rates diverged between setups or the replay log doesn't match the recorded calls before re-running; and for **live MCP escape**, treat it as a trust failure and tell the workspace admin to fix replay isolation.

## Install and deploy

Order: `bundles/core` (its warehouse) → this bundle → Terraform with `admin_app_name = "cap-admin"` (the service principal's grants) →
`bundles/telemetry` and `bundles/evals`. Before that Terraform apply, Parts & access says the service principal sees no model services.

CI deploys it as `cap-ci` (`.github/workflows/bundles.yml`): validate and plan on PRs; on merge, `bundle deploy` and then
`bundle run cap_admin`, because a deploy ships new code only when the app's own settings change. The Databricks Apps platform runs
`pnpm install` and `pnpm run build` on each deployment. `.github/workflows/admin-app.yml` runs typecheck, lint, tests, formatting and
the build on PRs that touch `app/`.

The app's compute runs all the time it's started (Medium size, 0.5 DBU an hour). Stop it with `databricks apps stop cap-admin` when
nobody needs it; the next CI deploy starts it again.

## Changing it

No local dev server: the app is checked in CI and previewed on a deployed app. The development checks use `tests/admin` in a source checkout.
The deployed app builds without that directory. To check locally, from `app/`, with the corporate npm
mirror where the public registry is blocked (`COREPACK_NPM_REGISTRY` and `npm_config_registry`):

```bash
pnpm install --frozen-lockfile
pnpm run typecheck && pnpm run lint && pnpm run lint:ast-grep && pnpm test && pnpm run format && pnpm run build
```

After adding or changing a query, regenerate its result types as a user who can read the tables, and commit
`shared/appkit-types/analytics.d.ts` (the deploy doesn't regenerate them: the app's service principal can't read the tables):

```bash
DATABRICKS_CONFIG_PROFILE=<your profile> DATABRICKS_WAREHOUSE_ID=<cap-evals warehouse ID> pnpm exec appkit generate-types --wait
```

Each query's `-- @param catalog STRING = <catalog>` line gives type generation a catalog to describe; at run time the app binds its own
`catalog` variable.

AppKit's usage reporting to Databricks is off (`disableInternalTelemetry`, plus `DISABLE_APPKIT_INTERNAL_TELEMETRY` in the app's env),
as the kit turns off vendor telemetry everywhere.

## Not shown, because Databricks doesn't record it

The CI runner itself (the probes' last success stands in for it), which config revision or policy tier each machine has (gap 65), who
edited the coding-agent config or a grant (not in the audit log, gap 29), image builds, and the account budget.
