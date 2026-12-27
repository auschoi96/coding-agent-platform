"""Argument parsing and the shared output boundary for HarnessOps commands."""

import argparse
import json
import sys
from collections.abc import Sequence

from . import (
    __version__,
    design,
    install,
    launch,
    mcp,
    onboarding,
    operations,
    read,
    sessions,
    studio,
)
from .errors import CliError
from .transport import Client


class _Once(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        if getattr(namespace, self.dest, None) is not None:
            raise CliError(f"Specify {option_string} only once.", code=2)
        setattr(namespace, self.dest, values)


class _Parser(argparse.ArgumentParser):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, allow_abbrev=False, **kwargs)
        # Subparsers must not overwrite the parent's explicit options.
        self.add_argument(
            "--format", choices=("text", "json"), default=argparse.SUPPRESS
        )
        self.add_argument(
            "--non-interactive",
            action="store_true",
            default=argparse.SUPPRESS,
            help="Stop at decisions that require a person to review the action.",
        )

    def parse_args(self, args=None, namespace=None):
        parsed = super().parse_args(args, namespace)
        if getattr(parsed, "allow_synthetic_names", False) and not getattr(parsed, "prepare_readers", False):
            raise CliError("Use --allow-synthetic-names only with --prepare-readers.", code=2)
        return parsed

    def error(self, message):
        # argparse normally echoes unknown arguments and invalid values verbatim.
        self.print_usage(sys.stderr)
        if message.endswith("required: --profile"):
            raise CliError("Specify a Databricks profile with --profile NAME.", code=2)
        raise CliError(f"Invalid arguments. See {self.prog} --help.", code=2)


def build_parser() -> argparse.ArgumentParser:
    parser = _Parser(
        prog="harnessops",
        description="Work with HarnessOps Studio and Evals on Databricks.",
        epilog=(
            "Exit codes are 0 for a successful read or command, 1 for an error, "
            "2 for invalid arguments, 3 for incomplete setup and 130 for interruption. Check the reported "
            "state for pending or withheld results."
        ),
    )
    parser.set_defaults(format="text", non_interactive=False)
    parser.add_argument(
        "--version", action="version", version=f"%(prog)s {__version__}"
    )
    parser.add_argument(
        "--profile",
        action=_Once,
        required=True,
        help="Named Databricks human OAuth profile",
    )
    parser.add_argument(
        "--app", action=_Once, help="Databricks App name (default cap-admin)"
    )
    parser.set_defaults(handler=onboarding.setup, render=onboarding.render, study=None)
    root_subparsers = parser.add_subparsers(dest="command")
    onboarding.register(root_subparsers)
    doctor = root_subparsers.add_parser(
        "doctor", help="Verify the workspace, caller, service and study access"
    )
    doctor.set_defaults(handler=read.doctor, render=read.render_doctor)
    studio_parser = root_subparsers.add_parser(
        "studio", help="Design or resume a study"
    )
    studio_parser.description = "Design or resume a study with Studio."
    studio.register(studio_parser)
    eval_parser = root_subparsers.add_parser(
        "eval", help="Inspect evaluations and results"
    )
    eval_subparsers = eval_parser.add_subparsers(required=True, dest="eval_command")
    read.register(eval_subparsers)
    design.register(eval_subparsers)
    operations.register(eval_subparsers)
    launch.register(eval_subparsers)
    install.register(eval_subparsers)
    sessions.register(eval_subparsers)
    mcp.register(root_subparsers)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    try:
        args = build_parser().parse_args(argv)
        if not hasattr(args, "handler"):
            raise CliError("This command is unavailable in this build.", code=2)
        args.non_interactive = args.non_interactive or not (
            sys.stdin.isatty() and sys.stdout.isatty()
        )
        if args.app is None:
            args.app = "cap-admin"
        if (
            args.handler is onboarding.setup
            and args.format == "text"
            and not args.non_interactive
        ):
            print(
                "Checking your sign-in, workspace, Job identities and permissions. The warehouse may need to start.",
                file=sys.stderr,
            )
        client = (
            None
            if args.handler is onboarding.setup
            else Client(profile=args.profile, app=args.app)
        )
        result = args.handler(args, client)
        if result is not None:
            render = getattr(args, "render", None)
            if args.format == "text" and render:
                print(render(result))
            else:
                print(
                    json.dumps(
                        result,
                        allow_nan=False,
                        indent=2 if args.format == "text" else None,
                    )
                )
        if args.handler is onboarding.setup and result["state"] != "checked":
            return 3
        return 0
    except CliError as error:
        print(f"harnessops: {error}", file=sys.stderr)
        return error.code
    except KeyboardInterrupt:
        print(
            "Interrupted. Check saved activity before continuing. No cancellation was requested.",
            file=sys.stderr,
        )
        return 130
    except Exception:
        print(
            "harnessops: Could not complete the command. Check the study and run doctor.",
            file=sys.stderr,
        )
        return 1
