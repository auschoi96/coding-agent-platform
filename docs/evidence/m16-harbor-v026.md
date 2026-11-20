# M16 PR-H3: Harbor v0.26.0

The eval Jobs move from Harbor `c23909f` (2026-10-30) to the `v0.26.0` tag, pinned by its commit `3cb627394b95d3ae605f31e0d694edf508cf4b7b`
(2026-11-13; `compare/c23909f…v0.26.0`: 129 ahead, 0 behind). The source was read at both commits. These notes cite paths under
`src/harbor/` at the tag unless they say otherwise.

## What changed in Harbor that the kit depends on
- **Error policy** (`models/trial/error_policy.py`):
  - `FailureCause` is gone, and `ErrorPolicy`'s fields are now `should_retry`, `should_grade` and `has_valid_reward`.
  - `ExceptionInfo.policy` and `TrialResult.reward_valid` are computed fields saved in `result.json`. `reward_valid` is false when the
    verifier wrote no reward, even if nothing was raised.
  - A suite can override a type's policy (`override_error_policy`), and the override is saved with the exception.
- **New defaults:**
  - `NonZeroAgentExitCodeError` (was retried and excluded) and `AgentTimeoutError` are graded and valid: a crashed or timed-out harness
    is the agent's failure. This fixes the audit's "a crashed harness is excluded, not failed" without kit configuration.
  - A type Harbor doesn't list is graded and valid; at the pin it was excluded and re-run.
  - `trial/single_step.py` now catches every agent-phase exception and runs the verifier unless the type isn't graded. So the provider's
    plain `RuntimeError` from a failed file transfer would have become a graded, valid trial.
- **Environments** (`environments/base.py`, `environments/factory.py`):
  - A provider can declare `options_model`. Harbor validates the job's environment kwargs against it when it creates the job
    (`job.py:179`) and in the CLI's preflight (`cli/jobs.py:113-118`), before any trial.
  - `preflight(kwargs)` takes kwargs now. The kit's provider doesn't override it.
- **Unchanged:**
  - `agents/installed/claude_code.py` and `agents/base.py` are byte-identical, and the CLI flags `harbor_job.py` passes all still exist;
  - `job resume -f` matches exception types exactly, as before;
  - `lock.json` still records `harbor.version` and `harbor.git_commit_hash`;
  - stored `result.json` files from the pin parse with the new models (`schema_version` defaults to 1).
- **Telemetry:** `HARBOR_TELEMETRY=0` still turns off every vendor call (`telemetry.py`). A `harbor run` makes no new default-on network
  call. `--upload` is off by default.
- **Dependencies:**
  - Python 3.12 or later;
  - pydantic 2.14 or later (pip resolved 2.14.3);
  - litellm 1.92 or later, so the kit's `litellm==1.106.6` pin stays.
- **pass@k:** Harbor's `pass_at_k` skips invalid trials and stops counting a missing reward as 0. `log_run.py`'s pass@k metrics are
  comparable only within one `harbor.version` tag.
- **Resume across versions:** resuming a job written by the pin fails (`job.py:977-990`: the lock's retry exclusions differ). The kit
  resumes only within the run that wrote it.

## What the kit changes
- **`results.py`:**
  - `reward_valid` is Harbor's own value, and `retryable` is the applied policy's `should_retry`;
  - `failure_cause` is the kit's category (`agent`, `infra`, `provider`, `verifier`, `config`, `cancelled`, `unclassified`). It comes
    from Harbor's default policy for the type; only the four verifier errors are named, because Harbor gives them a provider error's
    policy;
  - `labels` records `harbor_version` and `harbor_commit` from the job's `lock.json`;
  - the backfill (`cap-record-trials`) skips a run another Harbor version made, since it would grade it by rules the run didn't use.
- **`harbor_job.to_rerun`:** reads the policy Harbor applied (`exception_info.policy`), which includes a suite's override.
- **The provider:**
  - a failed file transfer raises `HealthcheckError` (Harbor's sandbox group: re-run, not graded) instead of `RuntimeError`;
  - `DatabricksSandboxOptions` declares its kwargs, so a misspelt `--ek` fails the job.
- **`gate.py`:** the slot includes `labels.harbor_version`, which is also written to the gate row's `labels`. The first runs on v0.26.0
  therefore have no baseline (`no_baseline`) until three have run.
- **No `override_error_policy`:** v0.26.0's defaults are the kit's intent. A test pins them, so a later Harbor that changes them fails
  CI instead of moving verdicts.
- **The wheel and the bundle trigger:** `policies/claude` is no longer in the wheel, and `bundles.yml` no longer triggers on it. Since
  PR-H1 and PR-H2, trials read the drop-ins from the clients volume.
- **The dashboard:** the Reliability page's excluded trials use `harbor_trial_usage.outcome`, which maps both versions' categories
  (PR-H2).

Two consequences to keep in mind when reading rows:
- `reward_valid` is false whenever the verifier wrote no reward, with or without an exception; the usage view's outcome is then
  `no_reward`;
- a suite's `override_error_policy` changes `reward_valid` and `retryable`, but not the category, which comes from Harbor's default
  policy for the type.

## Local checks (2026-11-20)
- **Tests:** 234 pass with Harbor v0.26.0, litellm 1.106.6 and databricks-sdk 0.168.0 (`~/.cap-dev/.venv-evals-v026`). They include
  a category for every type in Harbor's list, the new defaults, an unlisted type graded as the agent's, the provider's transfer
  failures as `HealthcheckError`, and its kwargs. Ruff is clean.
- **Dry run, no workspace access, throwaway HOME:** `harbor run --dry-run` of `suites/smoke.yaml` with the provider and the Job's
  kwargs: "Dry run OK — 1 trial(s)". Adding `--ek bogus=1` fails before any trial with exit 1: "Invalid kwargs … Unknown option
  'bogus'".
- **Stored results:** three `result.json` files written by the pin parse with v0.26.0's `TrialResult`, read-only: two from
  2026-11-20's reruns and one from that day's canary.

## Acceptance, written before the runs
1. **Oracle on smoke after the deploy** (agent `oracle`, 1 attempt): reward 1; `labels.harbor_version` = `0.26.0` and `harbor_commit`
   = the tag's commit; `failure_cause` null; the gate reads `no_baseline` (a new slot). It costs no tokens.
2. **A forced Sandbox failure** (a one-time submit as cap-eval: `evals/kit-tests/suites/regression.yaml`'s `fix-git`, which starts
   from a prebuilt image, with a bogus `--image-schema`; a Dockerfile-replay task such as `cap-fix-median` ignores the schema). Every
   attempt fails to start. Each is recorded as `infra`, `retryable` true and `reward_valid` false. `harbor job resume` re-runs the
   excluded trials once, with the first attempts under `excluded/`. This is the only real test of resume at v0.26.0: its lock check is
   new (`job.py:977-990`), and the audit only inferred that a same-version resume passes. It costs no tokens.
3. **A crashing drop-in** (a one-time submit with an extra `--claude-settings` folder holding a drop-in that makes Claude Code exit
   non-zero; variant `acceptance:crashing-drop-in`). Two outcomes are possible, because Harbor reclassifies a non-zero exit by its
   output (`agents/installed/base.py:495-570`):
   - **output that matches none of Harbor's patterns:** the trial is valid, with reward 0 and `failure_cause` `agent`, not excluded.
     This is the pass;
   - **output that matches an authentication or model pattern** ("Not logged in", "Invalid API key", "Cannot use this model"): Harbor
     records `AgentAuthenticationError` or `ModelNotFoundError`, which it doesn't grade. The trial is then `config` and excluded. A
     policy change that breaks sign-in then reads as excluded, not failed, and only the share of valid trials shows it (PR-J's
     Incomplete rung). Record which pattern matched.
4. **The first three as-shipped runs on v0.26.0** (the nightly canary, or change runs) seed the new slot: `no_baseline` until three
   have run, then a normal verdict. No extra seeding runs, since PR-J replaces these statistics; seed for a specific change only if one
   needs a verdict in that window. PR-H2's own change run (its new manifest) runs on the pin, in the old slot. This PR changes no Terraform
   input, so it starts no change run: the first as-shipped run on v0.26.0 is the next canary, or the change run of the next applied
   change. The results below name each seeding run. Expect a break in the history at the upgrade, for definitional reasons:
   - fewer `unclassified` exclusions (the pin's `unclassified` was `NonZeroAgentExitCodeError`, which v0.26.0 grades);
   - a lower infra-error exclusion rate;
   - pass@k that isn't comparable across the boundary.

## Results (2026-11-20, after #154 deployed with empty plans; job 564048586997144 and one-time submits as cap-eval)
| Item | Run | Result |
|---|---|---|
| 1. Oracle on smoke | 265242060596546, `acceptance:oracle-v026` | Pass. Reward 1, valid, `failure_cause` null, `labels` `{"harbor_version": "0.26.0", "harbor_commit": "3cb6273…"}`. Gate `no_baseline` (a new slot); the gate row's `labels` carry `harbor_version`. Every task succeeded. |
| 2. Forced Sandbox failure | 598401581561531, `acceptance:forced-sandbox-failure`, `evals/kit-tests/suites/regression.yaml`, oracle, bogus schema | Pass. `fix-git` and `large-scale-text-editing` (prebuilt images) have two rows each: the first attempt and the resume's re-run, all `SandboxBuildFailedError`, `infra`, `retryable` true and `reward_valid` false. So resume works at v0.26.0, lock check included. The two Dockerfile-replay tasks ignored the schema and passed (reward 1). |
| 3a. Crashing drop-in, broken sign-in (`apiKeyHelper` exits 1) | 574378007833177, `acceptance:crashing-drop-in-auth` | Pass, outcome (a). Claude Code exited 1 about 6 s into the run. Its output matched none of Harbor's patterns, so the verifier ran: `NonZeroAgentExitCodeError`, `agent`, valid, reward 0. A policy change that breaks sign-in now reads as a failure, not an exclusion. |
| 3b. Crashing drop-in, malformed JSON | 1004366984273113, `acceptance:crashing-drop-in-json` | A third outcome, not pre-registered. Claude Code refuses to run at all with a malformed managed drop-in: even `claude --version`, at the end of Harbor's agent setup, exits 1 with "Managed settings document could not be parsed as a JSON object; none of its settings are in effect. Fix or remove it." The failure is in setup, so no verifier ran. The row is `NonZeroAgentExitCodeError`, `agent`, `reward_valid` false (no reward), not retried; its outcome in the usage view is `no_reward`. |

What 3b means:
- A malformed published drop-in fails closed for every developer, and in evals every trial is excluded. Under the current gate's
  80%-valid rule (PR-A) such a run reads `incomplete`, not green.
- For PR-J: the ladder checks Incomplete before Broken, so a run where every trial crashed this way reads Incomplete unless the
  Incomplete check counts settings-caused crashes as valid failures. Not every setup failure is the agent's, though:
  - an install that fails on the network raises the same `NonZeroAgentExitCodeError` in setup;
  - the install timeout (`AgentSetupTimeoutError`) is already `infra`.

  The row's signal for "failed before the agent ran" is `failure_cause` `agent` with `agent_sec` null (3b: null; 3a: 5.8 s). Of
  those, only a crash with Claude Code's "Managed settings document could not be parsed" message should count as Broken; any other
  setup failure stays infra or Incomplete. Harbor's `override_error_policy` keys on the type alone, so this needs the message, which is kit
  logic. Grading stays as it is until then: the run reads `incomplete` and nothing passes silently.
- Before merge: config-check's first step fails any Claude Code drop-in, in any tier, that isn't one JSON object as JavaScript's
  `JSON.parse` reads it, and any Codex managed file that isn't valid TOML. It's proven on a copy with six planted drop-ins (two
  concatenated objects, an empty file, `NaN`, a byte-order mark, an array, a trailing comma) and a broken `requirements.toml`: all are
  named and the step exits 1. `jq`, which the first draft used, passed four of those six. Before that step, only the environment's
  `55-cap-mcp.json` was parsed (by `jq` in the MCP step).

4. **Seeding:** pending, the next nightly canaries.

