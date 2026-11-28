In `ops/bootstrap.py`, `prepare` currently accepts `confirm == "yes"` to approve coding-agent config changes and grants on a trace table outside the kit's catalog. Because Databricks widgets retain values between runs, a leftover `"yes"` silently approves unrelated changes in a subsequent run.

Update `ops/bootstrap.py`:
- Add `confirm_word(anchor: str, env: str, catalog: str, trace: str) -> str` returning:
  - `f"accept {anchor[:12]} for {env}"` when `trace` is empty or in `catalog`, or
  - `f"accept {anchor[:12]} for {env} and {trace}"` when `trace` is non-empty and its catalog (`trace.split(".")[0]`) differs from `catalog`.
- Thread `word = confirm_word(anchor, env, catalog, trace)` into `step1_access()` and `env_inputs()` in place of checking `confirm == "yes"`:
  - In `step1_access()`, grants on a trace table outside `catalog` require `confirm == word`; in `check` mode, the `"trace access"` `INFO` row tells the admin the exact word to type in `confirm`; when granted with `confirm == word`, append `f" (accepted by `{word}`)"` to the `DONE` row's detail.
  - In `env_inputs()`, coding-agent config changes require `typed == word`. Additionally, if `trace` is outside `catalog`, `kit.yaml` is not yet stored, and `step1_access` returned no remaining `waiting` grants (either because `cap-ci` already read the table or because `confirm == word` just completed the grants), require `typed == word` with a `"trace table outside"` row (`INFO` in check mode, `OK` when accepted, or added to `pending` when not accepted).
  - When `pending` is non-empty, halt with a `STOP` row telling the admin to type `` `{word}` `` in `confirm`; if `typed` is also non-empty, first add a `TODO` row `"confirm"` explaining that `confirm` holds `typed` which is not this run's word (specifically noting that `"yes"` counts for nothing when `typed == "yes"`).
  - In the `KEPT` row for stored input files that differ from rendered bytes, state that the file was edited or a widget changed since it was written.
  - Update the `confirm` widget label to ask for the word `prepare` or `reopen` shows rather than `"yes"`.

## Interface
- **Function (`ops/bootstrap.py`):**
  - `confirm_word(anchor: str, env: str, catalog: str, trace: str) -> str` returning `f"accept {anchor[:12]} for {env}"` when `trace` is empty or in `catalog`, or `f"accept {anchor[:12]} for {env} and {trace}"` when `trace` is outside `catalog`.
- **Exact row step names, results, and message phrases:**
  - Confirmation prompt text (used in `"trace access"`, `"config changes"`, and the `STOP` row): ``type `<word>` in confirm``.
  - Wrong/stale non-empty `confirm` value while pending: emit a `"confirm"` `TODO` row containing `` `<typed>` `` in `detail`, and containing `"a yes counts for nothing"` if and only if `typed == "yes"`.
  - Final `STOP` row `detail`: includes `"differs from dev's"` when config changes wait, `"is in another catalog"` when external-trace grants wait, and starts with `f"kit.yaml would name the trace table {trace}, which is outside"` when `kit.yaml` is unstored and `trace` is outside `catalog` with no waiting grants (omitting `"differs from dev's"` when config is already stored).
  - Accepted rows: `"config changes"` (`OK`) and `"trace table outside"` (`OK`) details start with ``f"confirmed by `{word}`: "``; each granted external-trace `"access <target>"` (`DONE`) detail ends with ``f"(accepted by `{word}`)"``.
  - `check` mode when `kit.yaml` is unstored and `trace` is outside `catalog`: `"trace table outside"` (`INFO`) with `` `<word>` `` in `detail`. Omit `"trace table outside"` once `kit.yaml` is stored or when `trace` is in `catalog`.

The repository is in /app.
