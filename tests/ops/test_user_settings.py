"""The kit's keys in a developer's own Claude Code and Codex settings (clients/install.sh, user_settings_js).

Without MDM there is no machine-wide tier, so the installer merges the few settings that keep vendor telemetry and auto-update off and
bundled skills out into ~/.claude/settings.json and ~/.codex/config.toml. The script is run here exactly as written, with node, in a
temp HOME: it must never replace a user's file, never change a key the user set, keep config.toml valid TOML, and remove only its own
keys at --uninstall.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
INSTALL_SH = REPO / "clients" / "install.sh"
KIT_ENV = {"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", "DISABLE_AUTOUPDATER": "1"}
# What ug configure leaves in ~/.codex/config.toml (tomlkit's output): MCP servers, ug's model list for the Codex app, the tracing relay.
UG_CODEX_CONFIG = '''model_catalog_json = "/home/dev/.ucode/codex-model-catalog.json"

[mcp_servers.genie_one]
command = "/home/dev/.local/bin/ug"
args = ["mcp", "proxy", "system.ai.genie_one_mcp"]

[otel.trace_exporter.otlp-http]
endpoint = "http://127.0.0.1:4318/v1/traces"
'''

pytestmark = pytest.mark.skipif(not shutil.which("node"), reason="node runs the installer's settings script")


def script() -> str:
    m = re.search(r"^user_settings_js\(\) \{\n  cat <<'USERJS'\n(.*?)^USERJS\n\}", INSTALL_SH.read_text(encoding="utf-8"), re.M | re.S)
    assert m is not None, "user_settings_js() not found in clients/install.sh"
    return m.group(1)


class Dev:
    def __init__(self, root: Path):
        self.home = root / "home"
        self.home.mkdir()
        self.record = root / "user-settings"
        self.claude = self.home / ".claude" / "settings.json"
        self.codex = self.home / ".codex" / "config.toml"

    def run(self, mode: str) -> list[str]:
        env = {"HOME": str(self.home), "PATH": os.environ.get("PATH", "/usr/bin:/bin")}
        res = subprocess.run(["node", "-e", script(), mode, str(self.record)], env=env, capture_output=True, text=True, timeout=30)
        assert res.returncode == 0, res.stderr
        return res.stdout.splitlines()

    def write(self, path: Path, text: str) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def claude_json(self) -> dict:
        return json.loads(self.claude.read_text(encoding="utf-8"))

    def codex_toml(self) -> dict:
        return tomllib.loads(self.codex.read_text(encoding="utf-8"))


def test_a_new_machine_gets_the_kits_keys_and_says_so_once(tmp_path):
    d = Dev(tmp_path)
    out = d.run("apply")
    assert d.claude_json() == {"env": KIT_ENV, "disableBundledSkills": True}
    assert d.codex_toml() == {"analytics": {"enabled": False}, "feedback": {"enabled": False}, "features": {"plugins": False}}
    assert len(out) == 2 and out[0].startswith("added to ~/.claude/settings.json") and out[1].startswith("added to ~/.codex/config.toml")
    assert "[features] plugins = false" in out[1]
    assert d.run("apply") == []   # nothing more to add: no second message, no duplicate table
    assert d.codex.read_text().count("[analytics]") == 1 and d.codex.read_text().count("[features]") == 1
    assert d.run("revert") and not d.claude.exists() and not d.codex.exists() and not d.record.exists()


def test_the_users_own_settings_stay_as_they_set_them(tmp_path):
    d = Dev(tmp_path)
    mine = {"model": "opus", "env": {"FOO": "bar", "DISABLE_AUTOUPDATER": "0"}, "disableBundledSkills": False, "permissions": {"allow": ["Bash(ls)"]}}
    d.write(d.claude, json.dumps(mine))
    d.write(d.codex, UG_CODEX_CONFIG + "\n[analytics]\nenabled = true\n")
    out = d.run("apply")
    got = d.claude_json()
    assert got["env"] == {"FOO": "bar", "DISABLE_AUTOUPDATER": "0", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}
    assert got["disableBundledSkills"] is False and got["model"] == "opus" and got["permissions"] == mine["permissions"]
    toml = d.codex_toml()
    assert toml["analytics"] == {"enabled": True} and toml["feedback"] == {"enabled": False}
    assert toml["mcp_servers"]["genie_one"]["args"] == ["mcp", "proxy", "system.ai.genie_one_mcp"]
    assert any("left your own DISABLE_AUTOUPDATER=0" in line for line in out)
    assert any("left your own [analytics]" in line for line in out)
    d.run("revert")
    assert d.claude_json() == mine
    assert d.codex.read_text() == UG_CODEX_CONFIG + "\n[analytics]\nenabled = true\n"


@pytest.mark.parametrize("defined", [
    "analytics.enabled = true\n" + UG_CODEX_CONFIG,          # a dotted top-level key
    "analytics = { enabled = true }\n" + UG_CODEX_CONFIG,    # an inline table
    UG_CODEX_CONFIG + "\n[analytics.extra]\nx = 1\n",         # a sub-table
    UG_CODEX_CONFIG + '\n["analytics"]\nenabled = true\n',    # a quoted table name
])
def test_any_definition_of_the_table_is_the_users_and_the_file_stays_valid_toml(tmp_path, defined):
    d = Dev(tmp_path)
    d.write(d.codex, defined)
    d.run("apply")
    toml = d.codex_toml()   # parses: the kit never adds a second definition
    assert toml["feedback"] == {"enabled": False}
    assert d.codex.read_text().count("[analytics]") == 0 or "[analytics]" in defined
    d.run("revert")
    assert d.codex.read_text() == defined


def test_a_users_own_features_table_gets_one_marked_plugins_line_and_uninstall_removes_only_it(tmp_path):
    d = Dev(tmp_path)
    mine = UG_CODEX_CONFIG + "\n[features]\nweb_search_request = true  # mine\nunified_exec = false\n"
    d.write(d.codex, mine)
    out = d.run("apply")
    toml = d.codex_toml()   # one [features] table, still valid TOML
    assert toml["features"] == {"web_search_request": True, "unified_exec": False, "plugins": False}
    assert d.codex.read_text().count("[features]") == 1
    assert any("features.plugins = false (in your [features] table)" in line for line in out)
    assert d.run("apply") == []   # recorded: never a second line
    assert d.codex.read_text().count("plugins = false") == 1
    out = d.run("revert")
    assert d.codex.read_text() == mine
    assert any("removed from ~/.codex/config.toml" in line and "features.plugins" in line for line in out)


def test_a_plugins_line_the_user_changed_since_stays_at_uninstall(tmp_path):
    d = Dev(tmp_path)
    d.write(d.codex, UG_CODEX_CONFIG + "\n[features]\nunified_exec = false\n")
    d.run("apply")
    text = d.codex.read_text()
    line = next(x for x in text.splitlines() if x.startswith("plugins = false"))
    d.write(d.codex, text.replace(line, "plugins = true"))   # the developer turned plugins back on
    out = d.run("revert")
    assert d.codex_toml()["features"] == {"unified_exec": False, "plugins": True}
    assert any(x.startswith("left, because they changed") and "features.plugins" in x for x in out)


@pytest.mark.parametrize("defined, kept", [
    (UG_CODEX_CONFIG + "\n[features]\nplugins = true\n", "features.plugins"),                       # the user's own value
    (UG_CODEX_CONFIG + '\n[features]\n"plugins" = true\n', "features.plugins"),                     # a quoted key
    ("features.plugins = true\n" + UG_CODEX_CONFIG, "features (not a plain [features] table)"),     # a dotted top-level key
    ("features = { unified_exec = true }\n" + UG_CODEX_CONFIG, "features (not a plain [features] table)"),   # an inline table
    (UG_CODEX_CONFIG + "\n[features.extra]\nx = 1\n", "features (not a plain [features] table)"),  # a sub-table only
    (UG_CODEX_CONFIG + "\n[features.plugins]\nx = 1\n\n[features]\nunified_exec = true\n", "features.plugins"),   # plugins as a sub-table
    (UG_CODEX_CONFIG + "\n[features]\nunified_exec = true\n\n[features.plugins.y]\nz = 1\n", "features.plugins"),  # one under it
])
def test_features_defined_any_other_way_stay_the_users_and_the_file_stays_valid_toml(tmp_path, defined, kept):
    d = Dev(tmp_path)
    d.write(d.codex, defined)
    out = d.run("apply")
    d.codex_toml()   # parses: the kit never adds a second definition of features
    assert any(x.startswith("left your own " + kept) and "features.plugins = false" in x for x in out)
    assert "plugins = false" not in d.codex.read_text()
    d.run("revert")
    assert d.codex.read_text() == defined


def plugins_turned_off(lines: list[str]) -> bool:
    """install.sh's plugins_turned_off, run with bash on the script's real output: whether an update shows the one-time notice."""
    m = re.search(r"^plugins_turned_off\(\) \{.*\}$", INSTALL_SH.read_text(encoding="utf-8"), re.M)
    assert m is not None, "plugins_turned_off() not found in clients/install.sh"
    res = subprocess.run(["/bin/bash", "-c", m.group(0) + '\nplugins_turned_off "$1"', "_", "\n".join(lines)], capture_output=True, timeout=30)
    return res.returncode == 0


def test_the_update_notice_fires_only_when_the_kit_turned_plugins_off(tmp_path):
    """The updater shows a one-time notice (notify_once codex_plugins) only when this run added features.plugins = false."""
    def dev(name: str) -> Dev:
        (tmp_path / name).mkdir()
        return Dev(tmp_path / name)
    new = dev("new")
    first = new.run("apply")
    assert plugins_turned_off(first)
    assert not plugins_turned_off(new.run("apply"))   # the next update adds nothing, so no notice
    own_table = dev("own-table")
    own_table.write(own_table.codex, "[features]\nunified_exec = false\n")
    assert plugins_turned_off(own_table.run("apply"))
    own_value = dev("own-value")
    own_value.write(own_value.codex, "[features]\nplugins = true\n")
    out = own_value.run("apply")
    assert any(x.startswith("added to ~/.codex/config.toml") for x in out)   # [analytics] and [feedback] still added
    assert not plugins_turned_off(out)   # the user's own plugins = true: no notice
    unreadable = dev("unreadable")
    codex = unreadable.home / ".local" / "bin" / "codex"
    codex.parent.mkdir(parents=True)
    (unreadable.home / ".local" / "state" / "cap-kit").mkdir(parents=True)
    codex.write_text(f'#!/bin/sh\nexec "{sys.executable}" -I -c "import os,sys,tomllib; tomllib.load(open(os.path.join(os.environ[\'CODEX_HOME\'], \'config.toml\'), \'rb\'))"\n')
    codex.chmod(0o755)
    unreadable.write(unreadable.codex, "model = \n")
    out = unreadable.run("apply")
    assert any("features.plugins = false" in x for x in out)   # the "left ... as it is" line names what the kit would add
    assert not plugins_turned_off(out)


def test_a_features_header_inside_a_multi_line_value_is_not_the_table(tmp_path):
    d = Dev(tmp_path)
    tricky = 'note = """\n[features]\nplugins = true\n"""\n' + UG_CODEX_CONFIG
    d.write(d.codex, tricky)
    d.run("apply")
    toml = d.codex_toml()
    assert toml["features"] == {"plugins": False} and toml["note"].startswith("[features]")
    d.run("revert")
    assert d.codex.read_text() == tricky


def test_a_key_named_like_the_table_inside_another_table_is_not_the_top_level_one(tmp_path):
    d = Dev(tmp_path)
    d.write(d.codex, UG_CODEX_CONFIG + "\n[profiles.x]\nanalytics = 1\n")
    d.run("apply")
    toml = d.codex_toml()
    assert toml["analytics"] == {"enabled": False} and toml["profiles"]["x"]["analytics"] == 1


def test_uninstall_removes_only_the_kits_keys_and_leaves_ones_changed_since(tmp_path):
    d = Dev(tmp_path)
    d.write(d.claude, json.dumps({"theme": "dark"}))
    d.write(d.codex, UG_CODEX_CONFIG)
    d.run("apply")
    changed = d.claude_json()
    changed["env"]["DISABLE_AUTOUPDATER"] = "0"   # the developer turned auto-update back on
    d.write(d.claude, json.dumps(changed))
    d.write(d.codex, d.codex.read_text().replace("[feedback]\nenabled = false\n", "[feedback]\nenabled = false\nnote = 1\n"))
    out = d.run("revert")
    assert d.claude_json() == {"theme": "dark", "env": {"DISABLE_AUTOUPDATER": "0"}}
    toml = d.codex_toml()
    assert "analytics" not in toml and toml["feedback"] == {"enabled": False, "note": 1}
    assert any(line.startswith("left, because they changed") and "env DISABLE_AUTOUPDATER" in line and "[feedback]" in line for line in out)


def test_ug_rewriting_the_codex_file_keeps_the_kits_tables_and_uninstall_still_finds_them(tmp_path):
    d = Dev(tmp_path)
    d.write(d.codex, UG_CODEX_CONFIG)
    d.run("apply")
    # ug configure rewrites the file with tomlkit, which keeps tables and comments it doesn't own; a new MCP server lands before them.
    text = d.codex.read_text().replace("[otel.trace_exporter.otlp-http]", '[mcp_servers.jira]\ncommand = "ug"\n\n[otel.trace_exporter.otlp-http]')
    d.write(d.codex, text)
    d.run("revert")
    assert "analytics" not in d.codex_toml() and "feedback" not in d.codex_toml()
    assert d.codex_toml()["mcp_servers"]["jira"] == {"command": "ug"}


@pytest.mark.parametrize("bad", ["{not json", "[1, 2]", '{"env": "x"}'])
def test_a_settings_file_the_kit_cannot_read_as_a_json_object_is_left_untouched(tmp_path, bad):
    d = Dev(tmp_path)
    d.write(d.claude, bad)
    out = d.run("apply")
    assert d.claude.read_text() == bad
    assert any(line.startswith("left ~/.claude/settings.json as it is") for line in out)
    assert d.codex_toml()["analytics"] == {"enabled": False}   # the other file still gets its keys
    d.run("revert")
    assert d.claude.read_text() == bad


def test_file_modes_are_kept(tmp_path):
    d = Dev(tmp_path)
    d.write(d.claude, "{}")
    d.claude.chmod(0o600)
    d.write(d.codex, UG_CODEX_CONFIG)
    d.codex.chmod(0o644)
    d.run("apply")
    assert d.claude.stat().st_mode & 0o777 == 0o600 and d.codex.stat().st_mode & 0o777 == 0o644


def test_a_symlinked_settings_file_keeps_its_link_and_its_target_gets_the_keys(tmp_path):
    """A dotfiles repository's ~/.claude/settings.json: the link stays a link; the file it points at is the one merged and reverted."""
    d = Dev(tmp_path)
    real = tmp_path / "dotfiles" / "claude-settings.json"
    d.write(real, '{"theme": "dark"}\n')
    d.claude.parent.mkdir(parents=True)
    d.claude.symlink_to(real)
    d.run("apply")
    assert d.claude.is_symlink() and os.readlink(d.claude) == str(real)
    assert json.loads(real.read_text())["env"] == KIT_ENV
    d.run("revert")
    assert d.claude.is_symlink() and json.loads(real.read_text()) == {"theme": "dark"}


@pytest.mark.parametrize("defined", [
    'x = [\n  ["a", "b"],\n  "[c]",\n]\nanalytics.enabled = true\n' + UG_CODEX_CONFIG,   # a multi-line array whose lines start with [
    'x = """\n[analytics]\n"""\nanalytics.enabled = true\n' + UG_CODEX_CONFIG,          # a multi-line string holding a fake header
])
def test_a_top_level_key_after_a_multi_line_value_is_still_found(tmp_path, defined):
    d = Dev(tmp_path)
    d.write(d.codex, defined)
    d.run("apply")
    toml = d.codex_toml()   # valid: no second [analytics]
    assert toml["analytics"] == {"enabled": True} and toml["feedback"] == {"enabled": False}


def test_the_pinned_codex_must_read_the_result_or_the_file_is_left(tmp_path):
    """When a pinned Codex is installed, it parses config.toml before and after (here a stand-in that parses with tomllib, as Codex refuses a
    duplicate key): a file it can't read stays as it is."""
    d = Dev(tmp_path)
    codex = d.home / ".local" / "bin" / "codex"
    codex.parent.mkdir(parents=True)
    (d.home / ".local" / "state" / "cap-kit").mkdir(parents=True)
    codex.write_text(f'#!/bin/sh\nexec "{sys.executable}" -I -c "import os,sys,tomllib; tomllib.load(open(os.path.join(os.environ[\'CODEX_HOME\'], \'config.toml\'), \'rb\'))"\n')
    codex.chmod(0o755)
    broken = "model = \n"   # not TOML
    d.write(d.codex, broken)
    out = d.run("apply")
    assert d.codex.read_text() == broken and any("the pinned Codex can't read it as it is: " in line for line in out)
    d.write(d.codex, UG_CODEX_CONFIG)
    d.run("apply")
    assert d.codex_toml()["analytics"] == {"enabled": False}
    assert not list((d.home / ".local" / "state" / "cap-kit").iterdir()), "the check's temporary CODEX_HOME was left behind"
