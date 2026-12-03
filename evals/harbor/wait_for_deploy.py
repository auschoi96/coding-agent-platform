"""A change run's deploy check: the eval Jobs must run what the change deployed, not the setup from before it.

cap-evals-on-change starts the eval Jobs when Terraform writes a new change manifest (infra/terraform/workspace/clients.tf), but the trials
take the policy tier, the harness versions and the model services from the evals bundle's wheel (evals/harbor/build_wheel.py), which deploys
separately and may not have finished. The manifest lists the md5 of every repository file the trials depend on, and the wheel carries those
files in cap_kit_evals/tree.zip. A run uses the wheel its Job named when the run started, so waiting inside an eval run can't pick up a later
deploy. A key `clients:<path>` is a file the trials read from the clients volume at run time (the Claude Code drop-ins developers install),
compared with the volume's copy, which Terraform writes before the manifest. Two modes:
- --jobs (cap-evals-on-change's first task, as cap-ci): wait until the wheel each eval Job names now matches the newest manifest, read from
  the volume, then let the Job start them. bundles/core deploys before bundles/evals (bundles.yml, and the quickstart's order), so matching
  model services files mean both are deployed.
- --bundle-root (the eval Jobs' deploy_check): compare the installed copy (@kit) with the newest manifest once, and fail on a difference.
Not a change run (empty --change-ref): nothing to check.
"""

import argparse
import hashlib
import io
import json
import time
import zipfile
from pathlib import Path

TREE = "cap_kit_evals/tree.zip"
# A manifest key for a file the trials read from the clients volume (its path there), not from the wheel.
PUBLISHED = "clients:"


def mismatches(manifest: dict[str, str], read) -> list[str]:
    """The manifest's paths whose copy (read(path) -> bytes, or None when missing) is missing or has another md5."""
    differ = []
    for rel, md5 in sorted(manifest.items()):
        data = read(rel)
        if data is None or hashlib.md5(data).hexdigest() != md5:
            differ.append(rel)
    return differ


def from_dir(root: Path):
    return lambda rel: (root / rel).read_bytes() if (root / rel).is_file() else None


def with_published(installed, clients_root: Path):
    """read(key) for a manifest key: a clients: key from the clients volume, any other from the installed copy (installed(path))."""
    published = from_dir(clients_root)
    return lambda key: published(key.removeprefix(PUBLISHED)) if key.startswith(PUBLISHED) else installed(key)


def from_wheel(wheel: Path):
    """The repository files in a cap_kit_evals wheel (its cap_kit_evals/tree.zip, by repository path)."""
    with zipfile.ZipFile(wheel) as z, zipfile.ZipFile(io.BytesIO(z.read(TREE))) as tree:
        files = {n: tree.read(n) for n in tree.namelist() if not n.endswith("/")}
    return files.get


def newest(folder: Path) -> Path | None:
    found = [p for p in folder.glob("*.json") if p.is_file()]
    return max(found, key=lambda p: p.stat().st_mtime) if found else None


def read_manifest(folder: Path) -> tuple[Path | None, dict | None]:
    # A second apply replaces the manifest (delete, then create), so a moment without one is possible.
    try:
        manifest = newest(folder)
        return manifest, json.loads(manifest.read_text()) if manifest else None
    except (OSError, ValueError):
        return None, None


def job_wheels(job_ids: list[int]) -> dict[int, Path]:
    """The cap_kit_evals wheel each Job's environments name now (a /Volumes path)."""
    from databricks.sdk import WorkspaceClient

    w = WorkspaceClient()
    wheels = {}
    for job_id in job_ids:
        deps = [d for env in (w.jobs.get(job_id).settings.environments or []) for d in (env.spec.dependencies or [])]
        names = sorted({d for d in deps if Path(d).name.startswith("cap_kit_evals-") and d.endswith(".whl")})
        if len(names) != 1:
            raise RuntimeError(f"Job {job_id} names {len(names)} cap_kit_evals wheels in its environments, not 1: {names}")
        wheels[job_id] = Path(names[0])
    return wheels


def check_installed(a) -> None:
    manifest, expected = read_manifest(Path(a.manifests))
    if expected is None:
        raise RuntimeError(f"No readable change manifest in {a.manifests}: has Terraform applied clients.tf?")
    differ = mismatches(expected, with_published(from_dir(Path(a.bundle_root)), Path(a.manifests).parent))
    if differ:
        raise RuntimeError(f"{len(differ)} of {len(expected)} files differ from {manifest.name}: this run started from an evals deploy "
                           f"older than the change (cap-evals-on-change waits for the deploy first): {', '.join(differ[:10])}")
    print(f"deployed from the change in {manifest.name} ({len(expected)} files match)")


def _emit_suite_plan(a, changed_paths: list[str]) -> dict[str, str]:
    import sys

    code_dir = Path(a.code_dir).resolve()
    if str(code_dir) not in sys.path:
        sys.path.insert(0, str(code_dir))
    from cap_harbor.measurement_group import resolve_on_change_suites

    plan = resolve_on_change_suites(
        code_dir,
        env=a.env,
        changed_paths=changed_paths,
        default_suite=a.eval_suite,
        guard_suite=a.guard_suite or a.eval_suite,
    )
    print(f"on_change suite plan: {json.dumps(plan, sort_keys=True)}")
    try:
        from pyspark.dbutils import DBUtils
        from pyspark.sql import SparkSession

        dbutils = DBUtils(SparkSession.builder.getOrCreate())
        for key, val in plan.items():
            dbutils.jobs.taskValues.set(key=key, value=val)
    except Exception:
        # Local test / non-Databricks runtime: taskValues unavailable; plan is still returned and printed.
        pass
    return plan


def wait_for_jobs(a) -> list[str]:
    job_ids = [int(j) for j in a.jobs.split(",") if j.strip()]
    deadline = time.monotonic() + a.timeout_minutes * 60
    while True:
        manifest, expected = read_manifest(Path(a.manifests))
        differ = None
        if expected is not None:
            differ = {}
            try:
                wheels = job_wheels(job_ids)
            except Exception as e:  # one failed API call shouldn't end the wait (the task has no retries)
                if time.monotonic() > deadline:
                    raise
                print(f"reading the eval Jobs failed, retrying: {e}")
                time.sleep(a.poll_seconds)
                continue
            for job_id, wheel in wheels.items():
                try:
                    if d := mismatches(expected, with_published(from_wheel(wheel), Path(a.manifests).parent)):
                        differ[job_id] = d
                except (OSError, zipfile.BadZipFile) as e:
                    differ[job_id] = [f"{wheel}: {e}"]
        if differ == {}:
            print(f"the eval Jobs' wheels match the change in {manifest.name} ({len(expected)} files)")
            return sorted(expected.keys())
        if time.monotonic() > deadline:
            if differ is None:
                raise RuntimeError(f"No readable change manifest in {a.manifests} after {a.timeout_minutes:g} minutes: has Terraform applied clients.tf?")
            raise RuntimeError(f"After {a.timeout_minutes:g} minutes, the eval Jobs' wheels still differ from {manifest.name} (deploy bundles/evals "
                               f"from the change Terraform applied): " + "; ".join(f"Job {j}: {', '.join(d[:5])}" for j, d in differ.items()))
        print("waiting for a change manifest" if differ is None else
              f"waiting for the evals deploy: {sum(map(len, differ.values()))} files differ from {manifest.name}")
        time.sleep(a.poll_seconds)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--change-ref", default="", help="The cap-evals-on-change run that started this run; empty: not a change run")
    p.add_argument("--manifests", required=True, help="/Volumes/<catalog>/cap_gateway/clients/changes (its parent is the clients volume)")
    where = p.add_mutually_exclusive_group(required=True)
    where.add_argument("--bundle-root", help="The installed copy of the repository files (@kit): compare once")
    where.add_argument("--jobs", help="Comma-separated eval Job IDs: wait until the wheel each names matches")
    p.add_argument("--timeout-minutes", type=float, default=30)
    p.add_argument("--poll-seconds", type=float, default=30)
    p.add_argument("--code-dir", default="", help="evals/harbor path for E8 on-change multi-suite resolution")
    p.add_argument("--env", default="", help="Kit environment name for E8 suite resolution")
    p.add_argument("--eval-suite", default="suites/calibrated.yaml")
    p.add_argument("--guard-suite", default="")
    p.add_argument("--emit-suite-plan", action="store_true", help="Emit E8 value_suite/guard_suite/targeted_suite task values")
    a = p.parse_args()
    if not a.change_ref.strip():
        print("not a change run")
        return
    if a.jobs:
        changed = wait_for_jobs(a)
        if a.emit_suite_plan and a.code_dir and a.env:
            _emit_suite_plan(a, changed)
    else:
        check_installed(a)


if __name__ == "__main__":
    main()
