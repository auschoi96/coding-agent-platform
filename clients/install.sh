#!/usr/bin/env bash
# Installs, and keeps current, what the admin publishes for developer machines without MDM (M14; docs/developers.md): the pinned
# Databricks CLI, Claude Code, Codex and ug from config/<env>/client.json, ug's configuration for the workspace, and the kit's policy
# files. Everything comes from the volume <catalog>.cap_gateway.clients (infra/terraform/workspace/clients.tf), read with the
# developer's own sign-in. Per user, in ~/.local: no sudo. The policy files are machine-wide and need sudo, asked for only when they
# change. After the first run, an updater (a LaunchAgent on macOS, a systemd user timer on Linux) runs this script with --update every
# 15 minutes and at login. Best effort: a developer with sudo can undo any of it; the gateway's grants and kill switch still apply.
#
#   databricks fs cat dbfs:/Volumes/<catalog>/cap_gateway/clients/clients/install.sh --profile <p> | bash -s -- --profile <p> --env <env>
#
# Options: --profile <Databricks CLI profile> (none: the DATABRICKS_* environment, as in CI); --env <environment> (config/<env>);
# --volume <path> (default /Volumes/<catalog>/cap_gateway/clients, the catalog from the profile's published config); --update (no
# prompts; the updater's mode); --no-schedule (don't install the updater); --no-policies (skip the machine-wide files).
# macOS's /bin/bash is 3.2: no associative arrays, mapfile or ${x,,} here.
set -euo pipefail

PROFILE="" ENV_NAME="" VOLUME="" MODE=install SCHEDULE=1 POLICIES=1
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --env) ENV_NAME="$2"; shift 2 ;;
    --volume) VOLUME="$2"; shift 2 ;;
    --update) MODE=update; shift ;;
    --no-schedule) SCHEDULE=0; shift ;;
    --no-policies) POLICIES=0; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

LOCAL="$HOME/.local"
SHARE="$LOCAL/share/cap-kit" STATE_DIR="$LOCAL/state/cap-kit" CONF="$HOME/.config/cap-kit/install.conf"
mkdir -p "$LOCAL/bin" "$SHARE" "$STATE_DIR" "$(dirname "$CONF")"
export PATH="$LOCAL/bin:$PATH"
STATE="$STATE_DIR/state" LOG="$STATE_DIR/update.log"
[ -f "$STATE" ] || : > "$STATE"

say() { echo "==> $*"; }
log() { [ "$MODE" = update ] && echo "$(date -u +%FT%TZ) $*" >> "$LOG"; say "$*"; }
die() { log "error: $*"; exit 1; }
notify() {  # A desktop notice, for what the updater can't do on its own.
  log "notice: $*"
  if [ "$(uname -s)" = Darwin ]; then osascript -e "display notification \"$*\" with title \"Coding agents\"" >/dev/null 2>&1 || true
  elif command -v notify-send >/dev/null 2>&1; then notify-send "Coding agents" "$*" >/dev/null 2>&1 || true; fi
}
state_get() { sed -n "s/^$1=//p" "$STATE" | tail -1; }
state_set() { grep -v "^$1=" "$STATE" > "$STATE.tmp" || true; echo "$1=$2" >> "$STATE.tmp"; mv "$STATE.tmp" "$STATE"; }

# The updater remembers the first run's options.
if [ "$MODE" = update ] && [ -f "$CONF" ]; then . "$CONF"; fi
[ -n "$ENV_NAME" ] || die "--env is required (the environment the admin named, e.g. prod)"
DB=(databricks); [ -n "$PROFILE" ] && DB+=(--profile "$PROFILE")

# One run at a time; a lock older than an hour is stale.
LOCK="$STATE_DIR/lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +60 2>/dev/null)" ]; then rm -rf "$LOCK"; mkdir "$LOCK"; else say "another run is in progress"; exit 0; fi
fi
STAGE=$(mktemp -d)
trap 'rm -rf "$LOCK" "$STAGE"' EXIT

for t in curl tar git node npm; do command -v "$t" >/dev/null 2>&1 || die "$t is required (Node 18 or later brings npm)"; done
command -v databricks >/dev/null 2>&1 || die "the Databricks CLI is required to read what the admin publishes: install it, then databricks auth login"
case "$(uname -s)" in Darwin) OS=darwin ;; Linux) OS=linux ;; *) die "macOS and Linux only" ;; esac
case "$(uname -m)" in arm64|aarch64) ARCH=arm64 ;; x86_64|amd64) ARCH=amd64 ;; *) die "unsupported CPU $(uname -m)" ;; esac
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# The workspace and, unless given, the volume: the published coding-agent config names the kit catalog's org services.
HOST=$("${DB[@]}" auth describe -o json 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{process.stdout.write(JSON.parse(d).details.host||"")}catch(e){}})') || true
[ -n "$HOST" ] || HOST="${DATABRICKS_HOST:-}"
[ -n "$HOST" ] || die "can't tell the workspace: sign in first (databricks auth login --profile <name>)"
HOST="${HOST%/}"
if ! CONFIG_JSON=$("${DB[@]}" api get /api/ai-gateway/v2/coding-agent-configs -o json 2>"$STAGE/err"); then
  [ "$MODE" = update ] && { notify "Sign in again to get the admin's updates: databricks auth login ${PROFILE:+--profile $PROFILE}"; exit 0; }
  die "can't read the workspace's coding-agent config: $(head -c 300 "$STAGE/err")"
fi
if [ -z "$VOLUME" ]; then
  CATALOG=$(printf '%s' "$CONFIG_JSON" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const m=d.match(/"([A-Za-z0-9_]+)\.cap_gateway\.[A-Za-z0-9_]+"/);process.stdout.write(m?m[1]:"")})')
  [ -n "$CATALOG" ] || die "the published config names no cap_gateway service; pass --volume /Volumes/<catalog>/cap_gateway/clients"
  VOLUME="/Volumes/$CATALOG/cap_gateway/clients"
fi
CONFIG_TIME=$(printf '%s' "$CONFIG_JSON" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const c=(JSON.parse(d).coding_agent_configs||[])[0]||{};process.stdout.write(c.update_time||"")}catch(e){}})')

fetch() {  # fetch <volume path> <local file>
  "${DB[@]}" fs cat "dbfs:$VOLUME/$1" > "$2" 2>"$STAGE/err" || {
    [ "$MODE" = update ] && { notify "Can't read the admin's files ($1); sign in again: databricks auth login ${PROFILE:+--profile $PROFILE}"; exit 0; }
    die "can't read $VOLUME/$1: $(head -c 300 "$STAGE/err")"
  }
}

# The admin's pins, from client.json.
fetch "config/$ENV_NAME/client.json" "$STAGE/client.json"
PINS=$(node -e '
  const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const v = {UG_COMMIT: (j.ug || {}).commit, CLAUDE_CODE: j.claude_code, CODEX: j.codex, DATABRICKS_CLI: j.databricks_cli,
             TIERS: (j.policy_tiers || ["standard"]).join(" ")};
  for (const [k, x] of Object.entries(v)) {
    if (typeof x !== "string" || !/^[A-Za-z0-9. _-]+$/.test(x)) { console.error("client.json: bad " + k); process.exit(1); }
    console.log(k + "=" + x);
  }' "$STAGE/client.json") || die "client.json isn't what this installer expects"
UG_COMMIT=$(echo "$PINS" | sed -n 's/^UG_COMMIT=//p'); CLAUDE_CODE=$(echo "$PINS" | sed -n 's/^CLAUDE_CODE=//p')
CODEX=$(echo "$PINS" | sed -n 's/^CODEX=//p'); DATABRICKS_CLI=$(echo "$PINS" | sed -n 's/^DATABRICKS_CLI=//p')
TIERS=$(echo "$PINS" | sed -n 's/^TIERS=//p')

# The Databricks CLI, from its GitHub release, checked against the release's SHA256SUMS.
if [ "$("$LOCAL/bin/databricks" --version 2>/dev/null | sed -n 's/^Databricks CLI v//p')" != "$DATABRICKS_CLI" ]; then
  log "Databricks CLI $DATABRICKS_CLI"
  base="https://github.com/databricks/cli/releases/download/v$DATABRICKS_CLI"
  tgz="databricks_cli_${DATABRICKS_CLI}_${OS}_${ARCH}.tar.gz"
  curl -fsSL -o "$STAGE/$tgz" "$base/$tgz" && curl -fsSL -o "$STAGE/sums" "$base/databricks_cli_${DATABRICKS_CLI}_SHA256SUMS" || die "can't download the Databricks CLI"
  [ "$(sha256 "$STAGE/$tgz")" = "$(sed -n "s/^\([0-9a-f]\{64\}\)  $tgz\$/\1/p" "$STAGE/sums")" ] || die "the Databricks CLI download doesn't match its checksum"
  mkdir "$STAGE/cli" && tar -xzf "$STAGE/$tgz" -C "$STAGE/cli" && install -m 0755 "$STAGE/cli/databricks" "$LOCAL/bin/databricks"
fi
DB[0]="$LOCAL/bin/databricks"

# Claude Code and Codex, per user (npm --prefix ~/.local), at the pins. The standard tier keeps their own updaters off.
version_of() { "$LOCAL/bin/$1" --version 2>/dev/null | grep -o -E '[0-9]+\.[0-9]+\.[0-9]+' | head -1; }
if [ "$(version_of claude)" != "$CLAUDE_CODE" ] || [ "$(version_of codex)" != "$CODEX" ]; then
  log "Claude Code $CLAUDE_CODE, Codex $CODEX"
  npm install -g --prefix "$LOCAL" --no-fund --no-audit "@anthropic-ai/claude-code@$CLAUDE_CODE" "@openai/codex@$CODEX" > "$STAGE/npm.log" 2>&1 \
    || { tail -5 "$STAGE/npm.log"; die "npm couldn't install the harnesses"; }
fi

# ug, from its git commit, with uv.
if ! command -v uv >/dev/null 2>&1; then
  log "uv"
  curl -LsSf https://astral.sh/uv/install.sh | sh > "$STAGE/uv.log" 2>&1 || { tail -5 "$STAGE/uv.log"; die "can't install uv"; }
fi
if [ "$(state_get ug)" != "$UG_COMMIT" ] || ! command -v ug >/dev/null 2>&1; then
  log "ug ${UG_COMMIT:0:7}"
  uv tool install --force "git+https://github.com/databricks/unity-gateway@$UG_COMMIT" > "$STAGE/ug.log" 2>&1 || { tail -5 "$STAGE/ug.log"; die "can't install ug"; }
  state_set ug "$UG_COMMIT"
  state_set config ""   # a new ug configures again
fi
UG=$(command -v ug)

# ug's configuration: workspace, models, MCP servers and skills. A launch doesn't refresh it (gap 65), so it runs again whenever the
# published config changes. Headless with the developer's profile; in CI, with DATABRICKS_BEARER.
if [ "$(state_get config)" != "at:$CONFIG_TIME" ]; then
  log "ug configure (published config ${CONFIG_TIME:-none})"
  if [ -n "$PROFILE" ]; then ug configure --profile "$PROFILE" </dev/null; else ug configure --workspace "$HOST" </dev/null; fi
  state_set config "at:$CONFIG_TIME"
fi

# The machine-wide policy files: the environment's routing and MCP allowlist, and its tiers (client.json policy_tiers, default the
# standard tier). Codex's allowlist names ug by its full path (gap 40).
if [ "$POLICIES" = 1 ]; then
  if [ "$OS" = darwin ]; then CLAUDE_DIR="/Library/Application Support/ClaudeCode/managed-settings.d"; else CLAUDE_DIR=/etc/claude-code/managed-settings.d; fi
  mkdir -p "$STAGE/claude" "$STAGE/codex"
  for dir in "policies/claude/$ENV_NAME/managed-settings.d" $(for t in $TIERS; do echo "policies/claude/$t/managed-settings.d"; [ "$t" = tracing ] && echo "policies/claude/tracing/$ENV_NAME/managed-settings.d"; done); do
    for f in $("${DB[@]}" fs ls "dbfs:$VOLUME/$dir" 2>/dev/null | grep -E '\.json$' || true); do fetch "$dir/$f" "$STAGE/claude/$f"; done
  done
  fetch "policies/codex/$ENV_NAME/managed_config.toml" "$STAGE/codex/managed_config.toml"
  fetch "policies/codex/$ENV_NAME/model-catalog.json" "$STAGE/codex/model-catalog.json"
  fetch policies/codex/standard/requirements.toml "$STAGE/codex/requirements.toml.in"
  sed "s#^command = \"ug\"\$#command = \"$UG\"#" "$STAGE/codex/requirements.toml.in" > "$STAGE/codex/requirements.toml" && rm "$STAGE/codex/requirements.toml.in"
  changed=""
  for f in "$STAGE"/claude/*; do cmp -s "$f" "$CLAUDE_DIR/$(basename "$f")" || changed="$changed claude/$(basename "$f")"; done
  for f in "$STAGE"/codex/*; do cmp -s "$f" "/etc/codex/$(basename "$f")" || changed="$changed codex/$(basename "$f")"; done
  if [ -n "$changed" ]; then
    SUDO=""
    if [ "$(id -u)" != 0 ]; then
      if sudo -n true 2>/dev/null; then SUDO="sudo -n"
      elif [ "$MODE" = install ] && [ -r /dev/tty ]; then SUDO="sudo"; say "the policy files need sudo (asked on the terminal):$changed"
      else
        SUDO=skip
        # Once per change, not every 15 minutes.
        if [ "$(state_get notified)" != "$changed" ]; then
          notify "The admin changed your coding-agent policy files; run: bash $SHARE/install.sh ${PROFILE:+--profile $PROFILE} --env $ENV_NAME"
          state_set notified "$changed"
        fi
      fi
    fi
    if [ "$SUDO" != skip ]; then
      log "policy files:$changed"
      $SUDO mkdir -p "$CLAUDE_DIR" /etc/codex
      for f in "$STAGE"/claude/*; do $SUDO install -m 0644 "$f" "$CLAUDE_DIR/$(basename "$f")"; done
      for f in "$STAGE"/codex/*; do $SUDO install -m 0644 "$f" "/etc/codex/$(basename "$f")"; done
    fi
  fi
fi

# This script, for the updater (the published copy, so the updater runs what the admin publishes), and the options it runs with.
if "${DB[@]}" fs cat "dbfs:$VOLUME/clients/install.sh" > "$STAGE/install.sh" 2>/dev/null && [ -s "$STAGE/install.sh" ]; then
  install -m 0755 "$STAGE/install.sh" "$SHARE/install.sh"
elif [ -f "$0" ]; then
  install -m 0755 "$0" "$SHARE/install.sh"   # not published yet: this copy
fi
printf 'PROFILE=%q\nENV_NAME=%q\nVOLUME=%q\n' "$PROFILE" "$ENV_NAME" "$VOLUME" > "$CONF"

if [ "$SCHEDULE" = 1 ] && [ "$MODE" = install ]; then
  if [ "$OS" = darwin ]; then
    plist="$HOME/Library/LaunchAgents/com.databricks.cap-kit.updater.plist"
    mkdir -p "$(dirname "$plist")" "$HOME/Library/Logs"
    cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.databricks.cap-kit.updater</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$SHARE/install.sh</string><string>--update</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$LOCAL/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>StartInterval</key><integer>900</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/cap-kit-updater.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/cap-kit-updater.log</string>
</dict></plist>
PLIST
    launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/$(id -u)" "$plist" && say "updater: every 15 minutes and at login (launchd)"
  elif systemctl --user show-environment >/dev/null 2>&1; then
    units="$HOME/.config/systemd/user"; mkdir -p "$units"
    printf '[Unit]\nDescription=Coding-agent updater (cap-kit)\n\n[Service]\nType=oneshot\nEnvironment=PATH=%s/bin:/usr/local/bin:/usr/bin:/bin\nExecStart=/bin/bash %s/install.sh --update\n' "$LOCAL" "$SHARE" > "$units/cap-kit-updater.service"
    printf '[Unit]\nDescription=Run the coding-agent updater every 15 minutes\n\n[Timer]\nOnBootSec=2min\nOnUnitActiveSec=15min\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n' > "$units/cap-kit-updater.timer"
    systemctl --user daemon-reload && systemctl --user enable --now cap-kit-updater.timer >/dev/null && say "updater: every 15 minutes and at boot (systemd user timer)"
  else
    say "no launchd or systemd user session: run bash $SHARE/install.sh --update from cron every 15 minutes to keep up with the admin"
  fi
fi
say "done: Databricks CLI $DATABRICKS_CLI, Claude Code $CLAUDE_CODE, Codex $CODEX, ug ${UG_COMMIT:0:7}"
