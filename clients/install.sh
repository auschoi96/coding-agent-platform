#!/usr/bin/env bash
# Installs, and keeps current, what the admin publishes for developer machines without MDM (docs/developers.md): the pinned Databricks
# CLI, Claude Code, Codex and ug from config/<env>/client.json, ug's configuration for the workspace, and the kit's policy files.
# Everything comes from the volume <catalog>.cap_gateway.clients (infra/terraform/workspace/clients.tf), read with the developer's own
# sign-in. Per user, in ~/.local: no sudo. The policy files are machine-wide and need sudo, asked for only when they change. After the
# first run, an updater (a LaunchAgent on macOS, a systemd user timer on Linux) runs the published copy of this script with --update
# every 15 minutes and at login. Best effort: a developer with sudo can undo any of it; the gateway's grants and kill switch still apply.
#
#   databricks fs cat dbfs:/Volumes/<catalog>/cap_gateway/clients/clients/install.sh --profile <p> | bash -s -- --profile <p> --env <env>
#
# Options: --profile <Databricks CLI profile> (none: the DATABRICKS_* environment, as in CI); --env <environment> (config/<env>);
# --volume <path> (default /Volumes/<catalog>/cap_gateway/clients, the catalog named by the published config); --update (no prompts;
# the updater's mode); --no-schedule (no updater); --no-policies (leave the machine-wide files to something else). The updater reuses
# the first run's options (~/.config/cap-kit/install.conf). macOS's /bin/bash is 3.2: no associative arrays, mapfile or ${x,,} here.
set -euo pipefail

PROFILE="" ENV_NAME="" VOLUME="" MODE=install SCHEDULE=1 POLICIES=1 NODE_DIR=""
ARGS=("$@")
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
STATE="$STATE_DIR/state" LOG="$STATE_DIR/update.log"
[ -f "$STATE" ] || : > "$STATE"
# The updater reuses the first run's options; --update itself stays.
if [ "$MODE" = update ] && [ -f "$CONF" ]; then . "$CONF"; MODE=update; fi
[ -n "$NODE_DIR" ] || NODE_DIR=$(dirname "$(command -v node 2>/dev/null || echo /usr/bin/node)")
export PATH="$LOCAL/bin:$NODE_DIR:$PATH"

say() { echo "==> $*"; }
log() { if [ "$MODE" = update ]; then echo "$(date -u +%FT%TZ) $*" >> "$LOG"; fi; say "$*"; }
die() { log "error: $*"; exit 1; }
state_get() { sed -n "s/^$1=//p" "$STATE" | tail -1; }
state_set() { { grep -v "^$1=" "$STATE" || true; echo "$1=$2"; } > "$STATE.tmp"; mv "$STATE.tmp" "$STATE"; }
notify() {  # A desktop notice, for what the updater can't do on its own.
  log "notice: $*"
  if [ "$(uname -s)" = Darwin ]; then osascript -e "display notification \"$*\" with title \"Coding agents\"" >/dev/null 2>&1 || true
  elif command -v notify-send >/dev/null 2>&1; then notify-send "Coding agents" "$*" >/dev/null 2>&1 || true; fi
}
signin_notice() {  # At most every 6 hours: the machine may just be offline.
  local now last; now=$(date +%s); last=$(state_get signin_notice); last=${last:-0}
  if [ $((now - last)) -ge 21600 ]; then notify "$1"; state_set signin_notice "$now"; else log "$1 (notice sent in the last 6 hours)"; fi
}

[ -n "$ENV_NAME" ] || die "--env is required (the environment the admin named, e.g. prod)"
DB=(databricks); [ -n "$PROFILE" ] && DB+=(--profile "$PROFILE")

# One run at a time; a lock older than an hour is stale.
LOCK="$STATE_DIR/lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +60 2>/dev/null)" ]; then rm -rf "$LOCK"; mkdir "$LOCK"; else say "another run is in progress"; exit 0; fi
fi
STAGE=$(mktemp -d)
trap 'rm -rf "$LOCK" "$STAGE"' EXIT

for t in curl tar git; do command -v "$t" >/dev/null 2>&1 || die "$t is required"; done
command -v databricks >/dev/null 2>&1 || die "the Databricks CLI is required to read what the admin publishes: install it, then databricks auth login"
case "$(uname -s)" in Darwin) OS=darwin ;; Linux) OS=linux ;; *) die "macOS and Linux only" ;; esac
case "$(uname -m)" in arm64|aarch64) ARCH=arm64 ;; x86_64|amd64) ARCH=amd64 ;; *) die "unsupported CPU $(uname -m)" ;; esac
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
json() {  # json <expression over d> < file: a value from JSON on stdin, "" when absent.
  node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{let v="";try{const d=JSON.parse(s);v=(new Function("d","return "+process.argv[1]))(d)}catch(e){}process.stdout.write(v==null?"":String(v))})' "$1"
}

# This script first, so an admin's fix reaches the machine even when a later step fails (an update knows the volume from install.conf
# and gets here before anything needs Node): the updater runs the published copy, and an update switches to it when it changed.
self_update() {
  if "${DB[@]}" fs cat "dbfs:$VOLUME/clients/install.sh" > "$STAGE/install.sh" 2>/dev/null && [ -s "$STAGE/install.sh" ]; then
    if ! cmp -s "$STAGE/install.sh" "$SHARE/install.sh"; then
      /usr/bin/install -m 0755 "$STAGE/install.sh" "$SHARE/install.sh"
      if [ "$MODE" = update ] && [ -z "${CAP_KIT_SWITCHED:-}" ]; then
        log "running the admin's new installer"; rm -rf "$LOCK"; trap - EXIT; rm -rf "$STAGE"
        CAP_KIT_SWITCHED=1 exec /bin/bash "$SHARE/install.sh" ${ARGS[@]+"${ARGS[@]}"}
      fi
    fi
  elif [ -f "$0" ] && [ "$0" != "$SHARE/install.sh" ]; then
    /usr/bin/install -m 0755 "$0" "$SHARE/install.sh"   # not published yet: this copy
  fi
}
# An update knows the volume from install.conf: the published copy before anything that needs Node.
SELF_DONE=""; if [ -n "$VOLUME" ]; then self_update; SELF_DONE=1; fi
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  if [ "$MODE" = update ]; then
    if [ "$(state_get node_notice)" != "$NODE_DIR" ]; then
      notify "The coding-agent updater can't find Node (it was in $NODE_DIR); run the installer again: bash $SHARE/install.sh ${PROFILE:+--profile $PROFILE} --env $ENV_NAME"
      state_set node_notice "$NODE_DIR"
    fi
    exit 0
  fi
  die "Node with npm is required (Node 18 or later)"
fi

# The workspace and, unless given, the volume: the published coding-agent config names the kit catalog's org services.
HOST=$("${DB[@]}" auth describe -o json 2>/dev/null | json 'd.details.host') || HOST=""
[ -n "$HOST" ] || HOST="${DATABRICKS_HOST:-}"
if [ -z "$HOST" ]; then
  if [ "$MODE" = update ]; then signin_notice "Sign in again to get the admin's updates: databricks auth login ${PROFILE:+--profile $PROFILE}"; exit 0; fi
  die "can't tell the workspace: sign in first (databricks auth login --profile <name>)"
fi
HOST="${HOST%/}"
if ! "${DB[@]}" api get /api/ai-gateway/v2/coding-agent-configs -o json > "$STAGE/config.json" 2>"$STAGE/err"; then
  if [ "$MODE" = update ]; then signin_notice "Sign in again to get the admin's updates: databricks auth login ${PROFILE:+--profile $PROFILE}"; exit 0; fi
  die "can't read the workspace's coding-agent config: $(head -c 300 "$STAGE/err")"
fi
if [ -z "$VOLUME" ]; then
  CATALOG=$(node -e 'const m=require("fs").readFileSync(0,"utf8").match(/"([A-Za-z0-9_]+)\.cap_gateway\.[A-Za-z0-9_]+"/);process.stdout.write(m?m[1]:"")' < "$STAGE/config.json")
  [ -n "$CATALOG" ] || die "the published config names no cap_gateway service; pass --volume /Volumes/<catalog>/cap_gateway/clients"
  VOLUME="/Volumes/$CATALOG/cap_gateway/clients"
fi
CONFIG_TIME=$(json '((d.coding_agent_configs||[])[0]||{}).update_time' < "$STAGE/config.json")

fetch() {  # fetch <volume path> <local file>
  if ! "${DB[@]}" fs cat "dbfs:$VOLUME/$1" > "$2" 2>"$STAGE/err"; then
    if [ "$MODE" = update ]; then signin_notice "Can't read the admin's files ($1); sign in again: databricks auth login ${PROFILE:+--profile $PROFILE}"; exit 0; fi
    die "can't read $VOLUME/$1: $(head -c 300 "$STAGE/err")"
  fi
}

if [ -z "$SELF_DONE" ]; then self_update; fi
if [ "$MODE" = install ]; then
  printf 'PROFILE=%q\nENV_NAME=%q\nVOLUME=%q\nPOLICIES=%q\nSCHEDULE=%q\nNODE_DIR=%q\n' "$PROFILE" "$ENV_NAME" "$VOLUME" "$POLICIES" "$SCHEDULE" "$NODE_DIR" > "$CONF"
fi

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
pin() { echo "$PINS" | sed -n "s/^$1=//p"; }
UG_COMMIT=$(pin UG_COMMIT) CLAUDE_CODE=$(pin CLAUDE_CODE) CODEX=$(pin CODEX) DATABRICKS_CLI=$(pin DATABRICKS_CLI) TIERS=$(pin TIERS)

# The Databricks CLI, from its GitHub release, checked against the release's SHA256SUMS.
if [ "$("$LOCAL/bin/databricks" --version 2>/dev/null | sed -n 's/^Databricks CLI v//p')" != "$DATABRICKS_CLI" ]; then
  log "Databricks CLI $DATABRICKS_CLI"
  base="https://github.com/databricks/cli/releases/download/v$DATABRICKS_CLI"
  tgz="databricks_cli_${DATABRICKS_CLI}_${OS}_${ARCH}.tar.gz"
  curl -fsSL -o "$STAGE/$tgz" "$base/$tgz" || die "can't download the Databricks CLI"
  curl -fsSL -o "$STAGE/sums" "$base/databricks_cli_${DATABRICKS_CLI}_SHA256SUMS" || die "can't download the Databricks CLI's checksums"
  want=$(sed -n "s/^\([0-9a-f]\{64\}\)  $tgz\$/\1/p" "$STAGE/sums")
  [ -n "$want" ] && [ "$(sha256 "$STAGE/$tgz")" = "$want" ] || die "the Databricks CLI download doesn't match its checksum"
  mkdir "$STAGE/cli"
  tar -xzf "$STAGE/$tgz" -C "$STAGE/cli" || die "can't unpack the Databricks CLI"
  /usr/bin/install -m 0755 "$STAGE/cli/databricks" "$LOCAL/bin/databricks" || die "can't install the Databricks CLI"
fi
DB[0]="$LOCAL/bin/databricks"

# Claude Code and Codex, per user (npm --prefix ~/.local), at the pins. The standard tier keeps their own updaters off.
version_of() { "$LOCAL/bin/$1" --version 2>/dev/null | grep -o -E '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true; }
if [ "$(version_of claude)" != "$CLAUDE_CODE" ] || [ "$(version_of codex)" != "$CODEX" ]; then
  log "Claude Code $CLAUDE_CODE, Codex $CODEX"
  # Claude Code's own installer also puts claude in ~/.local/bin; npm won't replace a file it didn't make.
  moved=""
  for b in claude codex; do
    if [ -e "$LOCAL/bin/$b" ] && ! readlink "$LOCAL/bin/$b" 2>/dev/null | grep -q 'lib/node_modules/'; then
      mv "$LOCAL/bin/$b" "$LOCAL/bin/$b.before-cap-kit"; moved="$moved $b"; log "moved the existing $LOCAL/bin/$b to $b.before-cap-kit"
    fi
  done
  if ! npm install -g --prefix "$LOCAL" --no-fund --no-audit "@anthropic-ai/claude-code@$CLAUDE_CODE" "@openai/codex@$CODEX" > "$STAGE/npm.log" 2>&1; then
    for b in $moved; do if [ ! -e "$LOCAL/bin/$b" ]; then mv "$LOCAL/bin/$b.before-cap-kit" "$LOCAL/bin/$b"; fi; done
    tail -5 "$STAGE/npm.log"; die "npm couldn't install the harnesses"
  fi
fi

# ug, from its git commit, with uv (uv's own installer, latest, if uv is missing).
if ! command -v uv >/dev/null 2>&1; then
  log "uv"
  curl -LsSf https://astral.sh/uv/install.sh | sh > "$STAGE/uv.log" 2>&1 || { tail -5 "$STAGE/uv.log"; die "can't install uv"; }
fi
UV_BIN=$(uv tool dir --bin 2>/dev/null || echo "$LOCAL/bin")
export PATH="$UV_BIN:$PATH"
if [ "$(state_get ug)" != "$UG_COMMIT" ] || ! command -v ug >/dev/null 2>&1; then
  log "ug ${UG_COMMIT:0:7}"
  uv tool install --force "git+https://github.com/databricks/unity-gateway@$UG_COMMIT" > "$STAGE/ug.log" 2>&1 || { tail -5 "$STAGE/ug.log"; die "can't install ug"; }
  state_set ug "$UG_COMMIT"
  state_set config ""   # a new ug configures again
fi
UG=$(command -v ug) || die "ug isn't on PATH after installing it ($UV_BIN)"

# ug's configuration: workspace, models, MCP servers and skills. A launch doesn't refresh it (gap 65), so it runs again whenever the
# published config changes. Headless: with the developer's profile, or in CI with DATABRICKS_BEARER.
if [ "$(state_get config)" != "at:$CONFIG_TIME" ]; then
  log "ug configure (published config ${CONFIG_TIME:-none})"
  if [ -n "$PROFILE" ]; then ug configure --profile "$PROFILE" </dev/null; else ug configure --workspace "$HOST" </dev/null; fi
  state_set config "at:$CONFIG_TIME"
fi

# The machine-wide policy files: the environment's routing and MCP allowlist, and its tiers (client.json policy_tiers, default the
# standard tier). Codex matches an MCP server's command by its exact string (gap 40), so both Codex files name this ug by its path.
if [ "$POLICIES" = 1 ]; then
  if [ "$OS" = darwin ]; then CLAUDE_DIR="/Library/Application Support/ClaudeCode/managed-settings.d"; else CLAUDE_DIR=/etc/claude-code/managed-settings.d; fi
  mkdir -p "$STAGE/claude" "$STAGE/codex"
  dirs="policies/claude/$ENV_NAME/managed-settings.d"
  for t in $TIERS; do
    dirs="$dirs policies/claude/$t/managed-settings.d"
    if [ "$t" = tracing ]; then dirs="$dirs policies/claude/tracing/$ENV_NAME/managed-settings.d"; fi
  done
  for dir in $dirs; do
    if ! "${DB[@]}" fs ls "dbfs:$VOLUME/$dir" > "$STAGE/ls" 2>"$STAGE/err"; then
      grep -q -i -E 'not.*exist|no such' "$STAGE/err" && continue
      fetch "$dir" /dev/null   # the error path: a notice in an update, the reason in an install
    fi
    for f in $(grep -E '^[A-Za-z0-9._-]+\.json$' "$STAGE/ls" || true); do fetch "$dir/$f" "$STAGE/claude/$f"; done
  done
  fetch "policies/codex/$ENV_NAME/managed_config.toml" "$STAGE/codex/managed_config.toml.in"
  fetch "policies/codex/$ENV_NAME/model-catalog.json" "$STAGE/codex/model-catalog.json"
  fetch policies/codex/standard/requirements.toml "$STAGE/codex/requirements.toml.in"
  for f in managed_config.toml requirements.toml; do
    sed "s#^command = \"ug\"\$#command = \"$UG\"#" "$STAGE/codex/$f.in" > "$STAGE/codex/$f"; rm "$STAGE/codex/$f.in"
  done
  wanted="" changed=""
  for f in "$STAGE"/claude/*; do [ -e "$f" ] || continue; t="$CLAUDE_DIR/$(basename "$f")"; wanted="$wanted|$t"; cmp -s "$f" "$t" || changed="$changed $t"; done
  for f in "$STAGE"/codex/*; do t="/etc/codex/$(basename "$f")"; wanted="$wanted|$t"; cmp -s "$f" "$t" || changed="$changed $t"; done
  # Drop-ins this installer put there before and the admin no longer publishes (a tier taken away).
  stale=""
  while IFS= read -r t; do
    if [ -n "$t" ]; then case "$wanted|" in *"|$t|"*) ;; *) if [ -e "$t" ]; then stale="$stale|$t"; fi ;; esac; fi
  done <<< "$(state_get policy_files | tr '|' '\n')"
  if [ -n "$changed$stale" ]; then
    digest=$({ cat "$STAGE"/claude/* "$STAGE"/codex/* 2>/dev/null || true; } | node -e 'const c=require("crypto").createHash("sha256");process.stdin.on("data",d=>c.update(d)).on("end",()=>process.stdout.write(c.digest("hex").slice(0,16)))')
    SUDO=""
    if [ "$(id -u)" != 0 ]; then
      if sudo -n true 2>/dev/null; then SUDO="sudo -n"
      elif [ "$MODE" = install ] && ( : </dev/tty ) 2>/dev/null; then SUDO="sudo"; say "the policy files need sudo:$changed${stale//|/ }"
      else
        SUDO=skip
        if [ "$(state_get notified)" != "$digest$stale" ]; then  # once per change, not every 15 minutes
          notify "The admin changed your coding-agent policy files; run: bash $SHARE/install.sh ${PROFILE:+--profile $PROFILE} --env $ENV_NAME"
          state_set notified "$digest$stale"
        else log "policy files changed; waiting for you to run the installer (notice sent)"; fi
      fi
    fi
    if [ "$SUDO" != skip ]; then
      log "policy files:$changed${stale//|/ }"
      $SUDO /bin/mkdir -p "$CLAUDE_DIR" /etc/codex
      for f in "$STAGE"/claude/*; do if [ -e "$f" ]; then $SUDO /usr/bin/install -m 0644 "$f" "$CLAUDE_DIR/$(basename "$f")"; fi; done
      for f in "$STAGE"/codex/*; do $SUDO /usr/bin/install -m 0644 "$f" "/etc/codex/$(basename "$f")"; done
      while IFS= read -r t; do if [ -n "$t" ]; then $SUDO /bin/rm -f "$t"; fi; done <<< "$(printf '%s' "$stale" | tr '|' '\n')"
      state_set policy_files "${wanted#|}"
      state_set notified ""
    fi
  else
    state_set policy_files "${wanted#|}"
  fi
fi

if [ "$SCHEDULE" = 1 ] && [ "$MODE" = install ]; then
  RUN_PATH="$LOCAL/bin:$UV_BIN:$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
  if [ "$OS" = darwin ]; then
    plist="$HOME/Library/LaunchAgents/com.databricks.cap-kit.updater.plist"
    mkdir -p "$(dirname "$plist")" "$HOME/Library/Logs"
    cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.databricks.cap-kit.updater</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$SHARE/install.sh</string><string>--update</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$RUN_PATH</string></dict>
  <key>StartInterval</key><integer>900</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/cap-kit-updater.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/cap-kit-updater.log</string>
</dict></plist>
PLIST
    launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
    if launchctl bootstrap "gui/$(id -u)" "$plist"; then say "updater: every 15 minutes and at login (launchd)"; fi
  elif systemctl --user show-environment >/dev/null 2>&1; then
    units="$HOME/.config/systemd/user"; mkdir -p "$units"
    printf '[Unit]\nDescription=Coding-agent updater (cap-kit)\n\n[Service]\nType=oneshot\nEnvironment=PATH=%s\nExecStart=/bin/bash %s/install.sh --update\n' "$RUN_PATH" "$SHARE" > "$units/cap-kit-updater.service"
    printf '[Unit]\nDescription=Run the coding-agent updater every 15 minutes\n\n[Timer]\nOnBootSec=2min\nOnUnitActiveSec=15min\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n' > "$units/cap-kit-updater.timer"
    if systemctl --user daemon-reload && systemctl --user enable --now cap-kit-updater.timer >/dev/null; then say "updater: every 15 minutes and at boot (systemd user timer)"; fi
  else
    say "no launchd or systemd user session: run bash $SHARE/install.sh --update from cron every 15 minutes to keep up with the admin"
  fi
fi
say "done: Databricks CLI $DATABRICKS_CLI, Claude Code $CLAUDE_CODE, Codex $CODEX, ug ${UG_COMMIT:0:7}"
