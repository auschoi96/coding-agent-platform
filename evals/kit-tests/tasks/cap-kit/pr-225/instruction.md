In `ops/bootstrap.py`, workspace-mode installs currently do not produce the environment-specific developer onboarding pages (`docs/developers.md` and `docs/developer-machine.md` from the verified release).

Update `ops/bootstrap.py` so that:
- While the verified release is unpacked during `intake()`, render the developer pages from the release's `docs/developers.md` (replacing `<workspace URL>` with the workspace host stripped of trailing `/`, `<catalog>` with the kit catalog, and `<env>` with the environment name) and `docs/developer-machine.md` (unmodified) as per-environment filenames `developers-<env>.md` and `developer-machine-<env>.md`.
- Keep the rendered page text out of `main()`'s returned exit JSON dict (only `install` writes them to disk; other modes do not).
- At the end of `install_job()` (after the install record is verified finished), write both files into `<inbox>/developers/` (rewriting them on each install so they match the installed release; never into `config/<env>/`), and record an `INFO` step row `"developer page"` that tells the admin where both files are and includes the workspace login command (`databricks auth login --host <host> --profile coding-agents`) and `/Volumes/<catalog>/cap_gateway/clients/clients/install.sh`.
- If writing the developer pages raises an `OSError`, record a `FIX` step row `"developer page"` naming the error class and folder, and do not turn a finished install into a `STOP`.

The repository is in /app.
