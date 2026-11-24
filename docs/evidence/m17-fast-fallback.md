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

**The names, observed in this session and not saved to a file.** The gateway's Anthropic route took a model service's UC name. The
two other forms tried were refused:
- `system.ai.databricks-claude-sonnet-5`: "does not exist";
- the bare `databricks-claude-sonnet-5`: "no longer available. Use Unity Catalog model services".

The `system.ai` services are named `claude-*` (`ai-gateway list-model-services --parent schemas/system.ai` listed 61, 13 of them
Claude). The bundle's destinations name the models (`models/system.ai.databricks-claude-*`). The saved file records each response's
stop reason or error text, not its HTTP code: the 200s are inferred from a parsed reply, and the 400 matches the usage rows.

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
- **The 52 `400`s from Haiku 5.5 itself** ("`thinking.type.enabled` is not supported … use `thinking.type.adaptive`") look like a knock-on
  of the same fallback. That's **inferred from timing, not from request bodies**, which the gateway doesn't log. The eval session
  traced it:
  - `MAX_THINKING_TOKENS` is set nowhere in the kit's Job or policies;
  - the 25 trials served by Haiku 5.5 alone had none of these `400`s;
  - in one session (`system.ai_gateway.usage` by `client_session_id`) the order was: Haiku 5.5 200s, a `429` then Haiku 4.5's
    "adaptive not supported", later requests without effort, then Haiku 5.5 refusing the older form.

  So Claude Code seems to fall back to `thinking.type: enabled` after the refusal. A fallback that takes adaptive thinking should end
  both, and row 2's re-run will show whether it does.
- **Shared fallback:** `coding_default` and `coding_fast` now fall back to the same model, so its rate limits are shared. While
  Haiku 5.5 is rate-limited, small-model calls cost Sonnet 5's price. Austin's three options were all larger models, so that cost was
  accepted.
- **Fallback trials:** they're still left out by the gate. A heavily rate-limited run can still read Incomplete, which is the eval
  session's to tune (concurrency).

## Checks
- `ops/tests` pass locally (404, the full suite).
- **Plans:**
  - This PR's dev bundles plan (CI) shows `core` updating `model_services.coding_fast`, and the usual three harbor Jobs'
    `--kit-commit` updates in evals.
  - Its Terraform plan (terraform-workspace #177) replaces `databricks_file.change_manifest`. `model_services*.yml` is named in the
    change manifest (`clients.tf`), so a model change publishes a new manifest, which starts `cap-evals-on-change`.
  - The merge deploys both, and each is followed by its required 0-change re-plan.
