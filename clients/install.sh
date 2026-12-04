#!/usr/bin/env bash
# Installs, and keeps current, what the admin publishes for developer machines without MDM (docs/developers.md): the pinned Databricks
# CLI, Claude Code, Codex and ug from config/<env>/client.json, ug's configuration for the workspace, and the kit's policy files.
# Everything comes from the volume <catalog>.cap_gateway.clients (infra/terraform/workspace/clients.tf), read with the developer's own
# sign-in. Per user, in ~/.local: no sudo. The policy files are machine-wide and need sudo, asked for before anything is installed and
# again only when they change. ug runs with UG_SKIP_OS_SETTINGS=1 (it writes nothing machine-wide), and the developer's own ug launches
# need the same variable. A root-owned record in /etc/cap-kit lists the machine-wide files the kit wrote, with their checksums and the
# originals it replaced. --uninstall removes this user's part only; --uninstall-machine (run with sudo, by whoever administers the
# machine) removes the machine-wide files. After the first run, an updater (a LaunchAgent on macOS, a systemd user timer on Linux) runs
# the published copy of this script with --update every 15 minutes and at login. Best effort: a developer with sudo can undo any of it;
# the gateway's grants and kill switch still apply.
#
#   { databricks fs cat dbfs:/Volumes/<catalog>/cap_gateway/clients/clients/install.sh --profile <p> || echo 'echo "the installer could not be fetched" >&2; exit 1'; } | bash -s -- --profile <p> --env <env>
#
# Options: --profile <Databricks CLI profile> (none: the DATABRICKS_* environment, as in CI); --env <environment> (config/<env>);
# --volume <path> (default /Volumes/<catalog>/cap_gateway/clients, the catalog named by the published config); --update (no prompts;
# the updater's mode); --no-schedule (no updater); --no-policies (no machine-wide files from the kit, and none removed); --uninstall
# (this user's part, no sudo); --uninstall-machine (the machine-wide part, with sudo); --yes (with --uninstall-machine, without a
# terminal). The updater reuses the first run's options (~/.config/cap-kit/install.conf). macOS's /bin/bash is 3.2: no associative
# arrays, mapfile or ${x,,} here.
set -euo pipefail
# The whole script is one group, so `bash -s` parses all of it before it runs any of it: a fetch cut short runs nothing.
{
PROFILE="" ENV_NAME="" VOLUME="" MODE=install SCHEDULE=1 POLICIES=1 NODE_DIR="" YES=0
ARGS=("$@")
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --env) ENV_NAME="$2"; shift 2 ;;
    --volume) VOLUME="$2"; shift 2 ;;
    --update) MODE=update; shift ;;
    --uninstall) MODE=uninstall; shift ;;
    --uninstall-machine) MODE=uninstall-machine; shift ;;
    --yes) YES=1; shift ;;
    --no-schedule) SCHEDULE=0; shift ;;
    --no-policies) POLICIES=0; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

# Root runs nothing a user could have changed, and macOS's sudo keeps the caller's HOME and PATH. The machine part uses only the system's
# PATH and reads no user file as code; root's own install runs only on Linux, on root's PATH, in a home only root can write. Before any
# command, and by absolute path: bash takes EUID and OSTYPE from the environment.
UNAME=/usr/bin/uname; [ -x "$UNAME" ] || UNAME=/bin/uname
ME=$(/usr/bin/id -u) SYS=$("$UNAME" -s)
LOCAL="$HOME/.local"
SHARE="$LOCAL/share/cap-kit" STATE_DIR="$LOCAL/state/cap-kit" CONF="$HOME/.config/cap-kit/install.conf"
STATE="$STATE_DIR/state" LOG="$STATE_DIR/update.log" LOCK="$STATE_DIR/lock"
root_safe() {  # root_safe <path>...: as root, each one absent, or root's and not writable by group or others (a link: its target)
  local d
  for d in "$@"; do
    [ -e "$d" ] || continue
    if [ -z "$(find -H "$d" -maxdepth 0 -user 0 ! -perm /022 2>/dev/null)" ]; then
      echo "error: run the installer as yourself (it asks for sudo when it needs it), or as root in a home only root can write: $d isn't" >&2; exit 1
    fi
  done
}
if [ "$MODE" = uninstall-machine ]; then
  export PATH=/usr/bin:/bin:/usr/sbin:/sbin; unset TMPDIR
elif [ "$ME" = 0 ]; then
  if [ "$SYS" = Darwin ]; then echo "error: run the installer as yourself, not as root: it asks for sudo when it needs it" >&2; exit 1; fi
  export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; unset TMPDIR
  # What root runs or sources from its home: the PATH folders, the updater's copy of this script, and install.conf.
  root_safe "$HOME" "$LOCAL" "$LOCAL/bin" "$LOCAL/share" "$SHARE" "$SHARE/install.sh" "$HOME/.config" "$(dirname "$CONF")" "$CONF"
fi
# The machine part keeps no per-user state: it must not recreate this user's folders.
if [ "$MODE" != uninstall-machine ]; then
  mkdir -p "$LOCAL/bin" "$SHARE" "$STATE_DIR" "$(dirname "$CONF")"
  [ -f "$STATE" ] || : > "$STATE"
fi
# The updater reuses the first run's options (--update stays).
if [ "$MODE" = update ] && [ -f "$CONF" ]; then . "$CONF"; fi
if [ "$MODE" != uninstall-machine ]; then
  [ -n "$NODE_DIR" ] || NODE_DIR=$(dirname "$(command -v node 2>/dev/null || echo /usr/bin/node)")
  if [ "$ME" = 0 ]; then root_safe "$NODE_DIR"; fi
  export PATH="$LOCAL/bin:$NODE_DIR:$PATH"
fi
# ug's machine-wide files are the kit's to write, so ug doesn't write them. The developer's own launches need the same variable.
export UG_SKIP_OS_SETTINGS=1
case "$SYS" in Darwin) OS=darwin ;; Linux) OS=linux ;; *) OS=other ;; esac
if [ "$OS" = darwin ]; then CLAUDE_DIR="/Library/Application Support/ClaudeCode/managed-settings.d"; else CLAUDE_DIR=/etc/claude-code/managed-settings.d; fi
CLAUDE_MS="${CLAUDE_DIR%/managed-settings.d}/managed-settings.json"
UG_FILE=/etc/unitygateway/managed-settings.json
MREC_DIR=/etc/cap-kit MREC=/etc/cap-kit/record MREP=/etc/cap-kit/replaced
SUDO="" KSUDO="" MHINT=""

say() { echo "==> $*"; }
log() { if [ "$MODE" = update ]; then echo "$(date -u +%FT%TZ) $*" >> "$LOG"; fi; say "$*"; }
die() { log "error: $*"; exit 1; }
state_get() { sed -n "s/^$1=//p" "$STATE" | tail -1; }
state_set() { { grep -v "^$1=" "$STATE" || true; echo "$1=$2"; } > "$STATE.tmp"; mv "$STATE.tmp" "$STATE"; }
notify() {  # A desktop notice, for what the updater can't do on its own.
  log "notice: $*"
  if [ "$OS" = darwin ]; then osascript -e "display notification \"$*\" with title \"Coding agents\"" >/dev/null 2>&1 || true
  elif command -v notify-send >/dev/null 2>&1; then notify-send "Coding agents" "$*" >/dev/null 2>&1 || true; fi
}
notify_once() {  # notify_once <state key> <value> <message>: a desktop notice once per value, otherwise only the log
  if [ "$(state_get "$1")" != "$2" ]; then notify "$3"; state_set "$1" "$2"; else log "$3 (notice sent before)"; fi
}
signin_notice() {  # At most every 6 hours: the machine may just be offline.
  local now last; now=$(date +%s); last=$(state_get signin_notice); last=${last:-0}
  if [ $((now - last)) -ge 21600 ]; then notify "$1"; state_set signin_notice "$now"; else log "$1 (notice sent in the last 6 hours)"; fi
}
tty_ok() { ( : </dev/tty ) 2>/dev/null; }
ask() {  # ask <question>: yes only on an explicit y, typed at the terminal (default no)
  local a=""; printf '%s [y/N] ' "$1" > /dev/tty; IFS= read -r a < /dev/tty || true
  case "$a" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
json() {  # json <expression over d> < file: a value from JSON on stdin, "" when absent.
  node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{let v="";try{const d=JSON.parse(s);v=(new Function("d","return "+process.argv[1]))(d)}catch(e){}process.stdout.write(v==null?"":String(v))})' "$1"
}
ws_of() {  # ws_of <file> <expression over d>: a value from a JSON file, "" when the file is absent or unreadable
  [ -r "$1" ] || return 0
  json "$2" < "$1" 2>/dev/null || true
}
present() { [ -e "$1" ] || [ -L "$1" ]; }  # a file or a symlink, even one whose target is gone
sudo_quiet() { [ "$ME" = 0 ] || /usr/bin/sudo -n /usr/bin/true 2>/dev/null; }  # sudo without a prompt: root, or a cached ticket (never asks)
# Root-only paths. Each `sudo -n` that fails is a line in the sudo log, so an update tries sudo at most once an hour (SUDO_READ, decided
# once per run before plan_policies: these run in subshells). 1: an install or a root run, sudo -n where it's cached, as always.
# 2: an update that found sudo working: reads with sudo, a failed read means not the kit's file. 0: an update's first plan, and its
# only one when no installed path is root-only, sudo was tried within the hour, or that try failed: no sudo call, and a root-only
# path keeps the machine-wide record's answer. An update never writes from a 0 plan: it plans again at 2 once sudo works (the update
# block below). ROOT_ONLY: the plan met a root-only path, so an hourly sudo try is worth a line in the sudo log.
SUDO_READ=1 ROOT_ONLY=0
note_root_only() {  # a path that exists but can't be read, or sits in a folder that exists but can't be searched (as root_exists)
  local d; d=$(dirname "$1")
  if [ ! -r "$1" ] && { [ -e "$1" ] || { [ -e "$d" ] && [ ! -x "$d" ]; }; }; then ROOT_ONLY=1; fi
}
root_exists() {  # a machine-wide path: looked at directly when its folder can be searched; sudo (if cached) only when it can't be
  present "$1" && return 0
  local d; d=$(dirname "$1")
  if [ ! -e "$d" ] || [ -x "$d" ]; then return 1; fi
  [ "$ME" != 0 ] || return 1
  if [ "$SUDO_READ" = 0 ]; then [ "$(rec_get "$1" 4 2>/dev/null)" = policy ]; return; fi  # a ugfile line: the kit moved it aside
  /usr/bin/sudo -n /bin/test -e "$1" 2>/dev/null
}
root_sha() {  # the checksum of a file that may be root-only; empty when it can't be read
  if [ -r "$1" ]; then sha256 "$1"
  elif [ "$ME" = 0 ]; then :
  elif [ "$SUDO_READ" = 0 ]; then rec_get "$1" 2 2>/dev/null || true
  elif /usr/bin/sudo -n /bin/cat "$1" > "$STAGE/root-sha" 2>/dev/null; then sha256 "$STAGE/root-sha"; fi
}
machine_sudo() {  # The prefix for a machine-wide write: "" as root, "sudo -n" when sudo is cached, "sudo" when a terminal can answer.
  # sudo and every command run through it are absolute paths: a sudo without secure_path (macOS's) looks names up in the caller's PATH.
  if [ "$ME" = 0 ]; then echo ""
  elif /usr/bin/sudo -n /usr/bin/true 2>/dev/null; then echo "/usr/bin/sudo -n"
  elif [ "$MODE" != update ] && tty_ok; then echo "/usr/bin/sudo"
  else return 1; fi
}
backup_name() { printf '%s' "$1" | tr ' /' '__'; }
move_aside() {  # move_aside <path> <state key>: a file or link the installer didn't make, kept under a name --uninstall can find
  local dest="$1.before-cap-kit"
  if present "$dest"; then dest="$1.before-cap-kit.$(date +%s)"; fi
  mv "$1" "$dest"; state_set "$2" "$dest"; log "moved the existing $1 to $dest"
}
ug_source() {  # Where an existing ug came from, as uv recorded it: a git URL to reinstall it from, or "unknown <path>".
  local src
  src=$(grep -o 'git = "[^"]*"' "$(uv tool dir 2>/dev/null)/unity-gateway/uv-receipt.toml" 2>/dev/null | head -1 | sed 's/^git = "//; s/"$//; s/^git+//; s|?rev=|@|' || true)
  if [ -n "$src" ]; then echo "$src"; else echo "unknown $(command -v ug)"; fi
}
other_setup() {  # What this machine is set up for, other than this workspace: one line each, nothing when there's none.
  local ws
  ws=$(ws_of "$HOME/.ucode/state.json" 'd.current_workspace||""')
  if [ -n "$ws" ] && [ "${ws%/}" != "$HOST" ]; then echo "ug on this machine is set to $ws"; fi
  if root_exists "$CLAUDE_MS" && ! grep -qF -- "$HOST" "$CLAUDE_MS" 2>/dev/null; then echo "Claude Code has machine-wide settings at $CLAUDE_MS that aren't for $HOST"; fi
  return 0
}

# The machine-wide record: one line per machine-wide file the kit wrote, replaced or moved aside: "path|sha256|backup|kind". kind is
# policy, or ugfile for ug's workspace policy the kit moved aside (its sha is that file's). backup is the original's name in $MREP
# (cp -p, so its owner and mode come back). Read into $REC_WORK; written back whole, under the machine lock (machine_lock).
rec_lines() { cat "$MREC" 2>/dev/null || true; }
rec_load() { rec_lines | awk -F'|' 'NF>=3 && $1!=""' > "$REC_WORK"; }
rec_get() { awk -F'|' -v p="$1" -v n="$2" '$1==p {print $n; exit}' "$REC_WORK"; }
rec_put() {  # rec_put <path> <sha> <backup> <kind>: the path's line in the working copy; an empty sha removes it
  awk -F'|' -v p="$1" '$1!=p' "$REC_WORK" > "$STAGE/rec.tmp"
  if [ -n "$2" ]; then echo "$1|$2|$3|$4" >> "$STAGE/rec.tmp"; fi
  mv "$STAGE/rec.tmp" "$REC_WORK"
}
rec_commit() {  # writes the working copy with $SUDO; an empty record is removed
  if [ -s "$REC_WORK" ]; then $SUDO /bin/mkdir -p "$MREC_DIR" && $SUDO /usr/bin/install -m 0644 "$REC_WORK" "$MREC"
  else $SUDO /bin/rm -f "$MREC"; fi
}
machine_lock() {  # The lock for the machine-wide record: a folder, made with $SUDO. A lock older than an hour is stale; otherwise we wait
  # about a minute for it. Returns 1 (and says so) when it's still held. $MREC_DIR is made each time: a machine uninstall removes it.
  local i
  for i in $(seq 1 30); do
    $SUDO /bin/mkdir -p "$MREC_DIR" 2>/dev/null || { say "couldn't create $MREC_DIR"; return 1; }
    if $SUDO /bin/mkdir "$MREC_DIR/lock" 2>/dev/null; then MLOCK_HELD=1; MLOCK_SUDO=$SUDO; return 0; fi
    if [ -n "$(find "$MREC_DIR/lock" -maxdepth 0 -mmin +60 2>/dev/null)" ]; then
      say "removing a stale lock on the machine-wide record (older than an hour)"; $SUDO /bin/rmdir "$MREC_DIR/lock" 2>/dev/null || true; continue
    fi
    sleep 2
  done
  say "another run is changing the machine-wide files (or remove $MREC_DIR/lock if it's stuck)"; return 1
}
machine_unlock() {
  if [ -n "${MLOCK_HELD:-}" ]; then ${MLOCK_SUDO:-} /bin/rmdir "$MREC_DIR/lock" 2>/dev/null || true; MLOCK_HELD=""; fi
}
restore_backup() {  # restore_backup <path> <backup name>: the original back in place, then its copy is dropped; 1 when that failed
  if $SUDO /bin/cp -p "$MREP/$2" "$1"; then $SUDO /bin/rm -f "$MREP/$2"; say "put back $1 as it was before the kit"; return 0; fi
  say "couldn't put back $1: its original is still in $MREP/$2"; return 1
}
settle() {  # settle <path> <backup>: the original comes back, or else the kit's file is removed (the caller has checked its checksum)
  if [ -n "$2" ] && $SUDO /bin/test -e "$MREP/$2"; then restore_backup "$1" "$2"; return; fi
  $SUDO /bin/rm -f "$1"; say "removed $1"
}
user_list() {  # uid|name|home for the people's accounts (uid 500 and up, and root). getent can miss domain accounts (SSSD, LDAP): information only
  if command -v getent >/dev/null 2>&1; then getent passwd | awk -F: '$3>=500 || $3==0 {print $3"|"$1"|"$6}'
  else
    local d n u rh; rh=~root
    echo "0|root|$rh"
    for d in /Users/*; do [ -d "$d" ] || continue; n=$(basename "$d"); u=$(/usr/bin/id -u "$n" 2>/dev/null) || continue; echo "$u|$n|$d"; done
  fi
}
kit_users() {  # the other people on this machine whose account has the kit (a marker in their state folder), one name per line
  local u n h hr self selfhome
  # The person running this, and their home: under sudo that's SUDO_UID's, not $HOME (root's).
  self=${SUDO_UID:-$ME} selfhome=$HOME
  if [ -n "${SUDO_UID:-}" ]; then selfhome=$(user_list | awk -F'|' -v u="$SUDO_UID" '$1==u {print $3; exit}'); fi
  if [ -n "$selfhome" ]; then selfhome=$( (cd -P "$selfhome" && pwd) 2>/dev/null) || true; fi
  while IFS='|' read -r u n h; do
    [ -n "$u" ] || continue
    [ "$u" != "$self" ] || continue
    hr=$( (cd -P "$h" && pwd) 2>/dev/null) || hr="$h"
    [ -z "$selfhome" ] || [ "$hr" != "$selfhome" ] || continue
    if ${KSUDO:-} /bin/test -e "$hr/.local/state/cap-kit/installed" 2>/dev/null; then echo "$n"; fi
  done <<< "$(user_list)"
  return 0
}
list_line() { if [ -n "$1" ]; then echo "$1" | paste -sd, - | sed 's/,/, /g'; else echo "none"; fi; }

# This user's part of the uninstall: their tools and updater. Nothing machine-wide is changed here, and no sudo is asked for.
conf_value() {  # conf_value <key>: a value from install.conf, read as data (never sourced here); "" unless it's a plain name or path
  local v; v=$(sed -n "s/^$1=//p" "$CONF" 2>/dev/null | tail -1) || v=""
  case "$v" in *[!A-Za-z0-9._/-]*) v="" ;; esac
  echo "$v"
}
fetch_hint() {  # the machine part for later: root runs the published installer straight from the volume, never a file a user can edit
  local v p; v=$(conf_value VOLUME); p=$(conf_value PROFILE)
  echo "{ databricks fs cat dbfs:${v:-/Volumes/<catalog>/cap_gateway/clients}/clients/install.sh${p:+ --profile $p} || echo 'echo \"the installer could not be fetched\" >&2; exit 1'; } | /usr/bin/sudo -H /bin/bash -p -s -- --uninstall-machine"
}
user_uninstall() {
  local b dest before left="" moved="" recorded
  recorded=$(rec_lines | awk -F'|' 'NF>=3 && $1!="" {print $1}' | paste -sd, - | sed 's/,/, /g')
  MHINT=$(fetch_hint)   # while install.conf still names the volume and profile
  say "removing this user's coding-agent tools and updater; no machine-wide file is changed by this step"
  if [ -n "$recorded" ]; then
    # Said before the pinned CLI goes: the command needs a Databricks CLI.
    say "machine-wide files the kit put there, which this step doesn't remove: $recorded"
    say "to remove them later, or for someone else, with a Databricks CLI (yours or an admin's: this step removes the pinned one): $MHINT"
    say "its last line says the machine-wide part is done; without that line nothing was removed. An admin uses the kit's own volume path (quickstart step 8), not one printed here."
  fi
  if [ "$OS" = darwin ]; then
    plist="$HOME/Library/LaunchAgents/com.databricks.cap-kit.updater.plist"
    if [ -f "$plist" ] && grep -q 'com.databricks.cap-kit.updater' "$plist"; then
      launchctl bootout "gui/$ME" "$plist" >/dev/null 2>&1 || true
      rm -f "$plist" "$HOME/Library/Logs/cap-kit-updater.log"
      say "stopped and removed the updater (launchd)"
    fi
  else
    units="$HOME/.config/systemd/user"
    if [ -f "$units/cap-kit-updater.timer" ] || [ -f "$units/cap-kit-updater.service" ]; then
      systemctl --user stop cap-kit-updater.service >/dev/null 2>&1 || true
      systemctl --user disable --now cap-kit-updater.timer >/dev/null 2>&1 || true
      rm -f "$units/cap-kit-updater.service" "$units/cap-kit-updater.timer"
      systemctl --user daemon-reload >/dev/null 2>&1 || true
      say "stopped and removed the updater (systemd user timer)"
    fi
  fi
  if [ "$(state_get harnesses)" = 1 ] && command -v npm >/dev/null 2>&1; then
    if npm uninstall -g --prefix "$LOCAL" @anthropic-ai/claude-code @openai/codex >/dev/null 2>&1; then say "removed Claude Code and Codex"
    else say "npm couldn't remove Claude Code and Codex: npm uninstall -g --prefix ~/.local @anthropic-ai/claude-code @openai/codex"; fi
  fi
  for b in claude codex; do
    dest=$(state_get "moved_$b")
    if [ -n "$dest" ] && present "$dest" && ! present "$LOCAL/bin/$b"; then mv "$dest" "$LOCAL/bin/$b"; say "put back your $b ($LOCAL/bin/$b)"; fi
  done
  if [ -n "$(state_get databricks_sha)" ] && [ -f "$LOCAL/bin/databricks" ] && [ "$(sha256 "$LOCAL/bin/databricks")" = "$(state_get databricks_sha)" ]; then
    rm -f "$LOCAL/bin/databricks"; say "removed the pinned Databricks CLI"
  fi
  dest=$(state_get moved_databricks)
  if [ -n "$dest" ] && present "$dest" && ! present "$LOCAL/bin/databricks"; then mv "$dest" "$LOCAL/bin/databricks"; say "put back your Databricks CLI ($LOCAL/bin/databricks)"; fi
  if [ -n "$(state_get ug)" ] && command -v uv >/dev/null 2>&1; then uv tool uninstall unity-gateway >/dev/null 2>&1 || true; say "removed ug"; fi
  before=$(state_get ug_before)
  case "$before" in
    "") ;;
    https://*) if command -v uv >/dev/null 2>&1 && uv tool install --force "git+$before" >/dev/null 2>&1; then say "put back ug from $before"
               else say "couldn't put back ug: uv tool install --force \"git+$before\""; fi ;;
    *) say "ug was $before before the installer replaced it: reinstall it yourself if you want it back" ;;
  esac
  if [ "$(state_get uv_by_kit)" = 1 ]; then rm -f "$LOCAL/bin/uv" "$LOCAL/bin/uvx"; say "removed uv (the installer installed it; uv's PATH line in your shell profile stays)"; fi
  # Tools the state doesn't say the installer put there stay: an installer before this one kept no record, and they could be the user's.
  if [ "$(state_get harnesses)" != 1 ]; then for b in claude codex; do if present "$LOCAL/bin/$b"; then left="$left $b"; fi; done; fi
  if [ -z "$(state_get databricks_sha)" ] && present "$LOCAL/bin/databricks"; then left="$left databricks"; fi
  if [ "$(state_get uv_by_kit)" != 1 ] && present "$LOCAL/bin/uv"; then left="$left uv"; fi
  for dest in "$LOCAL"/bin/claude.before-cap-kit* "$LOCAL"/bin/codex.before-cap-kit* "$LOCAL"/bin/databricks.before-cap-kit*; do
    if present "$dest"; then moved="$moved $dest"; fi
  done
  rm -rf "$SHARE" "$STATE_DIR"
  rm -f "$CONF"; rmdir "$(dirname "$CONF")" 2>/dev/null || true
  say "done. Left in place: ~/.ucode (ug's settings), the settings ug added to Claude Code and Codex, and any tool you installed yourself."
  if [ -n "$left" ]; then
    left=${left# }
    say "also left in ~/.local/bin: ${left// /, }. The installer has no record that it installed them (a machine set up by an installer before this one, or they were there before it ran). If they're the kit's, remove them yourself:"
    case "$left" in *claude*|*codex*) echo "    npm uninstall -g --prefix ~/.local @anthropic-ai/claude-code @openai/codex" ;; esac
    case "$left" in *databricks*) echo "    rm ~/.local/bin/databricks" ;; esac
    case "$left" in *uv*) echo "    rm ~/.local/bin/uv ~/.local/bin/uvx   # only if you don't use uv otherwise" ;; esac
  fi
  if [ -n "$moved" ]; then say "still moved aside from before the kit (rename them back if you want them):$moved"; fi
  if [ -n "$recorded" ] && tty_ok; then
    # The machine part in this same run, after sudo. Only whether to go on: the other users are listed after sudo, where the list is
    # complete enough to trust, and that step asks again (even with --yes).
    if ask "Go on to the machine-wide part now? It needs sudo; the other users on this machine are listed before anything is removed"; then
      YES=0; machine_uninstall || say "the machine-wide files were left as they were"
    else
      say "left in place: to remove them later, use the command above"
    fi
  fi
  return 0
}

machine_tidy() {  # under the machine lock: names the backups the record no longer points to, then unlocks and removes empty folders
  local b old=""
  for b in $($SUDO /bin/ls "$MREP" 2>/dev/null); do
    if [ -z "$(awk -F'|' -v b="$b" '$3==b' "$REC_WORK" 2>/dev/null)" ]; then old="$old $b"; fi
  done
  if [ -n "$old" ]; then say "older backups kept in $MREP (never deleted here):$old"; fi
  $SUDO /bin/rmdir "$MREP" 2>/dev/null || true
  machine_unlock
  $SUDO /bin/rmdir "$MREC_DIR" 2>/dev/null || true
}
# The machine-wide part: run as root or with sudo. Removes each recorded file whose checksum still matches, puts back its newest
# backup, and reports the older backups it leaves. Other users' accounts are shown first, as information only.
machine_uninstall() {
  local p sha bak kind cur others
  if ! present "$MREC_DIR"; then say "no machine-wide files are recorded"; return 0; fi
  SUDO=$(machine_sudo) || { say "removing the machine-wide files needs sudo, from a fresh copy of the installer: $MHINT"; return 1; }
  if [ "$SUDO" = /usr/bin/sudo ] && ! /usr/bin/sudo -v </dev/tty; then
    say "sudo failed: the machine part needs someone with sudo, from a fresh copy of the installer: $MHINT"; return 1
  fi
  KSUDO=$SUDO
  machine_lock || return 1
  rec_load
  if [ ! -s "$REC_WORK" ]; then say "no machine-wide files are recorded"; machine_tidy; return 0; fi
  others=$(kit_users)
  say "machine-wide files recorded: $(awk -F'|' '{print $1}' "$REC_WORK" | paste -sd, - | sed 's/,/, /g')"
  say "other users on this machine that appear to have the kit: $(list_line "$others")"
  if [ "$YES" != 1 ]; then
    if tty_ok; then
      if ! ask "Remove the machine-wide files for everyone?"; then machine_unlock; say "left as it was"; return 1; fi
    else machine_unlock; say "refusing without a terminal to confirm: run it in a terminal, or add --yes"; return 1; fi
  fi
  while IFS='|' read -r p sha bak kind; do
    [ -n "$p" ] || continue
    if [ "$kind" = ugfile ]; then
      if root_exists "$p"; then say "left $p: it's there again, so it isn't the kit's to put back"; rec_put "$p" "" "" ""; continue; fi
      if [ -n "$bak" ] && $SUDO /bin/test -e "$MREP/$bak"; then restore_backup "$p" "$bak" || continue; fi
      rec_put "$p" "" "" ""; continue
    fi
    if root_exists "$p"; then
      cur=$(root_sha "$p")
      if [ "$cur" = "$sha" ]; then settle "$p" "$bak" || continue
      else say "left $p: it changed since the installer wrote it"; fi
    elif [ -n "$bak" ] && $SUDO /bin/test -e "$MREP/$bak"; then
      restore_backup "$p" "$bak" || continue
    fi
    rec_put "$p" "" "" ""
  done <<< "$(cat "$REC_WORK")"
  rec_commit
  machine_tidy
  say "machine-wide part done"
  return 0
}

STAGE="" LOCK_HELD="" MLOCK_HELD="" MLOCK_SUDO=""
trap 'machine_unlock; [ -z "$LOCK_HELD" ] || rm -rf "$LOCK"; [ -z "$STAGE" ] || rm -rf "$STAGE"' EXIT
# One run at a time; a lock older than an hour is stale.
if [ "$MODE" != uninstall-machine ]; then
  if ! mkdir "$LOCK" 2>/dev/null; then
    if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +60 2>/dev/null)" ]; then rm -rf "$LOCK"; mkdir "$LOCK"
    elif [ "$MODE" = update ]; then exit 0
    else die "another run is in progress: wait for it, or remove $LOCK if it has been stuck"; fi
  fi
  LOCK_HELD=1
fi
STAGE=$(mktemp -d) || die "can't make a temporary folder (TMPDIR=${TMPDIR:-/tmp})"
REC_WORK="$STAGE/rec.work"

if [ "$MODE" = uninstall ]; then rc=0; user_uninstall || rc=$?; exit $rc; fi
if [ "$MODE" = uninstall-machine ]; then
  MHINT=$(fetch_hint)
  machine_uninstall || exit 1; exit 0
fi

[ -n "$ENV_NAME" ] || die "--env is required (the environment the admin named, e.g. prod)"
DB=(databricks); [ -n "$PROFILE" ] && DB+=(--profile "$PROFILE")

command -v databricks >/dev/null 2>&1 || die "the Databricks CLI is required to read what the admin publishes: install it, then databricks auth login"
[ "$OS" != other ] || die "macOS and Linux only"
case "$("$UNAME" -m)" in arm64|aarch64) ARCH=arm64 ;; x86_64|amd64) ARCH=amd64 ;; *) die "unsupported CPU $("$UNAME" -m)" ;; esac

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
# After the self-update, so a machine missing a tool still gets the admin's fixed installer.
for t in curl tar git; do command -v "$t" >/dev/null 2>&1 || die "$t is required"; done
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  if [ "$MODE" = update ]; then
    if [ "$(state_get node_notice)" != "$NODE_DIR" ]; then
      notify "The coding-agent updater can't find Node (it was in $NODE_DIR); run the installer again: bash $SHARE/install.sh ${PROFILE:+--profile $PROFILE} --env $ENV_NAME ${VOLUME:+--volume $VOLUME}"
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

fetch_fail() {  # fetch_fail <volume path>: report an error already saved in $STAGE/err
  if [ "$MODE" = update ]; then signin_notice "Can't read the admin's files ($1); sign in again: databricks auth login ${PROFILE:+--profile $PROFILE}"; exit 0; fi
  die "can't read $VOLUME/$1: $(head -c 300 "$STAGE/err")"
}
fetch() {  # fetch <volume path> <local file>
  "${DB[@]}" fs cat "dbfs:$VOLUME/$1" > "$2" 2>"$STAGE/err" || fetch_fail "$1"
}

if [ -z "$SELF_DONE" ]; then self_update; fi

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

# What the machine-wide files would change, read before anything is written. The lists are "|"-led paths. P_WANTED: the published files.
# P_CHANGED: content differs (written). P_ADOPT: already the published content, not in the record yet (recorded, nothing written).
# P_FOREIGN: the record doesn't match what is there: a file the kit didn't install, or one changed since (kept, then replaced).
# P_STALE: recorded files the admin no longer publishes. P_UGFILE: ug's workspace policy file, to be moved aside (POLICIES=1 only).
staged_of() { local s="$STAGE/claude/$(basename "$1")"; [ -e "$s" ] || s="$STAGE/codex/$(basename "$1")"; echo "$s"; }
add_policy() {  # add_policy <staged file> <installed path>
  local cur rec pub
  P_WANTED="$P_WANTED|$2"; pub=$(sha256 "$1"); note_root_only "$2"
  rec=$(rec_get "$2" 2)
  if root_exists "$2"; then
    cur=$(root_sha "$2")
    if [ "$cur" = "$pub" ]; then
      if [ "$rec" != "$pub" ]; then P_ADOPT="$P_ADOPT|$2"; fi
    elif [ -n "$rec" ] && [ "$rec" = "$cur" ]; then P_CHANGED="$P_CHANGED|$2"
    else P_FOREIGN="$P_FOREIGN|$2"; P_CHANGED="$P_CHANGED|$2"; fi
  else P_CHANGED="$P_CHANGED|$2"; fi
}
verify_codex_requirements() {
  local f="$1" label="$2"
  if [ ! -s "$f" ] || ! grep -q '[^[:space:]]' "$f"; then
    die "refusing empty Codex requirements.toml from $label"
  fi
  if ! awk '
    BEGIN { in_top=1; in_fb=0; sb=0; sb_danger=0; ap=0; hk=0; hk_true=0; fb_hdr=0; fb_en=0; fb_en_false=0; bad=0 }
    { sub(/\r$/, "") }
    /"""/ || /\047\047\047/ { bad=1; next }
    { sub(/^[[:space:]]+/, "") }
    /^#/ || /^$/ { next }
    /^["\047]/ { bad=1; next }
    /danger-full-access/ { sb_danger=1 }
    /^\[/ {
      in_top=0
      if ($0 ~ /^\[feedback\][[:space:]]*(#.*)?$/) {
        fb_hdr++
        in_fb=1
      } else {
        if ($0 ~ /^\[feedback\./) { bad=1 }
        in_fb=0
      }
      next
    }
    /^feedback\./ { bad=1 }
    in_top {
      if ($0 ~ /^allowed_sandbox_modes[[:space:]]*=/) {
        sb++
      } else if ($0 ~ /^allowed_approval_policies[[:space:]]*=/) {
        ap++
      } else if ($0 ~ /^allow_managed_hooks_only[[:space:]]*=/) {
        hk++
        if ($0 ~ /^allow_managed_hooks_only[[:space:]]*=[[:space:]]*true([[:space:]]*(#.*)?)?$/) { hk_true++ }
      }
      next
    }
    in_fb {
      if ($0 ~ /^enabled[[:space:]]*=/) {
        fb_en++
        if ($0 ~ /^enabled[[:space:]]*=[[:space:]]*false([[:space:]]*(#.*)?)?$/) { fb_en_false++ }
      }
    }
    END {
      if (bad || sb != 1 || sb_danger || ap != 1 || hk != 1 || hk_true != 1 || fb_hdr != 1 || fb_en != 1 || fb_en_false != 1) {
        exit 1
      }
    }
  ' "$f"; then
    die "refusing Codex requirements.toml from $label: invalid or missing required top-level invariants (allowed_sandbox_modes without danger-full-access, allowed_approval_policies, allow_managed_hooks_only = true) or [feedback] enabled = false"
  fi
}
plan_policies() {
  P_WANTED="" P_CHANGED="" P_ADOPT="" P_STALE="" P_FOREIGN="" P_NEED="" P_DIGEST="" P_UGFILE="" UGFILE_OTHER="" UG_NOTE="" ROOT_ONLY=0
  rec_load
  if [ "$POLICIES" = 1 ]; then
    mkdir -p "$STAGE/claude" "$STAGE/codex"
    # The environment's routing and MCP allowlist, and its tiers (client.json policy_tiers, default the standard tier). Both Codex files
    # say command = "ug", which Codex matches as the same string (gap 40) and each user's PATH resolves to their own ug.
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
    fetch "policies/codex/$ENV_NAME/managed_config.toml" "$STAGE/codex/managed_config.toml"
    fetch "policies/codex/$ENV_NAME/model-catalog.json" "$STAGE/codex/model-catalog.json"
    if ! "${DB[@]}" fs ls "dbfs:$VOLUME/policies/codex/$ENV_NAME" > "$STAGE/codex_ls" 2>"$STAGE/err"; then
      fetch_fail "policies/codex/$ENV_NAME"
    fi
    if grep -qx 'config\.toml' "$STAGE/codex_ls"; then
      fetch "policies/codex/$ENV_NAME/config.toml" "$STAGE/codex/config.toml"
    else
      rm -f "$STAGE/codex/config.toml"
    fi
    local req_src
    if grep -qx 'requirements\.toml' "$STAGE/codex_ls"; then
      req_src="policies/codex/$ENV_NAME/requirements.toml"
    else
      req_src="policies/codex/standard/requirements.toml"
    fi
    fetch "$req_src" "$STAGE/codex/requirements.toml"
    verify_codex_requirements "$STAGE/codex/requirements.toml" "$req_src"
    local f
    for f in "$STAGE"/claude/*; do [ -e "$f" ] || continue; add_policy "$f" "$CLAUDE_DIR/$(basename "$f")"; done
    for f in "$STAGE"/codex/*; do [ -e "$f" ] || continue; add_policy "$f" "/etc/codex/$(basename "$f")"; done
    while IFS='|' read -r p sha bak kind; do
      [ -n "$p" ] || continue
      if [ "$kind" = policy ]; then case "$P_WANTED|" in *"|$p|"*) ;; *) P_STALE="$P_STALE|$p" ;; esac; fi
    done <<< "$(cat "$REC_WORK")"
    if [ -n "$P_CHANGED$P_STALE$P_FOREIGN" ]; then
      P_DIGEST=$({ cat "$STAGE"/claude/* "$STAGE"/codex/* 2>/dev/null || true; } | node -e 'const c=require("crypto").createHash("sha256");process.stdin.on("data",d=>c.update(d)).on("end",()=>process.stdout.write(c.digest("hex").slice(0,16)))')
    fi
  fi
  note_root_only "$UG_FILE"
  if root_exists "$UG_FILE"; then
    if [ "$POLICIES" = 1 ]; then
      P_UGFILE=1
      ws=$(ws_of "$UG_FILE" 'd.workspace||""')
      if [ -z "$ws" ] || [ "${ws%/}" != "$HOST" ]; then UGFILE_OTHER="ug's machine-wide policy at $UG_FILE is for ${ws:-an unreadable file}"; fi
    else
      UG_NOTE="ug's machine-wide policy at $UG_FILE stays (--no-policies): ug will use that file's workspace, models and MCP servers, not $HOST"
    fi
  fi
  if [ -n "$P_CHANGED$P_STALE$P_FOREIGN$P_UGFILE" ]; then P_NEED=1; fi
}
if [ "$MODE" = update ] && [ "$ME" != 0 ] && [ -f "$STATE" ]; then
  SUDO_READ=0
  plan_policies
  now_s=$(date +%s); last_s=$(state_get sudo_read); last_s=${last_s:-0}
  # Only with a root-only path to look at, once an hour (or after the clock moved back past the last try): one probe decides.
  if [ "$ROOT_ONLY" = 1 ] && { [ $((now_s - last_s)) -ge 3600 ] || [ "$last_s" -gt "$now_s" ]; }; then
    state_set sudo_read "$now_s"
    if /usr/bin/sudo -n /usr/bin/true 2>/dev/null; then SUDO_READ=2; plan_policies; fi
  fi
else
  plan_policies
fi

# ug's workspace on this machine. An update leaves a machine that ug set to another workspace alone, and pauses (it would switch ug back).
UG_WS=$(ws_of "$HOME/.ucode/state.json" 'd.current_workspace||""')
BLOCK="" BLOCK_KEY=""
if [ "$MODE" = update ]; then
  : > "$STATE_DIR/installed"   # this user has the kit (a machine set up by an earlier installer has no marker yet)
  if [ -n "$UG_WS" ] && [ "${UG_WS%/}" != "$HOST" ]; then
    notify_once notified "paused:$UG_WS" "the kit's updates are paused: ug on this machine is set to $UG_WS, not the kit's workspace. Run the installer to take it back, or --uninstall"
    exit 0
  fi
  case "$(state_get notified)" in paused:*) state_set notified "" ;; esac
  foreign_block() {
    FOREIGN_TXT=""; [ -z "$P_FOREIGN" ] || FOREIGN_TXT=": $(echo "${P_FOREIGN#|}" | tr '|' ' ')"
    BLOCK_KEY="foreign:$P_FOREIGN$UGFILE_OTHER"
    BLOCK="the policy files would replace files the kit didn't install for you$FOREIGN_TXT${UGFILE_OTHER:+; $UGFILE_OTHER}: run the installer in a terminal to decide"
  }
  if [ -n "$UGFILE_OTHER" ] || { [ "$POLICIES" = 1 ] && [ -n "$P_FOREIGN" ]; }; then foreign_block
  elif [ -n "$P_NEED" ]; then
    # A pending change: notified once per change. Sudo is looked for at most once an hour while a change waits, so it's applied
    # soon after sudo becomes available, without a log line from every run.
    BLOCK_KEY="changed:$P_DIGEST$P_STALE$P_UGFILE"
    BLOCK="The admin changed your coding-agent policy files; run: bash $SHARE/install.sh ${PROFILE:+--profile $PROFILE} --env $ENV_NAME ${VOLUME:+--volume $VOLUME}"
    now=$(date +%s); last=$(state_get sudo_probe); last=${last:-0}
    if [ "$(state_get notified)" = "$BLOCK_KEY" ] && [ $((now - last)) -lt 3600 ]; then :
    else
      state_set sudo_probe "$now"
      if machine_sudo >/dev/null; then
        # Sudo works, so the root-only files are read for real before anything is written: this run may have planned from the record.
        if [ "$SUDO_READ" != 2 ]; then SUDO_READ=2; plan_policies; fi
        if [ -n "$UGFILE_OTHER" ] || [ -n "$P_FOREIGN" ]; then foreign_block; else BLOCK="" BLOCK_KEY=""; fi
      fi
    fi
  fi
fi

# Install mode decides everything that could change the machine before it changes anything, so a refusal leaves the machine as it was.
if [ "$MODE" = install ]; then
  : > "$STAGE/items"
  other_setup >> "$STAGE/items"
  if [ -n "$UGFILE_OTHER" ]; then echo "$UGFILE_OTHER" >> "$STAGE/items"; fi
  if [ "$POLICIES" = 1 ] && [ -n "$P_FOREIGN" ]; then
    printf '%s\n' "$P_FOREIGN" | tr '|' '\n' | sed '/^$/d; s/$/ (not installed by the kit, or changed since)/' >> "$STAGE/items"
  fi
  if [ -s "$STAGE/items" ] || [ -n "$P_NEED" ]; then
    if tty_ok; then
      if [ -n "$P_NEED" ]; then say "Claude Code and Codex sessions open on this machine switch to the kit's settings when the policy files change."; fi
      if [ -s "$STAGE/items" ]; then
        say "this machine already has coding-agent settings the kit would take over:"
        sed 's/^/    /' "$STAGE/items"
        say "A policy file the kit replaces is kept, and --uninstall-machine puts it back; ug's machine-wide policy file is backed up the same way. Claude Code's managed-settings.json stays as it is; the kit's drop-ins are merged after it, so the kit's values win on the same scalar settings."
      fi
      ask "Continue?" || die "left as it was: no tools or policy files were changed"
    else
      [ ! -s "$STAGE/items" ] || die "no tools or policy files were changed: this needs a terminal to confirm: $(tr '\n' ';' < "$STAGE/items")"
      if [ -n "$P_NEED" ] && [ "$ME" != 0 ] && ! /usr/bin/sudo -n /usr/bin/true 2>/dev/null; then
        die "no tools or policy files were changed: the policy files need sudo, and this run has no terminal to ask for it. Run the installer in a terminal, or add --no-policies if your admin installs the policy files another way."
      fi
      if [ -n "$P_NEED" ]; then say "Claude Code and Codex sessions open on this machine switch to the kit's settings when the policy files change: close them first."; fi
    fi
  fi
  if [ -n "$P_NEED" ] && [ "$ME" != 0 ] && ! /usr/bin/sudo -n /usr/bin/true 2>/dev/null; then
    say "the policy files need sudo; asking now, before anything else is installed"
    /usr/bin/sudo -v </dev/tty || die "no tools or policy files were changed: sudo failed"
  fi
  if [ -n "$UG_NOTE" ]; then say "$UG_NOTE"; fi
  printf 'PROFILE=%q\nENV_NAME=%q\nVOLUME=%q\nPOLICIES=%q\nSCHEDULE=%q\nNODE_DIR=%q\n' "$PROFILE" "$ENV_NAME" "$VOLUME" "$POLICIES" "$SCHEDULE" "$NODE_DIR" > "$CONF"
fi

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
  # A CLI this installer didn't put there (say, a symlink to Homebrew's) is moved aside, not overwritten; --uninstall puts it back.
  if present "$LOCAL/bin/databricks"; then
    if [ -z "$(state_get databricks_sha)" ] || [ "$(sha256 "$LOCAL/bin/databricks" 2>/dev/null || true)" != "$(state_get databricks_sha)" ]; then
      move_aside "$LOCAL/bin/databricks" moved_databricks
    fi
  fi
  /usr/bin/install -m 0755 "$STAGE/cli/databricks" "$LOCAL/bin/databricks" || die "can't install the Databricks CLI"
  state_set databricks_sha "$(sha256 "$LOCAL/bin/databricks")"
fi
DB[0]="$LOCAL/bin/databricks"

# Claude Code and Codex, per user (npm --prefix ~/.local), at the pins. The standard tier keeps their own updaters off.
version_of() { "$LOCAL/bin/$1" --version 2>/dev/null | grep -o -E '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true; }
if [ "$(version_of claude)" != "$CLAUDE_CODE" ] || [ "$(version_of codex)" != "$CODEX" ]; then
  log "Claude Code $CLAUDE_CODE, Codex $CODEX"
  # Claude Code's own installer also puts claude in ~/.local/bin; npm won't replace a file it didn't make.
  moved=""
  for b in claude codex; do
    if present "$LOCAL/bin/$b" && ! readlink "$LOCAL/bin/$b" 2>/dev/null | grep -q 'lib/node_modules/'; then
      move_aside "$LOCAL/bin/$b" "moved_$b"; moved="$moved $b"
    fi
  done
  if ! npm install -g --prefix "$LOCAL" --no-fund --no-audit "@anthropic-ai/claude-code@$CLAUDE_CODE" "@openai/codex@$CODEX" > "$STAGE/npm.log" 2>&1; then
    for b in $moved; do if ! present "$LOCAL/bin/$b"; then mv "$(state_get "moved_$b")" "$LOCAL/bin/$b"; fi; done
    tail -5 "$STAGE/npm.log"; die "npm couldn't install the harnesses"
  fi
  state_set harnesses 1
fi

# ug, from its git commit, with uv (uv's own installer, latest, if uv is missing).
if ! command -v uv >/dev/null 2>&1; then
  log "uv"
  curl -LsSf https://astral.sh/uv/install.sh | sh > "$STAGE/uv.log" 2>&1 || { tail -5 "$STAGE/uv.log"; die "can't install uv"; }
  state_set uv_by_kit 1
fi
UV_BIN=$(uv tool dir --bin 2>/dev/null || echo "$LOCAL/bin")
export PATH="$UV_BIN:$PATH"
if [ "$(state_get ug)" != "$UG_COMMIT" ] || ! command -v ug >/dev/null 2>&1; then
  # A ug the developer installed before this one: recorded, so --uninstall can say what it was and put it back where it can.
  if [ -z "$(state_get ug)" ] && [ -z "$(state_get ug_before)" ] && command -v ug >/dev/null 2>&1; then
    state_set ug_before "$(ug_source)"
    log "ug was already installed ($(state_get ug_before)); this replaces it"
  fi
  log "ug ${UG_COMMIT:0:7}"
  uv tool install --force "git+https://github.com/databricks/unity-gateway@$UG_COMMIT" > "$STAGE/ug.log" 2>&1 || { tail -5 "$STAGE/ug.log"; die "can't install ug"; }
  state_set ug "$UG_COMMIT"
  state_set config ""   # a new ug configures again
fi
UG=$(command -v ug) || die "ug isn't on PATH after installing it ($UV_BIN)"

# A takeover that moves ug to this workspace: configure again, whatever the recorded config says.
if [ "$MODE" = install ] && [ -n "$UG_WS" ] && [ "${UG_WS%/}" != "$HOST" ]; then state_set config ""; fi

# ug's workspace policy file moves aside before ug configures, so the configuration isn't read through the old file. Under the
# machine lock, with the record read again, so a concurrent run's changes aren't lost.
if [ -z "$BLOCK" ] && [ -n "$P_UGFILE" ]; then
  SUDO=$(machine_sudo) || die "the policy files need sudo, which this run doesn't have: run the installer again in a terminal (the tools are installed)"
  machine_lock || die "the machine-wide record is being changed by another run: run the installer again later"
  rec_load
  name="$(backup_name "$UG_FILE").$(date +%s).$RANDOM"
  sha=$(root_sha "$UG_FILE")
  $SUDO /bin/mkdir -p "$MREP" && $SUDO /bin/cp -p "$UG_FILE" "$MREP/$name" || die "couldn't keep $UG_FILE: it stays where it is (the tools are installed; run the installer again)"
  rec_put "$UG_FILE" "$sha" "$name" ugfile
  rec_commit
  $SUDO /bin/rm -f "$UG_FILE" || die "couldn't remove $UG_FILE (the tools are installed; run the installer again)"
  machine_unlock
  say "moved ug's machine-wide policy file aside: $UG_FILE, kept as $MREP/$name (uninstall-machine puts it back)"
fi

# ug's configuration: workspace, models, MCP servers and skills. A launch doesn't refresh it (gap 65), so it runs again whenever the
# published config changes. Headless: with the developer's profile, or in CI with DATABRICKS_BEARER. With UG_SKIP_OS_SETTINGS=1 it
# needs no sudo and writes nothing machine-wide.
if [ "$(state_get config)" != "at:$CONFIG_TIME" ]; then
  log "ug configure (published config ${CONFIG_TIME:-none})"
  if [ -n "$PROFILE" ]; then ug configure --profile "$PROFILE" </dev/null; else ug configure --workspace "$HOST" </dev/null; fi
  state_set config "at:$CONFIG_TIME"
fi

filter_not_prefix() {  # filter_not_prefix <|-led list> <prefix>: drop items starting with <prefix>
  local out="" item
  while IFS= read -r item; do
    [ -n "$item" ] || continue
    case "$item" in "$2"*) ;; *) out="$out|$item" ;; esac
  done <<< "$(printf '%s\n' "$1" | tr '|' '\n')"
  printf '%s' "$out"
}
verify_codex_config() {  # verify_codex_config <staged config.toml>: pre-write check via pinned codex; 0=ok/skipped, 1=rejected
  local cfg="$1" codex_bin="$LOCAL/bin/codex" ver_out ver probe_home probe_cwd rc err_line
  CODEX_CHECK_ERR=""
  if [ ! -x "$codex_bin" ]; then
    log "skipping Codex config.toml check: $codex_bin is not executable"
    return 0
  fi
  if ! ver_out=$("$codex_bin" --version 2>/dev/null); then
    log "skipping Codex config.toml check: $codex_bin --version failed"
    return 0
  fi
  ver=$(printf '%s\n' "$ver_out" | grep -o -E '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)
  [ -n "$ver" ] || ver="${CODEX:-unknown}"
  probe_home=$(mktemp -d "${STAGE}/codex-home.XXXXXX")
  probe_cwd=$(mktemp -d "${STAGE}/codex-cwd.XXXXXX")
  cp "$cfg" "$probe_home/config.toml"
  rc=0
  (cd "$probe_cwd" && CODEX_HOME="$probe_home" "$codex_bin" mcp list >/dev/null 2>"$STAGE/codex-check.err") || rc=$?
  rm -rf "$probe_home" "$probe_cwd"
  if [ "$rc" != 0 ]; then
    err_line=$(awk -v probe="$probe_home" '
      function clean(s, idx) {
        sub(/^[0-9]+:[[:space:]]*/, "", s)
        sub(/^[^[:space:]]*config\.toml:[0-9]+:[0-9]+:[[:space:]]*/, "", s)
        if (probe != "") {
          while ((idx = index(s, probe "/")) > 0) s = substr(s, 1, idx - 1) substr(s, idx + length(probe) + 1)
          while ((idx = index(s, probe)) > 0) s = substr(s, 1, idx - 1) substr(s, idx + length(probe))
        }
        gsub(/\/tmp\/[^[:space:]:,;"\047]+/, "", s)
        sub(/^[[:space:]]+/, "", s)
        sub(/[[:space:]]+$/, "", s)
        return s
      }
      { sub(/\r$/, ""); sub(/^[[:space:]]+/, "") }
      /^WARNING:/ { next }
      /^$/ { in_caused = 0; taking = 0; next }
      /^Caused by:/ {
        rest = $0
        sub(/^Caused by:[[:space:]]*/, "", rest)
        if (rest != "") { caused = clean(rest); in_caused = 0; taking = 0 }
        else { in_caused = 1; taking = 0 }
        next
      }
      in_caused {
        if ($0 ~ /^[0-9]+:[[:space:]]*/) {
          if (caused == "") {
            caused = clean($0)
            taking = 1
          } else {
            taking = 0
            in_caused = 0
          }
          next
        }
        if ($0 ~ /^\|/ || $0 ~ /^[0-9]+[[:space:]]*\|/) {
          taking = 0
          next
        }
        if (caused == "") {
          caused = clean($0)
          taking = 1
        } else if (taking) {
          c = clean($0)
          if (c != "") caused = caused " " c
        }
        next
      }
      !first { first = clean($0) }
      END { if (caused != "") print caused; else if (first != "") print first }
    ' "$STAGE/codex-check.err" | head -c 300)
    [ -n "$err_line" ] || err_line="exit status $rc"
    CODEX_CHECK_ERR="the admin's Codex settings were rejected by Codex $ver: $err_line; kept the previous settings"
    return 1
  fi
  return 0
}
# The policy files, written under the machine lock with the record read again. Every file a takeover replaces is kept under a name of
# its own; the record keeps the newest.
write_policies() {
  local t s sha bak name stamp codex_rejected=0
  if [ -f "$STAGE/codex/config.toml" ]; then
    case "$P_CHANGED|$P_STALE|" in
      *"|/etc/codex/"*)
        if ! verify_codex_config "$STAGE/codex/config.toml"; then
          codex_rejected=1
          P_WANTED=$(filter_not_prefix "$P_WANTED" "/etc/codex/")
          P_CHANGED=$(filter_not_prefix "$P_CHANGED" "/etc/codex/")
          P_STALE=$(filter_not_prefix "$P_STALE" "/etc/codex/")
          P_FOREIGN=$(filter_not_prefix "$P_FOREIGN" "/etc/codex/")
          if [ "$MODE" = update ]; then
            notify_once notified "codex-rejected:$P_DIGEST" "$CODEX_CHECK_ERR"
          else
            notify "$CODEX_CHECK_ERR"
          fi
        fi
        ;;
    esac
  fi
  if [ -z "$P_CHANGED$P_STALE$P_FOREIGN" ]; then
    return 0
  fi
  SUDO=$(machine_sudo) || die "the policy files need sudo, which this run doesn't have: run the installer again in a terminal (the tools are installed)"
  machine_lock || die "the machine-wide record is being changed by another run: run the installer again later"
  rec_load
  log "policy files:${P_CHANGED//|/ }${P_STALE//|/ }"
  $SUDO /bin/mkdir -p "$MREP" "$CLAUDE_DIR" /etc/codex
  stamp="$(date +%s).$RANDOM"
  : > "$STAGE/kept"
  while IFS= read -r t; do
    [ -n "$t" ] || continue
    name="$(backup_name "$t").$stamp"
    $SUDO /bin/cp -p "$t" "$MREP/$name" || die "couldn't keep $t: it was not replaced (the tools are installed; run the installer again)"
    say "kept $t as $MREP/$name (--uninstall-machine puts it back)"
    echo "$t|$name" >> "$STAGE/kept"
  done <<< "$(printf '%s\n' "$P_FOREIGN" | tr '|' '\n')"
  while IFS= read -r t; do
    [ -n "$t" ] || continue
    s=$(staged_of "$t")
    case "$P_CHANGED|" in *"|$t|"*) $SUDO /usr/bin/install -m 0644 "$s" "$t" || die "couldn't write $t (the tools are installed; run the installer again)" ;; esac
    sha=$(sha256 "$s")
    bak=$(rec_get "$t" 3)
    name=$(awk -F'|' -v p="$t" '$1==p {print $2}' "$STAGE/kept")
    if [ -n "$name" ]; then bak="$name"; fi
    rec_put "$t" "$sha" "$bak" policy
  done <<< "$(printf '%s\n' "$P_WANTED" | tr '|' '\n')"
  while IFS= read -r t; do
    [ -n "$t" ] || continue
    sha=$(rec_get "$t" 2); bak=$(rec_get "$t" 3)
    if [ "$(root_sha "$t")" = "$sha" ]; then settle "$t" "$bak" || { rec_put "$t" "$sha" "$bak" policy; continue; }
    else say "left $t: it changed since the installer wrote it"; fi
    rec_put "$t" "" "" ""
  done <<< "$(printf '%s\n' "$P_STALE" | tr '|' '\n')"
  rec_commit
  machine_unlock
  if [ "$codex_rejected" = 0 ]; then state_set notified ""; fi
}
# Identical files the record doesn't know yet: recorded, when sudo is cached or we're root. Never a prompt, and a failure is a
# warning, not an exit (the install is done by now).
adopt_quiet() {
  sudo_quiet || return 1
  if [ "$ME" = 0 ]; then SUDO=""; else SUDO="/usr/bin/sudo -n"; fi
  machine_lock || return 1
  rec_load
  local t sha
  while IFS= read -r t; do
    [ -n "$t" ] || continue
    sha=$(sha256 "$(staged_of "$t")")
    rec_put "$t" "$sha" "$(rec_get "$t" 3)" policy
  done <<< "$(printf '%s\n' "$P_ADOPT" | tr '|' '\n')"
  rec_commit || { machine_unlock; return 1; }
  machine_unlock
}
if [ -n "$BLOCK" ]; then notify_once notified "$BLOCK_KEY" "$BLOCK"
elif [ -n "$P_NEED" ]; then write_policies
elif [ -n "$P_ADOPT" ] && [ "$MODE" = install ]; then
  adopt_quiet || say "(files that already match the published copy aren't recorded: run the installer again where sudo is cached)"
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
    launchctl bootout "gui/$ME" "$plist" >/dev/null 2>&1 || true
    if launchctl bootstrap "gui/$ME" "$plist"; then say "updater: every 15 minutes and at login (launchd)"; fi
  elif systemctl --user show-environment >/dev/null 2>&1; then
    units="$HOME/.config/systemd/user"; mkdir -p "$units"
    printf '[Unit]\nDescription=Coding-agent updater (cap-kit)\n\n[Service]\nType=oneshot\nEnvironment=PATH=%s\nExecStart=/bin/bash %s/install.sh --update\n' "$RUN_PATH" "$SHARE" > "$units/cap-kit-updater.service"
    printf '[Unit]\nDescription=Run the coding-agent updater every 15 minutes\n\n[Timer]\nOnBootSec=2min\nOnUnitActiveSec=15min\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n' > "$units/cap-kit-updater.timer"
    if systemctl --user daemon-reload && systemctl --user enable --now cap-kit-updater.timer >/dev/null; then say "updater: every 15 minutes and at boot (systemd user timer)"; fi
  else
    say "no launchd or systemd user session: run bash $SHARE/install.sh --update from cron every 15 minutes to keep up with the admin"
  fi
fi
if [ "$MODE" = install ]; then
  # The marker that says this user has the kit: written only once the install has got this far, so a refused run leaves none.
  : > "$STATE_DIR/installed"
  say "to finish, add these two lines to your shell profile (~/.zshrc or ~/.bashrc), then open a new terminal:"
  echo '    export PATH="$HOME/.local/bin:$PATH"'
  echo '    export UG_SKIP_OS_SETTINGS=1'
fi
say "done: Databricks CLI $DATABRICKS_CLI, Claude Code $CLAUDE_CODE, Codex $CODEX, ug ${UG_COMMIT:0:7}"
# Nothing after the script runs: a fetch's fallback text (the printed commands) can't run after a finished install.
exit
}
