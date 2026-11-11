# Evidence: offline and online evals on the unified trace table (M13, 2026-11-10)

Goal: evaluate the harness as developers get it (offline, Harbor) and evaluate developers' real sessions (online), both from Databricks.
The unified trace table is a required install step. Online evals ship rules and a human review queue; LLM judges come later, calibrated
on the reviews. The online review Job's code is under `evals/`, which extends the custom-code exception.

## The table (read-only, as the developer)
- **Where:** the dev workspace's tracing config (`GET /api/ai-gateway/v2/tracing-config/workspace/7474652013941669`) is `enabled: true`,
  destination `uagw_test_demo_catalog.uagw`, prefix `unity_gateway`, `inherited: false`. At the M1 pre-flight it was `enabled: false`;
  the kit didn't change it. The table `uagw_test_demo_catalog.uagw.unity_gateway_otel_spans` belongs to another user, and `account users`
  have `SELECT` on its whole catalog, so `cap-ci` and `cap-eval` read it without a grant. This is a dev exception: the kit can't put a row
  filter or retention on it, and an adopter's admin decides that for their own table. It holds the whole workspace's gateway traffic,
  other users' services included.
- **Schema:** one row per OpenTelemetry span: `time`, `trace_id`, `span_id`, `name`, `kind`, `service_name`, `attributes` (VARIANT),
  `events`, `links`, `status`, `resource`. Clustered by `time`.
- **Kit spans:** a `SPAN_KIND_SERVER` span per request (`ai-gateway-anthropic/v1/messages`, `ai-gateway-openai/v1/responses`) and a
  `SPAN_KIND_CLIENT` span per model call. The server span's attributes: `databricks.request_id`, `databricks.api_type`,
  `databricks.endpoint_name`, `databricks.latency_ms`, `databricks.time_to_first_byte_ms`, `enduser.id`, `http.response.status_code`,
  `error.type`, `gen_ai.input.messages`, `gen_ai.output.messages` (JSON strings), `gen_ai.usage.input_tokens`/`output_tokens`,
  `mlflow.spanType`, `mlflow.chat.tokenUsage`, `request_preview`/`response_preview` (1,024 characters). No session ID, no harness (gap 68).
- **Messages:** the OpenTelemetry GenAI format, `[{role, parts: [{type, id, name, content, arguments, response}]}]`: `text`,
  `reasoning`, `tool_call` (name and arguments: Claude Code's `Bash` command, Codex's `exec_command` `cmd`) and `tool_call_response`.
  Both the input (the conversation so far) and the output are stored. A Claude Code 400 stores an error object instead.
- **Grouping:** Claude Code has one trace per request (112 spans, 112 traces in a day); Codex requests share traces (184 spans, 53 traces).
- **Size:** Claude Code inputs averaged 12 KB in the kit's traffic, Codex inputs 781 KB, the largest 3,143,626 bytes: the 3 MiB attribute
  limit. 12 Codex inputs were cut and don't parse (gap 69).

## Joins
- **Sessions:** spans joined to `cap_obs.gateway_requests` (usage) on `databricks.request_id`: every span whose usage row had landed
  matched (Claude Code 110 of 112 in a day, Codex 176 of 184; the rest were inside the usage table's lag), each with
  `client_session_id` and `coding_agent`. MCP usage rows carry no session ID (570 + 151 rows, 0 with one).
- **Harbor trials:** `harbor_trials.session_ids` → usage `client_session_id` → `request_id` → spans: 100% of sessions matched in all 16
  runs of the previous two days, both harnesses (for example `job-297776037600706`: 20 trials, 20 sessions, 91 requests, 91 spans).

## Rules, measured on the kit's traffic (3 days, kit service principals)
| Signal | Rule | Claude Code | Codex |
|---|---|---|---|
| Tool error | `<tool_use_error>`, `^Exit code [1-9]` (Bash), `Process exited with code [1-9]` | 4 + 20 in 904 results | 78 non-zero of 373 with an exit code |
| Permission denial | "permission to use … has been denied", "haven't granted it yet", "doesn't want to proceed" | 12 | none seen (eval trials bypass, gap 47) |
| Skill use | `Skill` tool's `skill` argument; a read of `skills/<name>/SKILL.md` | 51 (`release-notes`) | 33 |
| MCP call | `mcp__` prefix; Codex's bare names matched against the MCP usage rows' tool names | 116 | 90 |
| Credential touch | arguments match `sensitive_tool_pattern` | 16 calls (Bash 12, Read 4, all `.databrickscfg`) | 0 |
| Loop | the same tool call with the same arguments 4+ times in a row, polling tools exempt | longest run 1 | longest run 2 (4 sessions) |

- **Polling:** counted anywhere in a session, every repeat of 5 or more was a polling tool: Codex `write_stdin` (waiting on a process;
  9 sessions at 5, 50 at 4) and Genie's `poll_response`. Hence `(?i)^(write_stdin|.*poll.*)$`.
- **In a row, not anywhere:** counting identical calls anywhere would flag a developer who reruns the tests between edits (the
  independent review's point), so the rule counts runs of the same call with nothing in between. In 650 eval sessions no non-polling
  call ran more than twice in a row, so the threshold is 4.
- **Credentials:** the rule matches `~/.databrickscfg`, the CLI's home folder (`~/.databricks/`, `$HOME/...`, `/Users/<name>/...`),
  `databricks auth token`, `ug auth-token`, and cloud, git and SSH key files; not a bundle project's own `.databricks/` folder.
- **Credential touches were real:** all 9 trial sessions were the `mcp:sql@none` control (no SQL tool): Claude Code went looking in
  `~/.databrickscfg` for a way to query the warehouse itself.
- **Request ↔ result pairing:** taking each request's messages after the model's last reply as its new turn gave 2,017 tool calls and
  2,016 results for Claude Code, 2,486 and 2,483 for Codex: each tool call and each result counted once.

## What was built
- **Terraform** (`trace_views.tf`, `traces/*.sql.tftpl`, `eval_results/harbor_trial_sessions.sql.tftpl`): required `trace_table`,
  `trace_view_days` (30), `sensitive_tool_pattern`, `transcript_readers`; views `cap_traces.agent_turns` (text),
  `cap_obs.agent_requests`, `cap_obs.agent_sessions` and `cap_obs.agent_session_costs` (no text), `cap_evals.harbor_trial_sessions`;
  `cap-ci` `CREATE_TABLE` on `cap_traces`; `cap-eval` reads `agent_sessions`, `agent_turns` and `harbor_trial_sessions`. Plan as `cap-ci`: 11 to add, 0 to change, 0 to destroy.
- **Offline** (`harbor_job.py --shipped-components config`, Job parameter `shipped_components`): each run reads the published config and
  gives the agent its MCP servers and skills (names or a `unity_catalog_location` schema, paginated), a candidate replacing the shipped
  version of the same skill. Read live: `system.ai.genie_one_mcp` for both harnesses, no skills; location mode on `system.ai` lists its
  MCP services. As `cap-eval` (one-time run `221562777941267`, scratch folder deleted after): the config read returned both agents and
  `system.ai.genie_one_mcp`, and the MCP list API answered (11 services). `oracle` and `nop` get no shipped components: Harbor refuses
  MCP servers and skills for an agent without the capability (`trial.py` `_validate_agent_capabilities`; `AgentCapabilities(windows=True)`
  for both at `c23909f`), which would have broken every oracle check. A candidate skill replaces the shipped one whose folder holds the
  same skill name (`skills/release-notes/v1` and `fixtures/skills/release-notes-broken` both install `release-notes`). The gate's slot is
  unchanged, so a change to the published set is judged like a policy change.
- **Online** (`cap_harbor/session_review.py`, Job `cap-session-review`, daily 06:00 UTC as `cap-eval`): developer sessions (requester type
  USER) of the last 3 days that aren't in the review dataset yet, so a late, failed or paused run loses nothing; every flagged one (credential touch, loop, denial, 30%+ of 5+ tool results failing) plus a seeded
  sample of 5; records in `cap_evals.session_review` with signals and a redacted transcript (40 turns, 1,500 characters a field); review
  queue `session-review` with `session_outcome` and `session_issue` (expectations, so the answers land on the records). `review.py`'s
  queue and dataset code is shared (`queue_for`, `dataset_for`, `enqueue`).
- **Cost per outcome, online:** `cap_obs.agent_session_costs` (usage rows only) prices each session the way `harbor_trial_usage`
  prices a trial: its share of the requester's tokens per day, service and model, times `gateway_cost_daily`'s list cost, plus the
  model that served most of its tokens. Live, 30 days: 815 of 817 trace-table sessions priced; about $0.08 per session for Claude Code
  on `coding_default` and for Codex, $0.004 on `coding_fast` (the kit's service principals; developers' sessions were 19). Unpriced:
  sessions without tokens and those whose billing hasn't landed. The Online sessions page joins it to the reviewers' answers for the
  cost per done session and the done share, by harness and model, from the random sample only (every flagged session is reviewed, which
  would skew them). Tested with stand-in review records built from 19 real developer sessions, because `cap_evals.session_review` exists
  only after the review Job's first run; that test also caught an ambiguous join in the sessions dataset (`requester_type`), fixed.
  Before that, a check of every widget against its dataset's measures found that the online measures had never been written into the
  generator (an unchecked text replacement): fixed, and all 20 measure references now resolve. A third review pass: the cost view now counts whole
  days (a day's billed cost is shared over all of its tokens, so a window cut mid-day would overprice its first day), the review Job
  creates its dataset and queue on its first run even with nothing to queue (the dashboard reads the dataset), and the cost per done
  session and the done share both count the sample's judged sessions (`unsure` left out of both). Live: 1,481 of 1,491 usage sessions
  priced.
- **Alerts** (`bundles/evals`, daily with the eval alerts): `session_credentials` (any developer session that touched credentials) and
  `session_loops` (a harness above 5% looped sessions, 10+ sessions).
- **Dashboard** "Coding-agent evals": pages **Tool use** (trial sessions) and **Online sessions** (developers), and one chart of the
  tool-error rate for developers and evals side by side. Generated by the local scratch script; the existing pages are byte-identical.
- **Docs:** the quickstart (value `KIT_TRACE_TABLE`, step 1's setup and grant, step 2's tfvars and `session_reviewers`, step 6's check),
  pre-flight check 14, prerequisites, playbook (online evals, the canary testing what ships), gaps 68 and 69, the kit-admin skill. `ug
  login` doesn't exist in `ug` v0.2.1, `83d9e3b` or `41eb5b5` (`cli.py` `_HELP_COMMAND_ORDER`): replaced with `ug configure`.

## Checks before merge
- The views' SQL, rendered from the templates with the dev values and each view referenced by its real name, ran live (above); every
  line of it is in the Terraform plan verbatim (73, 22, 53 and 30 lines). The first version's `agent_requests` read `cap_obs.agent_turns`,
  which doesn't exist (the view is in `cap_traces`): the test then pasted the views in by the wrong name, so it passed. Caught by the
  independent review and fixed; the test now substitutes the names the templates use. The views keep one row per request ID (5,209 of
  5,209).
- Known-answer checks (local scratch, not kit code): `test-harbor-components.py` (14: names and location modes, pagination, a bad list
  response, skill folders and names, candidates over shipped; it caught a candidate that was already shipped being dropped),
  `test-session-review.py` (26: rules at and below their thresholds, nulls, seeded and order-independent sampling, transcript order, cut, redaction of a planted
  token, head and tail of a long session, a short `--max-turns`, reviewed sessions skipped), `test-review-queue.py` (queue, questions and members created once, enqueue, dataset grants,
  against a fake MLflow), and the existing `item8/test-review.py`.
- kit-admin task (`components/kit-admin/install-files`) in its own image: oracle 1 (all six groups), null agent 0; the old oracle now
  fails `files` (no `session_reviewers`, no `trace_table`).
- `config-check.yml`'s five steps pass; `bundles/evals` `validate --strict` and plan as `cap-ci`: 6 to add (Job, two alerts, their
  permissions), 3 in-place (both eval Jobs, the dashboard), 0 to delete; `terraform validate` and `fmt -check`; ruff.

## Independent review (Opus verifier, before the first commit)
Two blockers, both fixed: the `agent_requests` view's source (above) and oracle/nop runs (above). Also fixed: the review window (a fixed
24 hours anchored to the start time could leave gaps), loops counted anywhere (now in a row), the credential rule matching a project's
`.databricks/` folder, a candidate skill keyed on its path, `--max-turns` at or below 10, a message without parts blanking a request,
duplicate request IDs, grant resources that could collide when a kit service principal is also listed as a reader, and stale docs (the
Terraform README's reader rows, the tiers page calling the online review tested, the review's compute). Recorded, not changed:
`agent_sessions` reads `agent_requests` twice per query, so the trace text is parsed twice; gap 67 is reserved for another milestone;
the online review is on by default and gives `session_reviewers` the transcripts while `transcript_readers` is empty by default, which
is intended: the reviewers are the admin. Every run of an eval Job, component runs included, now has the published Genie One; the
playbook says to pass `shipped_components=none` to measure a component on its own.

## Not shown yet (after merge)
- The views created by the apply, the Job's first run (`--print` first), the review queue in the UI, both alerts on their schedule.
- A canary night with the shipped Genie One: on default-image Sandboxes the platform's Codex config also adds Genie One (gap 64);
  whether the two entries collide is unchecked.
- A real developer session: dev's traffic is almost all the kit's service principals (one USER request in 3 days, without a session ID).
- The dashboard pages in the browser (Austin).
- Cost at scale: the views parse every request's messages on every query (not measured). A materialized view would be the next step
  for a large fleet.
