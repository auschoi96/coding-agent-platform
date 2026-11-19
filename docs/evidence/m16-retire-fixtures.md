# M16 PR-D: the admin skill's fixture evals are retired (2026-11-19)

Decision 11 of M16 (`docs/plan.md`). The two unattended component evals of the `kit-admin` skill ran against copies of the kit's own files:
- `kit-admin/install-files`: 21 listed paths, among them the README, the adopter docs, `config/dev`, the policies and the bundle targets;
- `kit-evals/build-suite`: 12 listed paths, among them `gate.py`, `jobs.yml`, `on_change.yml` and `.agents/skills`.

Config-check's `kit-fixture` step failed any pull request whose copies differed from the repository. So a docs or bundle edit had to
refresh them in the same pull request: PR #138 touched 16 fixture files out of its 33. They also graded a file the agent wrote, not the
conversation, which the clean-room installs showed is where the skill fails (the simulated-admin harness in `~/.cap-dev/tmp/convo-test/`
found what they missed).

## What's removed
- `evals/kit-tests/tasks/components/kit-admin/` and `kit-evals/`, and their suites `evals/kit-tests/suites/components/kit-admin.yaml`
  and `kit-evals.yaml`.
- From `config-check.yml`:
  - the `kit-fixture` step;
  - the path triggers that existed only for the fixtures. The remaining triggers are what its other steps read: `docs/toolchain.md`
    and `docs/quickstart.md` (the pin step), the three bundle files `bundles/{admin,telemetry,evals}/databricks.yml` (the bundle-targets
    step), and now every workflow file (`.github/workflows/**`), whose `databricks/setup-cli` commits the upstream pin step checks; before
    this PR only `config-check.yml` itself was listed;
  - the comments about the kit-admin grader skipping the upstream step.
- `.agents/skills` from the dev wheel (`build_wheel.py` `KIT_TEST_ROOTS`): only these two evals used it (`skills=.agents/skills`).
- The fixture text in `kit-admin/install.md` (its local config-check loop no longer skips a step), in the admin playbook (section 6)
  and in the README's admin-skill row.

## What stays
- The other component tasks, `mcp-sql` and `release-notes`, and the simulated-user spike suite (`suites/spikes/simulated-user.yaml`).
- The `kit-admin` skill itself.

**The `kit-admin` skill has no CI eval until M16 Phase 6**, when a Harbor simulated-user eval of the skill in conversation replaces these.
Until then the simulated-admin harness, run by hand, is its only test.

## Checks (local)
- `git grep` finds `install-files`, `build-suite`, `fixture-paths`, `kit-fixture` and `kit-evals` nowhere outside `docs/evidence/`.
- Every offline config-check step passes on this branch: model services, skill entry points, MCP servers and skills, model lists,
  bundle targets, client pins. The upstream pin step needs the network, so CI runs it.
- `build_wheel.py --kit-tests` builds. The tree holds 258 files: no `.agents/` file and no `components/kit-*` task.
