# Fixture: a clone of the kit

`app/` is a copy of the kit files an install's step 2 reads and writes, so the task builds from its own folder (a Dockerfile can't copy
from outside it). `fixture-paths.txt` lists them. The Dockerfile turns `app/` into a git repository with one commit tagged `base`, which
the verifier diffs against.

`.github/workflows/config-check.yml` fails a pull request whose fixture differs from the repository, so a change to the quickstart, the
`dev` folders, the bundle targets or the static checks also refreshes the copy the eval runs against. Refresh it from the repository root:

```bash
T=evals/harbor/tasks/components/kit-admin/install-files/environment
while read -r p; do
  rm -rf "${T:?}/app/${p:?}"; mkdir -p "$T/app/$(dirname "$p")"; cp -R "$p" "$T/app/$p"
done < "$T/fixture-paths.txt"
```

The copy of `infra/terraform/workspace/env/dev.tfvars` matches the repository's `*.tfvars` ignore rule, which exempts only the
top-level `env/` folder. It's tracked with `git add -f`, so a refresh updates it like any other file; a new `.tfvars` in the list needs
`git add -f` too, or CI's checkout won't have it (the fixture check then fails with "No such file or directory").

Then check the task again: the oracle (`solution/solve.sh`) must score 1 and the null agent 0. If step 2 changed, update `solve.sh` and
`tests/check_install.py` to match.
