# Fixture: a clone of the kit

`app/` is a frozen copy of the kit files an install's step 2 reads and writes, so the task doesn't depend on the live repository. The
Dockerfile turns it into a git repository with one commit tagged `base`, which the verifier diffs against.

Refresh it when `docs/quickstart.md` step 2, the `dev` folders it copies, the bundle targets or `.github/workflows/config-check.yml` change
in a way the skill relies on. From the repository root:

```bash
T=evals/harbor/tasks/components/kit-admin/install-files/environment/app
for p in README.md docs/quickstart.md docs/prerequisites.md docs/admin-playbook.md docs/gaps.md docs/harness-tiers.md docs/toolchain.md \
  config/dev policies bundles/core/databricks.yml bundles/core/resources bundles/telemetry/databricks.yml bundles/evals/databricks.yml \
  infra/terraform/workspace/env/dev.tfvars infra/terraform/workspace/variables.tf infra/terraform/workspace/README.md \
  .github/workflows/config-check.yml skills/README.md; do
  rm -rf "${T:?}/${p:?}"; mkdir -p "$T/$(dirname "$p")"; cp -R "$p" "$T/$p"
done
```

Then check the task again: the oracle (`solution/solve.sh`) must score 1 and the null agent 0. If step 2 changed, update `solve.sh` and
`tests/check_install.py` to match.
