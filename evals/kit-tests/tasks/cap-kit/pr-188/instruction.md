After `cap-deploy`'s first `core` deploy creates the kit's seven schemas (`cap_gateway`, `cap_obs`, `cap_traces`, `cap_skills_beta`, `cap_skills_stable`, `cap_evals`, `cap_images`) owned by `cap-ci`, every subsequent `check` or `prepare` run of `ops/bootstrap.py` flags pre-flight check 3 as `FIX` because those schemas are present in the catalog.

Update `ops/bootstrap.py`:
- Define `KIT_SCHEMAS = ("cap_gateway", "cap_obs", "cap_traces", "cap_skills_beta", "cap_skills_stable", "cap_evals", "cap_images")` and `INSTALL_RECORD = ".cap-deploy/install.json"`.
- Add `kit_folder_of(inbox: Path, env: str, ci_app: str) -> str` reading `kit_folder: "<path>"` from `inbox / "config" / env / "kit.yaml"` if present, else defaulting to `f"/Workspace/Users/{ci_app}"`.
- Add `install_of(client, path: str, env: str) -> tuple[dict | None, str]` that exports `path` via `client.workspace.export(path, format=ExportFormat.AUTO)`, base64-decodes (`validate=True`) and JSON-parses it, validates that it is a dict with string `release` and `status` in `("started", "finished")`, and checks `record.get("environment") == env`; return `(None, reason)` for `NotFound`, other `DatabricksError` (class name only), malformed data, or mismatched environment.
- In `preflight(..., env="", record_at=None)`, when `ci_app` and `record_at` are set and any `KIT_SCHEMAS` owned by `ci_app` exist in `catalog`:
  - Call `install_of(client, record_at, env)`.
  - If a valid record for this environment exists, exclude those `cap-ci`-owned `KIT_SCHEMAS` from both check 3 schema lines (non-default schemas and `cap_*` count) and append an explanatory note naming the excluded schemas, record path, 12-char release prefix, and status.
  - Otherwise keep counting them and append a note explaining why they were counted (`why`).
- In `intake()`, pass `env` and `record_at` (derived via `kit_folder_of` when `cap-ci` is in `identities.json`) into `preflight()`.

The repository is in /app.
