# M15 follow-up: Harbor's simulated user in a Databricks Sandbox (spike, 2026-11-18)

Why: the kit-admin and kit-evals skill evals are unattended (one instruction, no one to answer), so they couldn't see the failures
of the second clean-room install: replies that pointed at a file instead of giving the commands, and an eval setup that never
asked the admin anything. A local harness (a second Claude playing the admin, not kit code) caught those; this spike checks whether
Harbor's own simulated user, which the Jobs could run, works in the kit's sandboxes.

**Setup.** `evals/kit-tests/suites/spikes/simulated-user.yaml` (dev only): the smoke task `cap-fix-median`, a `user_agent` of
`claude-code` on `coding_fast` with the target's permission kwargs, and `bridge: {kind: acp}` (`docs-mintlify/jobs/simulate-a-user.mdx`
at the Jobs' pin `c23909f`: the user agent gets the instruction, the target starts without it, `acpx` 0.11.2 carries the messages).
One-time run `986578797965808` as cap-eval from a dev wheel on a scratch volume, the Job's harbor flags, print-only (no table rows).

**Result.**
- The trial completed in 2 minutes with reward 1.0. Its folder has `user-agent/` and `agent/bridge-trajectory.json` (117 ACP messages:
  `session/new`, one `session/prompt` from the user agent, 91 `session/update` chunks, 2 permission requests).
- The user agent's one prompt restated the task; the target fixed all three bugs and explained them. The default persona gives the
  whole task at once, so this was one exchange, not an interview.
- The gateway, the standard tier's drop-ins and Harbor's install of `acpx` all worked in a Databricks Sandbox; no kit code changed:
  a suite's `user_agent` block is enough, and `harbor_job.py` passes the suite as is.

**What an eval of the skill in conversation still needs** (not built):
- a persona that answers only what it's asked (the local harness's personas are the starting point) and a task whose instruction
  is the admin's situation (the kit-admin and kit-evals fixtures);
- a grader for the conversation. The separate verifier sees only `/logs/verifier`, not the conversation, so the rules (commands in
  every reply that hands a step over, no comments in pasted blocks, the eval interview asked, no off-task calls) would run after the
  trial on `agent/bridge-trajectory.json` in the volume, as the integrity task reads trajectories today;
- a cost check: each turn is a target turn plus a user-agent turn, and a real install conversation runs for many turns.
