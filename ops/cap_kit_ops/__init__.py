"""cap-deploy, the kit's deployer (M17 PR-2a, the "kit operations" custom-code exception): a serverless Job running as cap-ci deploys
one environment of the kit from a hash-checked release. The Job's task is python_wheel_task cap_kit_ops / run; see deploy.py."""

import sys


def run() -> None:
    """A failed run fails the task; a good one returns. The wheel task's runner counts any SystemExit as a failure, 0 included
    (dev proof run 828875348839126), so success must not exit."""
    from . import deploy

    if deploy.main():
        sys.exit(1)
