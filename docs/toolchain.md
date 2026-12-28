# Toolchain (pinned for development and CI)

What developers' machines get is pinned per environment in `config/<env>/client.json`. Below, the two `ug` rows and the Claude Code
and Codex CLI rows are the kit's own pins, from `config/dev/client.json`; `.github/workflows/config-check.yml` fails a pull request
where they differ from it.

| Tool | Version | Notes |
|---|---|---|
| Databricks CLI | 1.26.0 | `brew upgrade databricks`; skills verbs (`ai-gateway create-skill`, `finalize-skill`, `list-skills`) need ≥ 1.23, and `bundles/admin`'s `config.env` needs ≥ 1.24 (older versions plan an app update on every run, databricks/cli#7301). Developers' machines get `databricks_cli` from `client.json` |
| Databricks Python SDK (`databricks-sdk`) | 0.168.0 | The latest release (2026-11-18). The eval Jobs' environments pin it (`bundles/evals/resources/jobs.yml`). Admins don't need it: the CLI covers skills, including the upload (`databricks fs cp` to `dbfs:/Skills/…`) |
| Terraform | 1.17.1 | `brew install hashicorp/tap/terraform`; call `/opt/homebrew/bin/terraform` if another `terraform` shadows it on `PATH` |
| Terraform provider `databricks/databricks` | 1.140.0 | pinned in `infra/terraform/**/versions.tf` |
| Unity Gateway CLI (`ug`) | 0.2.1 | `ug.tag` and `ug.commit` (`5f72236`) in `client.json`. `uv tool install --force "git+https://github.com/databricks/unity-gateway@v0.2.1"`. Pin the tag: an untagged install builds from the default branch and reports `0.1.0+<sha>` (on 2026-10-30 that build was 44 commits behind v0.2.1) |
| `ug` on the MDM path | `83d9e3b` (reports `0.2.1+71.g83d9e3b`) | `ug_mdm.commit` in `client.json`. `docs/quickstart.md` step 8: `ug`'s `scripts/mdm/macos-provision.sh` at the same commit (sha256 `cb611d9d…f592`), with its `uv tool install` line pinned to the commit (sha256 after the edit `8e67dc69…e489`). The MDM path needs `ug configure --global` (`unity-gateway` #1340, #1410), which no release has yet |
| Agent Bricks CLI (`agentbricks`) | 0.7.1 | `uv tool install databricks-agentbricks` (Beta) |
| MLflow | 3.17.2 (latest at writing) | eval APIs verified in 3.14.0 |
| uv | 0.9.16 | Python packaging and tool installs |
| SQLGlot | 30.41.0 | Controlled reader queries in the Harbor Job. The Python wheel SHA-256 is `fe974bf4560d68a748c2defe14eba2873af6308a16fb43aa482d7539d86ae502`. |
| Docker runtime | Colima, Docker 29.5.2 (Ubuntu 24.04 aarch64 VM) | E2E "developer machine" container |
| Claude Code | 2.1.312 | `claude_code` in `client.json`; copied to `clients/Dockerfile` (`CLAUDE_CODE_VERSION`), the evals bundle (`claude_code_version`) and `evals/harbor/harbor_job.py` (`--agent-version`) |
| Codex CLI | 0.166.0 | `codex` in `client.json`; copied to `clients/Dockerfile` (`CODEX_VERSION`) and the evals bundle (`codex_version`); the Codex policy files were checked against it |
| Pi | 0.84.2 | pinned per channel |
| Node.js | 25.1.0 | harness CLIs, mermaid tooling |
| Harbor in the eval Jobs' `harbor` environment | 0.26.0 (tag commit `3cb6273`) | `bundles/evals/resources/jobs.yml` (`&harbor_env`) and `.github/workflows/evals-tests.yml`, installed from the tag's commit on GitHub (`harbor @ git+https://github.com/harbor-framework/harbor@3cb627394b95d3ae605f31e0d694edf508cf4b7b`). It needs pydantic 2.14 or later, which pip resolves. Its error policy decides which trials count, so the gate compares runs of one Harbor version only, and `cap-record-trials` skips a run another version made. Turn its telemetry off with `HARBOR_TELEMETRY=0` (`harbor_job.py` does). Its other dependencies aren't pinned and resolve at every environment build, among them `fastmcp`, `cryptography` and `fastapi`, which v0.26.0 imports at CLI start: the same supply-chain exposure litellm's pin closes. A residual risk: pinning Harbor's whole dependency set is still to decide |
| litellm in the eval Jobs' `harbor` environment | 1.106.6 | `bundles/evals/resources/jobs.yml` (`&harbor_env`). A required dependency of Harbor (`litellm>=1.92.0`) that Harbor loads in every run: each agent parses its provider/model name with `litellm.get_llm_provider`, the Claude Code and Codex adapters estimate cost with it, and `terminus_2` calls models through it. Pinned so a new release can't arrive unreviewed: releases 1.82.7 and 1.82.8 (2026-03-24) and 1.107.0 (2026-10-21) were compromised on PyPI and ran code at Python start from a `.pth` file (litellm's security advisories). By default litellm downloads its model map from its GitHub main branch at import; `harbor_job.py` sets `LITELLM_LOCAL_MODEL_COST_MAP=True` to use the copy in the release. Don't add litellm anywhere else |
| AppKit (`@databricks/appkit`, `@databricks/appkit-ui`) | 0.84.0 | the command center app, `bundles/admin/app/package.json` and its `pnpm-lock.yaml` (from `databricks apps init`); change it by scaffolding again with `--version`, not by editing the version |
| pnpm | 11.0.8 | `packageManager` in `bundles/admin/app/package.json`; corepack fetches it (where registry.npmjs.org is blocked, set `COREPACK_NPM_REGISTRY` to your mirror). the Databricks Apps platform installs and builds the app with it (its deploy log: "using pnpm v11.0.8", 2026-11-11) |
| Node.js in the app's CI check | 22 | `.github/workflows/admin-app.yml` (`actions/setup-node`) |
| Node.js in the `-sandbox` eval images | 22.23.4 (LTS), linux-x64 | `evals/harbor/sandbox-image/Dockerfile`, checksum-pinned; lets Harbor's agent installers skip apt (`docs/evidence/m6-agent-setup.md`). The client E2E image pins 22.14.0 (`clients/Dockerfile`) |

Run every test with a clean environment (`env -i` or the test harness's env scrubber): developer shells often export `ANTHROPIC_*`, `MLFLOW_*`, or `DATABRICKS_*` variables that silently retarget harnesses and SDKs.
