In `ops/bootstrap.py`, pre-flight check 6 checks whether a coding-agent config is already published in the workspace and currently always reports `"published: step 4 replaces it"` with an `INFO` outcome. On a re-run after this environment's install has finished, that warning misleads the admin into thinking they need to back up an unrelated config.

Update pre-flight check 6 in `ops/bootstrap.py`:
- When no coding-agent config is published, keep `"none published"` (`OK`).
- When a coding-agent config is published and `cap-ci` (`ci_app`) and the install record path (`record_at`) are known, read this environment's install record with `install_of(client, record_at, env)`:
  - If the record is valid for `cap-deploy` (`cap_deploys_record(record)`) and its `status` is `"finished"`, report `OK` with the message starting with `"published: this install's, unless someone has published another since"` and naming the record path, 12-character release prefix, and `finished_at` timestamp.
  - If a record exists but is not one `cap-deploy` reads, or is not finished (for example `status == "started"`, even if `terraform_apply_started_at` is set), keep `INFO` with `"published: step 4 replaces it"` and append a parenthetical note explaining why the record didn't qualify (naming the record path, 12-character release prefix, and status when present).
  - If `install_of` returns no record because no install record exists (`NO_RECORD`), keep the plain `"published: step 4 replaces it"` (`INFO`) without extra noise; if reading the record failed or it belonged to another environment or was malformed, append that reason in parentheses and keep `INFO`.

The repository is in /app.
