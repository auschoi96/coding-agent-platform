# What the kit changes on a developer machine (read first)

Read this before you install the kit on your machine, and before an admin rolls it out to anyone's. How to install, update and remove it
is in `docs/developers.md`; this page lists what it changes.

- **Everything is in your home folder.** The installer, its updater and the kit's `ug` never ask for your password, and apart from
  temporary files in your system's temporary folder, they write nothing outside your home folder. Two background services run as you,
  from files in your home folder, registered with your own launchd (macOS) or systemd user session (Linux): the kit's updater, and, when
  your admin turns tracing on, `ug`'s relay that sends Codex traces to the workspace. Other users of the machine aren't affected.
- **Your admin's settings apply when you start the agent through `ug`.** Without MDM they're advisory: you can undo any of them. A plain
  `claude` or `codex` isn't routed through your workspace's gateway, and the MCP allowlist, the standard and strict policy tiers, Codex's
  `requirements.toml` and the MLflow tracing tier aren't enforced on the machine. The installer adds a few of the standard tier's
  settings to your own Claude Code and Codex settings instead (telemetry, auto-update and bundled skills off; below). What the workspace
  decides still holds for every request that reaches it: which models you may use, how many requests, and your admin's kill switch. A
  company that needs the policy enforced on the machine uses MDM.
- **Without MDM, an updater runs every 15 minutes, and each `ug` launch checks first.** Both apply your admin's changes without asking.
  When the published config or the `ug` version changes, `ug configure` opens your browser to sign in again (below).
- **The shell-profile line you add** makes the kit's `ug` and the pinned `claude`, `codex` and `databricks` the ones every terminal runs.
- **Don't install it on a machine that's already set up** for another workspace, or for the kit through MDM. The installer asks before it
  switches `ug` from another workspace, and it reads, but never changes, machine-wide coding-agent settings: they take precedence over the
  kit's.

## What it asks you
At install (`docs/developers.md`, "Install"):
1. A browser sign-in, `databricks auth login` (step 1).
2. `Continue? [y/N]`, only when `ug` on this machine is set up for another workspace (in your `~/.ucode`).
3. A second browser sign-in: `ug configure` always signs in again.

Afterwards, a launch or the updater opens your browser to sign in again whenever the published config or the `ug` version changes.
`--uninstall` asks nothing.

## Machine-wide files
The kit writes none. The installer only reads these, to tell you about them (once, in a notice, when the updater finds them):
- Claude Code's managed settings, `managed-settings.json` and `managed-settings.d/` in `/Library/Application Support/ClaudeCode/`
  (macOS) or `/etc/claude-code/` (Linux), and Codex's files in `/etc/codex/`, from MDM or another tool. They outrank the kit's per-user
  settings.
- **`/etc/unitygateway/managed-settings.json`**, `ug`'s own machine policy (for example from MDM). When it names another workspace, `ug`
  refuses launches for this one, and the installer says so; your IT administrator switches or removes it.
- **`/etc/cap-kit/record`**, left by an earlier version of the kit, which installed policy files machine-wide. Those files stay as they
  are, and may keep this machine on older settings (for example your admin's previous models) until your IT administrator removes them;
  the record lists them.

## The kit's `ug`
`~/.local/bin/ug` is a short script the installer writes; the real `ug` is in `~/.local/share/cap-kit/bin/`. On `ug claude`, `ug codex`
and `ug`'s other launch commands, it first:
- reads two things from your workspace at once, with your sign-in: the published coding-agent config's version, and your admin's tool
  versions (`config/<env>/client.json` in the clients volume). Each read gives up after 3 seconds. When nothing changed, it adds about a
  second to the launch and prints nothing;
- when the tool versions changed, prints "Updating ... before launch" and runs the updater (below), waiting for it. The new versions are
  installed into a staging folder and swapped in only once they report the right version. If the update fails, it says so in one line and
  launches with the tools you have;
- when only the config changed, runs `ug configure` (which signs in again in your browser; it gives up after 5 minutes without a
  sign-in, for example in an SSH session), then launches. If that doesn't finish, launches don't try that config again for an hour, so
  the browser doesn't open at every launch; the updater keeps trying every 15 minutes;
- when it can't reach the workspace, says so in one line and launches with the saved settings;
- when `ug` is set to another workspace (you ran `ug configure` for your own, or you launch with `ug --workspace <another>`), skips the
  check and says so, rather than switching `ug` back;
- after an update of the tool versions failed, doesn't try that update again on each launch for an hour (it says so; the updater keeps
  trying every 15 minutes).

Then it runs the real `ug` with your arguments unchanged, always with `UG_SKIP_OS_SETTINGS=1`, so `ug` writes no machine-wide file,
and with `~/.local/bin` first on `PATH`, so `ug` runs the pinned `claude`, `codex` and `databricks` (without them on `PATH`, `ug`'s own
setup would install the latest Claude Code with whatever `npm` it finds, outside the kit's versions and possibly outside your home folder).
Other `ug` commands run directly, with no check. `ug upgrade` is refused, because your admin pins `ug`'s version; the message says how
to get the pinned one now, and how to upgrade past it anyway. `CAP_KIT_NO_LAUNCH_CHECK=1 ug claude` skips the check for one launch. A
launch and the updater share a lock, so they never update at once.

The `ug` install itself (with `uv`) isn't staged like Claude Code and Codex: when a `ug` update fails partway, the launch says the
update didn't finish and starts the `ug` that's there, and the installer's next run installs it again.

**Codex's model list.** Each `ug configure` writes Codex's list of your admin's models (`~/.ucode/codex-model-catalog.json`), and `ug`
gives an org model service default details: a small context window and reasoning effort `none`, which GPT models refuse. So after each
`ug configure` (the installer's, the updater's or a launch's), the kit puts its own list in that file's place: the backing model's own
details under your admin's service name (`policies/codex/<env>/model-catalog.json` in the clients volume, kept in
`~/.local/share/cap-kit/`). It does that only when both lists name the same models and `ug`'s file is in the layout it knows; otherwise
it leaves `ug`'s file and says so in one line. `ug` prints "Codex App model catalog changed" at each configure because of it.

## Your own Claude Code and Codex settings
Without MDM, the installer adds these to your own settings files, merging them in (it never replaces a file, and never changes a key you
set yourself); it says what it added:

| File | Added | What it does |
|---|---|---|
| `~/.claude/settings.json` | `env` `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` | Claude Code's telemetry and other non-essential connections off. |
| | `env` `DISABLE_AUTOUPDATER=1` | Claude Code's own auto-update off, so it stays at your admin's version. |
| | `disableBundledSkills: true` | Claude Code's bundled skills off, so they don't crowd out the skills your admin rolls out. |
| `~/.codex/config.toml` | `[analytics]` and `[feedback]`, each `enabled = false` (marked with a comment) | Codex's analytics and feedback settings, set to off. No difference in Codex's outside connections was seen from them in a short session (below). |
| | `features.plugins = false`: a `[features]` table of the kit's own, or, when you have a `[features]` table, one marked line in it | Codex's plugins off (its curated plugin marketplace). In a short session this is what stopped Codex's connections to `github.com` and `chatgpt.com` (below). It also turns off any plugin you installed: set it back to `true` to keep them. When the updater adds it to a machine already set up, a desktop notice says so once. |

They're yours to change: the installer adds them at install (and once if the kit's list changes), not on every update. `--uninstall`
removes each one it added, unless you've changed it since. A Codex table you already have (`[analytics]`, `analytics.enabled = ...`)
stays as it is, and so does a `plugins` key you already set in `[features]` (or `features` written another way, which the kit leaves).
Without MDM there's no equivalent for the rest of the standard tier (no bypass mode, the credential-file denies, managed hooks only, the
MCP allowlist, Codex's sandbox limits and plugin-source restriction).

What the Codex keys do, as tested (Codex 0.166.0, a short session, the model API replaced by a local stand-in): with none of them, Codex
connected to `github.com`, `api.github.com` and `chatgpt.com`; `[analytics]` and `[feedback]` alone made no difference; with the
installer's `features.plugins = false`, in a new file or in your own `[features]` table, it connected to none of them. With MDM, the
kit's machine-wide Codex file also restricts plugin sources, a setting Codex takes only from machine-wide files.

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
- show a desktop notice (`osascript` on macOS, `notify-send` on Linux) when it needs you: your sign-in expired (at most every 6 hours),
  Node is missing, `~/.local/bin/ug` isn't the kit's any more, or the machine has machine-wide settings that take precedence (once);
- pause while `ug` on the machine points at another workspace.

`--no-schedule` skips the updater; `--uninstall` removes it.

**Who you trust.** Each run fetches the installer from the volume and runs it, with no signature or pinned checksum, so whoever can write
your admin's `cap_gateway.clients` volume can run code on your machine as you. Only the kit's deploying service principal (`cap-ci`)
may write it; ask your admin who holds that.

## In your home folder
| Path | What | After `--uninstall` |
|---|---|---|
| `~/.local/bin/databricks` | The pinned Databricks CLI, from its GitHub release, checksum checked. | Removed. A CLI you had there was moved to `databricks.before-cap-kit` and is put back. |
| `~/.local/bin/claude`, `~/.local/bin/codex`, `~/.local/lib/node_modules/` | The pinned Claude Code and Codex, from npm. | Removed. Ones you had there were moved to `<name>.before-cap-kit` and are put back. |
| `~/.local/bin/ug` | The kit's `ug` (above). A `ug` you had there is moved to `ug.before-cap-kit`. | Removed, and yours is put back. |
| `~/.local/share/cap-kit/bin/` (`ug`, `ucode`), `uv`'s tool folder | The pinned `ug`, installed with `uv` from its git repository. `ug` needs Python 3.12 or later; without one, `uv` downloads its own into `~/.local/share/uv/python`. | `ug` is removed. A `ug` you had before is reinstalled when `uv` recorded where it came from; otherwise the installer tells you. `uv`'s Python stays. |
| `~/.local/bin/uv`, `uvx` | Only if `uv` was missing: the latest `uv`, from its own installer, which also adds itself to your shell profiles. | Removed; the shell-profile lines, `~/.local/bin/env` and `env.fish` stay. |
| `~/.local/share/cap-kit/`, `~/.local/state/cap-kit/`, `~/.config/cap-kit/install.conf` | The installer copy the updater runs, the kit's state, lock and update log, and the first run's options. | Removed. |
| `~/.ucode/`, `~/.claude/ucode-settings.json`, `~/.codex/ucode.config.toml` | What `ug configure` writes for `ug`'s own launches: the workspace, gateway routing, models and settings (`~/.ucode/codex-model-catalog.json` holds the kit's Codex model list, above). | Kept. |
| The kit's keys in `~/.claude/settings.json` and `~/.codex/config.toml` | Added by the installer (above). | Removed, each one that still has the kit's value. |
| The MCP servers in `~/.claude.json`, `~/.codex/config.toml`, skills in `~/.claude/skills/` and `~/.agents/skills/` | Also written by `ug configure`. These reach plain `claude` and `codex` sessions and the Codex app too, not only `ug` launches. `~/.codex/config.toml` also points Codex at `ug`'s model list. | Kept. The MCP entries name `~/.local/bin/ug`, which is gone, so they fail in plain sessions until you remove them; plain Codex keeps using `ug`'s model list. |
| `~/Library/LaunchAgents/com.databricks.ug-codex-otel.plist` (macOS) or `~/.config/systemd/user/ug-codex-otel.service` (Linux) | Written and started by `ug configure` when your admin turns tracing on: the relay that sends Codex traces to the workspace. It runs the kit's `ug`. | Stopped and removed (only a file marked as `ug`'s own). |
| Your Databricks CLI profile (`~/.databrickscfg`, its token in the macOS Keychain or the OS keyring or `~/.databricks/token-cache.json`, as your CLI stores sign-ins) | `ug configure` signs in again with the profile you gave the installer. | Kept. |
| Claude Desktop, and where Claude Desktop's Cowork has been used, `~/.ucode/claude-cowork-marketplace` | `ug configure` also tries to set up Claude Desktop; with models named like the kit's it can't, and warns (`docs/gaps.md`, gap 72). Where Cowork has been used, it also tries to install `ug`'s plugin into Cowork (untested with the kit). | Kept. |

**Shell profile.** The installer doesn't edit it (except `uv`'s own installer, above). It prints one line for you to add
(`docs/developers.md`, step 3): `export PATH="$HOME/.local/bin:$PATH"` makes the kit's `ug` and the pinned `claude`, `codex` and
`databricks` the ones every terminal runs, ahead of Homebrew or other installs.

## Network
- Your Databricks workspace, with your sign-in: the admin's files in the volume `cap_gateway.clients`, the coding-agent config (also read
  at each `ug` launch), and at run time the gateway's models and MCP servers.
- GitHub: the Databricks CLI release, `databricks/unity-gateway` at the pinned commit, and the Python `uv` downloads when it needs one.
- The npm registry (Claude Code, Codex) and PyPI (`ug`'s dependencies), or the mirrors in `npm_config_registry` and `UV_DEFAULT_INDEX`.
- `astral.sh` and its downloads, only when `uv` is missing.

## Root, and machines with MDM
- On Linux the installer can run as root; it then installs into root's home. On macOS it refuses to run as root.
- On a machine your company manages with MDM, don't run the installer: MDM already installs and configures the tools, and the
  installer's per-user copies would sit ahead of them on your `PATH`.

## With MDM (macOS)
Your MDM runs `ug`'s provisioning script as root once a day (`docs/quickstart.md`, step 8):
- It installs `ug`, the Databricks CLI, Claude Code and Codex under `/usr/local`. It installs the last three only when they're missing and
  never updates them: a new version takes a new package from your admin.
- `ug configure --global` writes each agent's machine-wide settings itself: Claude Code's routing (`managed-settings.json` in Claude
  Code's folder), additions to `/etc/codex/managed_config.toml`, and `/etc/unitygateway/managed-settings.json`. A config your admin
  publishes reaches the machine at the next daily run.
- An MDM package from your admin installs the kit's policy files: `55-cap-mcp.json` and `60-cap-standard.json` (and the strict and
  tracing tiers if your admin uses them), and the three Codex files, with the standard tier's MCP allowlist pointed at the shared
  `/usr/local/bin/ug`. Here they're enforced, for every user of the machine.
- There's no per-user updater and no kit `ug` launcher. Removing it all is the MDM's job. While the script runs, other local users can
  read the provisioning secret it was given (with `ps`); it can only read the config and list models.

Developers launch with `UG_SKIP_OS_SETTINGS=1 ug claude` and sign in as themselves.

## What's been tested
- **The kit's `ug`,** on macOS's `/bin/bash` 3.2, with stand-ins for the workspace, the updater and `ug` (`tests/ops/test_ug_launcher.py`):
  arguments passed through byte for byte, the two reads at once, a new config applied once, a failed check, new tool versions updated
  before the launch (and a failed update), two launches at once, a launch waiting for a running update, `ug upgrade` refused.
- **Your own settings** (`tests/ops/test_user_settings.py`): added and removed key by key, a key you set kept, Codex's file kept valid
  TOML. In a container at the pinned versions, with no machine-wide files and stand-ins for the model APIs: with the kit's keys in
  `~/.claude/settings.json` alone, Claude Code made no connection beyond the API (3 without them), `claude doctor` reported auto-updates
  disabled, and the bundled skills weren't listed; with the kit's Codex list in `ug`'s place, Codex sent reasoning effort `low` for the
  kit's Codex service instead of `none`. A real `ug codex` reply on the gateway hasn't been run yet.
- **Codex's managed files** (`requirements.toml`'s invariants, and whether the published `config.toml` loads in the pinned Codex) are
  checked in CI's config-check before they're published, not on each machine.
- **What the policy files block** (a user's own hooks and MCP servers, bypass mode, and the rest) is checked in a Linux client container by
  the kit's policy tests, as MDM installs them; without MDM they aren't on the machine.
- **Not tested:** the installer on macOS and Linux end to end, the updater's schedule (launchd or systemd), its `ug configure` with a real
  browser sign-in, the desktop notices as shown, skills delivered by `ug configure`, and the MDM script on a Mac (its steps ran on Linux,
  in a container).

The details are in the kit's repository, under `docs/evidence/` (`m14-installer.md`, `m7-mdm-rollout.md`).
