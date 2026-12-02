# Coding agents on your machine

This page sets up Claude Code and Codex on your machine through your company's Databricks workspace, at the versions your admin
chose, and keeps them current. Your admin sends it with three values filled in: the workspace URL, the catalog and the environment.

## In plain words: what you get, and what changes on your machine
- **What this does.** It connects the coding agent you already use (Claude Code or Codex) to your company's Databricks workspace. You
  use the agent as you did before. Behind it, your company chooses the models, and every request goes through your company's gateway.
- **What you get.** An agent that's ready to use, at the versions your admin chose and kept up to date for you, with nothing for you
  to configure. Your company sets a limit on how many requests each person can make per minute.
- **What your company can see.** Each request is recorded in your company's Databricks workspace: who made it, which model answered,
  and how many tokens it used. The workspace's trace table also holds what was asked and what the agent answered. Your admin decides
  who can read these records; ask them who that is.
- **What changes on your machine.** The installer adds settings files that apply to every Claude Code and Codex session on the machine,
  for every user. Without a device-management tool such as MDM, it also adds a background updater that runs every 15 minutes, and
  asks you to add two lines to your shell profile. It asks for your password once, for the machine-wide files. You can remove all of
  it later; the last section of this page says how.
- **Before you start.** On a company laptop, or a machine that already has another coding-agent setup, ask your admin first. The
  warning below says why. It works on macOS and Linux, not Windows.

> **Don't run this on a machine that already has another coding-agent setup; it switches every running session.** Claude Code and
> Codex sessions open on the machine pick up the kit's settings, and the installer asks before it takes over a setup for another
> workspace or a machine-wide file it didn't install. On a company laptop, ask your admin first.
>
> **Read `docs/developer-machine.md` before you install:** every file, background job and network call the kit adds to your machine,
> including the machine-wide policy files and the updater that runs every 15 minutes.

On a machine your company manages with MDM, everything is already installed: run `UG_SKIP_OS_SETTINGS=1 ug claude` or
`UG_SKIP_OS_SETTINGS=1 ug codex`, and the first launch opens a browser to sign in. The rest of this page is for machines without MDM.

## What you need
- macOS or Linux. Windows isn't covered.
- `curl`, `git`, `tar`, and Node.js 18 or later with `npm`.
- The Databricks CLI, any recent version, to start with (on macOS: `brew tap databricks/tap && brew install databricks`). The installer
  then installs the version your admin pinned.
- `sudo` on your machine, for the policy files (below). The installer asks for it before it installs anything, and only if the policy
  files change. Run it in a terminal, as yourself (not with `sudo`): without a terminal it refuses, and installs nothing.
- Access from your admin: you're in the group that may use the coding agents.

## Install
1. Sign in to the workspace. A browser opens:
   ```bash
   databricks auth login --host <workspace URL> --profile coding-agents
   ```
2. Run the installer:
   ```bash
   { databricks fs cat dbfs:/Volumes/<catalog>/cap_gateway/clients/clients/install.sh --profile coding-agents || echo 'echo "the installer could not be fetched" >&2; exit 1'; } | bash -s -- --profile coding-agents --env <env>
   ```
   It asks for your password for `sudo` when it installs or removes the policy files (again once your `sudo` session has expired).
   Near the end, `ug configure` opens your browser to sign in again.
3. Put `~/.local/bin` first on your `PATH`, and set `UG_SKIP_OS_SETTINGS=1`, in `~/.zshrc` or `~/.bashrc` (the installer prints both
   lines at the end; it doesn't edit your shell files), then open a new terminal:
   ```bash
   export PATH="$HOME/.local/bin:$PATH"
   export UG_SKIP_OS_SETTINGS=1
   ```

`coding-agents` is the name of this sign-in (a Databricks CLI profile). Any name works if you use the same one everywhere on this page.
If the installer says it can't read a file, ask your admin to check that you're in the developers' group.

Options you can add to the installer's command: `--no-schedule` skips the updater; `--no-policies` skips the policy files (only if
your admin says they're installed another way); `--volume <path>` reads the files from another place (only if your admin gives you one).

Before it installs anything, the installer tells you which of these it would do and asks you to confirm when it would take over
something: a machine already set up for another workspace (`ug`, or Claude Code's machine-wide `managed-settings.json`), or a policy
file it didn't install (it keeps each replaced file, and `--uninstall-machine` puts it back). Without a terminal to answer, it stops and
installs nothing.

`ug configure` may also warn "Could not configure Claude Desktop: …" ("No Claude-family models found for Desktop" on macOS, "Open
Claude Desktop once, then run ug configure again" on Linux). That's expected: the kit sets up Claude Code and Codex, not the Claude
Desktop app (gap 72 in `docs/gaps.md`).

## Use it
```bash
UG_SKIP_OS_SETTINGS=1 ug claude
UG_SKIP_OS_SETTINGS=1 ug codex
```
Both use the workspace's models, and the MCP servers and skills your admin chose. The variable is required (step 3 puts it in your
shell profile): without it, an interactive `ug claude` or `ug codex` writes the machine-wide Claude Code and Codex settings through
`sudo`, which is a prompt in your terminal, and that changes the kit's own policy files (`/etc/codex/managed_config.toml` is merged
into).

*You'll know it worked when* the agent starts and answers, and in Claude Code `/model` lists your workspace's models (names like
`<catalog>.cap_gateway.coding_default`). Your admin sees the session on the Command Center's Fleet page about 25 minutes later: the
gateway's records arrive about 20 minutes late, and the page shows new data within about 5 minutes after that, so an empty Fleet page
right after you start doesn't mean anything is wrong.

## Staying current
An updater runs the installer every 15 minutes, and when you log in (macOS) or start the machine (Linux): a LaunchAgent on macOS,
a systemd user timer on Linux. It never asks in the terminal, but when the published config changes, `ug configure` opens your
browser to sign in again. It installs the versions your admin pins and picks up changes to the
workspace's MCP servers and skills. A new model also changes the policy files, so it waits for you (below). What it can't do by itself, it tells you with a desktop notice:
- **Your admin changed the policy files:** run the installer again, as the notice says. It asks for `sudo` again:
  `bash ~/.local/share/cap-kit/install.sh --profile coding-agents --env <env>`
- **Your sign-in expired:** `databricks auth login --profile coding-agents`. This notice comes at most every 6 hours; it also comes
  when the machine can't reach the workspace.
- **It can't find Node** (for example after you switched Node versions with nvm): run the installer again, as the notice says.
- **`ug` points at another workspace** (you ran `ug configure` for your own): the updater pauses. It doesn't switch `ug` back. Run the
  installer again to take the machine back, or `--uninstall`.

To update now: `bash ~/.local/share/cap-kit/install.sh --update`. The updater's log is `~/.local/state/cap-kit/update.log` (on macOS,
also `~/Library/Logs/cap-kit-updater.log`). On Linux, notices need `notify-send`; without it, they're only in the log. Where there's no
launchd or systemd user session (some remote hosts and containers), the installer says so: run the `--update` command from cron every
15 minutes instead.

Don't install other versions of Claude Code or Codex: their own auto-update is off, and the updater keeps the ones in `~/.local/bin` at
your admin's versions. If Claude Code's own installer had already put `claude` in `~/.local/bin`, the installer moves it to
`claude.before-cap-kit`.

## What it changes on your machine
In your home folder, without `sudo`:
- `~/.local/bin`: `databricks`, `claude`, `codex` and `ug` at your admin's versions, and `uv` if you didn't have it.
- `ug`'s settings for the workspace (`~/.ucode`), plus the user settings, MCP servers and skills it adds to Claude Code and Codex.
- The updater: its copy of the installer in `~/.local/share/cap-kit/`, its state and log in `~/.local/state/cap-kit/`, your options in
  `~/.config/cap-kit/install.conf`, and `~/Library/LaunchAgents/com.databricks.cap-kit.updater.plist` (macOS) or
  `~/.config/systemd/user/cap-kit-updater.service` and `.timer` (Linux).

`ug` writes no machine-wide file, because the installer runs it with `UG_SKIP_OS_SETTINGS=1`. The installer moves a `claude`, `codex` or
`databricks` it didn't install aside (`~/.local/bin/<name>.before-cap-kit`). Machine-wide, `/etc/cap-kit/` (root-owned) holds a record
of the policy files the kit wrote, with their checksums, and the originals it replaced. ug's own workspace policy file
(`/etc/unitygateway/managed-settings.json`) is backed up and removed for any workspace, because ug would keep reading it and never take
the kit's configuration. `--no-policies` leaves it alone, and then ug uses that file's workspace, models and MCP servers instead of this
one.

Machine-wide, with `sudo`, and only when they differ from what's there: the policy files, in
`/Library/Application Support/ClaudeCode/managed-settings.d/` (macOS) or `/etc/claude-code/managed-settings.d/` (Linux) for Claude Code,
and `/etc/codex/` for Codex. They hold your admin's settings: the workspace's gateway and models, the MCP servers you may use, and rules
such as no bypass-permissions mode and no auto-update. They apply to every user of the machine and outrank your own settings.

What the workspace allows you (which models, how many requests) is decided on the workspace, not by these files.

## Remove it
Removing has two parts. Your part needs no `sudo`:
```bash
bash ~/.local/share/cap-kit/install.sh --uninstall
```
It stops and removes the updater, your Claude Code, Codex, Databricks CLI and `ug`, and puts back what the installer moved aside for
you (your `claude`, `codex` and `databricks`, a previous `ug`). It removes `uv` only if the installer installed it (uv's PATH line in your
shell profile stays). It leaves `~/.ucode` (`ug`'s settings) and what `ug` added to Claude Code's and Codex's user settings. It never
touches a machine-wide file, and no other user's account is affected by it.

The machine-wide part is the policy files, and ug's workspace policy file if the kit moved it aside. It needs `sudo`, and root never
runs a copy of the installer that a user could have changed: `--uninstall` offers the machine part at the end of the same run (using
`sudo` for each change), and later it runs straight from the volume, with no file in between. `--uninstall` prints that command at the
start, before it removes the pinned Databricks CLI, so running it later needs a Databricks CLI: one you installed yourself, or an
admin's:
```bash
{ databricks fs cat dbfs:/Volumes/<catalog>/cap_gateway/clients/clients/install.sh --profile coding-agents || echo 'echo "the installer could not be fetched" >&2; exit 1'; } | /usr/bin/sudo -H /bin/bash -p -s -- --uninstall-machine
```
It ends with `machine-wide part done`; without that line nothing was removed (for example, the Databricks CLI couldn't read the file and
said why). An admin doing this for someone uses the kit's own volume path, as above, not one another user printed.

Once it has `sudo`, it lists the other people on the machine whose account appears to have the kit (a list from the system's accounts, so
it can miss some domain accounts, and it's information, not a guarantee), and asks you to confirm before it removes anything. Without a
terminal it refuses unless you add `--yes`. For each file it recorded, it removes the file if its checksum still matches what the kit
wrote, and puts back the newest original it kept (with its owner and mode). A file someone has changed by hand is left, and older
backups are listed in `/etc/cap-kit/replaced/`, never deleted.

- **A laptop with one user:** answer yes when `--uninstall` offers the machine part, and it asks for `sudo` next. Answering no leaves
  everything in place; the volume command removes the machine-wide files later.
- **A shared machine:** leave the machine part to whoever administers it, with the volume command. Your own uninstall still works
  without them.
- **A trade-off:** a file that config management or MDM already wrote, identical to the kit's copy, is adopted into the record with no
  original kept. `--uninstall-machine` removes it like any other kit file.

`--uninstall` leaves a `claude`, `codex`, `databricks` or `uv` in `~/.local/bin` that it has no record of installing, and names it with
these commands: on a machine set up by an installer before this one, which kept no record (it removes `ug`, which that installer did
record), or for a tool that was there before the installer ran. It can't tell them from tools you installed yourself. If they're the
kit's, remove them yourself:
```bash
npm uninstall -g --prefix ~/.local @anthropic-ai/claude-code @openai/codex
rm ~/.local/bin/databricks
```
If you don't use `uv` otherwise, remove it too: `rm ~/.local/bin/uv ~/.local/bin/uvx`.
A `claude` or `codex` that installer moved aside is still `~/.local/bin/<name>.before-cap-kit`: rename it back if you want it.
