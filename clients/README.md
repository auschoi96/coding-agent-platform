# clients/

`Dockerfile` is the E2E "developer machine": stock `ubuntu:24.04`, Claude Code, Codex and the Databricks CLI pre-installed at the versions
in `config/dev/client.json` (what MDM packages do on a real fleet; config-check fails when the `Dockerfile` differs from it), and the
kit's Claude Code drop-ins: dev's routing, rendered from `config/dev/` into `clients/rendered/` (below), and the standard policy tier from
`policies/claude/standard/managed-settings.d/` (see `policies/claude/README.md`).

Before a local build, render dev's client files into `clients/rendered/` (the workflows use `.github/actions/render-client-files`):
```bash
m=infra/terraform/workspace/modules/client-files
terraform -chdir=$m init -backend=false -input=false >/dev/null
echo 'jsonencode(local.files)' | terraform -chdir=$m console -var environment=dev -var repo=$PWD > /tmp/client-files.json
jq -r 'fromjson | keys[]' /tmp/client-files.json | while IFS= read -r p; do mkdir -p clients/rendered/$(dirname $p); jq -j --arg p "$p" 'fromjson | .[$p]' /tmp/client-files.json > clients/rendered/$p; done
```
`ug` is provisioned at run time by ug's official MDM bootstrap (`databricks/unity-gateway` at `config/dev/client.json`'s `ug.tag`;
`scripts/mdm-bootstrap.sh`, checksum-pinned) and used unchanged.

`install.sh` is the developer installer for machines without MDM (`docs/quickstart.md` step 8; custom code): it installs the pinned
Databricks CLI, Claude Code, Codex and `ug` per user, runs `ug configure` with `UG_SKIP_OS_SETTINGS=1` (so `ug` writes no machine-wide
file), writes the kit's `ug` launcher to `~/.local/bin/ug` (the real `ug` lives in `~/.local/share/cap-kit/bin/`), and sets up an updater
(launchd or a systemd user timer) that runs it with `--update` every 15 minutes. It reads everything from the volume
`cap_gateway.clients`, where Terraform publishes it (`infra/terraform/workspace/clients.tf`), and, apart from temporary files,
writes nothing outside the user's home folder: no machine-wide file, ever, and it never asks for elevated rights. MDM is the only path
for machine-wide files. The volume is the root of trust: the updater fetches and runs the published installer every 15 minutes with no
signature or pinned hash, so whoever can write `cap_gateway.clients` runs code on every enrolled machine (only cap-ci may).
- **The launcher** checks, before `ug`'s launch commands, the published config's `update_time` and `client.json` (both at once, 3 s
  limit). A changed config runs `ug configure` first; changed pins run the updater first (`LAUNCH_PINS=1`, the default), which stages
  Claude Code and Codex and swaps them in only once they report their pins. Both share the updater's lock. Every other `ug` command runs
  directly; `ug upgrade` is refused unless `CAP_KIT_ALLOW_UG_UPGRADE=1`. Arguments reach the real `ug` unchanged.
- **Codex's model list:** after each `ug configure`, the kit's `policies/codex/<env>/model-catalog.json` replaces `ug`'s
  `~/.ucode/codex-model-catalog.json` when both name the same models (gap 39); a file in another layout is never rewritten.
- **The user's own settings:** a few of the standard tier's keys are merged into `~/.claude/settings.json` and `~/.codex/config.toml`
  (`user_settings_js`; a key the user set stays), and `--uninstall` removes them key by key.
- **Machine-wide files** (MDM's, another tool's, an earlier kit's `/etc/cap-kit/record`) are read, never changed: the installer says what
  they mean. `--no-policies` is accepted and does nothing; `--uninstall-machine` and `--yes` exit with an explanation.
- **Takeovers** are per user: `ug` set to another workspace in `~/.ucode` needs a terminal to confirm; a `claude`, `codex`,
  `databricks` or `ug` it didn't install is moved aside, and `--uninstall` puts it back.
- **Root:** on Linux it runs in a home whose `~/.local`, `~/.config` and Node folder only root can write; on macOS it refuses.

The Codex managed files it no longer writes are checked once, in CI's config-check (`ops/cap_kit_ops/codex_managed_files.py`).
`Dockerfile.installer` is its test machine: `.github/workflows/installer.yml` runs it as `cap-probe` and checks the pins, that nothing
outside the home folder changes, the launcher, a real call through each harness, the updater, the refusal without a terminal, a takeover
followed by `--uninstall`, and two users where one's uninstall leaves the other's files.

From the repository root:
```bash
docker build -f clients/Dockerfile -t cap/client-e2e:dev .
docker run --rm \
  -e UG_WORKSPACE_HOST=https://fe-sandbox-harness-deployment-admin-test.cloud.databricks.com \
  -e UG_CLIENT_ID=d9b79295-978f-42ea-b193-67709b4e42b8 \
  -e UG_CLIENT_SECRET \
  cap/client-e2e:dev
```

- `UG_CLIENT_ID` is `cap-probe`, the provisioning and probe identity. Export `UG_CLIENT_SECRET` from UC secret `cap_secrets.cap_probe_oauth`
  before running, and pass it by name (`-e UG_CLIENT_SECRET`) so it never lands on a command line.
- The bootstrap installs `ug`, mints an ephemeral SP token, runs `ug configure` (which reads the published coding-agent config), and then
  probes every enabled agent with a real one-shot inference. Exit 0 means the probe passed.
- Networks that block the public registries: pass mirrors at build time (`--build-arg NPM_REGISTRY=<npm mirror>`) and at run time
  (`-e UV_DEFAULT_INDEX=<pypi mirror>/simple -e npm_config_registry=<npm mirror>`). On Databricks laptops those are
  `npm-proxy.cloud.databricks.com` and `pypi-proxy.dev.databricks.com`. Colima's Docker Hub pulls also fail behind TLS inspection; pre-load
  `ubuntu:24.04` with `crane pull` and `docker load`.
- The image builds with Docker's legacy builder as well as BuildKit (no `ADD --checksum`, no `TARGETARCH`).
