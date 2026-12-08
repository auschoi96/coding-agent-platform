#!/usr/bin/env bash
# Installs, and keeps current, what the admin publishes for developer machines without MDM (docs/developers.md): the pinned Databricks
# CLI, Claude Code, Codex and ug from config/<env>/client.json, and ug's configuration for the workspace. Everything comes from the
# volume <catalog>.cap_gateway.clients (infra/terraform/workspace/clients.tf), read with the developer's own sign-in. Everything is per
# user, in ~/.local and ~/.config: this script never writes a machine-wide file and never uses elevated rights. Machine-wide coding-agent
# settings (from MDM, another tool, or an earlier version of the kit) are only read, to say they are there; they stay as they are.
# ug runs with UG_SKIP_OS_SETTINGS=1. The kit's `ug` in ~/.local/bin is a small launcher: before `ug claude`, `ug codex` and the other
# launch commands it checks once whether the admin changed the published coding-agent config and applies it first (ug configure), then
# runs the real ug (~/.local/share/cap-kit/bin/ug) with the arguments unchanged. After the first run, an updater (a LaunchAgent on macOS,
# a systemd user timer on Linux) runs the published copy of this script with --update every 15 minutes and at login. Without MDM the
# client policy is advisory: a developer can undo any of it; the gateway's grants and kill switch still apply.
#
#   { databricks fs cat dbfs:/Volumes/<catalog>/cap_gateway/clients/clients/install.sh --profile <p> || echo 'echo "the installer could not be fetched" >&2; exit 1'; } | bash -s -- --profile <p> --env <env>
#
# Options: --profile <Databricks CLI profile> (none: the DATABRICKS_* environment, as in CI); --env <environment> (config/<env>);
# --volume <path> (default /Volumes/<catalog>/cap_gateway/clients, the catalog named by the published config); --update (no prompts;
# the updater's mode); --no-schedule (no updater); --uninstall (removes this user's part). --no-policies is accepted and does nothing
# (the installer writes no policy files). The updater reuses the first run's options (~/.config/cap-kit/install.conf). macOS's
# /bin/bash is 3.2: no associative arrays, mapfile or ${x,,} here.
set -euo pipefail
# The whole script is one group, so `bash -s` parses all of it before it runs any of it: a fetch cut short runs nothing.
{
PROFILE="" ENV_NAME="" VOLUME="" MODE=install SCHEDULE=1 NODE_DIR="" LAUNCH_PINS=1   # LAUNCH_PINS=1: a launch also installs new tool versions
ARGS=("$@")
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --env) ENV_NAME="$2"; shift 2 ;;
    --volume) VOLUME="$2"; shift 2 ;;
    --update) MODE=update; shift ;;
    --uninstall) MODE=uninstall; shift ;;
    --no-schedule) SCHEDULE=0; shift ;;
    --no-policies) shift ;;   # the default now: the installer writes no policy files
    --uninstall-machine|--yes)
      echo "$1: the installer no longer writes machine-wide files, so there is no machine part to remove. Files an earlier version of the kit put there (listed in /etc/cap-kit/record) are your IT administrator's to remove." >&2; exit 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

# The installer never asks for elevated rights. Started as root (Linux only: a container or a server whose only user is root; on macOS
# run it as yourself), it installs for root, runs nothing a user could have changed (only the system's PATH), and needs a home only root
# can write. Before any command, and by absolute path: bash takes EUID and OSTYPE from the environment.
UNAME=/usr/bin/uname; [ -x "$UNAME" ] || UNAME=/bin/uname
ME=$(/usr/bin/id -u) SYS=$("$UNAME" -s)
LOCAL="$HOME/.local"
SHARE="$LOCAL/share/cap-kit" STATE_DIR="$LOCAL/state/cap-kit" CONF="$HOME/.config/cap-kit/install.conf"
STATE="$STATE_DIR/state" LOG="$STATE_DIR/update.log" LOCK="$STATE_DIR/lock"
KIT_BIN="$SHARE/bin"   # the real ug's entry point (uv's UV_TOOL_BIN_DIR); ~/.local/bin/ug is the kit's launcher
root_safe() {  # root_safe <path>...: as root, each one absent, or root's and not writable by group or others (a link: its target)
  local d
  for d in "$@"; do
    [ -e "$d" ] || continue
    if [ -z "$(find -H "$d" -maxdepth 0 -user 0 ! -perm /022 2>/dev/null)" ]; then
      echo "error: run the installer as yourself, or as root in a home only root can write: $d isn't" >&2; exit 1
    fi
  done
}
if [ "$ME" = 0 ]; then
  if [ "$SYS" = Darwin ]; then echo "error: run the installer as yourself, not as root" >&2; exit 1; fi
  export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; unset TMPDIR
  # What root runs or sources from its home: the PATH folders, the updater's copy of this script, and install.conf.
  root_safe "$HOME" "$LOCAL" "$LOCAL/bin" "$LOCAL/lib" "$LOCAL/share" "$LOCAL/state" "$SHARE" "$SHARE/install.sh" "$STATE_DIR" "$HOME/.config" \
    "$(dirname "$CONF")" "$CONF" "$HOME/.npmrc"
fi
mkdir -p "$LOCAL/bin" "$SHARE" "$STATE_DIR" "$(dirname "$CONF")"
[ -f "$STATE" ] || : > "$STATE"
# The updater reuses the first run's options (--update stays).
if [ "$MODE" = update ] && [ -f "$CONF" ]; then . "$CONF"; fi
[ -n "$NODE_DIR" ] || NODE_DIR=$(dirname "$(command -v node 2>/dev/null || echo /usr/bin/node)")
if [ "$ME" = 0 ]; then root_safe "$NODE_DIR"; fi
export PATH="$LOCAL/bin:$NODE_DIR:$PATH"
# ug writes nothing machine-wide. The kit's launcher sets the same variable for every ug command.
export UG_SKIP_OS_SETTINGS=1
case "$SYS" in Darwin) OS=darwin ;; Linux) OS=linux ;; *) OS=other ;; esac
# Machine-wide coding-agent settings, only ever read here (to say they are there): Claude Code's managed settings and drop-ins, Codex's
# managed files, ug's machine policy, and the record an earlier version of the kit kept of the files it wrote.
if [ "$OS" = darwin ]; then CLAUDE_DIR="/Library/Application Support/ClaudeCode/managed-settings.d"; else CLAUDE_DIR=/etc/claude-code/managed-settings.d; fi
CLAUDE_MS="${CLAUDE_DIR%/managed-settings.d}/managed-settings.json"
UG_FILE=/etc/unitygateway/managed-settings.json
KIT_RECORD=/etc/cap-kit/record

say() { echo "==> $*"; }
log() { if [ "$MODE" = update ]; then echo "$(date -u +%FT%TZ) $*" >> "$LOG"; fi; say "$*"; }
die() { log "error: $*"; exit 1; }
state_get() { sed -n "s/^$1=//p" "$STATE" | tail -1; }
state_set() { { grep -v "^$1=" "$STATE" || true; echo "$1=$2"; } > "$STATE.tmp"; mv "$STATE.tmp" "$STATE"; }
notify() {  # A desktop notice, for what the updater can't do on its own.
  log "notice: $*"
  if [ "$OS" = darwin ]; then osascript -e 'on run argv' -e 'display notification (item 1 of argv) with title "Coding agents"' -e 'end run' "$*" >/dev/null 2>&1 || true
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
machine_files() {  # the machine-wide coding-agent settings this machine has, one path per line (read only; the kit never changes them)
  local f
  for f in "$CLAUDE_MS" "$CLAUDE_DIR"/*.json /etc/codex/managed_config.toml /etc/codex/requirements.toml /etc/codex/model-catalog.json \
      /etc/codex/config.toml "$UG_FILE"; do
    if present "$f"; then echo "$f"; fi
  done
  return 0
}
machine_note() {  # what the machine-wide settings mean for this user, in plain words; nothing when there are none
  local files kit_era ws
  files=$(machine_files | paste -sd, - | sed 's/,/, /g')
  if present "$KIT_RECORD"; then
    kit_era=$(cut -d'|' -f1 "$KIT_RECORD" 2>/dev/null | sed '/^$/d' | paste -sd, - | sed 's/,/, /g')
    echo "this machine has coding-agent policy files an earlier version of the kit installed machine-wide${kit_era:+: $kit_era}. The kit no longer manages machine-wide files: they stay as they are and override your own settings, so this machine may not see your admin's newer models until your IT administrator removes them (the list is in $KIT_RECORD)."
  elif [ -n "$files" ]; then
    echo "this machine has machine-wide coding-agent settings the kit doesn't manage (from your company's device management or another tool): $files. They stay as they are and take precedence over the kit's per-user settings."
  fi
  if present "$UG_FILE"; then
    ws=$(ws_of "$UG_FILE" 'd.workspace||""')
    if [ -z "$ws" ] || [ "${ws%/}" != "$HOST" ]; then
      echo "ug's machine-wide policy at $UG_FILE is for ${ws:-an unnamed workspace}, not $HOST: ug refuses launches for this workspace until your IT administrator switches or removes that file."
    fi
  fi
  return 0
}

# The kit's ug launcher: written to ~/.local/bin/ug. Static text (so --uninstall and the updater recognise it by its checksum); it finds
# everything it needs under the user's home at run time.
shim_text() {
  cat <<'SHIM'
#!/bin/bash
# The coding-agent kit's ug (written by the kit's installer; its --uninstall removes it). Before `ug claude`, `ug codex` and the other
# launch commands, it checks once whether your admin changed the published coding-agent config and, if so, applies it (ug configure)
# before the launch. Then it runs the real ug with your arguments unchanged. Every other ug command runs directly. It never asks for
# elevated rights; it always sets UG_SKIP_OS_SETTINGS=1, so ug writes no machine-wide file, and puts ~/.local/bin first on PATH, so ug
# runs the pinned tools. To skip the check for one launch: CAP_KIT_NO_LAUNCH_CHECK=1 ug claude
SHARE="$HOME/.local/share/cap-kit" STATE_DIR="$HOME/.local/state/cap-kit" CONF="$HOME/.config/cap-kit/install.conf"
STATE="$STATE_DIR/state" LOCK="$STATE_DIR/lock" REAL="$SHARE/bin/ug"
[ -x "$REAL" ] || { echo "ug: the kit's ug isn't installed ($REAL is missing): run the kit's installer again" >&2; exit 127; }
export UG_SKIP_OS_SETTINGS=1
# ~/.local/bin first, so ug finds the pinned claude, codex and databricks; without them on PATH ug's own bootstrap installs the latest
# Claude Code with whatever npm it finds (unpinned, and possibly outside your home folder).
case ":$PATH:" in ":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac
state_get() { sed -n "s/^$1=//p" "$STATE" 2>/dev/null | tail -1; }
note() { echo "ug (coding-agent kit): $*" >&2; }
# The kit's Codex model list in place of the one ug writes at each ug configure. ug gives an org model service default metadata
# (reasoning effort "none"), which GPT models refuse; the kit's list has the backing model's own entry under the service's name. Only
# when both lists name the same models, and never a file in a layout the kit doesn't know.
codex_catalog() {
  local msg
  [ -f "$SHARE/codex-model-catalog.json" ] && [ -f "$HOME/.ucode/codex-model-catalog.json" ] || return 0
  msg=$(node -e '
    const fs = require("fs"), [kit, ug] = process.argv.slice(1);
    const load = (p, who) => {
      let c;
      try { c = JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { throw who + " Codex model list (" + p + ") is not JSON"; }
      if (!c || !Array.isArray(c.models) || !c.models.every((m) => m && typeof m.slug === "string")) {
        throw who + " Codex model list (" + p + ") is not in the layout the kit knows";
      }
      return c;
    };
    try {
      const s = String.fromCharCode(39) + "s", k = load(kit, "the kit" + s), u = load(ug, "ug" + s);
      const listed = (c) => c.models.filter((m) => m.visibility === "list").map((m) => m.slug).sort().join(" ");
      if (!listed(k)) throw "the kit" + s + " Codex model list names no model";
      if (listed(k) !== listed(u)) throw "ug" + s + " Codex models (" + (listed(u) || "none") + ") are not the kit" + s + " (" + (listed(k) || "none") + ")";
      const text = fs.readFileSync(kit, "utf8");
      // As ug does with its own list: the pinned Codex must load it, from an empty CODEX_HOME and an empty working folder (no project
      // .codex/), offline (Codex reads the list without the network). Checked again whenever the list or the Codex version changes.
      const codex = process.env.HOME + "/.local/bin/codex", cp = require("child_process");
      if (!fs.existsSync(codex)) throw "there is no Codex in ~/.local/bin to check the kit" + s + " list with";
      let real, st;
      try { real = fs.realpathSync(codex); st = fs.statSync(real); } catch (e) { throw "~/.local/bin/codex points at nothing (" + (e.code || e.message) + "): there is no Codex to check the kit" + s + " list with"; }
      const mark = process.env.HOME + "/.local/state/cap-kit/codex-catalog-checked";
      const key = require("crypto").createHash("sha256").update(text).digest("hex") + " " + real + " " + st.size + " " + Math.floor(st.mtimeMs);
      const checked = (() => { try { return fs.readFileSync(mark, "utf8").trim(); } catch (e) { return ""; } })();
      if (checked !== key) {
        const version = (() => { try { return cp.execFileSync(codex, ["--version"], {stdio: ["ignore", "pipe", "ignore"], timeout: 10000}).toString().trim(); } catch (e) { return "?"; } })();
        const home = fs.mkdtempSync(process.env.HOME + "/.local/state/cap-kit/codex-check.");
        let out = "";
        try {
          out = cp.execFileSync(codex, ["-c", "model_catalog_json=" + JSON.stringify(kit), "debug", "models"],
            {cwd: home, env: {...process.env, CODEX_HOME: home}, stdio: ["ignore", "pipe", "pipe"], timeout: 30000}).toString();
        } catch (e) {
          const why = String(e.stderr || "").split("\n").filter((l) => l && !l.startsWith("WARNING")).slice(-1)[0] || (e.code === "ETIMEDOUT" ? "it took over 30 s" : String(e.message || e).split("\n")[0]);
          throw "the pinned Codex (" + version + ") refused the kit" + s + " model list: " + why;
        } finally { fs.rmSync(home, {recursive: true, force: true}); }
        let seen;
        try { seen = new Set(((JSON.parse(out).models) || []).map((m) => m.slug)); } catch (e) { throw "the pinned Codex (" + version + ") printed no model list for the kit" + s; }
        if (!listed(k).split(" ").every((m) => seen.has(m))) throw "the pinned Codex (" + version + ") didn" + String.fromCharCode(39) + "t list the kit" + s + " models from its list";
        fs.writeFileSync(mark, key + "\n");
      }
      if (fs.readFileSync(ug, "utf8") === text) process.exit(0);
      const tmp = ug + ".cap-kit." + process.pid;
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, ug);
    } catch (e) { console.log(String(e)); process.exit(1); }' "$SHARE/codex-model-catalog.json" "$HOME/.ucode/codex-model-catalog.json" 2>&1) && return 0
  note "${msg:-the kit could not check the Codex model list}: left ug's list as it is, so Codex may refuse the kit's models (reasoning effort none)"
  return 1
}
if [ "${1:-}" = --cap-kit-codex-catalog ]; then codex_catalog; exit $?; fi
# The subcommand: the first argument after ug's own root options (--workspace <url>, --header <value>, --dry-run, --skip-preflight).
sub="" ws_opt=""; i=1
while [ $i -le $# ]; do
  a=${!i}
  case "$a" in
    --dry-run|--skip-preflight) i=$((i + 1)) ;;
    --workspace) j=$((i + 1)); ws_opt=${!j:-}; i=$((i + 2)) ;;
    --workspace=*) ws_opt=${a#--workspace=}; i=$((i + 1)) ;;
    --header) i=$((i + 2)) ;;
    --header=*) i=$((i + 1)) ;;
    *) sub=$a; break ;;
  esac
done
# An upgrade the developer asked for still goes into the kit's folder (uv's UV_TOOL_BIN_DIR), so it can't replace this launcher.
if [ "$sub" = upgrade ]; then export UV_TOOL_BIN_DIR="$SHARE/bin"; fi
if [ "$sub" = upgrade ] && [ -z "${CAP_KIT_ALLOW_UG_UPGRADE:-}" ]; then
  note "the kit pins ug (at $(state_get ug | cut -c1-7)); your admin moves the pin and the kit's updater installs it. For the pinned version now: bash $SHARE/install.sh --update. To upgrade past the pin anyway: CAP_KIT_ALLOW_UG_UPGRADE=1 ug upgrade"
  exit 2
fi
# The shared lock (the installer has the same rules) (a folder, made with mkdir) names its holder in "owner": "<host> <pid> <epoch>". It is stale when its holder on THIS host
# isn't running (any user's process counts as running), or when it is over an hour old. A holder on another host (a home shared with a
# container or VM: another PID namespace) is never judged by its pid. A stale lock is broken by renaming it first, then checking it's
# still the one that was judged, so a fresh lock another run just made is put back, not removed.
HOSTID=$(hostname 2>/dev/null || uname -n 2>/dev/null || echo unknown)
lock_running() {  # lock_running <pid>
  if [ -d /proc/1 ]; then [ -d "/proc/$1" ]; elif command -v ps >/dev/null 2>&1; then ps -p "$1" >/dev/null 2>&1; else kill -0 "$1" 2>/dev/null; fi
}
STALE_OWNER=""
lock_stale() {  # sets STALE_OWNER to the owner it judged (lock_break compares with exactly that)
  local o h p
  o=$(cat "$LOCK/owner" 2>/dev/null || true); h=${o%% *}; p=${o#* }; p=${p%% *}; STALE_OWNER=$o
  if [ -n "$o" ] && [ "$h" = "$HOSTID" ] && [ -n "$p" ] && ! lock_running "$p"; then return 0; fi
  # An owner is written right after mkdir: a lock with none for over a minute lost its holder in between.
  if [ -z "$o" ] && [ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then return 0; fi
  [ -n "$(find "$LOCK" -maxdepth 0 -mmin +60 2>/dev/null)" ]
}
lock_break() {  # rename the lock aside; remove it only if it is still the one lock_stale judged, else put it back (never into a new lock)
  local d="$LOCK.break.$$"
  mv "$LOCK" "$d" 2>/dev/null || return 0
  if [ "$(cat "$d/owner" 2>/dev/null || true)" = "$STALE_OWNER" ]; then rm -rf "$d"; return 0; fi
  lock_putback "$d"
}
lock_putback() {  # lock_putback <renamed lock>: back in place unless a new lock exists by now (then it stays aside, for the hour rule)
  if [ -e "$LOCK" ]; then return 1; fi
  perl -e 'rename($ARGV[0], $ARGV[1]) or exit 1' "$1" "$LOCK" 2>/dev/null || return 1
}
lock_take() {  # the folder and its owner: the owner goes in by a rename, so a reader sees all of it or none
  mkdir "$LOCK" 2>/dev/null || return 1
  printf '%s %s %s\n' "$HOSTID" "$$" "$(date +%s)" > "$LOCK/owner.$$" && mv "$LOCK/owner.$$" "$LOCK/owner"
}
check() (  # a subshell: nothing set here reaches the launched ug
  . "$CONF" 2>/dev/null || exit 0
  db="$HOME/.local/bin/databricks"; [ -x "$db" ] || db=databricks
  set_state() { { grep -v "^$1=" "$STATE" 2>/dev/null || true; echo "$1=$2"; } > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"; }
  sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
  tmp=$(mktemp -d 2>/dev/null) || exit 0
  held=""; trap '[ -z "$held" ] || rm -rf "$LOCK"; rm -rf "$tmp"' EXIT; trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP
  # ug set to another workspace (the developer's own ug configure), or a launch for another one: the kit's check would switch ug back.
  host=$(state_get host)
  cur=$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).current_workspace||""))}catch(e){}' "$HOME/.ucode/state.json" 2>/dev/null) || cur=""
  for w in "$cur" "$ws_opt"; do
    if [ -n "$w" ] && [ -n "$host" ] && [ "${w%/}" != "${host%/}" ]; then
      note "ug is set to ${w%/}, not the kit's workspace: launching without the kit's check (run the kit's installer to take ug back)"; exit 0
    fi
  done
  if [ -n "${PROFILE:-}" ]; then set -- --profile "$PROFILE"; else set --; fi
  # Both reads at once (about half a second together): the published config's version, and the tool pins (LAUNCH_PINS=1).
  cpid=""
  if [ "${LAUNCH_PINS:-1}" = 1 ] && [ -n "${VOLUME:-}" ] && [ -n "${ENV_NAME:-}" ]; then
    perl -e 'alarm shift @ARGV; exec @ARGV' 3 "$db" fs cat "dbfs:$VOLUME/config/$ENV_NAME/client.json" "$@" </dev/null > "$tmp/client.json" 2>/dev/null &
    cpid=$!
  fi
  perl -e 'alarm shift @ARGV; exec @ARGV' 3 "$db" api get /api/ai-gateway/v2/coding-agent-configs -o json "$@" </dev/null > "$tmp/config.json" 2>/dev/null || : > "$tmp/config.json"
  if [ -n "$cpid" ]; then wait "$cpid" || : > "$tmp/client.json"; fi
  if [ ! -s "$tmp/config.json" ]; then note "couldn't check for your admin's new settings (offline, signed out, or slow); starting with the saved ones"; exit 0; fi
  csha=""; [ -s "$tmp/client.json" ] && csha=$(sha "$tmp/client.json")
  tried=$(cat "$STATE_DIR/pins-tried" 2>/dev/null || true)
  ts=${tried##* }; case "$ts" in ''|*[!0-9]*) ts=0 ;; esac
  age=$(( $(date +%s) - ts ))
  if [ -n "$csha" ] && [ "$csha" != "$(state_get client_sha)" ] && [ "${tried%% *}" = "$csha" ] && [ "$age" -ge 0 ] && [ "$age" -lt 3600 ]; then
    note "an update to your admin's new tool versions didn't finish in the last hour; launching with the tools already installed (the updater keeps trying every 15 minutes)"
    csha=""
  fi
  if [ -n "$csha" ] && [ "$csha" != "$(state_get client_sha)" ]; then
    printf '%s %s\n' "$csha" "$(date +%s)" > "$STATE_DIR/pins-tried.$$" && mv "$STATE_DIR/pins-tried.$$" "$STATE_DIR/pins-tried"
    # New tool versions: the updater's own run, which installs into a staging folder and swaps only once a tool works, and waits for
    # the shared lock (a 15-minute run or another launch may be updating). It applies a new config too.
    what=$(node -e '
      const fs = require("fs"), cp = require("child_process"), h = process.env.HOME;
      const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")), out = [];
      const ver = (b) => { try { return (cp.execFileSync(h + "/.local/bin/" + b, ["--version"], {stdio: ["ignore", "pipe", "ignore"], timeout: 5000}).toString().match(/\d+\.\d+\.\d+/) || [""])[0]; } catch (e) { return ""; } };
      if (j.claude_code && ver("claude") !== j.claude_code) out.push("Claude Code to " + j.claude_code);
      if (j.codex && ver("codex") !== j.codex) out.push("Codex to " + j.codex);
      if (j.databricks_cli && ver("databricks") !== j.databricks_cli) out.push("the Databricks CLI to " + j.databricks_cli);
      if ((j.ug || {}).commit && process.argv[2] !== j.ug.commit) out.push("ug to " + j.ug.commit.slice(0, 7));
      process.stdout.write(out.join(", "));' "$tmp/client.json" "$(state_get ug)" 2>/dev/null) || what=""
    note "Updating ${what:-your coding-agent tools} before launch (this can take a minute or two)..."
    if CAP_KIT_WAIT_LOCK=1 perl -e 'alarm shift @ARGV; exec @ARGV' 900 bash "$SHARE/install.sh" --update </dev/null >&2; then rm -f "$STATE_DIR/pins-tried"; exit 0; fi
    note "the update didn't finish; launching with the tools already installed (launches skip it for an hour; the updater tries again every 15 minutes)"
    exit 0
  fi
  t=$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{let v="";try{v=((JSON.parse(s).coding_agent_configs||[])[0]||{}).update_time||""}catch(e){}process.stdout.write(String(v))})' < "$tmp/config.json" 2>/dev/null) || t=""
  # No version read (Node missing, or a reply in another shape): never treat that as a change, which would configure at every launch.
  if [ -z "$t" ]; then note "couldn't read your admin's settings version; starting with the saved ones"; exit 0; fi
  [ "$(state_get config)" != "at:$t" ] || exit 0
  tried=$(cat "$STATE_DIR/config-tried" 2>/dev/null || true)
  ts=${tried##* }; case "$ts" in ''|*[!0-9]*) ts=0 ;; esac
  age=$(( $(date +%s) - ts ))
  if [ "${tried% *}" = "at:$t" ] && [ "$age" -ge 0 ] && [ "$age" -lt 3600 ]; then
    note "applying your admin's new settings didn't finish in the last hour (a browser sign-in?); starting with the saved ones (the updater keeps trying every 15 minutes)"
    exit 0
  fi
  i=0
  until lock_take; do
    if lock_stale; then lock_break; continue; fi
    i=$((i + 1)); if [ "$i" -gt 60 ]; then note "an update is still running; starting with the saved settings"; exit 0; fi
    sleep 0.5
  done
  held=1
  if [ "$(state_get config)" = "at:$t" ]; then exit 0; fi   # the update that held the lock applied it
  printf '%s %s\n' "at:$t" "$(date +%s)" > "$STATE_DIR/config-tried.$$" && mv "$STATE_DIR/config-tried.$$" "$STATE_DIR/config-tried"
  note "applying your admin's new settings (ug configure) before the launch"
  # ug configure signs in again in the browser; without one (an SSH session) it would wait for ever, holding the lock: 5 minutes at most.
  if [ -n "${PROFILE:-}" ]; then perl -e 'alarm shift @ARGV; exec @ARGV' 300 "$REAL" configure --profile "$PROFILE" </dev/null >&2
  else perl -e 'alarm shift @ARGV; exec @ARGV' 300 "$REAL" configure --workspace "$host" </dev/null >&2; fi \
    || { note "ug configure didn't finish (a browser sign-in waits at most 5 minutes); starting with the saved settings (launches skip it for an hour; the updater keeps trying)"; exit 0; }
  set_state config "at:$t"; rm -f "$STATE_DIR/config-tried"
  codex_catalog || :
)
if [ -n "$sub" ] && [ -z "${CAP_KIT_NO_LAUNCH_CHECK:-}" ]; then
  launch=$(state_get launch); [ -n "$launch" ] || launch="claude codex gemini opencode kilo copilot pi cursor"
  case " $launch " in *" $sub "*) check ;; esac
fi
exec "$REAL" "$@"
SHIM
}

# Whether user_settings_js's apply output says it turned Codex's plugins off: an "added to" line naming plugins = false (not the line
# that says it left the file as it was, which names what the kit would add).
plugins_turned_off() { printf '%s\n' "$1" | grep -q '^added to .*plugins = false'; }

# The kit's settings in this user's own Claude Code and Codex files, which MDM's machine-wide tier would otherwise set: Claude Code's
# non-essential traffic (its telemetry), auto-update and bundled skills off; Codex's analytics and feedback off, and its plugins
# (features.plugins: the curated plugin marketplace, which reaches github.com and chatgpt.com) off. Merged, never replacing a file: a key
# the user already set stays as they set it. The record lists what was added, and `revert` (--uninstall) removes only those, and only
# while they still hold the kit's value. Static text, run with node: node -e "$(user_settings_js)" apply|revert <record>
user_settings_js() {
  cat <<'USERJS'
const fs = require("fs"), path = require("path"), os = require("os");
const [mode, record] = process.argv.slice(1);
const home = os.homedir();
const claudeFile = path.join(home, ".claude", "settings.json");
const codexFile = path.join(process.env.CODEX_HOME || path.join(home, ".codex"), "config.toml");
const ENV = {CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1"};
const TOP = {disableBundledSkills: true};
const TABLES = ["analytics", "feedback"];
const MARK = "# Added by the coding-agent kit's installer; its --uninstall removes this table.";
// features.plugins = false: a [features] table of the kit's own when the file has none; one marked line in the user's own [features]
// table when it has one without plugins (a second [features] table would be invalid TOML).
const FEATURE = "plugins";
const LINE_MARK = "# added by the coding-agent kit's installer; its --uninstall removes this line";
const featureLine = FEATURE + " = false  " + LINE_MARK;
const tilde = (p) => (p.startsWith(home + "/") ? "~" + p.slice(home.length) : p);
const rec = new Set((() => { try { return fs.readFileSync(record, "utf8").split("\n").filter(Boolean); } catch (e) { return []; } })());
// Through a symlink (a dotfiles repository's settings.json): the link's target is rewritten, the link stays.
const write = (file, text) => {
  let target = file;
  try { target = fs.realpathSync(file); } catch (e) { fs.mkdirSync(path.dirname(file), {recursive: true}); }
  let m;
  try { m = fs.statSync(target).mode & 0o777; } catch (e) { m = 0o600; }
  const tmp = path.join(path.dirname(target), "." + path.basename(target) + ".cap-kit." + process.pid);
  fs.writeFileSync(tmp, text, {mode: m});
  fs.chmodSync(tmp, m);
  fs.renameSync(tmp, target);
};
// What the pinned Codex says reading a config.toml (it refuses a duplicate key, for one), from an empty folder and offline: "" when it
// reads it, its own error line when it doesn't, null when there is no pinned Codex to ask.
const codexSays = (text) => {
  const codex = path.join(home, ".local", "bin", "codex");
  if (!fs.existsSync(codex)) return null;
  const dir = fs.mkdtempSync(path.join(home, ".local", "state", "cap-kit", "codex-toml."));
  try {
    fs.writeFileSync(path.join(dir, "config.toml"), text);
    require("child_process").execFileSync(codex, ["debug", "models"], {cwd: dir, env: {...process.env, CODEX_HOME: dir}, stdio: ["ignore", "ignore", "pipe"], timeout: 30000});
    return "";
  } catch (e) {
    return String(e.stderr || "").split("\n").filter((l) => l && !l.startsWith("WARNING")).slice(-1)[0] || (e.code === "ETIMEDOUT" ? "Codex took over 30 s" : String(e.message || e).split("\n")[0]);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
};
const readClaude = () => {
  if (!fs.existsSync(claudeFile)) return null;
  const d = JSON.parse(fs.readFileSync(claudeFile, "utf8"));
  if (!d || typeof d !== "object" || Array.isArray(d)) throw new Error("it is not a JSON object");
  if (d.env !== undefined && (!d.env || typeof d.env !== "object" || Array.isArray(d.env))) throw new Error("its env is not an object");
  return d;
};
const block = (name, key = "enabled") => [MARK, "[" + name + "]", key + " = false"].join("\n");
// Whether config.toml already defines <name> at the top level: a [name] or [name.x] table, or a top-level name = or name. key (top-level
// keys come before the first table header). Lines inside a multi-line array or string are values, not headers or keys. The kit never
// edits one the user has; it appends its own table only when there is none (and the pinned Codex, when present, must read the result).
const codexHas = (text, name) => {
  let top = true, depth = 0, mstr = "";
  const bare = (line) => line.replace(/\\./g, "").replace(/"[^"]*"|'[^']*'/g, "").replace(/#.*$/, "");
  for (const line of text.split("\n")) {
    if (mstr) { if ((line.split(mstr).length - 1) % 2 === 1) mstr = ""; continue; }
    if (depth === 0) {
      if (new RegExp("^\\s*\\[{1,2}\\s*[\"']?" + name + "[\"']?\\s*[.\\]]").test(line)) return true;
      if (/^\s*\[/.test(line)) { top = false; continue; }
      if (top && new RegExp("^\\s*[\"']?" + name + "[\"']?\\s*[.=]").test(line)) return true;
    }
    for (const q of ['\"\"\"', "'''"]) if ((line.split(q).length - 1) % 2 === 1) { mstr = q; break; }
    if (mstr) continue;
    const b = bare(depth === 0 ? line.replace(/^[^=]*=/, "") : line);
    depth = Math.max(0, depth + (b.match(/\[/g) || []).length - (b.match(/]/g) || []).length);
  }
  return false;
};
// The line range of the one standard [name] table (header line, then its lines up to the next header), with the same multi-line
// string and array tracking as codexHas: {header, end} as line indexes, or null when the file has no plain [name] header.
const tableSpan = (lines, name) => {
  let depth = 0, mstr = "", header = -1;
  const bare = (line) => line.replace(/\\./g, "").replace(/"[^"]*"|'[^']*'/g, "").replace(/#.*$/, "");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (mstr) { if ((line.split(mstr).length - 1) % 2 === 1) mstr = ""; continue; }
    if (depth === 0 && /^\s*\[/.test(line)) {
      if (header >= 0) return {header, end: i};
      if (new RegExp("^\\s*\\[\\s*[\"']?" + name + "[\"']?\\s*\\]\\s*(#.*)?$").test(line)) header = i;
      continue;
    }
    for (const q of ['\"\"\"', "'''"]) if ((line.split(q).length - 1) % 2 === 1) { mstr = q; break; }
    if (mstr) continue;
    const b = bare(depth === 0 ? line.replace(/^[^=]*=/, "") : line);
    depth = Math.max(0, depth + (b.match(/\[/g) || []).length - (b.match(/]/g) || []).length);
  }
  return header >= 0 ? {header, end: lines.length} : null;
};
// Whether lines[header+1 .. end) set key (a key = or key. at the start of a line; values of multi-line strings and arrays aside).
const spanHas = (lines, span, key) => lines.slice(span.header + 1, span.end).some((l) => new RegExp("^\\s*[\"']?" + key + "[\"']?\\s*[.=]").test(l));
const say = (m) => console.log(m);
if (mode === "apply") {
  try {
    const before = readClaude(), d = before || {}, added = [], kept = [];
    if (!before) rec.add("claude +file");
    if (d.env === undefined) { d.env = {}; rec.add("claude +env"); }
    for (const [k, v] of Object.entries(ENV)) {
      if (d.env[k] === undefined) { d.env[k] = v; rec.add("claude env." + k); added.push("env " + k + "=" + v); }
      else if (String(d.env[k]) !== v) kept.push(k + "=" + d.env[k]);
    }
    for (const [k, v] of Object.entries(TOP)) {
      if (d[k] === undefined) { d[k] = v; rec.add("claude " + k); added.push(k + "=" + v); }
      else if (d[k] !== v) kept.push(k + "=" + JSON.stringify(d[k]));
    }
    if (added.length) { write(claudeFile, JSON.stringify(d, null, 2) + "\n"); say("added to " + tilde(claudeFile) + ": " + added.join(", ")); }
    if (kept.length) say("left your own " + kept.join(", ") + " in " + tilde(claudeFile));
  } catch (e) {
    say("left " + tilde(claudeFile) + " as it is (" + e.message + "); the kit would add env CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 and DISABLE_AUTOUPDATER=1, and disableBundledSkills: true");
  }
  try {
    const existed = fs.existsSync(codexFile);
    let text = existed ? fs.readFileSync(codexFile, "utf8") : "";
    const added = [], kept = [];
    let keptFeature = "";
    for (const name of TABLES) {
      if (codexHas(text, name)) { if (!rec.has("codex " + name)) kept.push("[" + name + "]"); continue; }
      text = text.replace(/\s+$/, "");
      text = (text ? text + "\n\n" : "") + block(name) + "\n";
      rec.add("codex " + name);
      added.push("[" + name + "] enabled = false");
    }
    if (!rec.has("codex features") && !rec.has("codex features." + FEATURE)) {
      const lines = text.split("\n"), span = tableSpan(lines, "features");
      if (!codexHas(text, "features")) {
        text = text.replace(/\s+$/, "");
        text = (text ? text + "\n\n" : "") + block("features", FEATURE) + "\n";
        rec.add("codex features");
        added.push("[features] " + FEATURE + " = false");
      } else if (span && !spanHas(lines, span, FEATURE)
                 // a [features.plugins] table of the user's (or one under it) defines plugins too: a line would duplicate it
                 && !lines.some((l) => /^\s*\[\s*["']?features["']?\s*\.\s*["']?plugins["']?\s*[\].]/.test(l))) {
        lines.splice(span.header + 1, 0, featureLine);
        text = lines.join("\n");
        rec.add("codex features." + FEATURE);
        added.push("features." + FEATURE + " = false (in your [features] table)");
      } else {
        keptFeature = span ? "features." + FEATURE : "features (not a plain [features] table)";
      }
    }
    if (added.length) {
      const before = existed ? fs.readFileSync(codexFile, "utf8") : "";
      const was = existed ? codexSays(before) : "";
      if (was) throw new Error("the pinned Codex can't read it as it is: " + was);
      const now = codexSays(text);
      if (now) throw new Error("with the kit's keys added, the pinned Codex couldn't read it: " + now);
      if (!existed) rec.add("codex +file");
      write(codexFile, text);
      say("added to " + tilde(codexFile) + ": " + added.join(", "));
    }
    if (kept.length) say("left your own " + kept.join(" and ") + " in " + tilde(codexFile) + " (the kit would set enabled = false)");
    if (keptFeature) say("left your own " + keptFeature + " in " + tilde(codexFile) + " (the kit would set features." + FEATURE + " = false)");
  } catch (e) {
    say("left " + tilde(codexFile) + " as it is (" + e.message + "); the kit would add [analytics] and [feedback] with enabled = false, and features." + FEATURE + " = false");
  }
  if (rec.size) fs.writeFileSync(record, [...rec].join("\n") + "\n");
} else if (mode === "revert") {
  const removed = [], left = [];
  try {
    const d = [...rec].some((r) => r.startsWith("claude ")) ? readClaude() : null;
    if (d) {
      let changed = false;
      for (const [k, v] of Object.entries(ENV)) {
        if (!rec.has("claude env." + k) || !d.env || d.env[k] === undefined) continue;
        if (d.env[k] === v) { delete d.env[k]; removed.push("env " + k); changed = true; } else left.push("env " + k);
      }
      for (const [k, v] of Object.entries(TOP)) {
        if (!rec.has("claude " + k) || d[k] === undefined) continue;
        if (d[k] === v) { delete d[k]; removed.push(k); changed = true; } else left.push(k);
      }
      if (rec.has("claude +env") && d.env && Object.keys(d.env).length === 0) { delete d.env; changed = true; }
      if (rec.has("claude +file") && Object.keys(d).length === 0) { fs.unlinkSync(claudeFile); }
      else if (changed) write(claudeFile, JSON.stringify(d, null, 2) + "\n");
      if (removed.length) say("removed from " + tilde(claudeFile) + ": " + removed.join(", "));
    }
  } catch (e) { left.push(tilde(claudeFile) + " (" + e.message + ")"); }
  try {
    if (fs.existsSync(codexFile)) {
      let text = fs.readFileSync(codexFile, "utf8"), changed = false;
      const gone = [];
      for (const [name, key] of [...TABLES.map((n) => [n, "enabled"]), ["features", FEATURE]]) {
        if (!rec.has("codex " + name)) continue;
        const b = block(name, key), i = text.indexOf(b), after = i < 0 ? "" : text.slice(i + b.length);
        // Only a table that still holds just the kit's line: after it, only blank and comment lines, then the end or the next table.
        const rest = after.split("\n");
        let j = 0;
        while (j < rest.length && /^\s*(#.*)?$/.test(rest[j])) j++;
        if (i < 0 || (j < rest.length && !/^\s*\[/.test(rest[j]))) { left.push("[" + name + "] in " + tilde(codexFile)); continue; }
        const head = text.slice(0, i).replace(/\s+$/, ""), tail = after.replace(/^\s+/, "");
        text = head + (head && tail ? "\n\n" : "") + tail;
        if (text && !text.endsWith("\n")) text += "\n";
        changed = true;
        gone.push("[" + name + "]");
      }
      // The kit's one line in the user's own [features] table: removed only while it's still the line the installer wrote.
      if (rec.has("codex features." + FEATURE)) {
        const lines = text.split("\n"), span = tableSpan(lines, "features");
        const k = span ? lines.slice(span.header + 1, span.end).indexOf(featureLine) : -1;
        if (k < 0) left.push("features." + FEATURE + " in " + tilde(codexFile));
        else { lines.splice(span.header + 1 + k, 1); text = lines.join("\n"); changed = true; gone.push("features." + FEATURE); }
      }
      if (changed && text === "" && rec.has("codex +file")) fs.unlinkSync(codexFile);
      else if (changed) write(codexFile, text);
      if (gone.length) say("removed from " + tilde(codexFile) + ": " + gone.join(", "));
    }
  } catch (e) { left.push(tilde(codexFile) + " (" + e.message + ")"); }
  if (left.length) say("left, because they changed since the installer added them: " + left.join(", "));
  try { fs.unlinkSync(record); } catch (e) {}
}
USERJS
}

# This user's part of the uninstall: their tools, the launcher and the updater. Machine-wide files are never touched.
user_uninstall() {
  local b dest before left="" moved="" note
  say "removing this user's coding-agent tools, the kit's ug launcher and the updater"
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
  # The launcher goes only if it is still the kit's (same checksum); one you replaced stays.
  if [ -n "$(state_get shim_sha)" ] && [ -f "$LOCAL/bin/ug" ]; then
    if [ "$(sha256 "$LOCAL/bin/ug")" = "$(state_get shim_sha)" ]; then rm -f "$LOCAL/bin/ug"; say "removed the kit's ug launcher"
    else left="$left ug"; fi
  fi
  # ug's own per-user services, which run the ug being removed: its Codex trace relay (`ug configure` with tracing on). Only files under
  # this HOME that carry ug's own ownership line, as ug itself checks before it removes one.
  marker="# Managed by unity-gateway; do not edit."
  if [ "$OS" = darwin ]; then
    for f in "$HOME"/Library/LaunchAgents/com.databricks.ug-*.plist; do
      [ -f "$f" ] && [ ! -L "$f" ] && grep -qF "$marker" "$f" || continue
      label=$(basename "$f" .plist)
      launchctl bootout "gui/$ME/$label" >/dev/null 2>&1 || true
      rm -f "$f"; say "stopped and removed ug's $label (launchd)"
    done
  else
    units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    for f in "$units"/ug-*.service; do
      [ -f "$f" ] && [ ! -L "$f" ] && grep -qF "$marker" "$f" || continue
      systemctl --user disable --now "$(basename "$f")" >/dev/null 2>&1 || true
      rm -f "$f"; systemctl --user daemon-reload >/dev/null 2>&1 || true; say "stopped and removed ug's $(basename "$f") (systemd user unit)"
    done
  fi
  if [ -n "$(state_get ug)" ] && command -v uv >/dev/null 2>&1; then UV_TOOL_BIN_DIR="$KIT_BIN" uv tool uninstall unity-gateway >/dev/null 2>&1 || true; say "removed ug"; fi
  dest=$(state_get moved_ug)
  if [ -n "$dest" ] && present "$dest" && ! present "$LOCAL/bin/ug"; then mv "$dest" "$LOCAL/bin/ug"; say "put back your ug ($LOCAL/bin/ug)"; fi
  before=$(state_get ug_before)
  case "$before" in
    "") ;;
    https://*) if command -v uv >/dev/null 2>&1 && uv tool install --force "git+$before" >/dev/null 2>&1; then say "reinstalled your earlier ug from $before"
               else say "couldn't put back ug: uv tool install --force \"git+$before\""; fi ;;
    *) say "ug was $before before the installer replaced it: reinstall it yourself if you want it back" ;;
  esac
  if [ "$(state_get uv_by_kit)" = 1 ]; then rm -f "$LOCAL/bin/uv" "$LOCAL/bin/uvx"; say "removed uv (the installer installed it; uv's PATH line in your shell profile stays)"; fi
  # Tools the state doesn't say the installer put there stay: an installer before this one kept no record, and they could be the user's.
  if [ "$(state_get harnesses)" != 1 ]; then for b in claude codex; do if present "$LOCAL/bin/$b"; then left="$left $b"; fi; done; fi
  if [ -z "$(state_get databricks_sha)" ] && present "$LOCAL/bin/databricks"; then left="$left databricks"; fi
  if [ "$(state_get uv_by_kit)" != 1 ] && present "$LOCAL/bin/uv"; then left="$left uv"; fi
  for dest in "$LOCAL"/bin/claude.before-cap-kit* "$LOCAL"/bin/codex.before-cap-kit* "$LOCAL"/bin/databricks.before-cap-kit* "$LOCAL"/bin/ug.before-cap-kit*; do
    if present "$dest"; then moved="$moved $dest"; fi
  done
  if [ -f "$STATE_DIR/user-settings" ]; then
    if command -v node >/dev/null 2>&1; then node -e "$(user_settings_js)" revert "$STATE_DIR/user-settings" | while IFS= read -r l; do say "$l"; done
    else say "Node isn't on PATH, so the settings the installer added stay (remove them yourself): $(tr '\n' ';' < "$STATE_DIR/user-settings")"; fi
  fi
  rm -rf "$SHARE" "$STATE_DIR"
  rm -f "$CONF"; rmdir "$(dirname "$CONF")" 2>/dev/null || true
  say "done. Left in place: ~/.ucode (ug's settings), the settings ug added to Claude Code and Codex, and any tool you installed yourself."
  if [ -n "$left" ]; then
    left=${left# }
    say "also left in ~/.local/bin: ${left// /, }. The installer has no record that it installed them as they are now (a machine set up by an installer before this one, they were there before it ran, or you changed them). If they're the kit's, remove them yourself:"
    case "$left" in *claude*|*codex*) echo "    npm uninstall -g --prefix ~/.local @anthropic-ai/claude-code @openai/codex" ;; esac
    case "$left" in *databricks*) echo "    rm ~/.local/bin/databricks" ;; esac
    case "$left" in *uv*) echo "    rm ~/.local/bin/uv ~/.local/bin/uvx   # only if you don't use uv otherwise" ;; esac
  fi
  if [ -n "$moved" ]; then say "still moved aside from before the kit (rename them back if you want them):$moved"; fi
  if present "$KIT_RECORD"; then
    note=$(cut -d'|' -f1 "$KIT_RECORD" 2>/dev/null | sed '/^$/d' | paste -sd, - | sed 's/,/, /g')
    say "machine-wide files an earlier version of the kit installed stay, and this uninstall doesn't touch them${note:+: $note}. Your IT administrator removes them (the list is in $KIT_RECORD)."
  fi
  return 0
}

STAGE="" LOCK_HELD="" NPM_STAGE=""
# Packages a swap moved aside go back before the staging folder is removed, however the run ends (npm_restore below).
npm_restore() {
  local o q
  [ -n "$NPM_STAGE" ] && [ -d "$NPM_STAGE/old" ] || return 0
  for o in "$NPM_STAGE"/old/*; do
    [ -e "$o" ] || continue
    case "${o##*/}" in claude-code) q=@anthropic-ai/claude-code ;; codex) q=@openai/codex ;; *) continue ;; esac
    if [ ! -e "$LOCAL/lib/node_modules/$q" ]; then mv "$o" "$LOCAL/lib/node_modules/$q" 2>/dev/null || true; fi
  done
}
trap 'npm_restore; [ -z "$LOCK_HELD" ] || rm -rf "$LOCK"; [ -z "$STAGE" ] || rm -rf "$STAGE"; [ -z "$NPM_STAGE" ] || rm -rf "$NPM_STAGE"' EXIT
# A signal ends the run through the EXIT trap. (bash runs a trap once its foreground command returns, so a run killed outright, or one
# whose alarm fires during npm, can still leave the lock: the lock names its holder, and a lock whose holder is gone is stale.)
trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP
# One run at a time. The kit's ug launcher takes the same lock to apply a new config, and asks an update to wait for it
# (CAP_KIT_WAIT_LOCK=1, up to 15 minutes) rather than skip, so a launch and the 15-minute run never update at once.
# The shared lock (a folder, made with mkdir) names its holder in "owner": "<host> <pid> <epoch>". It is stale when its holder on THIS host
# isn't running (any user's process counts as running), or when it is over an hour old. A holder on another host (a home shared with a
# container or VM: another PID namespace) is never judged by its pid. A stale lock is broken by renaming it first, then checking it's
# still the one that was judged, so a fresh lock another run just made is put back, not removed.
HOSTID=$(hostname 2>/dev/null || uname -n 2>/dev/null || echo unknown)
lock_running() {  # lock_running <pid>
  if [ -d /proc/1 ]; then [ -d "/proc/$1" ]; elif command -v ps >/dev/null 2>&1; then ps -p "$1" >/dev/null 2>&1; else kill -0 "$1" 2>/dev/null; fi
}
lock_stale() {  # sets STALE_OWNER to the owner it judged (lock_break compares with exactly that)
  local o h p
  o=$(cat "$LOCK/owner" 2>/dev/null || true); h=${o%% *}; p=${o#* }; p=${p%% *}; STALE_OWNER=$o
  if [ -n "$o" ] && [ "$h" = "$HOSTID" ] && [ -n "$p" ] && ! lock_running "$p"; then return 0; fi
  # An owner is written right after mkdir: a lock with none for over a minute lost its holder in between.
  if [ -z "$o" ] && [ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then return 0; fi
  [ -n "$(find "$LOCK" -maxdepth 0 -mmin +60 2>/dev/null)" ]
}
lock_break() {  # rename the lock aside; remove it only if it is still the one lock_stale judged, else put it back (never into a new lock)
  local d="$LOCK.break.$$"
  mv "$LOCK" "$d" 2>/dev/null || return 0
  if [ "$(cat "$d/owner" 2>/dev/null || true)" = "$STALE_OWNER" ]; then rm -rf "$d"; return 0; fi
  lock_putback "$d"
}
lock_putback() {  # lock_putback <renamed lock>: back in place unless a new lock exists by now (then it stays aside, for the hour rule)
  if [ -e "$LOCK" ]; then return 1; fi
  perl -e 'rename($ARGV[0], $ARGV[1]) or exit 1' "$1" "$LOCK" 2>/dev/null || return 1
}
lock_take() {  # the folder and its owner: the owner goes in by a rename, so a reader sees all of it or none
  mkdir "$LOCK" 2>/dev/null || return 1
  printf '%s %s %s\n' "$HOSTID" "$$" "$(date +%s)" > "$LOCK/owner.$$" && mv "$LOCK/owner.$$" "$LOCK/owner"
}
if ! lock_take; then
  if lock_stale; then lock_break; lock_take || die "another run took the lock just now: run the installer again"
  elif [ "$MODE" = update ] && [ -n "${CAP_KIT_WAIT_LOCK:-}" ]; then
    waited=0
    until lock_take; do
      waited=$((waited + 1)); [ "$waited" -le 900 ] || exit 1
      if lock_stale; then lock_break; fi
      sleep 1
    done
  elif [ "$MODE" = update ]; then exit 0
  else die "another run is in progress: wait for it, or remove $LOCK if it has been stuck"; fi
fi
LOCK_HELD=1
STAGE=$(mktemp -d) || die "can't make a temporary folder (TMPDIR=${TMPDIR:-/tmp})"

if [ "$MODE" = uninstall ]; then rc=0; user_uninstall || rc=$?; exit $rc; fi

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
for t in curl tar git perl; do command -v "$t" >/dev/null 2>&1 || die "$t is required"; done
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
if ! "${DB[@]}" api get /api/ai-gateway/v2/coding-agent-configs -o json </dev/null > "$STAGE/config.json" 2>"$STAGE/err"; then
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
  const v = {UG_COMMIT: (j.ug || {}).commit, CLAUDE_CODE: j.claude_code, CODEX: j.codex, DATABRICKS_CLI: j.databricks_cli};
  for (const [k, x] of Object.entries(v)) {
    if (typeof x !== "string" || !/^[A-Za-z0-9. _-]+$/.test(x)) { console.error("client.json: bad " + k); process.exit(1); }
    console.log(k + "=" + x);
  }' "$STAGE/client.json") || die "client.json isn't what this installer expects"
pin() { echo "$PINS" | sed -n "s/^$1=//p"; }
UG_COMMIT=$(pin UG_COMMIT) CLAUDE_CODE=$(pin CLAUDE_CODE) CODEX=$(pin CODEX) DATABRICKS_CLI=$(pin DATABRICKS_CLI)
# The kit's Codex model list (Terraform renders it from the config, for the environment's Codex services), when it publishes one.
KIT_CATALOG=""
if "${DB[@]}" fs cat "dbfs:$VOLUME/policies/codex/$ENV_NAME/model-catalog.json" > "$STAGE/model-catalog.json" 2>"$STAGE/err"; then
  KIT_CATALOG="$STAGE/model-catalog.json"
elif ! grep -q -i -E 'not.*exist|no such' "$STAGE/err"; then
  fetch_fail "policies/codex/$ENV_NAME/model-catalog.json"
fi

# ug's workspace on this machine. An update leaves a machine that ug set to another workspace alone, and pauses (it would switch ug back).
UG_WS=$(ws_of "$HOME/.ucode/state.json" 'd.current_workspace||""')
NOTE=$(machine_note)
if [ "$MODE" = update ]; then
  : > "$STATE_DIR/installed"   # this user has the kit (a machine set up by an earlier installer has no marker yet)
  if [ -n "$UG_WS" ] && [ "${UG_WS%/}" != "$HOST" ]; then
    notify_once notified "paused:$UG_WS" "the kit's updates are paused: ug on this machine is set to $UG_WS, not the kit's workspace. Run the installer to take it back, or --uninstall"
    exit 0
  fi
  case "$(state_get notified)" in paused:*) state_set notified "" ;; esac
  if [ -n "$NOTE" ]; then notify_once machine_note "$(printf '%s' "$NOTE" | cksum | cut -d' ' -f1)" "$NOTE"; fi
fi

# Install mode decides what it takes over before it changes anything, so a refusal leaves the machine as it was. The only takeover is
# per user: ug set to another workspace in your own ~/.ucode.
if [ "$MODE" = install ]; then
  if [ -n "$UG_WS" ] && [ "${UG_WS%/}" != "$HOST" ]; then
    if tty_ok; then
      say "ug on this machine is set to $UG_WS; the installer would set it to $HOST (your own ~/.ucode)."
      ask "Continue?" || die "left as it was: no tools were changed"
    else
      die "no tools were changed: ug on this machine is set to $UG_WS, and switching it to $HOST needs a terminal to confirm"
    fi
  fi
  if [ -n "$NOTE" ]; then printf '%s\n' "$NOTE" | while IFS= read -r l; do say "$l"; done; fi
  printf 'PROFILE=%q\nENV_NAME=%q\nVOLUME=%q\nSCHEDULE=%q\nNODE_DIR=%q\nLAUNCH_PINS=%q\n' "$PROFILE" "$ENV_NAME" "$VOLUME" "$SCHEDULE" "$NODE_DIR" "$LAUNCH_PINS" > "$CONF"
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

# Claude Code and Codex, per user (npm, ~/.local), at the pins. Installed into a staging folder next to ~/.local first and swapped in
# (a rename) only once both report their pins, so a failed or interrupted update leaves the installed ones as they were.
version_of() { "$LOCAL/bin/$1" --version 2>/dev/null | grep -o -E '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true; }
staged_version() { "$NPM_STAGE/bin/$1" --version 2>/dev/null | grep -o -E '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true; }
if [ "$(version_of claude)" != "$CLAUDE_CODE" ] || [ "$(version_of codex)" != "$CODEX" ]; then
  log "Claude Code $CLAUDE_CODE, Codex $CODEX"
  # A killed run's staging folder: what it had moved aside goes back first (its old/ may be the only copy), then the folder goes. Only
  # this run holds the lock, so no live run on this machine is in its staging folder.
  for s in "$SHARE"/staging.*; do
    [ -d "$s" ] || continue
    for o in "$s"/old/*; do
      [ -e "$o" ] || continue
      case "${o##*/}" in claude-code) q=@anthropic-ai/claude-code ;; codex) q=@openai/codex ;; *) continue ;; esac
      if [ ! -e "$LOCAL/lib/node_modules/$q" ]; then mkdir -p "$(dirname "$LOCAL/lib/node_modules/$q")"; mv "$o" "$LOCAL/lib/node_modules/$q"; log "put back $q from a stopped run"; fi
    done
    rm -rf "$s"
  done
  NPM_STAGE="$SHARE/staging.$$"; rm -rf "$NPM_STAGE"; mkdir -p "$NPM_STAGE"
  if ! npm install -g --prefix "$NPM_STAGE" --no-fund --no-audit "@anthropic-ai/claude-code@$CLAUDE_CODE" "@openai/codex@$CODEX" > "$STAGE/npm.log" 2>&1; then
    tail -5 "$STAGE/npm.log"; die "npm couldn't install the harnesses (the installed ones are unchanged)"
  fi
  [ "$(staged_version claude)" = "$CLAUDE_CODE" ] && [ "$(staged_version codex)" = "$CODEX" ] \
    || die "the new Claude Code or Codex didn't report its pinned version (the installed ones are unchanged)"
  # Claude Code's own installer also puts claude in ~/.local/bin: a file npm didn't make is moved aside (--uninstall puts it back).
  for b in claude codex; do
    if present "$LOCAL/bin/$b" && ! readlink "$LOCAL/bin/$b" 2>/dev/null | grep -q 'lib/node_modules/'; then move_aside "$LOCAL/bin/$b" "moved_$b"; fi
  done
  mkdir -p "$LOCAL/lib/node_modules/@anthropic-ai" "$LOCAL/lib/node_modules/@openai" "$NPM_STAGE/old"
  # Both or neither: a failed rename puts back every package already swapped, so the installed pair stays as it was.
  swapped=""
  for p in @anthropic-ai/claude-code @openai/codex; do
    n=${p##*/}
    if [ -e "$LOCAL/lib/node_modules/$p" ] && ! mv "$LOCAL/lib/node_modules/$p" "$NPM_STAGE/old/$n"; then
      for q in $swapped; do rm -rf "$LOCAL/lib/node_modules/$q"; done; npm_restore
      die "couldn't move the installed $p aside (the installed Claude Code and Codex are as they were)"
    fi
    if ! mv "$NPM_STAGE/lib/node_modules/$p" "$LOCAL/lib/node_modules/$p"; then
      [ ! -e "$NPM_STAGE/old/$n" ] || mv "$NPM_STAGE/old/$n" "$LOCAL/lib/node_modules/$p"
      for q in $swapped; do rm -rf "$LOCAL/lib/node_modules/$q"; done; npm_restore
      die "couldn't swap in the new $p (the installed Claude Code and Codex are as they were)"
    fi
    swapped="$swapped $p"
  done
  rm -rf "$NPM_STAGE/old"   # the swap is done: the old packages go with the staging folder
  for b in claude codex; do
    target=$(readlink "$NPM_STAGE/bin/$b")
    case "$target" in "$NPM_STAGE"/*) target="$LOCAL${target#"$NPM_STAGE"}" ;; esac
    ln -sfn "$target" "$LOCAL/bin/$b"
  done
  state_set harnesses 1
fi

# ug, from its git commit, with uv (uv's own installer, latest, if uv is missing). uv puts the real ug's entry point in the kit's own
# folder (UV_TOOL_BIN_DIR), so a later uv install or `ug upgrade` can't silently replace the kit's launcher in ~/.local/bin.
if ! command -v uv >/dev/null 2>&1; then
  log "uv"
  curl -LsSf https://astral.sh/uv/install.sh | sh > "$STAGE/uv.log" 2>&1 || { tail -5 "$STAGE/uv.log"; die "can't install uv"; }
  state_set uv_by_kit 1
fi
REAL_UG="$KIT_BIN/ug"
if [ "$(state_get ug)" != "$UG_COMMIT" ] || [ ! -x "$REAL_UG" ]; then
  # A ug the developer installed before this one: recorded, so --uninstall can say what it was and put it back where it can.
  if [ -z "$(state_get ug)" ] && [ -z "$(state_get ug_before)" ] && command -v ug >/dev/null 2>&1; then
    state_set ug_before "$(ug_source)"
    log "ug was already installed ($(state_get ug_before)); this replaces it"
  fi
  log "ug ${UG_COMMIT:0:7}"
  mkdir -p "$KIT_BIN"
  UV_TOOL_BIN_DIR="$KIT_BIN" uv tool install --force "git+https://github.com/databricks/unity-gateway@$UG_COMMIT" > "$STAGE/ug.log" 2>&1 || { tail -5 "$STAGE/ug.log"; die "can't install ug"; }
  [ -x "$REAL_UG" ] || die "ug isn't in $KIT_BIN after installing it"
  state_set ug "$UG_COMMIT"
  state_set config ""   # a new ug configures again
  # The launch commands the launcher checks: ug's "Launch" commands, read from the installed ug (a fixed list if that read fails).
  launch=$("$(uv tool dir 2>/dev/null)/unity-gateway/bin/python" -c 'import ucode.cli as c
print(" ".join(x.name for x in c.app.registered_commands if getattr(x, "rich_help_panel", None) == "Launch" and x.name))' 2>/dev/null || true)
  case "$launch" in *[!a-z0-9\ -]*|"") launch="claude codex gemini opencode kilo copilot pi cursor" ;; esac
  state_set launch "$launch"
fi
state_set host "$HOST"
# A takeover that moves ug to this workspace: configure again, whatever the recorded config says.
if [ "$MODE" = install ] && [ -n "$UG_WS" ] && [ "${UG_WS%/}" != "$HOST" ]; then state_set config ""; fi

# The kit's ug launcher in ~/.local/bin. Written when it's missing, still the kit's, or uv's own link to ug (an earlier kit, or the
# developer's uv install that the kit just replaced). Anything else there is the developer's: an install moves it aside (--uninstall puts
# it back); an update leaves it alone and says once that launches won't pick up the admin's changes.
shim_text > "$STAGE/ug-shim"
SHIM_SHA=$(sha256 "$STAGE/ug-shim")
cur=""; if [ -f "$LOCAL/bin/ug" ]; then cur=$(sha256 "$LOCAL/bin/ug"); fi
if [ "$cur" != "$SHIM_SHA" ]; then
  ours=""
  if ! present "$LOCAL/bin/ug"; then ours=1
  elif [ -n "$cur" ] && [ "$cur" = "$(state_get shim_sha)" ]; then ours=1                                      # an older launcher
  elif [ -L "$LOCAL/bin/ug" ] && readlink "$LOCAL/bin/ug" 2>/dev/null | grep -q 'unity-gateway/bin/ug'; then ours=1   # uv's link
  fi
  if [ -z "$ours" ]; then
    if [ "$MODE" = install ]; then move_aside "$LOCAL/bin/ug" moved_ug; ours=1
    else notify_once ug_replaced "$cur" "$LOCAL/bin/ug isn't the kit's ug launcher: launches won't pick up your admin's changes until the updater runs. Run the installer to take it back."; fi
  fi
  if [ -n "$ours" ]; then
    rm -f "$LOCAL/bin/ug"
    /usr/bin/install -m 0755 "$STAGE/ug-shim" "$LOCAL/bin/ug" || die "can't write the kit's ug launcher ($LOCAL/bin/ug)"
    state_set shim_sha "$SHIM_SHA"
  fi
fi

# ug's configuration: workspace, models, MCP servers and skills. A launch through the kit's launcher applies a newer one first; the
# updater applies it too, for a launch that skipped the check. Headless: with the developer's profile, or in CI with DATABRICKS_BEARER.
# With UG_SKIP_OS_SETTINGS=1 it writes nothing machine-wide.
if [ "$(state_get config)" != "at:$CONFIG_TIME" ]; then
  log "ug configure (published config ${CONFIG_TIME:-none})"
  # It signs in again in the browser; with none to answer (an SSH session), it would wait for ever holding the lock: 5 minutes at most.
  if [ -n "$PROFILE" ]; then perl -e 'alarm shift @ARGV; exec @ARGV' 300 "$REAL_UG" configure --profile "$PROFILE" </dev/null
  else perl -e 'alarm shift @ARGV; exec @ARGV' 300 "$REAL_UG" configure --workspace "$HOST" </dev/null; fi \
    || die "ug configure didn't finish (a browser sign-in waits at most 5 minutes): run the installer again, or the updater retries in 15 minutes"
  state_set config "at:$CONFIG_TIME"
fi
# The kit's Codex model list in place of ug's, on every run (ug writes its own at each ug configure; the launcher does the same after its
# own). Without one published, ug's list stays.
if [ -n "$KIT_CATALOG" ]; then /usr/bin/install -m 0644 "$KIT_CATALOG" "$SHARE/codex-model-catalog.json"; else rm -f "$SHARE/codex-model-catalog.json"; fi
if ! msg=$(bash "$STAGE/ug-shim" --cap-kit-codex-catalog 2>&1); then
  if [ "$MODE" = update ]; then notify_once codex_catalog "$(printf '%s' "$msg" | cksum | cut -d' ' -f1)" "${msg#ug (coding-agent kit): }"; else say "${msg#ug (coding-agent kit): }"; fi
fi
# The kit's keys in the user's own Claude Code and Codex settings (user_settings_js): at each install, and once after the list changes.
USER_SETTINGS=2
if [ "$MODE" = install ] || [ "$(state_get user_settings)" != "$USER_SETTINGS" ]; then
  if msg=$(node -e "$(user_settings_js)" apply "$STATE_DIR/user-settings" 2>&1); then state_set user_settings "$USER_SETTINGS"; fi
  if [ -n "$msg" ]; then printf '%s\n' "$msg" | while IFS= read -r l; do log "$l"; done; fi
  # In the background, turning a developer's Codex plugins off would otherwise go unseen: say it once.
  if [ "$MODE" = update ] && plugins_turned_off "$msg"; then
    notify_once codex_plugins off "Codex plugins are off: the coding-agent kit set features.plugins = false in ~/.codex/config.toml. To keep your plugins, set it to true there."
  fi
fi
state_set client_sha "$(sha256 "$STAGE/client.json")"

if [ "$SCHEDULE" = 1 ] && [ "$MODE" = install ]; then
  RUN_PATH="$LOCAL/bin:$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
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
  say "to finish, add this line to your shell profile (~/.zshrc or ~/.bashrc), then open a new terminal:"
  echo '    export PATH="$HOME/.local/bin:$PATH"'
  say "start your agents through ug (ug claude, ug codex, ...): that is what applies your admin's settings. Without MDM they are advisory on this machine: plain claude and codex aren't routed through the gateway, and the MCP allowlist and the standard and strict policy tiers aren't enforced."
fi
say "done: Databricks CLI $DATABRICKS_CLI, Claude Code $CLAUDE_CODE, Codex $CODEX, ug ${UG_COMMIT:0:7}"
# Nothing after the script runs: a fetch's fallback text (the printed commands) can't run after a finished install.
exit
}
