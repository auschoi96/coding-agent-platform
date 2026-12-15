"""The kit's `ug` launcher (clients/install.sh writes it to ~/.local/bin/ug) and the installer's no-sudo rule.

The launcher is the shim_text() heredoc in clients/install.sh, run here exactly as written, under /bin/bash (3.2 on macOS), in a fake
HOME with a fake `databricks` CLI, a fake real ug and a fake updater: no network, no workspace, nothing outside the temp HOME.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import threading
import time
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
HOSTID = subprocess.run(["hostname"], capture_output=True, text=True).stdout.strip()   # as the launcher names a lock's host
INSTALL_SH = REPO / "clients" / "install.sh"
BASH = "/bin/bash"
UPDATE_TIME = "2026-12-07T07:36:14.356Z"
NEWER_TIME = "2026-12-07T09:00:00.000Z"
CLIENT = {"claude_code": "2.1.325", "codex": "0.166.0", "databricks_cli": "0.290.0", "ug": {"tag": "v1.2.3", "commit": "a" * 40}}


def shim_text() -> str:
    text = INSTALL_SH.read_text(encoding="utf-8")
    m = re.search(r"^shim_text\(\) \{\n  cat <<'SHIM'\n(.*?)^SHIM\n\}", text, flags=re.MULTILINE | re.DOTALL)
    assert m is not None, "shim_text() not found in clients/install.sh"
    return m.group(1)


def _exe(path: Path, body: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


class Home:
    """A fake developer HOME with the launcher installed the way install.sh installs it."""

    def __init__(self, root: Path, *, launch_pins: str = "1", config_time: str = UPDATE_TIME, client: dict | None = None):
        self.home = root / "home"
        self.log = root / "log"
        self.log.mkdir(parents=True)
        self.share = self.home / ".local" / "share" / "cap-kit"
        self.state_dir = self.home / ".local" / "state" / "cap-kit"
        self.state = self.state_dir / "state"
        self.state_dir.mkdir(parents=True)
        self.published = root / "published"
        self.published.mkdir()
        self.client = dict(client or CLIENT)
        self.set_published(config_time=config_time, client=self.client)
        client_sha = hashlib.sha256((self.published / "client.json").read_bytes()).hexdigest()
        self.state.write_text(
            f"ug={CLIENT['ug']['commit']}\nconfig=at:{UPDATE_TIME}\nclient_sha={client_sha}\nhost=https://ws.example\n"
            "launch=claude codex gemini opencode kilo copilot pi cursor\n",
            encoding="utf-8",
        )
        conf = self.home / ".config" / "cap-kit" / "install.conf"
        conf.parent.mkdir(parents=True)
        conf.write_text(f"PROFILE=p\nENV_NAME=prod\nVOLUME=/Volumes/cat/cap_gateway/clients\nSCHEDULE=1\nNODE_DIR=/x\nLAUNCH_PINS={launch_pins}\n", encoding="utf-8")
        log = self.log
        # The real ug: records its argv (NUL-separated), UG_SKIP_OS_SETTINGS, and each configure call; exits with $FAKE_UG_RC.
        _exe(self.share / "bin" / "ug", f"""#!/bin/bash
if [ "$1" = configure ]; then
  echo "configure $*" >> "{log}/configure"; sleep "${{FAKE_CONFIGURE_SLEEP:-0}}"
  if [ -n "${{FAKE_UG_CATALOG:-}}" ]; then mkdir -p "$HOME/.ucode"; cp "$FAKE_UG_CATALOG" "$HOME/.ucode/codex-model-catalog.json"; fi
  exit "${{FAKE_CONFIGURE_RC:-0}}"
fi
printf '%s\\0' "$@" > "{log}/argv.$$"; echo "${{UG_SKIP_OS_SETTINGS-unset}}" > "{log}/skip.$$"; echo "$$" >> "{log}/real_pids"
echo "${{UV_TOOL_BIN_DIR-unset}}" > "{log}/uvbin.$$"; echo "$PATH" > "{log}/path.$$"
exit "${{FAKE_UG_RC:-0}}"
""")
        # The Databricks CLI: the two reads the launcher makes, each logged; FAKE_DB_FAIL=1 fails them, FAKE_DB_SLEEP delays them.
        _exe(self.home / ".local" / "bin" / "databricks", f"""#!/bin/bash
if [ "$1" = --version ]; then echo "Databricks CLI v{CLIENT['databricks_cli']}"; exit 0; fi
echo "$*" >> "{log}/db_calls"
sleep "${{FAKE_DB_SLEEP:-0}}"
[ -z "${{FAKE_DB_FAIL:-}}" ] || exit 1
case "$*" in
  "api get /api/ai-gateway/v2/coding-agent-configs"*) cat "{self.published}/config.json" ;;
  "fs cat dbfs:/Volumes/cat/cap_gateway/clients/config/prod/client.json"*) cat "{self.published}/client.json" ;;
  *) exit 2 ;;
esac
""")
        _exe(self.home / ".local" / "bin" / "claude", "#!/bin/bash\necho '2.1.325 (Claude Code)'\n")
        # Codex: --version, and `debug models` printing the list it was given with -c model_catalog_json (as the real one renders it).
        _exe(self.home / ".local" / "bin" / "codex", """#!/bin/bash
if [ "$1" = --version ]; then echo 'codex-cli 0.166.0'; exit 0; fi
for a in "$@"; do case "$a" in model_catalog_json=*) f=${a#model_catalog_json=}; f=${f#\\"}; cat "${f%\\"}"; exit 0 ;; esac; done
exit 1
""")
        # The updater (install.sh --update): logs how it was called; FAKE_UPDATE_RC fails it; on success it records what it applied.
        _exe(self.share / "install.sh", f"""#!/bin/bash
echo "update $* wait=${{CAP_KIT_WAIT_LOCK:-}}" >> "{log}/updates"
[ "${{FAKE_UPDATE_RC:-0}}" = 0 ] || exit "$FAKE_UPDATE_RC"
sha=$( (sha256sum "{self.published}/client.json" 2>/dev/null || shasum -a 256 "{self.published}/client.json") | cut -d' ' -f1)
{{ grep -v '^client_sha=' "{self.state}"; echo "client_sha=$sha"; }} > "{self.state}.t" && mv "{self.state}.t" "{self.state}"
""")
        _exe(self.home / ".local" / "bin" / "ug", shim_text())

    def set_published(self, *, config_time: str | None = None, client: dict | None = None) -> None:
        if config_time is not None:
            (self.published / "config.json").write_text(json.dumps({"coding_agent_configs": [{"update_time": config_time, "retrieved_time": "x"}]}), encoding="utf-8")
        if client is not None:
            (self.published / "client.json").write_text(json.dumps(client), encoding="utf-8")

    def run(self, *args: str, env: dict | None = None, timeout: int = 60) -> subprocess.CompletedProcess[bytes]:
        e = {"HOME": str(self.home), "PATH": f"{self.home}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin:{os.path.dirname(shutil.which('node') or '/usr/bin/node')}"}
        e.update(env or {})
        return subprocess.run([str(self.home / ".local" / "bin" / "ug"), *args], env=e, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)

    def calls(self, name: str) -> list[str]:
        p = self.log / name
        return p.read_text(encoding="utf-8").splitlines() if p.exists() else []

    def last_argv(self) -> list[bytes]:
        files = sorted(self.log.glob("argv.*"), key=lambda p: p.stat().st_mtime)
        assert files, "the real ug never ran"
        return files[-1].read_bytes().split(b"\0")[:-1]

    def state_get(self, key: str) -> str:
        vals = [line.split("=", 1)[1] for line in self.state.read_text(encoding="utf-8").splitlines() if line.startswith(key + "=")]
        return vals[-1] if vals else ""


@pytest.fixture
def need_tools():
    for t in ("node", "perl"):
        if not shutil.which(t):
            pytest.skip(f"{t} is required to run the launcher")


def test_installer_and_launcher_never_use_sudo_and_parse_under_bash_3_2(tmp_path):
    """A1, static: no `sudo` anywhere in what a developer machine runs, and no write to a machine-wide path."""
    text = INSTALL_SH.read_text(encoding="utf-8")
    assert not re.search(r"\bsudo\b", text, re.IGNORECASE), "clients/install.sh mentions sudo"
    writes = re.compile(r"\b(install|cp|mv|rm|mkdir|tee|ln|touch)\b[^\n|;]*[\"' ](/etc/|/Library/(?!Logs)|/usr/)")
    assert not [line for line in text.splitlines() if writes.search(line) and not line.lstrip().startswith(("#", "echo", "say", "die", "notify"))]
    subprocess.run([BASH, "-n", str(INSTALL_SH)], check=True, timeout=20)
    shim = tmp_path / "ug"
    shim.write_text(shim_text(), encoding="utf-8")
    subprocess.run([BASH, "-n", str(shim)], check=True, timeout=20)
    assert shim_text().startswith("#!/bin/bash\n")


def test_no_change_launch_makes_one_check_and_passes_arguments_byte_identical(tmp_path, need_tools):
    h = Home(tmp_path)
    tricky = ["claude", "-p", "a b", "", "--", "it's \"quoted\"", "line1\nline2", "ünïcødé", "*", "$HOME"]
    start = time.monotonic()
    res = h.run(*tricky, env={"FAKE_UG_RC": "7"})
    elapsed = time.monotonic() - start
    assert res.returncode == 7, res.stderr
    assert h.last_argv() == [a.encode() for a in tricky]
    assert h.calls("configure") == [] and h.calls("updates") == []
    assert sorted(c.split(" dbfs:")[0] for c in h.calls("db_calls")) == ["api get /api/ai-gateway/v2/coding-agent-configs -o json --profile p", "fs cat"]
    assert res.stderr == b""   # a no-change launch is silent
    print(f"no-change launch with fake reads: {elapsed:.3f} s")


def test_both_reads_run_at_once_so_the_no_change_cost_is_one_read(tmp_path, need_tools):
    h = Home(tmp_path)
    h.run("status")
    h.run("claude")   # warm: the first node and perl start of a session is slower, and is not what this test measures
    start = time.monotonic()
    res = h.run("claude", env={"FAKE_DB_SLEEP": "0.4"})
    elapsed = time.monotonic() - start
    assert res.returncode == 0, res.stderr
    print(f"two 0.4 s reads: {elapsed:.3f} s")
    assert elapsed < 0.4 * 2, f"the two 0.4 s reads ran one after the other ({elapsed:.2f} s)"


def test_a_newer_published_config_is_applied_once_before_the_launch(tmp_path, need_tools):
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    res = h.run("codex", "exec", "hi")
    assert res.returncode == 0, res.stderr
    assert h.calls("configure") == ["configure configure --profile p"]
    assert h.state_get("config") == f"at:{NEWER_TIME}"
    assert h.last_argv() == [b"codex", b"exec", b"hi"]
    assert b"applying your admin's new settings" in res.stderr
    assert h.run("codex").returncode == 0 and len(h.calls("configure")) == 1   # applied once, not on every launch


def test_a_failed_check_launches_on_the_saved_settings_with_one_line(tmp_path, need_tools):
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    res = h.run("claude", "-p", "x", env={"FAKE_DB_FAIL": "1", "FAKE_UG_RC": "3"})
    assert res.returncode == 3
    assert h.calls("configure") == [] and h.calls("updates") == []
    lines = [line for line in res.stderr.decode().splitlines() if line]
    assert len(lines) == 1 and "starting with the saved ones" in lines[0]
    assert h.last_argv() == [b"claude", b"-p", b"x"]


def test_non_launch_commands_pass_straight_through_without_a_call(tmp_path, need_tools):
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    for args in (["auth-token", "--host", "https://ws.example"], ["configure", "--profile", "p"], ["status"], ["--version"], []):
        res = h.run(*args)
        assert res.returncode == 0, (args, res.stderr)
    assert h.calls("db_calls") == []
    assert h.calls("configure") == ["configure configure --profile p"]   # the developer's own configure, passed through
    assert h.calls("updates") == []


def test_ug_upgrade_is_refused_with_the_pinned_way_and_allowed_on_request(tmp_path, need_tools):
    h = Home(tmp_path)
    res = h.run("upgrade")
    assert res.returncode == 2
    err = res.stderr.decode()
    assert "install.sh --update" in err and "CAP_KIT_ALLOW_UG_UPGRADE=1 ug upgrade" in err
    assert not list(h.log.glob("argv.*"))
    assert h.run("upgrade", env={"CAP_KIT_ALLOW_UG_UPGRADE": "1"}).returncode == 0 and h.last_argv() == [b"upgrade"]


def test_the_launcher_always_sets_ug_skip_os_settings(tmp_path, need_tools):
    """No sudo anywhere: ug must never write its machine-wide files through the kit's launcher, even when the developer set the variable to 0."""
    h = Home(tmp_path)
    h.run("claude")
    assert (sorted(h.log.glob("skip.*"))[-1]).read_text().strip() == "1"
    for p in h.log.glob("skip.*"):
        p.unlink()
    h.run("claude", env={"UG_SKIP_OS_SETTINGS": "0"})
    assert (sorted(h.log.glob("skip.*"))[-1]).read_text().strip() == "1"


def test_new_tool_pins_update_first_with_a_progress_line_then_launch(tmp_path, need_tools):
    h = Home(tmp_path)
    h.set_published(client={**CLIENT, "claude_code": "2.2.0"})
    res = h.run("claude", "-p", "ok")
    assert res.returncode == 0, res.stderr
    err = res.stderr.decode()
    assert "Updating Claude Code to 2.2.0 before launch" in err
    assert h.calls("updates") == ["update --update wait=1"]   # the updater's own run, waiting for the shared lock
    assert err.index("Updating Claude Code") < len(err)   # the line comes before the launch (the real ug writes nothing to stderr)
    assert h.last_argv() == [b"claude", b"-p", b"ok"]


def test_a_failed_tool_update_launches_with_the_installed_tools_and_says_so(tmp_path, need_tools):
    h = Home(tmp_path)
    h.set_published(client={**CLIENT, "codex": "0.200.0"})
    res = h.run("codex", env={"FAKE_UPDATE_RC": "1"})
    assert res.returncode == 0
    err = res.stderr.decode()
    assert "Updating Codex to 0.200.0 before launch" in err
    assert "launching with the tools already installed" in err
    assert h.last_argv() == [b"codex"]


def test_with_launch_pins_off_the_launcher_reads_no_pins(tmp_path, need_tools):
    h = Home(tmp_path, launch_pins="0")
    h.set_published(client={**CLIENT, "claude_code": "9.9.9"})
    assert h.run("claude").returncode == 0
    assert not [c for c in h.calls("db_calls") if c.startswith("fs cat")]
    assert h.calls("updates") == []


def test_two_launches_at_once_apply_a_new_config_once(tmp_path, need_tools):
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    results: list[subprocess.CompletedProcess[bytes]] = []
    threads = [threading.Thread(target=lambda: results.append(h.run("claude", env={"FAKE_CONFIGURE_SLEEP": "1"}))) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)
    assert len(results) == 2 and all(r.returncode == 0 for r in results), [r.stderr for r in results]
    assert len(h.calls("configure")) == 1, h.calls("configure")
    assert len(h.calls("real_pids")) == 2
    assert not (h.state_dir / "lock").exists()


def test_a_launch_waits_for_a_running_update_then_uses_what_it_applied(tmp_path, need_tools):
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    lock = h.state_dir / "lock"
    lock.mkdir()   # the 15-minute run holds the lock and is applying the new config: a running process on this host
    holder = subprocess.Popen(["sleep", "30"])
    (lock / "owner").write_text(f"{HOSTID} {holder.pid} {int(time.time())}\n")

    def finish():
        time.sleep(1.5)
        h.state.write_text(h.state.read_text().replace(f"config=at:{UPDATE_TIME}", f"config=at:{NEWER_TIME}"))
        (lock / "owner").unlink()
        lock.rmdir()

    t = threading.Thread(target=finish)
    t.start()
    res = h.run("claude")
    t.join()
    holder.kill()
    holder.wait()
    assert res.returncode == 0, res.stderr
    assert h.calls("configure") == []   # the update that held the lock applied it
    assert h.last_argv() == [b"claude"]
    assert b"still running" not in res.stderr, "the launch gave up waiting instead of seeing the update finish"


SERVICE = "cat.cap_gateway.coding_codex"
UG_CATALOG = {"models": [{"slug": SERVICE, "visibility": "list", "default_reasoning_level": "none", "priority": 0}]}
KIT_CATALOG = {"models": [{"slug": SERVICE, "visibility": "list", "default_reasoning_level": "low", "priority": 0, "display_name": "Codex"}]}


def _catalogs(h: Home, tmp_path: Path, *, ug: dict = UG_CATALOG, kit: dict | None = KIT_CATALOG) -> tuple[Path, Path]:
    """ug's list as its configure writes it (FAKE_UG_CATALOG), and the kit's as the installer leaves it in ~/.local/share/cap-kit."""
    ug_src = tmp_path / "ug-catalog.json"
    ug_src.write_text(json.dumps(ug), encoding="utf-8")
    kit_file = h.share / "codex-model-catalog.json"
    if kit is not None:
        kit_file.write_text(json.dumps(kit, indent=2) + "\n", encoding="utf-8")
    return ug_src, h.home / ".ucode" / "codex-model-catalog.json"


def test_after_a_configure_the_kits_codex_model_list_replaces_ugs(tmp_path, need_tools):
    """gap 39: ug's list gives an org service reasoning effort none, which GPT models refuse; the kit's list takes its place."""
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    ug_src, ug_file = _catalogs(h, tmp_path)
    res = h.run("codex", "exec", "hi", env={"FAKE_UG_CATALOG": str(ug_src)})
    assert res.returncode == 0, res.stderr
    assert ug_file.read_bytes() == (h.share / "codex-model-catalog.json").read_bytes()
    assert b"model list" not in res.stderr
    assert h.last_argv() == [b"codex", b"exec", b"hi"]   # the arguments stay as they were: the fix is in ug's file, not the argv


def test_a_codex_model_list_naming_other_models_is_left_with_one_line(tmp_path, need_tools):
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    other = {"models": [{"slug": "cat.cap_gateway.another", "visibility": "list", "default_reasoning_level": "none"}]}
    ug_src, ug_file = _catalogs(h, tmp_path, ug=other)
    res = h.run("codex", env={"FAKE_UG_CATALOG": str(ug_src)})
    assert res.returncode == 0, res.stderr
    assert json.loads(ug_file.read_text()) == other
    lines = [line for line in res.stderr.decode().splitlines() if "model" in line and "list" in line]
    assert len(lines) == 1 and "cat.cap_gateway.another" in lines[0] and SERVICE in lines[0], res.stderr
    assert h.last_argv() == [b"codex"]


@pytest.mark.parametrize("ug_text", ["not json", json.dumps({"entries": []}), json.dumps({"models": [{"name": "x"}]})])
def test_a_codex_model_list_in_a_layout_the_kit_does_not_know_is_never_rewritten(tmp_path, need_tools, ug_text):
    h = Home(tmp_path)
    _catalogs(h, tmp_path)
    ug_file = h.home / ".ucode" / "codex-model-catalog.json"
    ug_file.parent.mkdir(parents=True)
    ug_file.write_text(ug_text, encoding="utf-8")
    res = h.run("--cap-kit-codex-catalog")
    assert res.returncode == 1
    assert ug_file.read_text(encoding="utf-8") == ug_text
    assert b"left ug's list as it is" in res.stderr
    assert not list(h.log.glob("argv.*"))   # the installer's own call: it never runs the real ug


def test_without_a_published_kit_list_ugs_codex_list_stays(tmp_path, need_tools):
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    ug_src, ug_file = _catalogs(h, tmp_path, kit=None)
    assert h.run("codex", env={"FAKE_UG_CATALOG": str(ug_src)}).returncode == 0
    assert json.loads(ug_file.read_text()) == UG_CATALOG
    assert h.run("--cap-kit-codex-catalog").returncode == 0


@pytest.mark.parametrize("prefix", [["--workspace", "https://ws.example"], ["--workspace=https://ws.example/"], ["--dry-run"], ["--skip-preflight"],
                                    ["--header", "X-A: b"], ["--header=X-A: b", "--dry-run"]])
def test_ugs_root_options_before_the_launch_command_still_get_the_check(tmp_path, need_tools, prefix):
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    res = h.run(*prefix, "claude", "-p", "x")
    assert res.returncode == 0, res.stderr
    assert h.calls("configure") == ["configure configure --profile p"], (prefix, res.stderr)
    assert h.last_argv() == [a.encode() for a in [*prefix, "claude", "-p", "x"]]


@pytest.mark.parametrize("prefix", [[], ["--workspace", "https://ws.example"], ["--dry-run"]])
def test_ug_upgrade_is_refused_after_root_options_too(tmp_path, need_tools, prefix):
    h = Home(tmp_path)
    res = h.run(*prefix, "upgrade")
    assert res.returncode == 2 and b"install.sh --update" in res.stderr
    assert not list(h.log.glob("argv.*"))


def _ucode_workspace(h: Home, url: str) -> None:
    (h.home / ".ucode").mkdir(exist_ok=True)
    (h.home / ".ucode" / "state.json").write_text(json.dumps({"current_workspace": url}), encoding="utf-8")


def test_a_ug_set_to_another_workspace_is_not_switched_back_by_a_launch(tmp_path, need_tools):
    """The updater pauses for it, and the installer asks before it switches: a launch must not re-point the developer's own ug either."""
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    _ucode_workspace(h, "https://other.example")
    res = h.run("claude", "-p", "x")
    assert res.returncode == 0 and h.calls("configure") == [] and h.calls("db_calls") == []
    assert b"ug is set to https://other.example, not the kit's workspace" in res.stderr
    assert h.last_argv() == [b"claude", b"-p", b"x"]
    _ucode_workspace(h, "https://ws.example/")   # the kit's workspace, as ug writes it: the check runs
    assert h.run("claude").returncode == 0 and len(h.calls("configure")) == 1


def test_a_launch_for_another_workspace_skips_the_kits_check(tmp_path, need_tools):
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    res = h.run("--workspace", "https://other.example", "codex")
    assert res.returncode == 0 and h.calls("configure") == [] and b"not the kit's workspace" in res.stderr


def test_a_failed_tool_update_is_not_retried_by_every_launch_for_an_hour(tmp_path, need_tools):
    h = Home(tmp_path)
    h.set_published(client={**CLIENT, "codex": "0.200.0"})
    assert h.run("codex", env={"FAKE_UPDATE_RC": "1"}).returncode == 0
    assert len(h.calls("updates")) == 1
    res = h.run("codex", env={"FAKE_UPDATE_RC": "1"})
    assert res.returncode == 0 and len(h.calls("updates")) == 1, "the second launch ran the failing update again"
    assert b"didn't finish in the last hour" in res.stderr
    tried = h.state_dir / "pins-tried"
    sha, ts = tried.read_text().split()
    tried.write_text(f"{sha} {int(ts) - 3601}\n")   # an hour later: tried again
    assert h.run("codex").returncode == 0 and len(h.calls("updates")) == 2
    assert not tried.exists(), "a successful update clears the back-off"


def test_a_killed_launch_releases_the_shared_lock(tmp_path, need_tools):
    """SIGTERM or Ctrl-C while ug configure runs under the lock: the lock goes with the launch, so the updater isn't blocked for an hour."""
    import signal
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    e = {"HOME": str(h.home), "PATH": f"{h.home}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin:{os.path.dirname(shutil.which('node') or '/usr/bin/node')}",
         "FAKE_CONFIGURE_SLEEP": "20"}
    for sig in (signal.SIGTERM, signal.SIGINT):
        (h.state_dir / "config-tried").unlink(missing_ok=True)   # each kill is a fresh attempt (a killed try backs launches off for an hour)
        proc = subprocess.Popen([str(h.home / ".local" / "bin" / "ug"), "claude"], env=e, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, start_new_session=True)
        deadline = time.monotonic() + 15
        while not (h.state_dir / "lock").exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        assert (h.state_dir / "lock").exists(), "the launch never took the lock"
        time.sleep(0.3)
        os.killpg(proc.pid, sig)
        proc.wait(timeout=30)
        deadline = time.monotonic() + 5
        while (h.state_dir / "lock").exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        assert not (h.state_dir / "lock").exists(), f"the lock stayed after {sig.name}"


def _fake_codex(h: Home, body: str) -> None:
    _exe(h.home / ".local" / "bin" / "codex", "#!/bin/bash\n" + body)


def test_the_kits_codex_list_must_load_in_the_pinned_codex_before_it_replaces_ugs(tmp_path, need_tools):
    h = Home(tmp_path)
    _, ug_file = _catalogs(h, tmp_path)
    ug_file.parent.mkdir(parents=True, exist_ok=True)
    ug_file.write_text(json.dumps(UG_CATALOG), encoding="utf-8")
    _fake_codex(h, 'echo "Error: failed to parse model_catalog_json: missing field display_name" >&2; exit 1\n')
    res = h.run("--cap-kit-codex-catalog")
    assert res.returncode == 1 and b"refused the kit's model list: Error: failed to parse" in res.stderr
    assert json.loads(ug_file.read_text()) == UG_CATALOG
    # A Codex that loads it (the real one prints the list it read, as JSON): the kit's list goes in.
    _fake_codex(h, 'for a in "$@"; do case "$a" in model_catalog_json=*) f=${a#model_catalog_json=}; f=${f#\\"}; cat "${f%\\"}";; esac; done\n'
                   '[ -n "$CODEX_HOME" ] && [ -z "$(ls -A "$CODEX_HOME")" ] || exit 9\n')
    res = h.run("--cap-kit-codex-catalog")
    assert res.returncode == 0, res.stderr
    assert ug_file.read_bytes() == (h.share / "codex-model-catalog.json").read_bytes()


def test_an_empty_kit_codex_list_is_refused(tmp_path, need_tools):
    h = Home(tmp_path)
    _, ug_file = _catalogs(h, tmp_path, ug={"models": []}, kit={"models": []})
    ug_file.parent.mkdir(parents=True, exist_ok=True)
    ug_file.write_text(json.dumps({"models": [], "x": 1}), encoding="utf-8")
    res = h.run("--cap-kit-codex-catalog")
    assert res.returncode == 1 and b"names no model" in res.stderr


def test_a_failed_launch_configure_backs_off_for_an_hour(tmp_path, need_tools):
    """An unanswered browser sign-in must not reopen on every launch: a failed configure of a published config isn't retried by launches for an hour."""
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    res = h.run("claude", env={"FAKE_CONFIGURE_RC": "1"})
    assert res.returncode == 0 and len(h.calls("configure")) == 1 and b"ug configure didn't finish" in res.stderr
    assert h.state_get("config") == f"at:{UPDATE_TIME}"
    res = h.run("claude", env={"FAKE_CONFIGURE_RC": "1"})
    assert len(h.calls("configure")) == 1, "the second launch ran the failing configure again"
    assert b"didn't finish in the last hour" in res.stderr and h.last_argv() == [b"claude"]
    tried = h.state_dir / "config-tried"
    at, ts = tried.read_text().split()
    tried.write_text(f"{at} {int(ts) - 3601}\n")
    assert h.run("claude").returncode == 0 and len(h.calls("configure")) == 2
    assert h.state_get("config") == f"at:{NEWER_TIME}" and not tried.exists()
    h.set_published(config_time="2026-12-07T10:00:00.000Z")   # a newer config is tried at once, whatever the last failure
    assert h.run("claude").returncode == 0 and len(h.calls("configure")) == 3


def test_a_lock_whose_holder_is_gone_is_taken_at_once(tmp_path, need_tools):
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    dead = subprocess.Popen(["/bin/sh", "-c", "exit 0"])
    dead.wait()
    (h.state_dir / "lock").mkdir()
    (h.state_dir / "lock" / "owner").write_text(f"{HOSTID} {dead.pid} {int(time.time())}\n")
    start = time.monotonic()
    res = h.run("claude")
    assert res.returncode == 0 and len(h.calls("configure")) == 1, res.stderr
    assert time.monotonic() - start < 10 and b"still running" not in res.stderr
    assert not (h.state_dir / "lock").exists()


def test_without_a_codex_the_catalog_check_says_so(tmp_path, need_tools):
    h = Home(tmp_path)
    _, ug_file = _catalogs(h, tmp_path)
    ug_file.parent.mkdir(parents=True, exist_ok=True)
    ug_file.write_text(json.dumps(UG_CATALOG), encoding="utf-8")
    (h.home / ".local" / "bin" / "codex").unlink()
    res = h.run("--cap-kit-codex-catalog")
    assert res.returncode == 1 and b"there is no Codex in ~/.local/bin" in res.stderr
    assert json.loads(ug_file.read_text()) == UG_CATALOG


def test_a_new_codex_version_checks_the_kits_list_again(tmp_path, need_tools):
    h = Home(tmp_path)
    _, ug_file = _catalogs(h, tmp_path)
    ug_file.parent.mkdir(parents=True, exist_ok=True)
    ug_file.write_text(json.dumps(UG_CATALOG), encoding="utf-8")
    assert h.run("--cap-kit-codex-catalog").returncode == 0
    assert ug_file.read_bytes() == (h.share / "codex-model-catalog.json").read_bytes()
    assert h.run("--cap-kit-codex-catalog").returncode == 0   # same list, same Codex: no new check needed
    _fake_codex(h, 'if [ "$1" = --version ]; then echo "codex-cli 0.167.0"; exit 0; fi\necho "Error: unknown field" >&2; exit 1\n')
    res = h.run("--cap-kit-codex-catalog")
    assert res.returncode == 1 and b"(codex-cli 0.167.0) refused the kit's model list: Error: unknown field" in res.stderr


def test_an_allowed_ug_upgrade_installs_into_the_kits_folder(tmp_path, need_tools):
    h = Home(tmp_path)
    assert h.run("--dry-run", "upgrade", env={"CAP_KIT_ALLOW_UG_UPGRADE": "1"}).returncode == 0
    assert sorted(h.log.glob("uvbin.*"))[-1].read_text().strip() == str(h.share / "bin")
    assert h.run("claude").returncode == 0
    assert sorted(h.log.glob("uvbin.*"), key=lambda q: q.stat().st_mtime)[-1].read_text().strip() == "unset"   # only for an upgrade


def test_a_lock_held_on_another_host_is_never_broken_by_its_pid(tmp_path, need_tools):
    """A home shared with a container or VM: another PID namespace, where this host's process table says nothing about the holder."""
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    (h.state_dir / "lock").mkdir()
    (h.state_dir / "lock" / "owner").write_text(f"another-host 1 {int(time.time())}\n")
    res = h.run("claude", timeout=90)
    assert res.returncode == 0 and h.calls("configure") == [] and b"an update is still running" in res.stderr
    assert (h.state_dir / "lock" / "owner").read_text().startswith("another-host "), "the other host's lock was broken"


def test_a_back_off_time_in_the_future_does_not_count(tmp_path, need_tools):
    """The clock went back: a recorded try "in the future" must not hold launches off until the clock catches up."""
    h = Home(tmp_path)
    h.set_published(config_time=NEWER_TIME)
    (h.state_dir / "config-tried").write_text(f"at:{NEWER_TIME} {int(time.time()) + 86400}\n")
    assert h.run("claude").returncode == 0 and len(h.calls("configure")) == 1


def _lock_functions() -> str:
    text = shim_text()
    return text[text.index("# The shared lock"):text.index("check() (")]


def test_breaking_a_stale_lock_never_removes_a_live_one(tmp_path):
    """The interleaving: run A judges lock H stale; meanwhile run B breaks H and takes the lock; then A breaks. A must compare the renamed
    lock with the owner IT judged (H), see B's, and put B's back in place. And a put-back never lands inside a lock made in between."""
    script = _lock_functions() + r'''
LOCK=$1/lock
mkdir "$LOCK"; echo "$HOSTID 999999 1" > "$LOCK/owner"            # H: a holder on this host that isn't running
lock_stale || exit 10                                              # A judges H stale
rm -rf "$LOCK"; mkdir "$LOCK"; echo "$HOSTID $$ 2" > "$LOCK/owner"   # B broke H and holds the lock (alive: this shell)
lock_stale && exit 11                                              # B's lock is live
STALE_OWNER="$HOSTID 999999 1"                                     # A still holds its judgement of H
lock_break                                                         # A breaks what it judged
[ "$(cat "$LOCK/owner")" = "$HOSTID $$ 2" ] || exit 12             # B's lock survives, in place
ls -d "$LOCK".break.* >/dev/null 2>&1 && exit 13
mkdir "$1/aside"; echo "C" > "$1/aside/owner"
lock_putback "$1/aside" && exit 14                                 # a lock exists: the put-back gives up
[ -d "$1/aside" ] && [ ! -e "$LOCK/aside" ] || exit 15             # nothing nested
mkdir "$1/x"; echo "$HOSTID 999999 1" > "$1/x/owner"; rm -rf "$LOCK"; mv "$1/x" "$LOCK"
lock_stale && lock_break && [ ! -e "$LOCK" ] || exit 16            # a stale lock nobody touched is removed
mkdir "$LOCK"; touch -t 202001010000 "$LOCK"; lock_stale || exit 17   # no owner for over a minute: its holder died between mkdir and owner
exit 0
'''
    res = subprocess.run([BASH, "-c", script, "lock-test", str(tmp_path)], capture_output=True, text=True, timeout=30)
    assert res.returncode == 0, (res.returncode, res.stderr)


def test_a_dangling_codex_link_gets_one_line(tmp_path, need_tools):
    h = Home(tmp_path)
    _, ug_file = _catalogs(h, tmp_path)
    ug_file.parent.mkdir(parents=True, exist_ok=True)
    ug_file.write_text(json.dumps(UG_CATALOG), encoding="utf-8")
    codex = h.home / ".local" / "bin" / "codex"
    codex.unlink()
    codex.symlink_to(tmp_path / "gone")
    res = h.run("--cap-kit-codex-catalog")
    # existsSync follows the link, so a dangling one reads as "no Codex": one line, no raw exception.
    assert res.returncode == 1 and b"there is no Codex in ~/.local/bin" in res.stderr and b"Error" not in res.stderr and len(res.stderr.splitlines()) == 1


def test_the_launched_ug_finds_the_kits_tools_first_on_path(tmp_path, need_tools):
    """A9 (2026-12-07): with ~/.local/bin off PATH, ug didn't find the pinned claude and its own bootstrap installed the latest Claude Code
    with Homebrew's npm. The launcher puts ~/.local/bin first, once."""
    h = Home(tmp_path)
    node_dir = os.path.dirname(shutil.which("node") or "/usr/bin/node")
    bare = f"/usr/bin:/bin:/usr/sbin:/sbin:{node_dir}"
    res = subprocess.run([str(h.home / ".local" / "bin" / "ug"), "claude"], env={"HOME": str(h.home), "PATH": bare},
                         stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
    assert res.returncode == 0, res.stderr
    seen = sorted(h.log.glob("path.*"), key=lambda q: q.stat().st_mtime)[-1].read_text().strip()
    assert seen == f"{h.home}/.local/bin:{bare}"
    h.run("claude")   # already first: left as it is, not added twice
    seen = sorted(h.log.glob("path.*"), key=lambda q: q.stat().st_mtime)[-1].read_text().strip()
    assert seen.split(":").count(f"{h.home}/.local/bin") == 1 and seen.startswith(f"{h.home}/.local/bin:")


def test_a_config_reply_without_a_version_is_never_a_change(tmp_path, need_tools):
    h = Home(tmp_path)
    (h.published / "config.json").write_text(json.dumps({"coding_agent_configs": [{}]}), encoding="utf-8")
    res = h.run("claude")
    assert res.returncode == 0 and h.calls("configure") == [] and b"couldn't read your admin's settings version" in res.stderr
