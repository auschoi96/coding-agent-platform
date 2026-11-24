# M17: `coding_fast` falls back to Claude Sonnet 5, not Haiku 4.5 (2026-11-24)

## What was found
The eval session found this in its PR-K validation row 2: `coding_fast`'s fallback couldn't serve Claude Code's requests.

**The rows:** `system.ai_gateway.usage` on dev (`workspace_id = 7474652437380126`), 18:12 to 19:30Z, requests with a non-200 status
or more than one routing attempt, grouped by `model_metadata.routing_information.attempts`.

| Attempts | Requests |
|---|---|
| `claude-haiku-5-5:429`, `claude-haiku-4-5:400` | 102 |
| `claude-haiku-5-5:429`, `claude-haiku-4-5:200` | 57 |
| `claude-haiku-5-5:400` | 52 |

`coding_default` (Sonnet 5.5, then Sonnet 5) had no `429`s, `400`s or fallbacks in that window.

**The error text** (`harbor_trial_usage.exception_message`, run `job-236535636481058`): Haiku 4.5 answers "adaptive thinking is not
supported on this model". Claude Code sends `thinking: {"type": "adaptive"}`. So whenever Haiku 5.5 rate-limited, a call that had a
fallback failed instead. That holds for developers too: the published config's small model is `coding_fast`. `m6-l2-ablation.md`
had seen Haiku 4.5's `400`s as a fallback in M6, without the cause.

**One direct request per candidate** (as the developer, through `/ai-gateway/anthropic/v1/messages`, `max_tokens` 2048, the
`system.ai` model services by their names, `~/.cap-dev/tmp/m17/fast-fallback-adaptive.txt`):

| `system.ai` service | `thinking: {"type": "adaptive"}` |
|---|---|
| `claude-sonnet-5` | 200, `end_turn` |
| `claude-opus-5` | 200, `end_turn` |
| `claude-haiku-5-5` | 200, `end_turn` |
| `claude-haiku-4-5` | 400, "adaptive thinking is not supported on this model" |

The gateway's Anthropic route takes a model service's UC name only. `system.ai.databricks-claude-sonnet-5` doesn't exist as a
service, and the bare `databricks-claude-sonnet-5` is "no longer available. Use Unity Catalog model services". The `system.ai`
services are named `claude-*` (`ai-gateway list-model-services --parent schemas/system.ai`). The bundle's destinations name the
models (`models/system.ai.databricks-claude-*`).

## What changed
- **Austin's choice** (2026-11-24, to the eval session): "fallback to sonnet 5, haiku 5 or opus 5". There's no Haiku 5 in
  `system.ai`, and Sonnet 5 is the smaller of the two that remain, which suits a fast model's fallback. So `coding_fast` falls back to **Sonnet 5**
  (`bundles/core/resources/model_services.yml`), `coding_default`'s fallback too.
- **Haiku 4.5 is no longer a kit model.**
  - `docs/prerequisites.md`'s row and pre-flight check 4's loop drop it, and the notebook's `MODELS` matches (a test keeps them
    equal).
  - Check 4 now prints five rows.
  - kit-admin's models row says why.
- **Gap 80** (`docs/gaps.md`, `docs/plan.md`): a model service's fallback gets the primary's request as it is, so a fallback must accept
  every parameter clients send. Prove a new fallback with one adaptive request to its `system.ai` service first.

## Not changed here
- **The 52 `400`s from Haiku 5.5 itself** ("`thinking.type.enabled` is not supported … use `thinking.type.adaptive`") come from a
  client sending the older thinking form. That's for the eval session to trace (Harbor's agent settings or the trial's Claude Code), not
  a fallback question.
- **Fallback trials:** they're still left out by the gate. A heavily rate-limited run can still read Incomplete, which is the eval
  session's to tune (concurrency).

## Checks
- `ops/tests` pass locally (404, the full suite).
- **Plans:** this PR's dev bundles plan (CI) shows `core` updating `model_services.coding_fast` only. The merge deploys it, followed by the
  required 0-change re-plan.
