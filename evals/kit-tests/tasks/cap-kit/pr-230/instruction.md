In `ops/bootstrap.py`, pre-flight check 6 checks whether a coding-agent config is already published in the workspace and currently always reports `"published: step 4 replaces it"` with an `INFO` outcome. On a re-run after this environment's install has finished, that warning misleads the admin into thinking they need to back up an unrelated config.

Update pre-flight check 6 in `ops/bootstrap.py` so that when a coding-agent config is published, it checks this environment's install record: if a valid finished install record exists for this environment, report `OK` instead of `INFO`; otherwise keep `INFO`, adding a parenthetical explanation whenever a non-qualifying or unreadable record was found.

## Interface
- **Module constant (`ops/bootstrap.py`):**
  - `OWN_CONFIG = "published: this install's, unless someone has published another since"`
- **Pre-flight check 6 `"coding-agent config: ..."` row:**
  - When no config is published: `"coding-agent config: none published"` (`OK`) and do not read the install record for check 6.
  - When a config is published and this environment has a valid finished install record (`status == "finished"`): `result == "OK"`, `fix == ""`, and exact detail:
    `f"coding-agent config: {OWN_CONFIG} (its record {record_at}: release {release[:12]}, finished {finished_at})"`
  - When a config is published and the install record does not qualify: `result == "INFO"`, keep the standard pre-flight fix text (`f"{fix} (Good: {good}.)"`), and set `detail` to:
    - no install record exists: exact `"coding-agent config: published: step 4 replaces it"` (no parenthetical note);
    - unfinished record (e.g. `status == "started"`, even with `terraform_apply_started_at` set): `"coding-agent config: published: step 4 replaces it (<record_at>: release <release[:12]>, <status>, not a finished install)"`;
    - record not valid for `cap-deploy`: `"coding-agent config: published: step 4 replaces it (<record_at> isn't a record cap-deploy reads)"`;
    - wrong environment / unreadable / malformed record: `"coding-agent config: published: step 4 replaces it (<why>)"` (naming `<record_at>`).

The repository is in /app.
