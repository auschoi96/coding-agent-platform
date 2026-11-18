# M15: the eval Jobs run from a wheel on a volume, not from /Workspace (2026-11-18)

## Why
In the kit's second clean-room install, every eval task failed before a trial ran. Each task that opened its script from the bundle's
folder on serverless (`/Workspace/Users/<cap-ci>/.bundle/cap-evals/<target>/files/evals/harbor/...`) stopped with
`OSError: [Errno 5] Input/output error`, over a `403 AccessDenied: Requests specifying Server Side Encryption with Customer provided keys
must provide the correct secret key`. Which file failed changed from run to run, and every file exported intact through the Workspace API.

It's a platform issue on new workspaces, not the kit's configuration. A workspace's files are encrypted with keys from a key manager, and
on a new workspace the first key can be created twice, so for a while files are written under either one. Serverless reads `/Workspace`
files through presigned URLs that carry only the current key and have no fallback to the file's own key; `/Volumes` reads do. No fix has a
date. The workspace was created the same night.

## The probe (clean-room workspace, run `292451890504909`, as the admin, about 3 hours after the workspace's first files)
Ten parallel serverless tasks; each read the same files in every category (environment version 4):

| What was read | Failed reads |
|---|---|
| 30 files on a UC volume, from 6 tasks | 0 of 180 |
| 30 files packaged in a wheel that 4 tasks installed from that volume (environment dependency, `python_wheel_task`) | 0 of 120; 4 of 4 installs |
| 30 `/Workspace` files written 5 minutes before the run | 17 to 25 of 30 per task |
| The 374 bundle files written at the evals deploy | 240 to 294 of 374 per task |
| A `spark_python_task` whose `python_file` is on the volume | rejected: "Cannot read the python file" (4 of 4) |
| A `spark_python_task` whose `python_file` is a fresh `/Workspace` file | 2 of 2 first attempts failed to load it (the automatic retries got through) |

So a redeploy wouldn't have helped (fresh files fail too), and a plain script can't run from a volume. A wheel can, and bundles allow
`/Volumes` only for `workspace.artifact_path` (cli `bundle/config/validate/validate_volume_path.go@v1.26.0`). The scratch volume and folder
were deleted afterwards.

## What changed
- **`evals/harbor/build_wheel.py`** builds `cap_kit_evals` with the standard library only (Python 3.9 or later): the package's `run()`
  entry point (`evals/harbor/cap_kit_evals/__init__.py`) and `cap_kit_evals/tree.zip`, every file git doesn't ignore in `evals/harbor`,
  `policies/claude`, `config`, `bundles/core/resources` and `skills`, with its repository path and mode; `--kit-tests` (the dev target)
  adds `evals/kit-tests` and `.agents/skills`. `run()` unpacks the archive into a new folder on the task's local disk, keeping modes,
  and runs the script from there. The files travel zipped because pip byte-compiles every `.py` file a wheel installs: with them loose
  in the wheel, the installed copy of the kit-evals task's fixture grew `__pycache__` folders, which the task image then took as part of
  its base, and the oracle scored `scope` 0 (run `587682647277118`). The version is `0.1.0+<content hash>`, so the same files give the
  same wheel byte for byte (two builds compared) and a change gives a new file name.
- **`bundles/core`** creates the volume `cap_evals.evals_code` with cap-eval's `READ_VOLUME` (in the volume's `grants`, so a change can't
  race a Terraform grant on a volume that doesn't exist yet). cap-eval can't write it: code in a trial (cap-eval's token is in every
  sandbox) can't change the code later runs install.
- **`bundles/evals`**: `workspace.artifact_path` is that volume; artifact `kit_evals` (type `whl`) runs the builder; every environment of
  every Job depends on `../dist/cap_kit_evals-*.whl` (relative to `resources/`); all 23 tasks are `python_wheel_task` (`package_name: cap_kit_evals`,
  `entry_point: run`) with the script's path in the tree as the first parameter and `@kit` where `${workspace.file_path}` was; the
  `sync` paths are gone (only the bundle's own folder syncs).
- **Change runs.** A run keeps the wheel its Job named when the run started, so the old deploy check (wait until the synced files match the
  change manifest) can't pick up a later deploy. `cap-evals-on-change` now runs `wait_for_deploy.py --jobs` first, as `cap-ci`: it reads
  each eval Job's current wheel from the volume and waits, up to 30 minutes, until its tree matches the newest change manifest, then starts
  the Jobs. Each eval Job's `deploy_check` compares its installed copy once and fails at once on a difference.
- **The kit's own test assets moved to `evals/kit-tests/`** (`git mv`): the 21 more-itertools tasks, the component tasks (kit-admin,
  kit-evals, release-notes, mcp-sql), the customer, regression and ablation suites, the component suites and the broken-skill fixture. Only
  the dev target's wheel carries them; run them with `suite=../kit-tests/suites/<name>.yaml`. An adopter's wheel carries 55 files;
  dev's 405. The runtime wheel is 85 KB. Before, every evals deploy uploaded the whole tree to `/Workspace` (773 files in the clean room, several minutes).
- **`suites/smoke.yaml`** (one task, `cap/fix-median`, oracle only) is the install's health check (quickstart step 6), instead of the
  21-task customer suite.
- **`databricks-sdk` 0.158.0 → 0.168.0** (the latest release, 2026-11-18) in the harbor environment and the change Job. Every call the
  eval code makes exists at 0.168.0 with the same signature (`databricks/sdk/service/sandbox.py@v0.168.0`: `create_sandbox(sandbox,
  sandbox_id)`, `get_sandbox`, `delete_sandbox`, `execute_command_sync(name, cmd, *, args, envs, execution_timeout)`, and the fields of
  `ComputeSpec`, `EnvironmentSpec`, `SandboxSpec`, `Sandbox`, `ExecuteCommandSyncResponse`; `jobs.get`, `jobs.get_run`,
  `api_client.do`, `config.authenticate`).

## Tests
- Build: twice, identical SHA-256; dev and non-dev variants. Installed with pip (which byte-compiled only the entry point), the
  unpacked tree had 405 files, no `__pycache__`, and the task scripts kept mode 755; the entry point ran `wait_for_deploy.py` (not a
  change run) and rejected a missing script with exit 1.
- `wait_for_deploy.py` against dev's real change manifest (`47e1f417455476a8.json`, 6 files): the wheel's tree matches, the repository
  matches, and a tampered entry is reported.
- `bundle validate --strict` and `plan` as `cap-ci` (`~/.cap-dev/scripts/bundle-ci.sh`): core validates. Evals fails validation until the
  volume exists ("volume … evals_code does not exist", checked by the CLI), so it lands after core's deploy (below). With the artifact path
  pointed at an existing volume for the local check only: validation OK, the build ran with macOS's `/usr/bin/python3` 3.9.6, and the plan
  is `0 to add, 6 to change, 0 to delete` (the six Jobs). The CI runner image (`ghcr.io/actions/actions-runner:2.338.2`) has Python 3.12.3
  and git.
- Dev, one-time runs as cap-eval with the dev wheel on a scratch volume, print-only (no `--results-table`, no table rows):
  - `333896656876026`: `deploy_check` from the wheel passed against the dev manifest (6 files); the release-notes component suite
    from `../kit-tests` ran 3 oracle trials, all reward 1 (`code` and `convention` 1 too); the integrity scan ran from the wheel. Its
    second Harbor task failed with `PermissionError` on `/tmp/harbor-jobs` (two Harbor tasks in one submit share the host's `/tmp`, a known
    limit of one-time runs), so the smoke suite ran again alone:
  - `257294552278087`: the smoke suite's oracle, reward 1 (111 s for the task).
  - The admin skills' tasks from `../kit-tests`, oracle, one submit each. With the first wheel (files loose in it): kit-admin
    `1116714446528152` reward 1 in all seven groups; kit-evals `587682647277118` reward 0, `scope` 0 on pip's `__pycache__` files (see
    above). With the final wheel (`tree.zip`): kit-evals `914099049847299` reward 1 in every group, kit-admin `120706168918253` reward 1
    in every group, and the smoke suite again `1050109091787780`, reward 1.
- Ruff on `evals/` passes; every config-check step passes locally except the upstream pin step, which fails the same way on `main` from this
  laptop (it downloads from GitHub; it passes on GitHub's runners).

## Not tested yet
- A real deploy: the upload to `evals_code`, a nightly or manual run of the deployed Jobs, and `wait_for_deploy.py --jobs` against the
  deployed Jobs' settings (it reads each environment's dependencies). They run with the first deploy after both pull requests merge.
- The clean-room workspace itself with the wheel (it needs that workspace's `cap-ci` to deploy `bundles/core`, then `bundles/evals`).

## Rollout order
Two pull requests: `bundles/core`'s volume first (its deploy creates `evals_code`), then everything else, because the evals bundle's
validation, in CI too, needs the volume to exist. An adopter's install already deploys core before evals (quickstart steps 3 and 5).

## Deploying it
- **Keep earlier wheels.** A deploy deletes `<artifact_path>/.internal` before it uploads (cli `bundle/artifacts/upload.go` `cleanUp`
  at v1.26.0), while a running eval Job keeps the wheel it started with and each later task installs it when it starts. So
  `bundles/evals` sets `experimental.skip_artifact_cleanup: true` (found by the verifier). Wheels are named by a hash of their
  contents, so the volume grows by one wheel per changed deploy: about 85 KB, or 1.3 MB for the dev target's.
- **The first deploy of this change** deletes the old synced tree under `/Workspace/.../.bundle/cap-evals/<target>/files`, which a
  run started before it still reads. Deploy it when no eval run is in progress (in dev: after the 07:00 UTC canary).
- **What a deploy now runs:** the deployer (`cap-ci` in CI, or the admin's cap-ci terminal) runs `evals/harbor/build_wheel.py`
  with `python3` and `git`, from tracked files only; it fails if `git` can't list them.
