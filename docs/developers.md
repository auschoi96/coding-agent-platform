# Coding agents on your machine

This page sets up Claude Code and Codex on your machine through your company's Databricks workspace, at the versions your admin
chose, and keeps them current. Your admin sends it with three values filled in: the workspace URL, the catalog and the environment.

## In plain words: what you get, and what changes on your machine
- **What this does.** It connects the coding agent you already use (Claude Code or Codex) to your company's Databricks workspace. You
  start it through `ug` (`ug claude`, `ug codex`), as before. Behind it, your company chooses the models, and every request goes
  through your company's gateway.
- **What you get.** An agent that's ready to use, at the versions your admin chose and kept up to date for you, with nothing for you
  to configure. When your admin changes something, your next `ug claude` or `ug codex` picks it up before it starts. Your company sets
  a limit on how many requests each person can make per minute.
- **What your company can see.** Each request is recorded in your company's Databricks workspace: who made it, which model answered,
  and how many tokens it used. The workspace's trace table also holds what was asked and what the agent answered. Your admin decides
  who can read these records; ask them who that is.
- **What changes on your machine.** Everything is in your own home folder: the tools, `ug`'s settings, a few keys in your own Claude
  Code and Codex settings (telemetry, auto-update and bundled skills off), and a background updater that runs every 15 minutes. It
  never asks for your password, and apart from temporary files it never changes a file outside your home folder. You can remove all of
  it later; the last section of this page says how.
- **What it doesn't do without MDM.** Your admin's settings apply when you start the agent through `ug`. Plain `claude` and `codex`
  aren't routed through the gateway, and the MCP allowlist and the standard and strict policy tiers aren't enforced on your machine:
  without a device-management tool (MDM), they're advisory. If your company needs them enforced, that's what MDM is for.
- **Before you start.** On a company laptop, or a machine that already has another coding-agent setup, ask your admin first. It works
  on macOS and Linux, not Windows.

> **Read `docs/developer-machine.md` before you install:** every file, background job and network call the kit adds to your machine.

On a machine your company manages with MDM, everything is already installed: run `UG_SKIP_OS_SETTINGS=1 ug claude` or
`UG_SKIP_OS_SETTINGS=1 ug codex`, and the first launch opens a browser to sign in. The rest of this page is for machines without MDM.

## What you need
- macOS or Linux. Windows isn't covered.
- `curl`, `git`, `tar`, `perl`, and Node.js 18 or later with `npm`.
- The Databricks CLI, any recent version, to start with (on macOS: `brew tap databricks/tap && brew install databricks`). The installer
  then installs the version your admin pinned.
- Access from your admin: you're in the group that may use the coding agents.

## Install
1. Sign in to the workspace. A browser opens:
   ```bash
   databricks auth login --host <workspace URL> --profile coding-agents
   ```
2. Run the installer, as yourself:
   ```bash
   { databricks fs cat dbfs:/Volumes/<catalog>/cap_gateway/clients/clients/install.sh --profile coding-agents || echo 'echo "the installer could not be fetched" >&2; exit 1'; } | bash -s -- --profile coding-agents --env <env>
   ```
   Near the end, `ug configure` opens your browser to sign in again.
3. Put `~/.local/bin` first on your `PATH` in `~/.zshrc` or `~/.bashrc` (the installer prints the line at the end; it doesn't edit your
   shell files), then open a new terminal:
   ```bash
   export PATH="$HOME/.local/bin:$PATH"
   ```

`coding-agents` is the name of this sign-in (a Databricks CLI profile). Any name works if you use the same one everywhere on this page.
If the installer says it can't read a file, ask your admin to check that you're in the developers' group.

Options you can add to the installer's command: `--no-schedule` skips the updater; `--volume <path>` reads the files from another place
(only if your admin gives you one).

Before it changes anything, the installer asks you to confirm when `ug` on this machine is set up for another workspace (in your own
`~/.ucode`); without a terminal to answer, it stops and installs nothing. If the machine already has machine-wide coding-agent settings
(from MDM, another tool, or an earlier version of the kit), it says so and leaves them as they are: they take precedence over the kit's
settings, so ask your admin or IT what they are for.

`ug configure` may also warn "Could not configure Claude Desktop: …" ("No Claude-family models found for Desktop" on macOS, "Open
Claude Desktop once, then run ug configure again" on Linux). That's expected: the kit sets up Claude Code and Codex, not the Claude
Desktop app (gap 72 in `docs/gaps.md`).

## Use it
```bash
ug claude
ug codex
```
Both use the workspace's models, and the MCP servers and skills your admin chose. The `ug` in `~/.local/bin` is the kit's: before it
starts the agent, it checks once whether your admin changed the settings or the tool versions, and applies the change first. When
nothing changed, the check takes about a second. When the tool versions changed, it says "Updating ... before launch" and installs them
first, which can take a minute or two; if that fails, it starts with the tools you already have and says so. If the check can't reach
the workspace, it starts with the saved settings and says so in one line. `ug upgrade` is refused: your admin chooses `ug`'s version.

*You'll know it worked when* the agent starts and answers, and in Claude Code `/model` lists your workspace's models (names like
`<catalog>.cap_gateway.coding_default`). Your admin sees the session on the Command Center's Fleet page about 25 minutes later: the
gateway's records arrive about 20 minutes late, and the page shows new data within about 5 minutes after that, so an empty Fleet page
right after you start doesn't mean anything is wrong.

## Staying current
Your next `ug claude` or `ug codex` picks up a change before it starts. An agent that is already running keeps its settings until you
start it again. An updater also runs the installer every 15 minutes, and when you log in (macOS) or start the machine (Linux): a
LaunchAgent on macOS, a systemd user timer on Linux. It never asks in the terminal, but when the published config changes, `ug configure`
may open your browser to sign in again. It installs the versions your admin pins and picks up changes to the workspace's models, MCP
servers and skills. What it can't do by itself, it tells you with a desktop notice:
- **Your sign-in expired:** `databricks auth login --profile coding-agents`. This notice comes at most every 6 hours; it also comes
  when the machine can't reach the workspace.
- **It can't find Node** (for example after you switched Node versions with nvm): run the installer again, as the notice says.
- **`ug` points at another workspace** (you ran `ug configure` for your own): the updater pauses. It doesn't switch `ug` back. Run the
  installer again to take the machine back, or `--uninstall`.
- **`~/.local/bin/ug` isn't the kit's any more** (you or another tool replaced it): launches don't check for your admin's changes until
  you run the installer again; the updater still applies them every 15 minutes.

To update now: `bash ~/.local/share/cap-kit/install.sh --update`. The updater's log is `~/.local/state/cap-kit/update.log` (on macOS,
also `~/Library/Logs/cap-kit-updater.log`). On Linux, notices need `notify-send`; without it, they're only in the log. Where there's no
launchd or systemd user session (some remote hosts and containers), the installer says so: run the `--update` command from cron every
15 minutes instead.

Don't install other versions of Claude Code or Codex: the updater keeps the ones in `~/.local/bin` at your admin's versions. If Claude
Code's own installer had already put `claude` in `~/.local/bin`, the installer moves it to `claude.before-cap-kit`.

## What it changes on your machine
Only your home folder:
- `~/.local/bin`: `databricks`, `claude`, `codex` and the kit's `ug` at your admin's versions, and `uv` if you didn't have it. The real
  `ug` is in `~/.local/share/cap-kit/bin/`; the kit's `ug` in `~/.local/bin` runs it.
- `ug`'s settings for the workspace (`~/.ucode`), plus the user settings, MCP servers and skills it adds to Claude Code and Codex.
- In your own `~/.claude/settings.json`: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `DISABLE_AUTOUPDATER=1` (in `env`) and
  `disableBundledSkills: true`; in `~/.codex/config.toml`: `[analytics]` and `[feedback]` with `enabled = false`, and
  `features.plugins = false`. Merged in: a key you already set stays as you set it, and the installer says what it added.
- The updater: its copy of the installer in `~/.local/share/cap-kit/`, its state and log in `~/.local/state/cap-kit/`, your options in
  `~/.config/cap-kit/install.conf`, and `~/Library/LaunchAgents/com.databricks.cap-kit.updater.plist` (macOS) or
  `~/.config/systemd/user/cap-kit-updater.service` and `.timer` (Linux).

`ug` writes no machine-wide file: the kit's `ug` and the installer run it with `UG_SKIP_OS_SETTINGS=1`. The installer moves a `claude`,
`codex`, `databricks` or `ug` it didn't install aside (`~/.local/bin/<name>.before-cap-kit`).

Nothing outside your home folder. If ug's own machine policy file (`/etc/unitygateway/managed-settings.json`) names another workspace,
`ug` refuses launches for this one until your IT administrator switches or removes it; the installer tells you when it finds one.

What the workspace allows you (which models, how many requests) is decided on the workspace, not on your machine.

## Remove it
```bash
bash ~/.local/share/cap-kit/install.sh --uninstall
```
It stops and removes the updater, your Claude Code, Codex, Databricks CLI and the kit's `ug`, and puts back what the installer moved
aside for you (your `claude`, `codex`, `databricks`, a previous `ug`). It removes `uv` only if the installer installed it (uv's PATH
line in your shell profile stays). It removes the keys the installer added to your Claude Code and Codex settings, unless you changed
them since, and stops and removes `ug`'s Codex trace relay if `ug` set one up. It leaves `~/.ucode` (`ug`'s settings) and what `ug`
added to Claude Code's and Codex's user settings. It never touches a file outside your home folder, and no other user's account is
affected by it.

A machine set up by an earlier version of the kit may still have machine-wide policy files (listed in `/etc/cap-kit/record`). The
installer no longer manages them, and `--uninstall` leaves them: your IT administrator removes them.

`--uninstall` leaves a `claude`, `codex`, `databricks` or `uv` in `~/.local/bin` that it has no record of installing, and names it with
these commands: on a machine set up by an installer before this one, which kept no record, or for a tool that was there before the
installer ran. It can't tell them from tools you installed yourself. If they're the kit's, remove them yourself:
```bash
npm uninstall -g --prefix ~/.local @anthropic-ai/claude-code @openai/codex
rm ~/.local/bin/databricks
```
If you don't use `uv` otherwise, remove it too: `rm ~/.local/bin/uv ~/.local/bin/uvx`.
A `claude` or `codex` that installer moved aside is still `~/.local/bin/<name>.before-cap-kit`: rename it back if you want it.
