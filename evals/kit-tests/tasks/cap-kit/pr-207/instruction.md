`cap-deploy` (`ops/cap_kit_ops/deploy.py`) and the bootstrap notebook (`ops/bootstrap.py`) currently allow write modes (`bootstrap` and `remove`) to be invoked via one-time submits, which bypass the `cap-deploy-<env>` Job's `max_concurrent_runs: 1` serialization guard.

Update `ops/cap_kit_ops/deploy.py` and `ops/bootstrap.py`:
1. In `ops/cap_kit_ops/deploy.py`:
   - Change `--dry-run` and `--discard-history` to accept optional `"true"`/`"false"` values (`nargs="?"`, `const="true"`, `default="false"`, `choices=["true", "false"]`), converted to booleans on the parsed namespace, so the Job can pass `--dry-run={{job.parameters.dry_run}}` and `--discard-history={{job.parameters.discard_history}}`.
   - Add `--job-run` (`{{job.run_id}}`) and log `dry_run`, `discard_history`, and `job_run` in the `"start"` event.
   - Add `job_run_check(client, a) -> int` called in `main()` whenever `a.mode in ("bootstrap", "remove")` (not in `plan` mode):
     - Refuse if `--job-run` is missing or not ASCII digits (`[0-9]+`).
     - Paginate `/api/2.2/jobs/list` for `name=f"cap-deploy-{a.env}"` and keep only jobs tagged `cap_kit == "bootstrap"`; refuse unless there is exactly 1.
     - Fetch the job (`/api/2.2/jobs/get`) and run (`/api/2.2/jobs/runs/get`); on `DatabricksError`, refuse naming only the exception class.
     - Refuse if the run's `job_id` differs, if the job's `max_concurrent_runs != 1`, or if the run's state (`status.state` or `state.life_cycle_state`) is not `"RUNNING"`.
     - Refuse if the run's resolved `job_parameters` (`mode`, `dry_run`, `discard_history`) don't match this process's arguments, or if the job's literal task parameters (`--release-zip`, `--release`, `--env`, `--config`) don't match this process's CLI arguments.
     - In `remove` mode, also list active runs of the job and refuse if any other run is active or queued.
     - Emit a `job_run` event on success and return `job_id`.
   - At the end of a successful `remove` (after `remove_record`), call `queued_after(client, job_id, a.job_run)` to check if any other runs of the job queued while the removal ran and report them via a `queued_after` event (catching any exception by class name only so a read error never fails a completed removal).
2. In `ops/bootstrap.py`:
   - In `deploy_job(...)`, add job `parameters` for `mode` (default `"bootstrap"`), `dry_run` (default `"false"`), and `discard_history` (default `"false"`), and pass `--mode {{job.parameters.mode}}`, `--dry-run={{job.parameters.dry_run}}`, `--discard-history={{job.parameters.discard_history}}`, and `--job-run {{job.run_id}}` in the task parameters.
   - In `start_and_watch(...)`, inspect active runs' `job_parameters` (fetching `/api/2.2/jobs/runs/get` if absent on the list item); if any active/queued run has `mode == "remove"`, raise `Stop` instead of watching it as an install, distinguishing a dry run (`dry_run == "true"`) from an actual removal.

The repository is in /app.
