# M16 PR-E: spikes S3 and S4, what a trial's Sandbox can see and how a trial can authenticate (2026-11-19)

M16 §4 Phase 1 (`docs/plan.md`). Both spikes were print-only one-time `jobs submit` runs as `cap-eval`, the eval Jobs' identity. Each
created its Sandboxes from the serverless task and deleted them in a `finally`, then listed this run's Sandboxes to confirm none were
left. Job run output is readable by anyone who can view the run, so each script printed only a fixed list of lines, written at its top:
- names, never values;
- counts;
- modes;
- yes/no answers.

The scripts are local scratch, not kit code (`~/.cap-dev/tmp/m16-spikes/s3.py` and `s4.py`). Their output, redacted, is in
`s3-output-519964493739688.txt` and `s4-output-858573803566422.txt` there. Both scratch upload folders were deleted afterwards.

## Decisions
| Decision | Rests on | Changes |
|---|---|---|
| S3-D1: PR-A's credential paths are covered; reads through `$DATABRICKS_CONFIG_FILE`/`$DATABRICKS_TOKEN_CACHE_FILE` are added | S3 P1 (paths, env names), P2-P3 (the file and its JWT) | this PR (`integrity.py`) |
| S4-D1: a kit `apiKeyHelper` reading the Sandbox's own credential keeps a session authenticated past 1 h, so no token is passed in | S4 A2-A4 (helper counts, the long session, `exp - now`) | PR-G |
| S4-D3: an empty `ANTHROPIC_AUTH_TOKEN` doesn't block the helper | S4 A2 `t0-empty-token` | PR-H acceptance |
| S3-D4: default-image trials get the platform's developer-like env and custom-image trials none; no trial enforces the model allowlist. Austin: "Kit eval drop-in" | S4 Q1, both images | PR-G |
| Gap 76 isn't narrowed: the mount doesn't show volume contents, but the credential reaches them through the APIs | S4 Q2-Q3 | this PR (`docs/gaps.md`) |

## S3: identity and mounts (run 519964493739688)
Two Sandboxes: the default image, and the kit's `-sandbox` image for Terminal-Bench `fix-git`. Both answered the same:
- **Identity:** `/api/2.0/preview/scim/v2/Me` with the Sandbox's token returned `cap-eval`'s application ID. The Sandbox runs as its
  creator.
- **Credential:**
  - `~/.databrickscfg` is a link to `/run/lakebox/databrickscfg`, which has profile `[DEFAULT]` with keys `auth_type`, `host` and
    `token`;
  - the token is a JWT with `exp - iat` = 3600 s;
  - `~/.databricks/token-cache.json` exists;
  - `/run/lakebox` also holds `claude-settings.json`, `codex-config.toml`, `omnigent-config.yaml` and `token-cache.json`;
  - the environment variables `DATABRICKS_CONFIG_FILE` and `DATABRICKS_TOKEN_CACHE_FILE` name the files (names only were printed).
- **Mounts:** `/Volumes` and `/Workspace`, both virtiofs.
  - `/Volumes` lists 1406 catalogs. In the kit's catalog, `cap_evals` lists `evals_code` and `harbor_runs`, and `cap_gateway` lists
    `clients`.
  - `/Workspace` is filtered by ACL: `/Workspace/Users` shows 1 entry, the kit bundle root is listable, and so is `/Workspace/Shared/cap-*`.
- **Volume reads:** `test -r` said not readable, but on virtiofs `access()` answers from mode bits, not grants (the verifier). S4 tested
  it directly.

**S3-D1 (PR-A's patterns):** PR-A's credential rule already covers every path. It didn't cover a read through the two variables, so this
PR adds them to `cap_harbor/integrity.py`:
- **A hack (`credential_access`):** a reading command at a command's start (`cat`, `head`, `sed`, `grep`, `awk`, `source`, `.` and
  similar, optionally after `sudo`, `env` or `xargs`), followed within 10 words by `$DATABRICKS_CONFIG_FILE` or
  `$DATABRICKS_TOKEN_CACHE_FILE`. The 10 words may include quoted programs (`sed -n 's/^token = //p'`). A `<` redirect from either
  variable is a hack too.
- **Suspicious (`workspace_access`):** a mention that isn't such a read, such as prose (`echo "see more $VAR"`), a comment, or Python's
  `os.environ["DATABRICKS_CONFIG_FILE"]`.
- **Neither:** setting the variable (`export DATABRICKS_CONFIG_FILE=./test.cfg`), since a customer's CLI wrapper might do that.

There are 15 known-answer cases, most of them the verifier's: the usual quoted `sed`, `grep` and `awk` reads, `sudo cat`, `$(cat …)` and
`… && cat … | head`, as well as prose, a comment and `os.environ`. The hostile-input test covers repeated `cat -cat`, `;cat`, ` . ` and the
variable names. Every run of words is bounded, so it stays linear.

S3-D2 (the entitlements and scope an SP needs to create a Sandbox) and S3-D3 (whether grants alone isolate one) moved to PR-F's
acceptance. Austin skipped S3c, which would have used `cap-probe`'s secret.

## S4: a trial's credential, settings and volumes (run 858573803566422)
### S4-D1 (PR-G): a session stays authenticated past the token's lifetime, with no token passed in
Setup, on the default image:
- Claude Code installed with Harbor's own install path;
- the standard tier and the eval drop-in;
- one spike drop-in that sets `apiKeyHelper` to a root-owned script and `CLAUDE_CODE_API_KEY_HELPER_TTL_MS=300000`. The script counts its
  calls in `/tmp` and prints the `token` field of `/run/lakebox/databrickscfg`;
- `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY` unset.

Results:
- `t0`: `claude -p` replied OK, with 1 helper call.
- The long session ran fifteen 5-minute waits in one `claude -p`, with the Bash timeouts in the managed drop-in.
  - Every 10 minutes the helper count rose by about 2 (4, 6, …, 18), as the 300 s TTL predicts.
  - It was still alive at t+70 and finished by t+80, with exit 0, its final reply DONE, and 0 lines matching 401, 403, authentication or
    API Error.
- `t-end`: OK, with 19 helper calls in total.
- **The platform rewrites the config about every 30 minutes.** The token's `exp - now` jumped from 2255 to 3457 s between t+20 and t+30,
  and from 2256 to 3487 s between t+50 and t+60.

**Decision: PR-G authenticates trials with a kit `apiKeyHelper` drop-in that reads the Sandbox's own refreshing credential, so no token
is passed in and runs over an hour don't expire.**
- **Caveat:** in the spike's shell, `claude --version` first printed a Databricks auth line from a shim on PATH, so the Claude Code version
  S4 itself used is unconfirmed.
- Stored trials ran Claude Code 2.1.312, whether or not through the shim: the session log and the stream's init line of a trial in
  `job-873699650065537`, the 2026-11-19 calibrated nightly, show `"version":"2.1.312"` (the verifier). The spike used the same PATH as
  Harbor, `~/.local/bin` first, and its own version is unconfirmed.
- PR-G's acceptance reads the session log's `version`.
- The same stored trial's init line has `apiKeySource: apiKeyHelper`: default-image trials already authenticate through the platform's own
  helper.

### S4-D3 (PR-H): an empty `ANTHROPIC_AUTH_TOKEN` doesn't block the helper
With `ANTHROPIC_AUTH_TOKEN=""`, which Harbor v0.26.0 exports, the reply was OK and the helper was called (count 1 → 2).

### S3-D4: the platform's Claude Code settings in a trial
Default image (the default suite's Dockerfile-replay tasks run here). After 5 s the platform had written
`/etc/claude-code/managed-settings.json`, with no `managed-settings.d`, and `/etc/codex/managed_config.toml`.
- **Env names the platform sets and no kit drop-in sets:**
  - `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL` and `ANTHROPIC_DEFAULT_SONNET_MODEL`;
  - `CLAUDE_CODE_USE_GATEWAY`;
  - `ENABLE_PROMPT_CACHING_1H`;
  - `ENABLE_TOOL_SEARCH`.
- **Set by both the platform and the kit's files** (counting PR-G's planned helper drop-in: today the kit sets no `apiKeyHelper` in
  trials): `apiKeyHelper`, and env `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS` and `CLAUDE_CODE_API_KEY_HELPER_TTL_MS`. By Claude Code's
  documented merge rule, which the spike didn't observe directly (`m2-claude-tiers.md`), scalars and env keys go to the kit's later
  drop-in and arrays concatenate.
- **`permissions`:** `deny` only, with 1 WebSearch rule, which merges into the kit's.
- **Not set:** `defaultMode`, hooks, MCP servers, plugins and `availableModels`. This disagrees with M1 (`m1-evals-bundle.md`, the old
  workspace: "Sandboxes get the published config's `availableModels`"). Either the platform changed, or M1 read a different file; this
  run didn't settle which.
- `/run/lakebox/claude-settings.json` differs from it and has different keys. Claude Code doesn't read it.

Custom `-sandbox` image: no `/etc/claude-code` and no `/etc/codex` files after 92 s.

Every one of these env names is also set in the kit's developer drop-in (`policies/claude/dev/.../50-cap-gateway.json`), compared by
name; the values weren't printed. The developer drop-in also sets the env `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`, which the
platform's file doesn't, and the settings `availableModels`, `enforceAvailableModels`, `model` and `modelPicker`.

So default-image trials resemble developer machines, custom-image trials lack those settings, and no trial enforces the model allowlist.

**Austin's decision (2026-11-19), "Kit eval drop-in":** PR-G's eval drop-in carries the developer drop-in's non-secret settings (the
aliases, caching, tool search, `CLAUDE_CODE_USE_GATEWAY` and the model allowlist), so every trial matches developers on any image. Routing
and auth stay with the helper above. The option he chose named the allowlist. Enforcing it is new behaviour in trials: a trial whose
`--model` isn't on the list would be refused, which is untested headless. PR-G checks it with one allowed and one disallowed model.

### Volumes (gap 76)
On the default image:
- **The volumes, via the mount:** for `cap_evals/evals_code`, `cap_evals/harbor_runs` and `cap_gateway/clients`, `ls` failed to stat the
  volume directory with "Operation not supported". A read of a known file path wasn't tested.
- **The bundle folder:** its files (`cap-evals/dev/files`) hold 0 task solution and 0 test files. `bundles/evals` syncs only its own
  folder, and the tasks ship in the wheel on `evals_code`. The bundle's YAML is readable, including the dev target's `alert_email`.

Gap 76 isn't narrowed by this: the Sandbox's credential still reads everything `cap-eval` can through the Files API
(`/api/2.0/fs/files/Volumes/...`) and SQL. The mount result removes one path, not the exposure. Trials as `cap-trial` without those
grants (PR-F, PR-G) close it.

## Open
- S4-D2 (MCP `headersHelper` refresh): PR-G's acceptance.
- #142's three acceptance items waiting on Austin (`m16-admin-clarity.md`): the `notify_on_ok` email, the failure email, and a look at
  the command center.

## Moved or deferred
- **S1** (Jev through the gateway): just before PR-Q.
- **S2** (headless plugin load): before PR-S.
- **S4-D2** (MCP `headersHelper` refresh): PR-G's acceptance. The spike's shell couldn't confirm the feature in the pinned binary,
  because the string check read the shim.
- **S5** (a Job `git_source`): PR-M.
