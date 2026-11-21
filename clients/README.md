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
file), installs the policy files with `sudo` when they change, and sets up an updater (launchd or a systemd user timer) that runs it
with `--update` every 15 minutes. It reads everything from the volume `cap_gateway.clients`, where Terraform publishes it
(`infra/terraform/workspace/clients.tf`). Before it changes anything it checks what it would take over (another workspace's setup, a
policy file it didn't install) and refuses without a terminal to confirm; a replaced file is kept under `/etc/cap-kit/replaced/`. Its
machine-wide files are recorded in `/etc/cap-kit/record` (path, checksum, original). `--uninstall` removes this user's part with no
`sudo`: their tools and the updater, and it puts back any `claude`, `codex` or `databricks` it moved aside; it offers the machine part
in the same run, after `sudo`, and prints the command for later, which pipes the published copy from the volume into
`/usr/bin/sudo -H /bin/bash -p -s`. Root never runs a file a user could change: the machine part uses only the system's `PATH` and reads
`install.conf` as data, `sudo` and every command through it are absolute paths (macOS's `sudo` keeps the caller's `HOME` and `PATH`),
and as root the installer runs only on Linux, on root's `PATH`, in a home whose `~/.local`, `~/.config` and Node folder only root can
write. A root install still trusts the system's Node and npm: the check covers their folders, not each file in them. `--uninstall-machine` (with `sudo`) removes the machine-wide part: the recorded files whose checksum still matches, each with its
newest original put back, after listing the other users who appear to have the kit. It also backs up and removes ug's workspace policy
file for any workspace (`--no-policies` leaves it alone). The updater pauses while `ug` points at another workspace. While a policy
change waits for `sudo`, the updater checks for `sudo` at most once an hour, and, only when a kit file is root-only, tries `sudo` to read it at most once an hour (in between, or when that try fails, it uses the machine-wide record; it reads the files for real before it writes any); each check is a `sudo -n` call that the sudo log records as
a failed attempt, for any user with a change waiting, including users without sudo (security monitoring may see these lines). The
updater never prompts for it. `Dockerfile.installer` is its test machine: `.github/workflows/installer.yml` runs it as `cap-probe` and
checks the pins, the policy files, that `ug` writes no machine-wide file, a real call through each harness, the updater, the refusals
without a terminal (root with a foreign file, a user whose sudo needs a password, a user without sudo), a takeover followed by both
uninstalls, and two users (a 0750 home included) where the first user's uninstall leaves the other's files.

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
