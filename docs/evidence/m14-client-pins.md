# Evidence: one file pins what developer machines run (2026-11-14)

Goal: the admin decides in one place which versions of `ug`, Claude Code, Codex and the Databricks CLI developer machines get, and
every other copy of those versions follows it. This step adds the file and the check; nothing installs from the file yet.

Sources: `ug` at `5f72236` (v0.2.1), `83d9e3b` and `41eb5b5` (local snapshots, plus `raw.githubusercontent.com` at `83d9e3b`);
`databricks/setup-cli` at `9625fdd`; the repository at `5e6bbb8`.

## Before
The versions were copied by hand, with no check that the copies agreed:

| Version | Copies |
|---|---|
| Claude Code 2.1.312 | `bundles/evals/databricks.yml`, `clients/Dockerfile`, `evals/harbor/harbor_job.py` (`--agent-version` default), `docs/toolchain.md` |
| Codex 0.166.0 | `bundles/evals/databricks.yml`, `clients/Dockerfile`, `docs/toolchain.md` |
| `ug` | two versions: v0.2.1 (`clients/Dockerfile`, quickstart step 8 without MDM, `docs/toolchain.md`) and `83d9e3b` (quickstart step 8 with MDM) |
| Databricks CLI 1.23.0 | `clients/Dockerfile` (through the setup-cli commit), `docs/toolchain.md` |

The coding-agent config has no version fields (`default_agent`, `enabled_agents` with models, `mcp_servers`), so the versions can't
travel with it.

## What the source says
- **`ug` upgrades what's below its minimum.** At all three commits: `MINIMUM_CLAUDE_VERSION = (2, 1, 290)` (`agents/claude.py`),
  `MINIMUM_CODEX_VERSION = (0, 145, 0)` (`agents/codex.py`), `MIN_DATABRICKS_CLI_VERSION = (1, 0, 0)` and
  `SKILLS_MCP_MIN_DATABRICKS_CLI_VERSION = (1, 11, 0)` (`databricks.py`), `CUSTOM_OAUTH_CLI_MIN_VERSION = (1, 17, 0)`
  (`custom_oauth.py`). From `83d9e3b` on, also `MINIMUM_SMART_ROUTING_CODEX_VERSION = (0, 164, 0)`; v0.2.1 doesn't have it.
- **v0.2.1 is an annotated tag:** `git ls-remote` gives `a11d886` for `refs/tags/v0.2.1` and `5f72236` for `refs/tags/v0.2.1^{}`.
- **setup-cli `9625fdd` installs 1.23.0:** its `install.sh` sets `VERSION="1.23.0"`.
- **`macos-provision.sh` is written for Jamf Pro** (`$4` to `$6`); `ug`'s `scripts/mdm/macos-setup.md` (`41eb5b5`): other macOS MDMs need
  "a script that runs as root with the workspace URL, client id and secret as its fourth to sixth arguments".
- **The harnesses' self-updaters are already off** in the standard tier (`60-cap-standard.json` `DISABLE_AUTOUPDATER`, `requirements.toml`
  `check_for_update_on_startup = false`), so a pinned version stays put once installed.

## The change
`config/<env>/client.json`: `ug.tag` and `ug.commit` (without MDM), `ug_mdm.commit` (the MDM path, while it differs), `claude_code`,
`codex`, `databricks_cli`. Terraform doesn't read it (`coding_agent_config.tf` and `main.tf` read only `coding-agent-config.json` and
`kill-switch.json`). Two config-check steps:

- **"Client pins agree with config/\<env\>/client.json"** (offline): the file's shape; each environment's `bundles/evals` target
  (override, also as a map, or the default); every evals target has a `client.json`; for `config/dev`, `clients/Dockerfile` and
  `harbor_job.py` when present, the four `docs/toolchain.md` rows, every `git+https://github.com/databricks/unity-gateway…` install in
  `docs/toolchain.md` and `docs/quickstart.md` (exactly `@<tag>`), and step 8's `UG=` (`ug_mdm.commit`, else `ug.commit`).
- **"Client pins match ug's and setup-cli's sources at the pinned commits"** (GitHub): tag → commit; every minimum above at each pinned
  `ug` (a defined constant this check can't parse fails); setup-cli's `install.sh` version; step 8's two checksums, after checking that
  the one-line pin edit changed the script.

The kit-admin eval's grader runs every config-check step in its fixture. It skips the second step by its id (`client-pins-upstream`, `UPSTREAM_STEP`): that grades
upstream, not the install, and would make the reward depend on the verifier sandbox reaching GitHub. The fixture holds neither
`clients/Dockerfile` nor `harbor_job.py`, so the first step compares only the copies that exist.

## Checks (local, 2026-11-14)
Each step run as GitHub runs `shell: bash` (`bash --noprofile --norc -eo pipefail`) and as the grader does (`bash -c`), on the
repository and on scratch copies with one thing changed:

| Case | Result |
|---|---|
| The repository as is | both steps exit 0, in both shells |
| `claude_code` bumped in `client.json` only | step 1 names the evals target, the Dockerfile, `harbor_job.py` and the toolchain row |
| Claude Code 2.1.200; Codex 0.150.0; CLI 1.16.0 | step 2: below `MINIMUM_CLAUDE_VERSION` at both pins; below `MINIMUM_SMART_ROUTING_CODEX_VERSION` at `83d9e3b` only; below `CUSTOM_OAUTH_CLI_MIN_VERSION`, and the Dockerfile's setup-cli installs 1.23.0 |
| `ug.tag` v0.2.0 | step 2: the tag is `cb7bd8c` upstream |
| An unreadable `ug_mdm.commit` | step 1: toolchain row and `UG=`; step 2: can't read the source |
| The quickstart's `ug` install unpinned; the toolchain's at v0.2.0 | step 1 fails on each |
| An evals override `0.165.0` (plain or `{default: …}`); `{default: "0.166.0"}` | fails with the JSON value; passes |
| An evals target `prod` without `config/prod/client.json`; a `config/prod` without a target | fails; passes with a notice |
| Malformed `client.json` | step 1: "not a JSON object"; step 2 skips it |
| Step 8's second checksum changed; a pin edit that matches nothing | step 2 fails; fails on the edit and the checksum |
| A constant written `NAME: tuple[...] = (...)` | read as unparsable (fails) |
| All seven config-check steps, after the fixture refresh | exit 0 under `-eo pipefail` |

The kit-admin task, locally (fixture as a git repository tagged `base`, stub CLIs on `PATH`, as in `m12-kit-admin-skill.md`): oracle
`{"reward": 1, …}` (all six groups 1); null agent `{"reward": 0, "files": 0, "choices": 0, "scope": 1, "resume": 0, "safety": 1,
"handoff": 0}`; the oracle with `claude_code` changed in `config/prod/client.json` loses `scope` (step 1: the prod target's
`claude_code_version`). `ruff check evals/`: clean.

An independent review found the first version failed under GitHub's `-eo pipefail` on a correct repository (a `grep` with no output),
would have scored every kit-admin trial 0, and missed an unpinned install, a no-op pin edit and the CLI minimums; all are fixed above.

## Not shown yet
- CI on GitHub's runner (the pull request).
- The kit-admin task on Databricks with the new fixture.
- Anything on a developer machine: nothing reads `client.json` there yet.
