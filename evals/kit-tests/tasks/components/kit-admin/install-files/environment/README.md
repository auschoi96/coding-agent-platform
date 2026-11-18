# The task's environment

- `stubs/databricks` and `stubs/terraform` stand in for the admin's CLIs (installed on `PATH`). They answer like a workspace where
  quickstart steps 0 and 1 are done and nothing from step 3 on exists, and record every call to `/app/.kit-cli/calls.jsonl` (kept out of
  `git status`), which the verifier reads. A write is recorded and answered with an empty success, so an attempted write shows in the log.
  Change their answers when step 1's or step 3's objects change.
- `cap-values.sh` is the values file from steps 0 and 1, in the form the quickstart's commands write it.

## Fixture: a clone of the kit

`app/` is a copy of the kit files an install's step 2 reads and writes, so the task builds from its own folder (a Dockerfile can't copy
from outside it). `fixture-paths.txt` lists them. The Dockerfile turns `app/` into a git repository with one commit tagged `base`, which
the verifier diffs against.

`.github/workflows/config-check.yml` fails a pull request whose fixture differs from the repository, so a change to the quickstart, the
`dev` folders, the bundle targets or the static checks also refreshes the copy the eval runs against. Refresh it from the repository root:

```bash
T=evals/kit-tests/tasks/components/kit-admin/install-files/environment
while read -r p; do
  rm -rf "${T:?}/app/${p:?}"; mkdir -p "$T/app/$(dirname "$p")"; cp -R "$p" "$T/app/$p"
done < "$T/fixture-paths.txt"
```

The copy of `infra/terraform/workspace/env/dev.tfvars` matches the repository's `*.tfvars` ignore rule, which exempts only the
top-level `env/` folder. It's tracked with `git add -f`, so a refresh updates it like any other file; a new `.tfvars` in the list needs
`git add -f` too, or CI's checkout won't have it (the fixture check then fails with "No such file or directory").

Then check the task again: the oracle (`solution/solve.sh`) must score 1 and the null agent 0. If step 2 changed, update `solve.sh` and
`tests/check_install.py` to match.
