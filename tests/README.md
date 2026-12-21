# Developer tests

Use a source checkout to run these suites. The standard release excludes this directory, internal evidence under
`docs/evidence/` and the optional benchmark corpus under `evals/kit-tests/`.

## Choose the affected suite

| Directory | What it checks | Run from the repository root |
| --- | --- | --- |
| `tests/admin/` | App, assistant, API and browser components | `(cd bundles/admin/app && pnpm install --frozen-lockfile && pnpm test)` |
| `tests/harbor/` | Evaluation tools, scoring and release packaging | `python -m pytest -q tests/harbor` |
| `tests/ops/` | Bootstrap, deployment, client configuration and approvals | `python -m pytest -q -o tmp_path_retention_policy=failed tests/ops` |
| `tests/terraform/` | Mock plans for account, workspace and child modules | Follow the mock plan steps below |

Use the pinned tools and clean environments in the matching workflows under `.github/workflows/`.
For a local edit, pass the affected test file to Vitest or pytest first. For example, run
`python -m pytest -q tests/harbor/test_jobs_argv_smoke.py` when changing the default arguments of an evaluation Job.
The operations workflow tests the notebook on Python 3.10 and deployment code on Python 3.12.
For pull requests with unchanged operations code, tests, release builder and operations workflow,
the second notebook run on 3.12 checks the SDK, rendered Terraform inputs, Unicode handling, installation
and recovery. Other pull requests, main and manual runs exercise the complete notebook suite on both versions.
Run Harbor and operations in separate Python 3.12 environments. The bootstrap compatibility run uses Python 3.10
with `python -m pytest -q -o tmp_path_retention_policy=failed tests/ops/test_bootstrap.py`.
For app tests that call Python, set `CAP_HARBOR_PYTHON` to the Harbor interpreter.
The app test commands link the installed app dependencies into `tests/admin/node_modules` locally. The link is ignored.
The app build needs only the deployed app directory.

## Terraform mock plans

Use a disposable source checkout without existing module-local test directories. Terraform 1.17 requires its test
directory to be under the module. The following copies are temporary and match the CI layout.

```bash
cp -R tests/terraform/account infra/terraform/account/tests
cases=tests/terraform/workspace
workspace=infra/terraform/workspace
mkdir "$workspace/tests"
cp "$cases"/*.tftest.hcl "$workspace/tests/"
cp -R "$cases/fixtures" "$workspace/tests/"
cp -R "$cases/modules/client-files" "$workspace/modules/client-files/tests"
cp -R "$cases/modules/bundle-vars" "$workspace/modules/bundle-vars/tests"

terraform -chdir=infra/terraform/account init -backend=false -lockfile=readonly
terraform -chdir=infra/terraform/account test
terraform -chdir="$workspace" init -backend=false -lockfile=readonly
terraform -chdir="$workspace" test -filter=tests/kit.tftest.hcl
terraform -chdir="$workspace" test -filter=tests/env_kit.tftest.hcl -var environment=dev
terraform -chdir="$workspace/modules/client-files" init -backend=false
terraform -chdir="$workspace/modules/client-files" test
terraform -chdir="$workspace/modules/bundle-vars" init -backend=false
terraform -chdir="$workspace/modules/bundle-vars" test
```

## Packaging boundaries

- Keep the development-only benchmark examples at `evals/kit-tests/`. Their archived repositories, relative suite
  paths and hidden graders are part of the benchmark definitions. The dev bundle requests them with `--kit-tests`.
- For an offline development archive, use
  `python3 evals/harbor/build_wheel.py --write-release /tmp/kit-dev.zip --kit-tests`.
  The development archive has its own manifest digest. Publish only the standard release.
- Keep runtime graders with their tasks. Removing a nested `tests/` from a task or template changes what the evaluation measures.
- A developer-test-only edit leaves the eval wheel unchanged. A release still records the exact commit, so a new commit
  changes the release manifest even when its runtime files are identical.
