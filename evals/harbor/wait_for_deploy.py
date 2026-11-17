"""A change run's first task (deploy_check in the eval Jobs): wait until this Job was deployed from the change that started it.

cap-evals-on-change starts the eval Jobs when Terraform writes a new change manifest (infra/terraform/workspace/clients.tf), but the trials
take the policy tier, the harness versions and the model services from the bundles, which deploy separately and may not have finished. The
manifest lists the md5 of every repository file the trials depend on; this task compares the newest one with the copies the evals bundle
deployed (its sync paths include all of them) and waits until they match, so a change run never tests the setup from before the change.
bundles/core deploys before bundles/evals (bundles.yml, and the quickstart's order), so matching model services files mean both are deployed.
Not a change run (empty --change-ref): nothing to wait for.
"""

import argparse
import hashlib
import json
import time
from pathlib import Path


def mismatches(manifest: dict[str, str], root: Path) -> list[str]:
    """The manifest's paths whose deployed copy under root is missing or has another md5."""
    return [rel for rel, md5 in sorted(manifest.items())
            if not (root / rel).is_file() or hashlib.md5((root / rel).read_bytes()).hexdigest() != md5]


def newest(folder: Path) -> Path | None:
    found = [p for p in folder.glob("*.json") if p.is_file()]
    return max(found, key=lambda p: p.stat().st_mtime) if found else None


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--change-ref", default="", help="The cap-evals-on-change run that started this run; empty: not a change run")
    p.add_argument("--manifests", required=True, help="/Volumes/<catalog>/cap_gateway/clients/changes")
    p.add_argument("--bundle-root", required=True, help="The evals bundle's deployed files (${workspace.file_path})")
    p.add_argument("--timeout-minutes", type=float, default=30)
    p.add_argument("--poll-seconds", type=float, default=30)
    a = p.parse_args()
    if not a.change_ref.strip():
        print("not a change run")
        return
    deadline = time.monotonic() + a.timeout_minutes * 60
    while True:
        # A second apply replaces the manifest (delete, then create), so a moment without one is possible: keep waiting.
        manifest = expected = None
        try:
            manifest = newest(Path(a.manifests))
            expected = json.loads(manifest.read_text()) if manifest else None
        except (OSError, ValueError):
            pass
        differ = mismatches(expected, Path(a.bundle_root)) if expected is not None else None
        if differ == []:
            print(f"deployed from the change in {manifest.name} ({len(expected)} files match)")
            return
        if time.monotonic() > deadline:
            if differ is None:
                raise RuntimeError(f"No readable change manifest in {a.manifests} after {a.timeout_minutes:g} minutes: has Terraform applied clients.tf?")
            raise RuntimeError(f"After {a.timeout_minutes:g} minutes, {len(differ)} of {len(expected)} files still differ from {manifest.name} "
                               f"(deploy the bundles from the change Terraform applied): {', '.join(differ[:10])}")
        print("waiting for a change manifest" if differ is None else
              f"waiting for the bundles' deploy: {len(differ)} of {len(expected)} files differ from {manifest.name}")
        time.sleep(a.poll_seconds)


if __name__ == "__main__":
    main()
