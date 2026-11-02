# Evidence: Genie "debug a session" space (2026-11-02)

An admin or on-call person can ask a Genie space what happened in a gateway session. It is the bundle resource
`genie_spaces.gateway_debug` in `bundles/telemetry/resources/genie.yml`.

## Design (approved before it was created)
- **One source:** `cap_obs.gateway_requests`, one row per gateway request in the workspace, about 25 to 27 minutes behind real time. It
  holds session id, requester, harness and version, service, model, status, latency, time to first byte and tokens. **No prompt text.**
- **A plain view, not a Metric View.** The success rate (2xx succeeds; 403 and 429 are left out; any other non-2xx is a failure) is
  defined in the alerts, the dashboard, the telemetry README and now here, in a column description and example queries. A governed
  Metric View would define it once; it was not built, because the alerts would not use it unless rewritten.
- **Access:** `CAN_RUN` for the alert recipient; add your admins' group in the bundle. The `requester` column holds user emails.
- **Left out on purpose:** the trace tables and the trace metadata view. They hold prompts, and the per-writer row filter is not built.
- **Five questions** (also the sample questions, each with a validated example query) and one text instruction for term resolution.

## Profile that shaped it (read-only, 2026-11-02)
1,697 rows, 406 distinct session ids, 4 requesters. **962 rows (57%) have no session id** (direct API calls and many MCP calls), and 945
have no harness. Status codes: 200, 204, 202, 400, 406, 429, 500. This is why `client_session_id`'s description says to filter out
empty values.

## Testing it through the Conversation API (as the project owner, who has `CAN_RUN`)
Each answer was compared with a direct SQL query written by hand.

| Question | Genie's result | Against direct SQL |
|---|---|---|
| Which sessions had failed requests in the last day, and on which agent version? | 8 sessions, all codex 0.166.0 | Same 8 |
| What happened in session 294f90d0-…? | 7 requests to claude-haiku-5-5, one 400 then six 200s | Same 7 rows |
| Which agent versions have the highest failure rate this week? | **First run: calendar week since Monday.** Today is a Monday, so it covered 28 requests, not the 132 of the last 7 days | Wrong window; fixed, see below |
| What was the p95 time to first byte by service yesterday? | coding_default 2433 ms, coding_fast 1772, claude-haiku-5-5 1741, coding_codex 914 | Same |
| Which requesters sent the most requests in the last hour? | One requester, 199 requests, with the sentence about the 25 minute lag | Same shape; the count moves with the clock |
| (paraphrase) Compare the failure rate of codex and claude-code over the past 3 days | codex 185 requests, 8 failed; claude-code 573, 17 | codex equal. claude-code differs from 575 and 19 by two MCP `406`s: Genie limited the query to model requests, which is consistent with the definition |
| (out of scope) What did the user ask in session 294f90d0-…? | Said it cannot tell, because the data holds timing, model, status and tokens and not message text | Correct refusal |
| (paraphrase) Which sessions had the slowest first response today? | Ranked sessions by time to first byte, 2xx model requests, non-empty session ids only | Reasonable |

## The defect, and the fix
- **"This week" was read as the calendar week.** Genie also did not use the saved example query for the question whose wording matched it
  exactly, so the examples are guidance and not a guarantee.
- **Fix:** one text instruction, `## DISAMBIGUATION: 'This week' and 'past week' mean the last 7 days, not the calendar week`, plus a
  summary rule to state the time window used. After the change the exact question returned 132 requests and 27 failures over the last
  7 days (equal to the direct query), and a paraphrase ("for the past week") used 7 days too.
- The instruction fits the skill's rule for text instructions: it resolves a term, which no column or example could pin down. The risk
  is that someone who means the calendar week gets a rolling window; the summary rule states the window, so it is visible.

## Not shown
- Each question was asked once or twice. Genie is not deterministic, so this is a spot check, not a benchmark. **No benchmarks were
  written.**
- Nothing about prompts, tool calls or what the agent did: that needs the trace tables (see `m5-client-tracing.md`).
- The success definition still lives in several places; if it changes, the column description and example queries here need editing too.
- How the space behaves for several users at once, and its cost on the shared warehouse.
- The space was created by deploying the bundle from the branch as the CI principal before the PR merged, so the PR's CI plan should
  show no changes for it.
