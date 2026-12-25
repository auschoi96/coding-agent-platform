"""Exercise command routing and the output boundary without workspace credentials."""

import json
import runpy
import sys
from pathlib import Path
from unittest.mock import Mock

import pytest

SRC = Path(__file__).resolve().parents[2] / "clients" / "harnessops" / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from harnessops import __version__, cli  # noqa: E402
from harnessops.errors import CliError  # noqa: E402


@pytest.fixture
def factory(monkeypatch):
    factory = Mock()
    monkeypatch.setattr(cli, "Client", factory)
    return factory


def test_module_entry_point(monkeypatch, factory, capsys):
    monkeypatch.setattr(sys, "argv", ["harnessops", "--version"])
    with pytest.raises(SystemExit) as stop:
        runpy.run_module("harnessops", run_name="__main__")
    assert stop.value.code == 0
    assert capsys.readouterr().out.strip() == f"harnessops {__version__}"
    factory.assert_not_called()


@pytest.mark.parametrize(
    "argv",
    [
        "doctor",
        "--pro team doctor",
        "--profile team --profile other doctor",
        "--profile team --app first --app second doctor",
        "--profile team --host https://private.invalid doctor",
        "--profile team --token private doctor",
        "--profile team eval list --yes",
        "--profile team eval status ../private",
        "--profile team eval watch study --timeout 0",
        "--profile team eval watch study --timeout 28801",
        "--profile team eval results",
        "--profile team eval results x --format private",
        "--profile team eval",
        "--profile team private",
    ],
)
def test_invalid_usage_fails_before_discovery_and_never_echoes_values(
    argv, factory, capsys
):
    assert cli.main(argv.split()) == 2
    captured = capsys.readouterr()
    assert not captured.out
    assert "private" not in captured.err
    assert "harnessops:" in captured.err
    factory.assert_not_called()


@pytest.mark.parametrize(
    "argv",
    [
        "--profile team --format json eval list",
        "--format json --profile team eval list",
        "--profile team eval --format json list",
        "--profile team eval list --format json",
    ],
)
def test_format_position_does_not_change_json_or_profile(argv, factory, capsys):
    factory.return_value.get.return_value = {"studies": [], "canEdit": False}
    assert cli.main(argv.split()) == 0
    factory.assert_called_once_with(profile="team", app="cap-admin")
    factory.return_value.get.assert_called_once_with("/api/cc/studies")
    captured = capsys.readouterr()
    assert json.loads(captured.out) == {"studies": [], "canEdit": False}
    assert not captured.err


@pytest.mark.parametrize(
    "stdin,stdout,flags,expected",
    [
        (True, True, [], False),
        (True, True, ["--non-interactive"], True),
        (False, True, [], True),
        (True, False, [], True),
    ],
)
def test_domain_dispatch(monkeypatch, factory, capsys, stdin, stdout, flags, expected):
    monkeypatch.setattr(sys.stdin, "isatty", lambda: stdin)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: stdout)
    handler = Mock(return_value={"example": 4})
    renderer = Mock(return_value="Rendered result")
    monkeypatch.setattr(cli.read, "list_studies", handler)
    monkeypatch.setattr(cli.read, "render_list", renderer)
    assert (
        cli.main(["--profile", "team", "--app", "my-admin", "eval", "list", *flags])
        == 0
    )
    args, client = handler.call_args.args
    assert client is factory.return_value
    assert args.profile == "team" and args.app == "my-admin" and args.format == "text"
    assert args.non_interactive is expected
    renderer.assert_called_once_with(handler.return_value)
    assert capsys.readouterr().out == "Rendered result\n"


@pytest.mark.parametrize(
    "error,code,hint",
    [
        (CliError("Review the study.", code=7), 7, "Review the study."),
        (CliError("Authorization: Bearer private"), 1, "omitted"),
        (RuntimeError("private details"), 1, "doctor"),
        (KeyboardInterrupt(), 130, "No cancellation"),
    ],
)
def test_safe_errors_use_stderr(factory, error, code, hint, capsys):
    factory.side_effect = error
    assert cli.main(["--profile", "team", "doctor", "--format", "json"]) == code
    captured = capsys.readouterr()
    assert not captured.out
    assert hint in captured.err
    assert "private" not in captured.err and "Traceback" not in captured.err


def test_public_cli_error_is_single_line_and_has_an_exit_code():
    error = CliError("First\nsecond\x1b")
    assert str(error) == "First second" and error.code == 1
