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

**Custom images:** at first, `image_uri` returned `Custom sandbox images are not enabled in this region`. Once Artifact Registry (DAR) and Databricks Container Services were enabled, custom images work; see [Custom images](#custom-images-artifact-registry) below.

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
| Terminal-Bench 2 subset (5 tasks), oracle, **custom images** | Laptop → 5 concurrent sandboxes | **4/5 pass**, 3 m 26 s. The one failure is a reserved port (see compatibility below). |
| `fix-git` + `large-scale-text-editing`, claude-code (`system.ai.claude-haiku-5-5`), **custom images** | Serverless Job run `740167806616454` | SUCCESS: 2/2, reward 1.0, 2 concurrent sandboxes, Harbor 6 m 33 s. 43 Claude Code spans in 2 traces in `cap_traces.harbor_otel_spans`. Output in `/Volumes/austin_choi_coding_agent_sandbox/cap_evals/harbor_runs/job-1793405249` |

Gateway attribution: `system.ai_gateway.usage` shows the trial's calls with requester `austin.choi@databricks.com`, endpoint `system.ai.claude-haiku-5-5` and status 200, about 25 minutes after the run.

## Terminal-Bench compatibility (oracle = reference solution, so failures are environment fidelity)

| Task | Base | Dockerfile replay | Custom image | Cause of remaining failure |
|---|---|---|---|---|
| large-scale-text-editing | python:3.13-slim-bookworm | pass | pass | — |
| code-from-image | python:3.13-slim-bookworm | reward 0 (replayed on Python 3.12 / Ubuntu) | pass | — |
| git-multibranch | ubuntu:24.04 | reward 0 | reward 0 | The task binds nginx to port 8443, which the sandbox runtime already holds (`bind() to 0.0.0.0:8443 failed (98: Address already in use)`) |
| financial-document-processor | multi-stage (`COPY --from`) | unsupported | pass | — |
| fix-git | python:3.13-slim-bookworm | build failed (upstream repo deleted) | pass (the prebuilt image already contains the repo) | — |

**Conclusion.** With custom images, public Terminal-Bench tasks run at their real fidelity: 4/5 oracle passes, versus 1/5 with replay. The remaining failure is a port the platform reserves. Tasks without a prebuilt `docker_image` still use replay.

## Custom images (Artifact Registry)

**Setup used:**
- Schema `austin_choi_coding_agent_sandbox.cap_images`.
- Registry `7474652013941669.container.us-east-2.cloud.databricks.com`.
- `databricks auth docker configure --profile coding-agent-platform-sandbox` (CLI ≥ 1.18; U2M OAuth profiles only).

**What a custom-image sandbox does (measured):**
- **Startup:** RUNNING 24–27 s after create, versus about 2 s for the default image.
- **Acceleration:** reached `SUCCESS` 1–2 minutes after push (the docs say 15+).
- **User:** commands run as the platform's non-root `sandbox-agent` (uid 10086). The image's `USER` is ignored and there's no root path. Neither the SDK (v0.158.0, the latest) nor the API has a run-as option.
- **Environment:** the image's `WORKDIR` and `ENV` values are kept, except `PATH`, which the platform replaces with a non-root `PATH` that has no `/usr/sbin`.
- **Platform files:**
  - the platform still mounts `/run/lakebox/` (`databrickscfg`, `claude-settings.json`, `codex-config.toml`, `omnigent-config.yaml`);
  - it doesn't install `claude`, `codex`, `ug` or the Databricks CLI;
  - Harbor installs the harness inside the trial.
- **Reserved ports:** the sandbox runtime holds 7782, 7802, 7945, 8443, 9090, 9091, 9444 and 18767 in another namespace. Tasks can't bind them.

**How each task image is derived.** `evals/harbor/sandbox-image/Dockerfile` builds `FROM` the task's prebuilt `docker_image`. It adds `sudo` with a passwordless rule for `sandbox-agent`, and writes the image ENV to `/etc/sandbox-image.env`, which the provider sources. Images are named `<schema>.<owner>-<name>:<tag>-sandbox`.

The provider uses the image when `image_schema` is set and Harbor would use the prebuilt image (`should_use_prebuilt_docker_image`). Otherwise it replays the Dockerfile.

**Registry auth (measured):**
- The documented host flow works: the laptop's U2M credential helper, username `oauthtoken`.
- A sandbox's own token (36-character `dke…`, from `/run/lakebox/databrickscfg` and `ug auth-token`) is rejected (`401 Malformed token`). A sandbox can't push images as itself.
- **A service principal can push with M2M OAuth.** The CLI credential helper and `databricks air images push` only accept `databricks auth login` profiles (`databricks/cli@343ae60` `libs/dockercredentials/profile.go` rejects any other `auth_type`), but the registry itself accepts an SP token. Test setup:
  - SP `cap-image-publisher` (app id `355ef0a0-4070-460f-8757-99bb9117a275`), with no workspace entitlements;
  - grants: `USE CATALOG` on the catalog, and `USE SCHEMA`, `CREATE VOLUME`, `WRITE VOLUME`, `READ VOLUME` on `cap_images`;
  - a 30-day OAuth secret, minted straight into UC secret `cap_secrets.cap_image_publisher_oauth` (expires 2026-11-30);
  - the test read the UC secret with `include_value`, got a client-credentials token (a 1016-character JWT), then ran `crane auth login -u oauthtoken` in an isolated `DOCKER_CONFIG`.

  Results:
  - Manifest GET worked.
  - A PUT of the identical manifest bytes (`crane edit manifest` with stdin, which always PUTs; `internal/cmd/edit.go@v0.22.1`) returned 200 for `alexgshaw-code-from-image:20251031-sandbox`. The artifact still had 3 versions afterwards.
  - Negative control: with `WRITE VOLUME` and `CREATE VOLUME` revoked, the same PUT returned `DENIED: Access denied to artifact … Check your Unity Catalog permissions`. Grants were restored afterwards.
  - Plain `crane push` of an existing digest isn't a write test: crane sees `existing manifest` and skips the PUT.
- **UC secrets** suit Databricks-side readers (a Job's `dbutils.secrets.get`, REST `include_value=true`). An external CI runner still needs its own Databricks credential to read one, so the secret can't bootstrap GitHub Actions. For GitHub, the secret-free option is a federation policy on the SP, which account admins create (`databricks account service-principal-federation-policy create`).

**Laptop note.** The Databricks Forward Trust TLS inspection blocks Docker Hub pulls inside Colima (`x509: certificate signed by unknown authority`). The spike worked around it without changing any trust store:
1. `crane` (go-containerregistry v0.22.1, checksum-verified) pulls the base image on the macOS host, which trusts the CA.
2. `docker load` loads it into Colima.
3. `docker build --platform linux/amd64` builds the derived image (apt uses HTTP).
4. `crane push` pushes it to the registry.

CI runners don't have this problem.

**Immutability.** Artifact Registry versions can't be deleted. Only public Terminal-Bench images, plus their derived `-sandbox` copies, were pushed (10 versions across 5 artifacts).

## Problems found and fixed during the spike
- Sandbox IDs must match AIP-122 (`^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$`). Harbor session IDs contain `_`.
- Harbor's replay rejects a comment before `FROM` (Terminal-Bench's canary line). The provider plans from a comment-free copy of the build context.
- `COPY <file> <dir>` without a trailing slash (`WORKDIR /app`, then `COPY orig.c /app`; found in the M15 calibration, 2026-11-17)
  moved the uploaded file to `/app/<random>.bin` instead of `/app/orig.c`, where Docker puts it, so the next `RUN` failed: Harbor's plan
  marks a destination as a directory only for a trailing slash, `.` or several sources. It broke 4 of the 35 Terminal-Bench 2.0 tasks
  whose Dockerfiles replay (chess-best-move, path-tracing, path-tracing-reverse, write-compressor). The provider now asks the sandbox
  (`test -d`, from `/`) for a single file source, as Harbor's Snowflake provider does. Oracle, one attempt, Dockerfile replay
  (print-only run `scratch-m15-replay-723937991242731`, on this code): the 4 scored 1, and so did 3 tasks with other COPY forms as controls
  (build-pov-ray copies to a file path, crack-7z-hash copies a directory to `./`, regex-log has no COPY).
- In a serverless job, the Harbor subprocess has no notebook context, so the runtime credential provider fails (`'NoneType' object has no attribute 'parent_header'`). The job passes host and token to the subprocess.
- A serverless Python task treats `SystemExit(0)` as a failure and retries. That ran Harbor twice and duplicated traces. The task now sets `max_retries: 0` and raises only on error.

## Open items
- Image refresh isn't automated. SP push auth is proven (see Registry auth). The CI workflow, and how GitHub gets the SP credential (a federation policy or a repo secret), aren't built yet. Today it's a manual laptop procedure.
- The provider's token is the job identity's roughly 1-hour token. Runs over an hour, and run-as service principal (sandboxes aren't documented for SPs), are untested.
- `session_metadata.agent_version` in `system.ai_gateway.usage` reports 2.1.309, while Claude Code 2.1.312 actually ran. The sandbox image's managed settings stamp a static `User-Agent: ucode/… claude/2.1.309`.
- Attaching Harbor rewards to traces is a spike script for now; it isn't yet part of the job.
- Codex through Harbor on a sandbox is untested.
