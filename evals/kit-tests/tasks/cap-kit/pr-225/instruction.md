In `ops/bootstrap.py`, workspace-mode installs currently do not produce the environment-specific developer onboarding pages (`docs/developers.md` and `docs/developer-machine.md` from the verified release).

Update `ops/bootstrap.py` so a finished `install` run writes both per-environment developer onboarding pages from the verified release into `<inbox>/developers/` (overwriting them on re-install; never into `config/<env>/` and never on `prepare` or `check`), keeps the page text out of `main()`'s returned JSON, and records a `"developer page"` row (turning write errors into a non-stopping `FIX` row).

## Interface
- **Files and modes (`ops/bootstrap.py`):**
  - Only `install` mode creates `<inbox>/developers/` and writes `developers-<env>.md` and `developer-machine-<env>.md` (`prepare` and `check` must not create `<inbox>/developers/`).
  - `developers-<env>.md` must match quickstart step 8's `sed` substitution (`<workspace URL>` -> host without trailing `/`, `<catalog>` -> catalog, `<env>` -> env); `developer-machine-<env>.md` is copied verbatim from `docs/developer-machine.md`.
  - `main()`'s returned exit JSON dict must not contain the key `"developer_pages"`.
- **Step name, order, and row fields:**
  - Emit step `"developer page"` at the end of `install`, immediately after `"secret expiry"`.
  - On success: `result == "INFO"`, `row["detail"]` contains `f"<inbox>/developers/developers-{env}.md"` (the written path), and `row["fix"]` (not `row["detail"]`) contains `f"--host {host} "` (the developer login and installer command).
  - On `OSError`: `result == "FIX"` without stopping the run (`"stopped"` absent; `"install record"` remains `"OK"`).

The repository is in /app.
