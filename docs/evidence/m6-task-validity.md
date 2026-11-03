# Evidence: task validity, M6 Phase 1 item 2 (2026-11-03)

Item 2 as revised by the Harbor review (`m6-harbor-review.md`): kit tasks verify in a separate sandbox, pass `harbor lint`, and every suite
task passes with the oracle and fails with the null agent.

## Separate verifier for the kit task
- **`evals/harbor/tasks/cap-fix-median/task.toml`:**
  - `[verifier] environment_mode = "separate"`;
  - `artifacts = ["/app"]`;
  - version `1.1.0`.
- **How it works:** in separate mode Harbor starts a second environment for the verifier from the task's environment
  (`resolve_verifier_environment_definition`, `models/task/verifier_mode.py` at the pin `c23909f`), through our provider. It then uploads each
  declared artifact "to its original `source` path" (`trial/artifact_handler.py` `upload_artifacts`). So the verifier sees the agent's `/app`
  but its own `/tests`, and the agent can't change what grades it. This is the same pattern as Harbor's ProgramBench template.
- **Versioning:** a minor version bump means "regrade" in Harbor's `--diff` semantics. The task checksum changes, so `suite_digest`
  changes too: new and old rows are different suite versions.
- **Lint:** `harbor lint tasks/cap-fix-median` reported `[shared-verifier]` before and is clean after (run locally with `HARBOR_TELEMETRY=0`).
- **Registry tasks stay as published:** the terminal-bench tasks `fix-git`, `large-scale-text-editing`, `code-from-image` and
  `financial-document-processor` still share the agent's sandbox. Only kit-authored tasks are changed.

## Oracle and null runs (`cap-harbor-regression`, `agent` parameter; branch deployed to dev as cap-ci; no model calls)
| Run | Suite | Agent | Passed | Failed | Excluded |
|---|---|---|---|---|---|
| `1092509192831695` | `regression` (4 tasks) | oracle | 4 | 0 | 0 |
| `809691011485920` | `regression` | nop | 0 | 4 | 0 |
| `868770512590351` | `ablation` (2 tasks) | oracle | 2 | 0 | 0 |
| `488800065212752` | `ablation` | nop | 0 | 2 | 0 |

From `cap_evals.harbor_trial_usage`. Every suite task's verifier accepts the reference solution and rejects an untouched environment. This
is the Phase 1 exit criterion "every suite task has oracle 100% and null 0%".

**Cost of the second sandbox** (oracle on `cap/fix-median`):
- verifier phase: 24.7 s, against 5.1 to 5.5 s in four earlier shared-mode oracle runs;
- whole trial: 48 s, against 24 to 27 s.

## Not done here
- `harbor run --dry-run` in PR CI moves to item 4, which builds the eval CI workflow (it needs Harbor and the provider installed in CI).
- A real agent run on the new task version wasn't needed for this check (oracle and nop exercise the separate verifier both ways). The
  next regression run covers it.
