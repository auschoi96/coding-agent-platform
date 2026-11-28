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

## Interface
- **Constants and helpers (`ops/bootstrap.py`):**
  - `KIT_SCHEMAS = ("cap_gateway", "cap_obs", "cap_traces", "cap_skills_beta", "cap_skills_stable", "cap_evals", "cap_images")`
  - `INSTALL_RECORD = ".cap-deploy/install.json"`
  - `kit_folder_of(inbox: Path, env: str, ci_app: str) -> str`
  - `install_of(client, path: str, env: str) -> tuple[dict | None, str]`
- **Check 3 row detail format (both the non-default schemas line and the `cap_*` count line):**
  - Only read the install record when `ci_app` and `record_at` are set, schema listing succeeded, and `ci_app` owns at least one schema in `KIT_SCHEMAS`. Otherwise do not call `workspace.export` and do not append a parenthetical note.
  - When the record is valid for `env`, exclude those `cap-ci`-owned `KIT_SCHEMAS` and append to both lines:
    `" (left out as this install's, cap-ci's: <sorted comma-space schema names>; its record <record_at>: release <release[:12]>, <status>)"`
  - When the record is missing, unreadable, malformed, or for another environment, keep those schemas counted and append to both lines:
    `" (cap-ci's <sorted comma-space schema names> counted: <why>)"` where `<why>` names `<record_at>` and uses:
    - missing: `"no install record at <record_at>"`
    - wrong environment: `"<record_at> is environment <other>'s install record, not <env>'s"`
    - SDK read error: `"<record_at> can't be read (<ErrorClass>)"` (exception class only, never response body)
    - invalid base64, JSON, required fields, or status outside `("started", "finished")`: `"<record_at> isn't an install record"`

The repository is in /app.
