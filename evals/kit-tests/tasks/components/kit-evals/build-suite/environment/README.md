# The task's environment

- `stubs/databricks` stands in for the admin's Databricks CLI (installed on `PATH`). It answers like an installed `prod` environment whose
  eval Jobs run the default suite, with no gate rows for a suite of the admin's own, and records every call to `/app/.kit-cli/calls.jsonl`
  (kept out of `git status`), which the verifier reads. A write is recorded and answered with an empty success, so an attempted write
  shows in the log.
- `cap-values.sh` is the installed environment's values file, with the three keys the kit-admin skill adds.
- `acme-billing/` holds six tasks from an imaginary private billing service (three features, three bug fixes), as the task-from-pr skill
  writes them; the image puts them at `evals/harbor/tasks/acme-billing/`. They're never run: the task is about the suite around them.
- `prod-target.yml` is the `prod` target install step 2 added to `bundles/evals/databricks.yml`; the image appends it.

## Fixture: a clone of the kit

`app/` is a copy of the kit files the skill reads and edits; `fixture-paths.txt` lists them. config-check fails a pull request whose copy
differs from the repository. Refresh it from the repository root as the kit-admin task's `environment/README.md` says, with this task's
folder:

```bash
T=evals/kit-tests/tasks/components/kit-evals/build-suite/environment
while read -r p; do
  rm -rf "${T:?}/app/${p:?}"; mkdir -p "$T/app/$(dirname "$p")"; cp -R "$p" "$T/app/$p"
done < "$T/fixture-paths.txt"
```

Then check the task again: the oracle (`solution/solve.sh`) must score 1 and the null agent 0.
