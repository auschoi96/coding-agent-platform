# Evidence: Harbor on Databricks Sandbox + Jobs, traced into MLflow (2026-10-30)

Workspace `coding-agent-platform-sandbox` (ws `7474652013941669`), catalog `austin_choi_coding_agent_sandbox`.

Pins:
- Harbor at `harbor-framework/harbor@c23909f`. This is HEAD, version string 0.25.0; the Dockerfile replay module isn't in any release yet.
- `databricks-sdk==0.158.0`.
- Claude Code 2.1.312.
- MLflow 3.17.2.

Code: `evals/harbor/` (the kit's approved custom-code exception).

## What a Databricks Sandbox can host (measured)

**Host:**
- Ubuntu 24.04 x86_64 microVM: 4 vCPU, 8 GB RAM, 10 GB root, 98 GB persistent home.
- Running about 7 s after `create_sandbox`.
- Passwordless sudo; open egress (PyPI, npm, Docker Hub, GitHub, GHCR).

**No nested containers.** Docker (`mount ... operation not permitted`, `unshare: operation not permitted`), rootful and rootless Podman (`newuidmap ... Operation not permitted`), and bubblewrap (`Can't mount proc`) all fail. Sudo-root runs inside a user namespace.

**Custom images:** `image_uri` returns `Custom sandbox images are not enabled in this region`.

**`execute_command_sync` limits:**
- One argument is capped at about 128 KiB (Linux `MAX_ARG_STRLEN`).
- Request bodies are capped at 4 MiB.
- stdout is capped at 512 KiB (`truncated=True`).
- The SDK HTTP read timeout is 60 s, and the SDK retries on timeout.

**The image is a pre-governed coding-agent host:**
- `claude`, `codex`, `pi`, `omni` and `ug` (`0.1.0+77638b6`) live in `/usr/local/bin`.
- The platform writes `/etc/claude-code/managed-settings.json` (gateway URL, `ug auth-token` helper, default models, `deny: WebSearch`) and `/etc/codex/managed_config.toml`.
- `~/.gitconfig` carries the Databricks Git credential helper.

So every Harbor trial's harness traffic goes through Unity Gateway as the creating user.

## Design that works

| Component | Choice |
|---|---|
| Trial environment | `cap_harbor.databricks_sandbox:DatabricksSandboxEnvironment`: one fresh sandbox per trial |
| Task Dockerfile | Replayed onto Ubuntu 24.04 with Harbor's own Dockerfile replay. RUN goes through sudo as container-like root (the `SUDO_*` variables are cleared, because Claude Code's installer refuses sudo). COPY goes through upload. |
| File transfer | Chunked base64 over `execute_command_sync` |
| Long commands | Run in the background and polled through an exit-code file |
| Orchestrator | Serverless Databricks Job (`spark_python_task`), with Harbor `-n` concurrency fanning out to sandboxes |
| Tracing | Claude Code native OTel spans go to `/api/2.0/otel/v1/traces` with `X-Databricks-UC-Table-Name`. They land in a UC trace location linked to MLflow experiment `cap-harbor-evals` (`3595307288886420`), tables `cap_traces.harbor_otel_*`. |
| Scoring | Harbor's verifier reward is logged as MLflow feedback `harbor_reward`. MLflow `{{ trace }}` judges run on the same traces. |

## Runs

| Run | Where | Result |
|---|---|---|
| `hello-world`, oracle | Laptop orchestrator → sandbox | 1/1, reward 1.0, 40 s |
| `hello-world`, claude-code via Unity Gateway (`system.ai.claude-haiku-5-5`) | Laptop → sandbox | 1/1, reward 1.0, 1 m 14 s |
| Same, with OTel → UC | Laptop → sandbox | Reward 1.0. Trace `trace:/austin_choi_coding_agent_sandbox.cap_traces.harbor/a28c4bd0…` (6 spans). `harbor_reward = 1.0` logged. Judge `efficient_completion` eval run `6058e60e05cd4f72bc62a450ccf5e77d`: mean 1.0. |
| `hello-world` ×3, claude-code | Serverless Job run `1075767470900992` | SUCCESS: 3 trials, **3 concurrent sandboxes**, mean 1.0, pass@2 1.0, Harbor 49 s, job 108 s, $0.0013. Output in `/Volumes/austin_choi_coding_agent_sandbox/cap_evals/harbor_runs/job-1793394828` |
| Terminal-Bench 2 subset (5 tasks), oracle | Laptop → 5 concurrent sandboxes | 1/5 pass (see compatibility below) |
| `hello-world` ×3, claude-code, on the committed code (with the Terminal-Bench fixes) | Serverless Job run `335437350262061` | SUCCESS: 3 trials, 3 concurrent sandboxes, mean 1.0, pass@2 1.0, Harbor 66 s, $0.0085. Output in `/Volumes/austin_choi_coding_agent_sandbox/cap_evals/harbor_runs/job-1793403008` |

Gateway attribution: `system.ai_gateway.usage` shows the trial's calls with requester `austin.choi@databricks.com`, endpoint `system.ai.claude-haiku-5-5` and status 200, about 25 minutes after the run.

## Terminal-Bench compatibility (oracle = reference solution, so failures are environment fidelity)

| Task | Base | Result | Cause |
|---|---|---|---|
| large-scale-text-editing | python:3.13-slim-bookworm | pass | — |
| code-from-image | python:3.13-slim-bookworm | reward 0 | Reference solution wrote empty output; replayed on Python 3.12 / Ubuntu |
| git-multibranch | ubuntu:24.04 | reward 0 | The test's nginx deployment never served; no init system, CMD/ENTRYPOINT not run |
| financial-document-processor | multi-stage (`COPY --from`) | unsupported | Replay needs a single stage; custom images are off in-region |
| fix-git | python:3.13-slim-bookworm | build failed | Upstream repo `TheMikeMerrill/personal-site` returns 404; broken everywhere |

**Conclusion.** Harbor on Databricks is proven for single-stage tasks that don't need long-running services, which is what kit-authored regression tasks should target (base `ubuntu:24.04`). Public benchmarks are only partly compatible until custom sandbox images are enabled.

## Problems found and fixed during the spike
- Sandbox IDs must match AIP-122 (`^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$`). Harbor session IDs contain `_`.
- Harbor's replay rejects a comment before `FROM` (Terminal-Bench's canary line). The provider plans from a comment-free copy of the build context.
- In a serverless job, the Harbor subprocess has no notebook context, so the runtime credential provider fails (`'NoneType' object has no attribute 'parent_header'`). The job passes host and token to the subprocess.
- A serverless Python task treats `SystemExit(0)` as a failure and retries. That ran Harbor twice and duplicated traces. The task now sets `max_retries: 0` and raises only on error.

## Open items
- The provider's token is the job identity's roughly 1-hour token. Runs over an hour, and run-as service principal (sandboxes aren't documented for SPs), are untested.
- `session_metadata.agent_version` in `system.ai_gateway.usage` reports 2.1.309, while Claude Code 2.1.312 actually ran. The sandbox image's managed settings stamp a static `User-Agent: ucode/… claude/2.1.309`.
- Attaching Harbor rewards to traces is a spike script for now; it isn't yet part of the job.
- Codex through Harbor on a sandbox is untested.
