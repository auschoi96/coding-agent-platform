# Coding agents on your machine

This page sets up Claude Code and Codex on your machine through your company's Databricks workspace, at the versions your admin
chose, and keeps them current. Your admin sends it with three values filled in: the workspace URL, the catalog and the environment.

On a machine your company manages with MDM, everything is already installed: run `UG_SKIP_OS_SETTINGS=1 ug claude` or
`UG_SKIP_OS_SETTINGS=1 ug codex`, and the first launch opens a browser to sign in. The rest of this page is for machines without MDM.

## What you need
- macOS or Linux. Windows isn't covered.
- `curl`, `git`, `tar`, and Node.js 18 or later with `npm`.
- The Databricks CLI, any recent version, to start with (on macOS: `brew tap databricks/tap && brew install databricks`). The installer
  then installs the version your admin pinned.
- `sudo` on your machine, for the policy files (below): once, and again when your admin changes them.
- Access from your admin: you're in the group that may use the coding agents.

## Install
1. Sign in to the workspace. A browser opens:
   ```bash
   databricks auth login --host <workspace URL> --profile coding-agents
   ```
2. Run the installer:
   ```bash
   databricks fs cat dbfs:/Volumes/<catalog>/cap_gateway/clients/clients/install.sh --profile coding-agents | bash -s -- --profile coding-agents --env <env>
   ```
   It asks for your password once, for `sudo`, when it installs the policy files.
3. Put `~/.local/bin` first on your `PATH`, for example in `~/.zshrc` or `~/.bashrc`, then open a new terminal:
   ```bash
   export PATH="$HOME/.local/bin:$PATH"
   ```

`coding-agents` is the name of this sign-in (a Databricks CLI profile). Any name works if you use the same one everywhere on this page.
If the installer says it can't read a file, ask your admin to check that you're in the developers' group.

Options you can add to the installer's command: `--no-schedule` skips the updater; `--no-policies` skips the policy files (only if
your admin says they're installed another way); `--volume <path>` reads the files from another place (only if your admin gives you one).

## Use it
```bash
ug claude
ug codex
```
Both use the workspace's models, and the MCP servers and skills your admin chose.

## Staying current
An updater runs the installer every 15 minutes, and when you log in (macOS) or start the machine (Linux): a LaunchAgent on macOS,
a systemd user timer on Linux. It never asks you anything. It installs the versions your admin pins and picks up changes to the
workspace's MCP servers and skills. A new model also changes the policy files, so it waits for you (below). What it can't do by itself, it tells you with a desktop notice:
- **Your admin changed the policy files:** run the installer again, as the notice says. It asks for `sudo` again:
  `bash ~/.local/share/cap-kit/install.sh --profile coding-agents --env <env>`
- **Your sign-in expired:** `databricks auth login --profile coding-agents`. This notice comes at most every 6 hours; it also comes
  when the machine can't reach the workspace.
- **It can't find Node** (for example after you switched Node versions with nvm): run the installer again, as the notice says.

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

Machine-wide, with `sudo`, and only when they differ from what's there: the policy files, in
`/Library/Application Support/ClaudeCode/managed-settings.d/` (macOS) or `/etc/claude-code/managed-settings.d/` (Linux) for Claude Code,
and `/etc/codex/` for Codex. They hold your admin's settings: the workspace's gateway and models, the MCP servers you may use, and rules
such as no bypass-permissions mode and no auto-update. They apply to every user of the machine and outrank your own settings.

What the workspace allows you (which models, how many requests) is decided on the workspace, not by these files.

## Remove it
Stop the updater:
```bash
# macOS
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.databricks.cap-kit.updater.plist
rm ~/Library/LaunchAgents/com.databricks.cap-kit.updater.plist
# Linux
systemctl --user disable --now cap-kit-updater.timer
rm ~/.config/systemd/user/cap-kit-updater.service ~/.config/systemd/user/cap-kit-updater.timer
systemctl --user daemon-reload
```

Remove the tools and the updater's files. A Databricks CLI you installed yourself, somewhere else, stays:
```bash
uv tool uninstall unity-gateway
npm uninstall -g --prefix ~/.local @anthropic-ai/claude-code @openai/codex
rm -f ~/.local/bin/databricks
rm -rf ~/.local/share/cap-kit ~/.local/state/cap-kit ~/.config/cap-kit ~/Library/Logs/cap-kit-updater.log
```

If the installer moved an earlier `claude` or `codex` aside, it's `~/.local/bin/claude.before-cap-kit` (or `codex.before-cap-kit`): move it
back if you want it. If the installer installed uv, it's `~/.local/bin/uv` and `uvx`, and uv's installer added `~/.local/bin` to your
shell profile; remove them if you don't use uv otherwise.

Remove the policy files:
```bash
sudo rm -f "/Library/Application Support/ClaudeCode/managed-settings.d/"*-cap-*.json   # macOS
sudo rm -f /etc/claude-code/managed-settings.d/*-cap-*.json                            # Linux
sudo rm -f /etc/codex/managed_config.toml /etc/codex/model-catalog.json /etc/codex/requirements.toml
```

`ug`'s settings in `~/.ucode`, and what it added to Claude Code's and Codex's user settings, stay until you delete them.
