# Evidence: the developer installer and its updater (2026-11-15)

Goal: a developer machine without MDM gets the admin's pinned versions, configuration and policy files with one command, and keeps up
with the admin's changes on its own. Steps 2 to 5 of the plan: publishing (`infra/terraform/workspace/clients.tf`), the installer and
updater (`clients/install.sh`, custom code; Austin approved the exception on 2026-11-14), and the docs (`docs/developers.md`, quickstart
step 8).

## Publishing
`clients.tf` creates the volume `cap_gateway.clients`, uploads `clients/install.sh`, `config/<env>/client.json` and the environment's
policy files under their repository paths, and grants `READ_VOLUME` to `model_service_users` and `cap-probe`.

- Plans: 13 to add (the volume, 10 files, 2 grants; PR #110), then 1 to add (`clients/install.sh`; PR #111), 0 to change, 0 to destroy.
- After the applies, the developer listed the volume and read `config/dev/client.json` with their own profile
  (`databricks fs cat dbfs:/Volumes/<catalog>/cap_gateway/clients/...`). The published `clients/install.sh` had the same SHA-256 as the
  repository's (`aaad5e4b…`).
- The CLI's `fs cp <volume file> -` writes a local file named `-` (CLI v1.23.0); `fs cat` prints it.

## The installer on Linux (CI)
`.github/workflows/installer.yml`, as `cap-probe`, on `clients/Dockerfile.installer` (stock Ubuntu 24.04 with curl, git, Node 22.14.0 and
the Databricks CLI 1.20.0, older than the pin). It reads what Terraform published on `main`.

| Check | Result |
|---|---|
| First install | CLI 1.23.0 from its release (SHA256SUMS checked), Claude Code 2.1.312 and Codex 0.166.0 in `~/.local`, uv, `ug` at `5f72236`, `ug configure`, the policy files |
| Versions | each equals `client.json`'s pin; `databricks` on `PATH` is the one in `~/.local/bin` |
| Policy files | the environment's routing and MCP allowlist and the standard tier in `/etc/claude-code/managed-settings.d/`; the three Codex files in `/etc/codex/` as published |
| Codex MCP | `codex mcp list`: `system-ai-genie_one_mcp` enabled |
| A real call | `ug claude -p` and `ug codex exec` both answered |
| An update with nothing changed | redoes nothing |
| An update after `ug`'s pin moved | reinstalls `ug` |
| A second developer without `sudo` | a per-user install, then one notice for a published policy change the machine lacks; a second update says it's waiting, without another notice |

Runs: `43699773497` (PR #111, before the Codex files were left as published) and `43703165129` (PR #112, with the Codex files as published).

## Offline paths (the client image, stub CLIs)
- An expired sign-in in an update: one notice, then a log line within 6 hours; exit 0.
- Node gone from the saved directory (nvm, fnm): one notice; exit 0.
- No `--env`: an error. The self-copy lands when the published copy can't be read.
- Under the reviewer's runs: a stale drop-in removed with `sudo -n` (a path with spaces on bash 3.2 too); a failed `npm` puts a native
  `claude` back; a changed published copy is switched to once, without a loop.
- The review's two known lows, fixed afterwards (2026-11-15). When the volume is known at the start (every update, or an install with
  `--volume`), the curl, tar and git checks run after the self-update, so a machine without one still receives the admin's fixed
  installer; an install without `--volume` checks first, as before. The Node and policy notices now name the volume. With `git`
  removed, main's copy exited without fetching the published installer and the fixed copy switched to it first; with Node removed, the
  fixed copy's notice ends `--env dev --volume /Volumes/<catalog>/cap_gateway/clients` (the policy notice wasn't run).

## Reviews
An independent review found 3 high, 5 medium and 6 low issues in the first version, then 1 medium and 4 low in the second (among them
`sudo -n` kept as one word under `IFS='|'`, and Node used before the self-update); all fixed, and the third pass was clean. A review of
the docs found that rewriting Codex's `command = "ug"` to each user's path made the files differ from what's published, so a fleet's
configuration management and the installer would overwrite each other, and only the last user's Codex had Genie One. The installer now
installs both files as published: Codex matches `command = "ug"` as the same string (gap 40) and each user's `PATH` finds their own `ug`,
as in policy-accept's container.

## Not shown
- macOS: not run. The script is written for its `/bin/bash` 3.2, and `/bin/bash -n` (3.2.57) passes; the `/Library` path, launchd and
  the LaunchAgent are untested.
- The schedule: the container has neither launchd nor systemd, so the timers aren't tested.
- The `databricks fs cat … | bash -s` pipe and a `sudo` password prompt: CI starts the installer from a file, as root.
- Known low: in an update, a missing curl, tar or git is only logged (exit 1 every 15 minutes), with no desktop notice like Node's.
