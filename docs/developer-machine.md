# What the kit changes on a developer machine (read first)

Read this before you install the kit on your machine, and before an admin rolls it out to anyone's. How to install, update and remove it
is in `docs/developers.md`; this page lists what it changes.

- **The policy files are machine-wide.** They change every Claude Code and Codex session on the machine, for every user, including
  sessions not started through `ug`: every Claude Code session goes through your workspace's gateway with the org's models only, and
  both tools accept only the kit's MCP servers.
- **Without MDM, an updater runs every 15 minutes.** It updates the tools and `ug`'s settings without asking when your admin
  publishes a change; policy-file changes wait for you, unless `sudo` works without a password. When the published config or the `ug`
  version changes, it also opens your browser to sign in again (below).
- **The two shell-profile lines you add** make the kit's pinned `claude`, `codex` and `databricks` the ones every terminal runs.
- **Don't install it on a machine that's already set up** for another workspace, another coding-agent setup, or the kit through MDM.
  The installer asks before it takes over another setup's files, and keeps a copy of each, but the other setup's own updates will
  fight the kit's.

## What it asks you
At install (`docs/developers.md`, "Install"):
1. A browser sign-in, `databricks auth login` (step 1).
2. `Continue? [y/N]` before it writes the policy files, with a list of any other setup it would take over.
3. Your `sudo` password, for the machine-wide files.
4. A second browser sign-in: `ug configure` always signs in again.

Afterwards, the updater opens your browser to sign in again whenever the published config or the `ug` version changes.

At removal, `--uninstall` offers the machine-wide part at the end when the kit wrote machine-wide files and it runs in a terminal ("Go on
to the machine-wide part now?"). `--uninstall-machine` lists the
other users who have the kit and asks "Remove the machine-wide files for everyone?".

## Machine-wide files (with `sudo`)
Claude Code's folder is `/Library/Application Support/ClaudeCode/managed-settings.d/` on macOS and `/etc/claude-code/managed-settings.d/`
on Linux. These settings outrank each user's own. An existing `managed-settings.json` next to them stays, but the kit's files are read
after it: their single values win, objects merge per key, and lists add up.

| File | What it changes for every session |
|---|---|
| `50-cap-gateway.json` | Claude Code goes to your workspace's gateway and gets its key from `ug auth-token`, so a user without `ug` and access to the workspace can't use Claude Code at all. It blanks `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`. Only the org's models can be chosen. |
| `55-cap-mcp.json` | Only the MCP servers your admin publishes, plus `ug`'s `web_search`, are allowed. |
| `60-cap-standard.json` (the standard tier, the default) | No bypass mode. `WebSearch` is denied, and so are reading or editing the Databricks CLI's credentials (`~/.databrickscfg`, `~/.databricks/`) and running `databricks auth token` or `ug auth-token`. Only managed hooks run, and only the MCP servers on the allowlist in `55-cap-mcp.json`, so each user's own hooks and other servers stop working. No plugin marketplaces, no `--plugin-dir`, `--agents` or `--mcp-config`, no claude.ai connectors, no bundled skills. Auto-update and non-essential traffic are off. |
| `70-cap-strict.json` (only if your admin picks the strict tier) | Only managed permission rules apply: each user's own rules and `--allowedTools` are ignored. Also off: Remote Control, session upload to claude.ai and the Artifact tool. |
| `65-cap-mlflow-tracing.json`, `66-cap-mlflow-tracing-<env>.json` (only if your admin turns on tracing) | Each finished Claude Code session, prompts and responses included, goes to tables in your workspace. Needs the MLflow plugin, which the installer doesn't fetch: someone runs `claude plugin …` once per machine (your admin's instructions). |
| `/etc/codex/managed_config.toml` | Codex's analytics off, and the published MCP servers, run through `ug`. |
| `/etc/codex/requirements.toml` (always the standard tier) | Only the read-only and workspace-write sandboxes, so full access (bypass) won't start. Only the kit's MCP servers and managed hooks. No remote control, no update check, no feedback, no metrics export. Codex uses the kit's model list. |
| `/etc/codex/model-catalog.json` | That model list. |

Also machine-wide:
- **`/etc/unitygateway/managed-settings.json`** (`ug`'s workspace policy, for example from MDM) isn't written by the kit. If it exists,
  the installer moves it aside, because `ug` would otherwise use that file's workspace.
- **`/etc/cap-kit/record`** lists each machine-wide file the kit wrote, with its checksum. **`/etc/cap-kit/replaced/`** keeps a copy of
  every file the kit replaced or moved aside. `/etc/cap-kit/lock` exists only while a run changes them.

`--no-policies` skips all of these; use it only if your admin installs them another way. `--uninstall-machine` removes the kit's files and
puts back the newest copy of each file it replaced or moved aside. It leaves a file that changed since the kit wrote it, and older copies in
`/etc/cap-kit/replaced/`. A file the kit found identical and recorded as its own is removed with nothing put back. `--uninstall` alone
leaves every machine-wide file unless you answer yes to its question.

## The background updater (without MDM)
| | |
|---|---|
| macOS | LaunchAgent `~/Library/LaunchAgents/com.databricks.cap-kit.updater.plist`: every 15 minutes and at login. Log `~/Library/Logs/cap-kit-updater.log`. |
| Linux | systemd user timer `~/.config/systemd/user/cap-kit-updater.timer` and `.service`: every 15 minutes and at boot. Without a systemd user session there's no updater; the installer says to run the update from cron. |

Each run reads your admin's published files from the workspace with your sign-in, and runs the admin's current copy of the installer with
`--update`. It may:
- replace its own copy, `~/.local/share/cap-kit/install.sh`, with the admin's newer installer, and run that;
- install the versions your admin pins for the Databricks CLI, Claude Code, Codex and `ug`;
- run `ug configure` again when the published config changes (models, MCP servers, skills). **`ug configure` signs in again in your
  browser.** It does the same after a new `ug` version. If that sign-in doesn't finish within 5 minutes, the update stops, and the next
  run tries again, so a browser can open every 15 minutes until a sign-in finishes;
- show a desktop notice (`osascript` on macOS, `notify-send` on Linux) when it needs you: your admin changed the policy files, a
  policy file it didn't install would be replaced, your sign-in expired (at most every 6 hours), Node is missing;
- try `sudo -n` (without a prompt), about once an hour, while a policy change waits or a machine-wide file it checks is readable only
  by root. Where `sudo` works without a password, it installs changed policy files by itself. A failed try is a line in the system's
  `sudo` log;
- pause while `ug` on the machine points at another workspace.

`--no-schedule` skips the updater; `--uninstall` removes it.

## In your home folder (no `sudo`)
| Path | What | After `--uninstall` |
|---|---|---|
| `~/.local/bin/databricks` | The pinned Databricks CLI, from its GitHub release, checksum checked. | Removed. A CLI you had there was moved to `databricks.before-cap-kit` and is put back. |
| `~/.local/bin/claude`, `~/.local/bin/codex`, `~/.local/lib/node_modules/` | The pinned Claude Code and Codex, from npm. | Removed. Ones you had there were moved to `<name>.before-cap-kit` and are put back. |
| `ug` and `ucode` in `~/.local/bin`, `uv`'s tool folder | The pinned `ug`, installed with `uv` from its git repository. `ug` needs Python 3.12 or later; without one, `uv` downloads its own into `~/.local/share/uv/python`. | `ug` is removed. A `ug` you had before is reinstalled when `uv` recorded where it came from; otherwise the installer tells you. `uv`'s Python stays. |
| `~/.local/bin/uv`, `uvx` | Only if `uv` was missing: the latest `uv`, from its own installer, which also adds itself to your shell profiles. | Removed; the shell-profile lines, `~/.local/bin/env` and `env.fish` stay. |
| `~/.local/share/cap-kit/`, `~/.local/state/cap-kit/`, `~/.config/cap-kit/install.conf` | The installer copy the updater runs, the kit's state and update log, and the first run's options. | Removed. |
| `~/.ucode/`, `~/.claude/ucode-settings.json`, `~/.codex/ucode.config.toml` | What `ug configure` writes for `ug`'s own launches: the workspace, models and settings. | Kept. |
| The MCP servers in `~/.claude.json`, `~/.codex/config.toml`, skills in `~/.claude/skills/` and `~/.agents/skills/` | Also written by `ug configure`. These reach plain `claude` and `codex` sessions and the Codex app too, not only `ug` launches. `~/.codex/config.toml` also points Codex at `ug`'s model list. | Kept. The MCP entries name `~/.local/bin/ug`, which is gone, so they fail in plain sessions until you remove them; plain Codex keeps using `ug`'s model list. |
| Your Databricks CLI profile (`~/.databrickscfg`, its token in the macOS Keychain or the OS keyring or `~/.databricks/token-cache.json`, as your CLI stores sign-ins) | `ug configure` signs in again with the profile you gave the installer. | Kept. |
| Claude Desktop, and where Claude Desktop's Cowork has been used, `~/.ucode/claude-cowork-marketplace` | `ug configure` also tries to set up Claude Desktop; with models named like the kit's it can't, and warns (`docs/gaps.md`, gap 72). Where Cowork has been used, it also tries to install `ug`'s plugin into Cowork (untested with the kit's policy files). | Kept. |

**Shell profile.** The installer doesn't edit it (except `uv`'s own installer, above). It prints two lines for you to add
(`docs/developers.md`, step 3):
- `export PATH="$HOME/.local/bin:$PATH"` makes the pinned `claude`, `codex` and `databricks` the ones every terminal runs, ahead of
  Homebrew or other installs.
- `export UG_SKIP_OS_SETTINGS=1` stops `ug` from writing machine-wide files. Without it, an interactive `ug claude` or `ug codex` asks
  for `sudo` and changes the kit's policy files.

## Network
- Your Databricks workspace, with your sign-in: the admin's files in the volume `cap_gateway.clients`, the coding-agent config, and at
  run time the gateway's models and MCP servers.
- GitHub: the Databricks CLI release, `databricks/unity-gateway` at the pinned commit, and the Python `uv` downloads when it needs one.
- The npm registry (Claude Code, Codex) and PyPI (`ug`'s dependencies), or the mirrors in `npm_config_registry` and `UV_DEFAULT_INDEX`.
- `astral.sh` and its downloads, only when `uv` is missing.

## Root, and machines with MDM
- On Linux the installer can run as root; it then installs into root's home. On macOS it refuses to run as root.
- On a machine your company manages with MDM, don't run the installer: it would move the MDM's `/etc/unitygateway` file aside, and the
  MDM's next daily run puts it back.

## With MDM (macOS)
Your MDM runs `ug`'s provisioning script as root once a day (`docs/quickstart.md`, step 8):
- It installs `ug`, the Databricks CLI, Claude Code and Codex under `/usr/local`. It installs the last three only when they're missing and
  never updates them: a new version takes a new package from your admin.
- `ug configure --global` writes each agent's machine-wide settings itself: Claude Code's routing (`managed-settings.json` in Claude
  Code's folder), additions to
  `/etc/codex/managed_config.toml`, and `/etc/unitygateway/managed-settings.json`. A config your admin publishes reaches the machine at
  the next daily run.
- An MDM package from your admin installs the kit's other policy files: `55-cap-mcp.json` and `60-cap-standard.json`, and the three
  Codex files, with the standard tier's MCP allowlist pointed at the shared `/usr/local/bin/ug`.
- There's no per-user updater and no `/etc/cap-kit` record. Removing it all is the MDM's job. While the script runs, other local
  users can read the provisioning secret it was given (with `ps`); it can only read the config and list models.

Developers launch without `sudo` and sign in as themselves.

## What's been tested
- **Linux,** in a container, on every pull request that changes the installer, the pins or the policy files: install, updates (including
  a changed pin), the machine-wide files, a takeover of another setup's files with their copies kept and put back, `sudo` without a
  password and a refusal where it would need one, both uninstalls, and launching `ug claude` and `ug codex` on the installed machine.
  A password typed at `sudo`'s prompt was tested in containers with a stand-in for the Databricks CLI.
- **macOS,** on one developer laptop that already had another setup, in a throwaway home folder with `--no-policies --no-schedule`:
  the refusal without a terminal, the per-user install, two updates with nothing to change, and `--uninstall`.
- **What the policy files block** (a user's own hooks and MCP servers, bypass mode, and the rest of the table) is checked in a Linux
  client container by the kit's policy tests, not on macOS.
- **Not tested:**
  - on macOS: the LaunchAgent, the machine-wide files, `--uninstall-machine`, and launching `ug claude` or `ug codex`;
  - anywhere: the updater's schedule (launchd or systemd; only updater runs started by hand), its `ug configure` with a real browser
    sign-in (CI signs in with a token; the macOS updates had nothing to change), the desktop notices as shown, and skills delivered by `ug configure`;
  - the MDM script on a Mac (its steps ran on Linux, in a container).

The details are in the kit's repository, under `docs/evidence/` (`m14-installer.md`, `m7-mdm-rollout.md`).
