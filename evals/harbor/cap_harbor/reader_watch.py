"""One delayed, model-free check while any reader lease is outstanding.

The normal path signals cleanup immediately. The watch runs as cap-eval,
has no administrative rights, cannot open a lease and doesn't poll idle
workspaces. The daily retention sweep separately covers a stopped watch.
"""
import argparse
import sys
import time
from pathlib import Path

from databricks.sdk import WorkspaceClient
from databricks.sdk.service import jobs

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from cap_harbor import reader_policy as policy


def check(w, catalog, env):
    policy.live(w)
    policy.require(policy.KIT_CATALOG.fullmatch(catalog) and policy.ENV.fullmatch(env))
    path = policy.watch_folder(catalog)
    ticks = [entry.path for entry in w.files.list_directory_contents(path)
             if not entry.is_directory and entry.path == f"{path}/{entry.name}"
             and entry.name.endswith(".json") and policy.ID.fullmatch(entry.name[:-5])]
    pending = f"/Volumes/{catalog}/cap_ops/inputs/_studio_readers/{env}/pending"
    outstanding = []
    recover = False
    for item in w.files.list_directory_contents(pending):
        if not item.is_directory and item.name.endswith(".json") and policy.ID.fullmatch(item.name[:-5]):
            try:
                lease = policy.decode(policy.read(w, f"{pending}/{item.name}"))
                policy.require(type(lease["expires"]) is int)
                outstanding.append(lease["expires"])
            except Exception:
                outstanding.append(0)
                recover = True
                continue
            if lease.get("closing") or lease["expires"] <= time.time():
                recover = True
            else:
                # A normal measurement needs no second administrative run.
                # A cancellation, a finished Harbor task, or unavailable
                # status prompts the controller to check independently.
                try:
                    policy.live_task(policy.live_run(w, item.name[:-5]), preflight=lease["request"].get("preflight") is True)
                except Exception:
                    recover = True
    if outstanding:
        if max(outstanding) + 900 > time.time():
            policy.arm_watch(w, catalog)
        if recover:
            policy.write(w, f"{policy.inbox(catalog)}/sweep-{time.time_ns()}.json", {"version": 1})
    for path in ticks:
        w.files.delete(path)
    # Keep the unresolved item in the durable journal and alert the operator
    # instead of scheduling serverless work indefinitely.
    policy.require(not outstanding or min(outstanding) + 900 > time.time(), "cleanup")


def build_parser():
    p = argparse.ArgumentParser()
    for flag in ("run", "catalog", "env", "eval-id"):
        p.add_argument("--" + flag, required=True)
    return p


def main():
    args = build_parser().parse_args()
    w = WorkspaceClient(auth_type="runtime")
    run = policy.live_run(w, args.run)
    job = w.jobs.get(job_id=run.job_id)
    policy.require(job.settings.name == "cap-studio-reader-watch" and not run.job_parameters
                   and run.trigger == jobs.TriggerType.FILE_ARRIVAL
                   and job.run_as_user_name == w.current_user.me().user_name == args.eval_id)
    check(w, args.catalog, args.env)


if __name__ == "__main__":
    main()
