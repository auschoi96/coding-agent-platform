"""cap-deploy, the kit's deployer (M17 PR-2a, the "kit operations" custom-code exception): a serverless Job running as cap-ci deploys
one environment of the kit from a hash-checked release. The Job's task is python_wheel_task cap_kit_ops / run; see deploy.py."""

import sys


def run() -> None:
    from . import deploy

    sys.exit(deploy.main())
