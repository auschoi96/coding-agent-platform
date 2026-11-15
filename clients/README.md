# clients/

`Dockerfile` is the E2E "developer machine": stock `ubuntu:24.04`, Claude Code, Codex and the Databricks CLI pre-installed at the versions
in `config/dev/client.json` (what MDM packages do on a real fleet; config-check fails when the `Dockerfile` differs from it), and the
kit's Claude Code drop-ins: routing from `policies/claude/<env>/managed-settings.d/` and the standard policy tier from
`policies/claude/standard/managed-settings.d/` (see `policies/claude/README.md`).
`ug` is provisioned at run time by ug's official MDM bootstrap (`databricks/unity-gateway` at `config/dev/client.json`'s `ug.tag`;
`scripts/mdm-bootstrap.sh`, checksum-pinned) and used unchanged.

`install.sh` is the developer installer for machines without MDM (`docs/quickstart.md` step 8; custom code, M14): it installs the
pinned Databricks CLI, Claude Code, Codex and `ug` per user, runs `ug configure`, installs the policy files with `sudo` when they
change, and sets up an updater (launchd or a systemd user timer) that runs it with `--update` every 15 minutes. It reads everything
from the volume `cap_gateway.clients`, where Terraform publishes it (`infra/terraform/workspace/clients.tf`). `Dockerfile.installer`
is its test machine: `.github/workflows/installer.yml` runs it as `cap-probe` and checks the pins, the policy files, a real call
through each harness and the updater.

```bash
docker build -f clients/Dockerfile -t cap/client-e2e:dev .     # from the repo root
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
