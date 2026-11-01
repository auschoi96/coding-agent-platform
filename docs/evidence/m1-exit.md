# Evidence: M1 exit check (2026-10-31)

M1: Claude Code end to end on `coding-agent-platform-sandbox`, with tracing off (M1b, gateway tracing, is parked). Each exit criterion links to the run that proves it.

| Exit criterion | Result | Evidence |
|---|---|---|
| A model-change PR shows a Terraform plan comment, and merging applies it | **Met, by PR #4** | PR #2 (`coding_default` → `coding_fast`) showed the right plan comment, but dflook refused the apply (`retrieved_time` drift and `update_mask=*`). After the fixes in PR #3, it was applied from the laptop as `cap-ci`. PR #4 is itself a model change (back to `coding_default`). Its plan comment showed one in-place update, and CI applied it on merge (run `41229569307`). Since then PRs #6, #7 and #9–#12 also went plan comment → merge → CI apply → empty plan; they aren't model changes (`m1-terraform-workspace.md`). |
| A fresh container passes the probe | **Met** | A fresh `ubuntu:24.04` with ug's official bootstrap v0.2.1, as `cap-probe` (`m1-client-e2e.md`). In CI: the probes workflow's PR run `41243097061`, the `main` dispatch `41251297372` and the first scheduled run `41255949173` all passed the bootstrap probe and the Genie One assertion (`m1-probes-t0.md`). |
| A usage row has the right requester and tags | **Requester met; tags not met** | Requesters are right for every identity: `cap-probe` (`m1-client-e2e.md`), `cap-eval` for the eval Job (`SERVICE_PRINCIPAL`, `coding_default`, 2026-10-31 23:14–23:17), and the developer. `request_tags` is empty on every row, because nothing in the kit sets request tags yet (gap 3). |
| A revert PR restores the config, and the next plan is empty | **Met** | PR #4 reverted to `coding_default`: apply run `41229569307` `0 added, 1 changed, 0 destroyed`, then an empty plan (`m1-terraform-workspace.md`). |
| Negative test: 403 for an ungranted SP | **Met** | `cap-ci` (catalog `MANAGE`, no `EXECUTE`): `403 PERMISSION_DENIED … does not have permission to use model service`. `cap-image-publisher` (no entitlements) is stopped earlier, by the entitlement gate (`m1-probes-t0.md`). |
| Negative test: 429 at 1 QPM | **Met** | `cap-probe` limit set to 1/min by fault injection: `429 REQUEST_LIMIT_EXCEEDED` from 19:47:16, 80–115 s after the update, then restored (`m1-probes-t0.md`). |
| Negative test: the absence alert fires | **Met** | The 5-min fault injection went TRIGGERED at 21:45:27 and notified the developer, who received the email. After the restore, it was OK at 22:15 and notified again (`notify_on_ok`) (`m1-probes-t0.md`). |

**Decision (Austin, 2026-10-31):** M1 closes with this one exception. Request tags (gap 3) move to M2, where usage policies are designed.

## Step status
| Step | Status | Evidence |
|---|---|---|
| 1 Pre-flight | Done | `m1-preflight.md` |
| 2 `bundles/core` | Done | `m1-core-bundle.md` |
| 3 `infra/terraform/workspace` + CI | Done | `m1-terraform-workspace.md` |
| 4 `clients/` | Done | `m1-client-e2e.md` |
| 5 Probes and T0 | Done; the first scheduled run (`41255949173`, 2026-11-01 00:15) passed | `m1-probes-t0.md` |
| 6 Regression eval | Done | `m1-evals-bundle.md` |
| 7 Bundle CI | Done; the recreated alert evaluated OK at 2026-11-01 00:15:31 as `cap-ci` | `m1-bundle-ci.md` |

## Observations carried into M2
- **Custom-image trials don't get the kit's managed settings.** In the eval's custom-image trials (Terminal-Bench `fix-git`, `large-scale-text-editing`), Claude Code identified as `claude-cli/2.1.312 (external, sdk-cli)` and ran on Harbor's environment variables. The replay trials ran on the default image, under the platform's managed settings (`apiKeySource: apiKeyHelper`, static `User-Agent … claude/2.1.309`). So custom-image trials aren't held to the kit's `availableModels`.
- **Each eval Claude Code session started with one fast `400`** on `coding_default` (359–1441 ms, no tokens), then ran normally. That was 4 sessions and 4 400s on 2026-10-31. The request isn't in the stream log, and the cause is unknown.
- **`agent_version` is wrong** in `system.ai_gateway.usage` wherever the platform's static `User-Agent` applies (2.1.309 while 2.1.312 ran).
