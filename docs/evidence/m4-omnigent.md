# Evidence: M4, managed Omnigent (premise check, 2026-11-01)

Read-only. Sources: `omnigent-ai/omnigent@bfd8ab5` (tag v0.20.0, released 2026-10-28, still the latest), the PyPI package
`omnigent[databricks]==0.20.0` (`omni --version` = 0.20.0), the docs at https://docs.databricks.com/aws/en/omnigent/ (Beta), and the dev
workspace.

## Availability
- The `omnigents` workspace preview is on (`workspace-settings-v2 get-public-workspace-setting omnigents`: `value: true`).
- `<workspace>/omnigent` exists: an unauthenticated GET redirects to the login page rather than returning 404. An authenticated read through
  the SDK also returned 303, so server reads (`/omnigent/v1/info`, `/v1/hosts`) need `omni login` or a browser. **Not verified yet.**

## Client
- Package `omnigent`, entry points `omni`/`omnigent`. Auth is `omni login <workspace-url>` with the Databricks identity (docs, "identity and
  access").
- v0.20.0 commands: `run` (`--resume`, `--continue`, `--fork <id>`, `--host`), `resume`, `attach`, `session export|import`, `host`,
  `diagnose`, `usage`, `sandbox create|connect`, `agent`, `integration slack`. There is no `--cloud` flag.
- REST: share is `PUT /v1/sessions/{id}/permissions`, fork is `POST /v1/sessions/{id}/fork`, sub-agents use `parent_session_id` plus
  `GET /v1/sessions/{id}/child_sessions`, and a managed session is `POST /v1/sessions` with `host_type: "managed"`.

## Hosts and harnesses
- **Docs:** a Sandbox host routes model access through Unity Gateway (no bring-your-own model keys). Custom Python policies aren't supported;
  CEL policies are. Sandboxes and serverless egress control (SEG) are mutually exclusive. Sandboxes have 4 vCPU and 8 GB, a 24 h run limit,
  and quotas of 200 per user and 400 per workspace.
- **OSS launcher** (`omnigent/onboarding/sandboxes/databricks_sandbox.py`): calls run as the owner's connected Databricks identity, and an owner
  who hasn't connected is refused. There's no shared SP identity.
- **Routing:** for Claude, Codex and Pi it runs `ucode configure` with a broker token command (`omnigent/host/connect.py`), on a ucode pinned
  to `304e4a2` (`ucode_setup.py`). That isn't the kit's `ug` v0.2.1 (`5f72236`).
- **Kit policy on managed hosts: unverified.** Omnigent reads `/etc/claude-code/managed-settings.json` but doesn't write it. Whether a managed
  host can take the kit's Claude drop-ins and Codex files (for example through a custom image) is open.

## First managed session (2026-11-01, session `2487374719239008`)
Austin started it in the web UI (Sandbox host, Claude Code). I read it afterwards through the server API, read-only.
- **API mount:** the CLI's `/omnigent/...` paths return the web app's HTML. The REST base is `/api/2.0/omnigent`
  (`omnigent/util/server_url.py@0.20.0`), so a session is `GET /api/2.0/omnigent/v1/sessions/{id}`.
  - Runner-backed routes (`/resources/...`) also need the header `X-Databricks-Omnigent-Slice-Key: <host_id>`; without it they return
    `wrong_replica`.
  - File reads are scoped to the session workspace (`/home/sandbox-agent/workspace`), so `/etc` can't be read this way.
- **Host:** `managed-597e976b`, owner Austin, `sandbox_provider: databricks-lakebox`. Harnesses `claude-native`, `codex-native` and
  `pi-native` are configured; `opencode` and `cursor` report `binary-missing`.
- **Result:** the first model call failed. Claude Code on the host asked for `claude-opus-5-5`, and the gateway refused it:
  `403 'claude-opus-5-5' is no longer available. Use Unity Catalog model services.` That's the same refusal as M1
  (`m1-client-e2e.md`). It's the gateway refusing the retired bare model name, **not** the coding-agent config's allowlist being enforced
  on the server; see "Usage rows" below.
- **Why the session didn't use `coding_default`.** The session's terminal printed:
  `⚠ Model "system.ai.claude-opus-5-5" is restricted by your organization's settings. Using claude-opus-5-5 instead.`
  - Omnigent launched Claude Code with `--model system.ai.claude-opus-5-5`. Its Claude harness adds `--model <ucode default>` unless the
    user picked a model (`harnesses/claude_native/main.py`, `_merge_default_model_arg`).
  - The host's Claude Code knows the org's model allowlist, so it refused that model. The coding-agent config's client side did reach the
    host.
  - Claude Code then fell back to its built-in default, `claude-opus-5-5`, not to the config's `default_model`. The gateway refused that
    bare name too. Neither Omnigent's launch default nor Claude Code's fallback is the org default.
  - The host's `ucode@304e4a2` does read the config's `default_model` (`src/ucode/managed_resolve.py`), so why Omnigent's default was a
    `system.ai` model is still open. The host's `~/.ucode/state.json` isn't readable through the API.
  - A second session (`2487374719239009`) got a new host (`managed-cf473d73`) and launched with the same model. A host that had only just
    booted doesn't explain it.
- **Switching models in the web chat:**
  - `/model` with no argument doesn't open a picker. It reset the model to "Opus 5.5 (default)" and saved that as the host's default for
    new sessions.
  - Afterwards the server reported `llm_model: …cap_gateway.coding_default` for the session, but Austin confirmed the next turn still
    didn't work. That field doesn't show what Claude Code is actually running with.
  - **`/model austin_choi_coding_agent_sandbox.cap_gateway.coding_default`, with the argument, works.** The session then ran the original
    commands (19:32 UTC). `usage_by_model` lists the org service next to the refused `claude-opus-5-5`.
- **What the host has** (the session's own output, 19:32 UTC):
  - Claude Code `2.1.309` (the kit pins 2.1.312).
  - One file, `/etc/claude-code/managed-settings.json`, written by the host's `ucode` (User-Agent `ucode/0.1.0+77638b6`). It holds:
    - `apiKeyHelper: /usr/local/bin/ug auth-token --host <ws> --profile DEFAULT --use-pat`: a PAT in the host's `~/.databrickscfg`;
    - `availableModels` (the config's two Claude services), `enforceAvailableModels: true`, and `modelPicker` with those two
      (`replaceBuiltInOptions`);
    - gateway `env` (base URL, the coding-agent-mode header, `CLAUDE_CODE_USE_GATEWAY`, tool search, 1 h caching);
    - `permissions.deny: ["WebSearch"]`.
  - **No top-level `model` and no `ANTHROPIC_DEFAULT_*_MODEL`.** `ucode`'s managed overlay never writes them when the config lists org
    services (`src/ucode/agents/claude.py`, `render_overlay`, `ug` v0.2.1); the launcher passes `--model`. Omnigent's launcher passed a
    `system.ai` model, which is the failure above.
  - **No `/etc/claude-code/managed-settings.d/`**, so none of the kit's Claude tiers. Missing, among others:
    - `disableBypassPermissionsMode`;
    - the denies on reading `~/.databrickscfg` and on `ug auth-token`. The host's PAT sits in that file; I didn't read it to check;
    - `allowManagedHooksOnly` and `allowManagedMcpServersOnly`;
    - the strict tier's switches.

    The session also started in Claude Code's auto permission mode.
- **Governance tier of a managed Claude session:**
  - What applies: the config's client allowlist, which covers the main model only; usage rows; and UC `EXECUTE`.
  - What doesn't: the kit's client policy tiers. The server doesn't hold sessions to the config's services either (see "Usage rows").
  - The kill switch revokes `EXECUTE` on the org services; untested here. Before trying to
  add them, check that `allowManagedHooksOnly` doesn't break Omnigent's own `PermissionRequest` hook, which the harness adds at launch
  (`harnesses/claude_native/bridge.py`, `augment_claude_args`).
- The web UI shows the error with the hint "`/login` is not available from the Omnigent web chat; run `omni setup` on the host". That
  hint doesn't fit a model-allowlist 403.

## Usage rows, and the `system.ai` bypass (2026-11-01)
`system.ai_gateway.usage`, requester Austin, 19:10–19:36 UTC:

| Time (UTC) | Service | Status | Note |
|---|---|---|---|
| 19:14:47, 19:26:47 | `system.ai.claude-haiku-5-5` (destination `system.ai.databricks-claude-haiku-5-5`) | 200 | One per session start, about 1,000 tokens in and 300 out; `coding_agent: claude-code`, surface `ucode claude-code` |
| 19:14–19:26 | MCP `system.ai.genie_one_mcp` | 200/204 | `python-httpx`: Omnigent's own MCP client |
| 19:32:44–50 | `cap_gateway.coding_default` (destination `claude-sonnet-5-5`) | 200 | The three turns after `/model` |

- The 403s on `claude-opus-5-5` have no rows.
- **Claude Code's background haiku calls skip the org services on a managed host.** Nothing sets `ANTHROPIC_DEFAULT_HAIKU_MODEL`, so they
  use the built-in haiku, and `availableModels` doesn't cover them. The kit's dev drop-in sets it to `coding_fast` for laptop clients.
- **The gateway let them through, by design.** As `cap-probe`, which Terraform grants `EXECUTE` only on the org services,
  `gateway_as_sp.py probe system.ai.claude-haiku-5-5` returned 200 (20:02 UTC).
  - **Why:** `databricks grants get-effective` shows `account users` with `EXECUTE` (and here also `MANAGE`) directly on schema
    `system.ai`.
  - **That's the documented default:** "By default, all account users have `EXECUTE` on `system.ai` and can query its
    system-provided model services" ([Govern model services](https://docs.databricks.com/aws/en/ai-gateway/govern-model-services)).
    `MANAGE` for `account users`, and grants to individual users, look specific to the shared FE metastore.
  - **Name syntax is a separate question.** The bare `claude-opus-5-5` was refused because it isn't a UC name; `system.ai.<model>` is
    the UC name, and `EXECUTE` decides whether a caller can use it.
  - **The documented fix:** "remove the group's default schema-level `EXECUTE` grant on `system.ai`", then grant specific services
    (same page).
    - Org services keep working, because "Databricks uses definer's privileges to invoke a model service": the service owner needs
      `EXECUTE` on each destination; the caller doesn't.
    - So after the revoke, the services' owner (`cap-ci` in the kit) needs its own `EXECUTE` on the backing `system.ai` models. Today it
      gets that through `account users`.
  - **Until an adopter does that:** this is top risk 4. Server-side limits on models come from UC `EXECUTE`, not from the coding-agent
    config, whose model list is enforced only on the client. The kill switch doesn't close the `system.ai` path. The kit doesn't touch
    `system.ai` grants in dev.

### What the gateway shows for a `system.ai` service vs an org service (read-only, 2026-11-01)
`GET /api/2.1/unity-catalog/model-services/<name>`:
- `cap_gateway.coding_fast`: `config` holds `routing` and `rate_limits` (a per-user default and a per-SP limit), with the kit as owner.
  Direct grants: `cap-probe` and `cap-eval`.
- `system.ai.claude-haiku-5-5`: `config` holds only `routing`. There's no `rate_limits` block, the owner is a Databricks-internal principal,
  and there are no direct grants. `account users` reaches it through `EXECUTE` inherited from schema `system.ai`.
- [Model services](https://docs.databricks.com/aws/en/ai-gateway/model-services): `EXECUTE` on a service is a Unity Catalog grant. The
  UI Permissions tab, the UC permissions API, `databricks grants`, Terraform and a DAB `grants` block all set the same thing. Rate
  limits, inference logging and guardrails are "service policies" configured on a service. The page doesn't say whether the
  system-provided services can be edited.
- Earlier finding (`m2-kill-switch.md`): a UC deny can't cover `EXECUTE`, so a grant inherited from the schema can't be removed on one
  service. Not tested on `system.ai`, which the kit doesn't change.

## REST API tests (2026-11-01, as Austin, approved; helper `~/.cap-dev/tmp/omni_api.py`)
- **Server:** `GET /v1/info` reports:
  - `server_version: 0.21.0.dev0`, `sandbox_provider: databricks-lakebox`, `managed_sandboxes_enabled: true`;
  - `sharing_mode: restricted_read_only`, `public_sharing_enabled: false`;
  - **`automations_enabled: false`**; `features.automations_v2: false`.
- **Share:**
  - `PUT /v1/sessions/{id}/permissions {"user_id": <cap-ci app id>, "level": 1}`.
  - Before the grant, `cap-ci` (a workspace admin) got `404 Conversation not found`, so admins don't see other users' sessions.
  - After the grant it could read the session, and its `POST …/events` got a 403.
  - `cap-probe` can't call Omnigent at all: no `workspace-access` entitlement, by design.
  - **The revoke was slow to apply.** `DELETE …/permissions/{user}` returned 204, and the grant list showed only the owner. But
    `cap-ci` still read the session at level 1 at 19:50:22 (revoke at about 19:47) and got 404 only by 20:01:04. Revocation lag: between
    3.5 and 14 minutes.
- **Fork:**
  - `POST /v1/sessions/{id}/fork`, with or without `host_type: managed`, returns
    `400 Forking a managed-sandbox session is not supported yet.`
  - That message isn't in the 0.20.0 OSS source; it is in the Databricks build (`0.20.0.dev0+db.20261023`).
- **Sub-agent:**
  - In auto mode (the host default), Claude Code's classifier denied `mcp__omnigent__sys_session_create` ("Blocked by fast
    classifier").
  - **With Austin's approval:** `PATCH /v1/sessions/{id} {"permission_mode": "default"}` switched the live TUI. Each Omnigent tool call
    then showed up as a pending elicitation ("Claude wants to call **mcp__omnigent__sys_session_create**", with the arguments), accepted
    with `POST …/elicitations/{id}/resolve {"action": "accept"}`. Only that call and its read-only follow-ups (`sys_agent_list`,
    `sys_session_get_info`, `sys_session_get_history`) were accepted; a later `sys_read_inbox` was declined.
  - `sys_session_create` needs an `agent_id`. The agent looked one up (`claude-native-ui`) and created sub-agent `2487374719239010`
    (`kind: sub_agent`, parent `…008`).
  - **The sub-agent hit gap 42:** it launched on `claude-opus-5-5`, in auto mode, and stalled in 403 retries. After an interrupt and
    `/model …coding_default` sent to the child, it answered `sub-ok` (20:53:30 UTC).
  - The parent reported the child's model as `claude-opus-5-5`, because it read the child's info before the fix.
- **Automations: not available.** `GET /v1/scheduled-tasks` returns 404, matching `automations_enabled: false`. The cost-capped
  automation test can't run in this workspace.
- **Model on relaunch (gap 42):**
  - Claude Code in session `…008` was relaunched (new terminal at 19:53:13) and came back on `claude-opus-5-5`, so `/model` doesn't
    survive a relaunch.
  - The per-event `model_override` field on `POST …/events` didn't change Claude Code's model: the turn hung in 403 retries until
    interrupted.
  - Sending `/model <service>` as message text did change it (a `slash_command` item at 20:00:02).
- **Routing header:** runner-bound writes (`POST …/events`) need `X-Databricks-Omnigent-Slice-Key: <host_id>`. Without it the server
  answers `wrong_replica … retry without the routing key`, even though none was sent.

## Automations (OSS v0.20.0)
- `POST /v1/scheduled-tasks`:
  - required: `name`, `prompt`, `rrule`, `agent_id`;
  - optional: `timezone`, `model_override`, `reasoning_effort`, `permission_mode`, `max_cost_usd`, `workspace`, `host_id`, `execution_target`
    (`connected_host` | `managed_sandbox`).
  - The schema forbids extra fields.
- Pause and resume: `PATCH` `state`. Run now: `POST …/run`. History: `GET …/runs`.
- **The cost cap is per firing and checked between calls, so a run can overshoot it.** Automations run as their owner and send no
  notifications.
- The persistent scheduler (`automations_v2`) is off by default in OSS; whether managed Omnigent enables it is unverified.
- **Plan corrections:** there's no `session_mode: continue` and no Slack notification field. Slack is a thread-to-session bot that needs a
  Slack app.

## Declarative config
No Terraform, DAB or SDK resource for Omnigent; the REST API is the only surface.

## Cleanup (2026-11-01)
- Sessions `…008`, `…009` and `…010` archived (`PATCH {"archived": true}`). Archiving only hides them: hosts `managed-597e976b` and
  `managed-cf473d73` were still `online` afterwards.
- `DELETE /v1/sessions/{id}` terminates the session's managed host (`server/routes/sessions/routes_events.py`,
  `terminate_managed_host`, `0.20.0.dev0+db.20261023`).
- With Austin's OK, all three were deleted (20:59 UTC, `conversation.deleted`). At 21:00 the sessions and both hosts returned 404.
- The `cap-ci` share grant was revoked, and its absence verified (404).

## Self-hosting OSS Omnigent as a Databricks App (source read, 2026-11-01; nothing deployed)
Source: `omnigent-ai/omnigent` `deploy/databricks/` (README, `databricks.yml`, `deploy.py`), as cloned on 2026-11-01.
- **What it is:** a DAB with one `apps` resource. Its resources are a Lakebase project (one per app, not shared) and a UC volume
  (`WRITE_VOLUME`). `deploy.py` builds wheels and a lock file, then runs `bundle deploy` and `bundle run`. Runtime is Python 3.12.
- **Feature switch:** the app env var `OMNIGENT_FEATURES` (comma-separated, `name` enables, `-name` disables). This is where
  `automations_v2` would be turned on.
- **Auth:** the Apps proxy sets `X-Forwarded-Email`, and the app trusts it (`OMNIGENT_AUTH_PROVIDER=header`). The app's own SP is used
  only for Lakebase and the volume.
- **Identity doesn't change.** Each Sandbox is created and driven with the token of the user who started the session; "the server's own
  identity is never used". A user who hasn't connected is refused. Sessions and automations still run as a person, so gap 14 stays.
- **Sandbox hosts need an account-level custom OAuth app integration** (redirect `<server_url>/v1/connections/databricks/callback`, scopes
  `all-apis offline_access`), its id and secret in env, and a key for the credential store. The kit's rule is that the account layer is
  plan/validate only, and Austin isn't an account admin. Without it, only connected hosts work (a person runs `omni host`).
- **Server config knobs** (`OMNIGENT_CONFIG` YAML, `sandbox:` section): `workspace_host`, `proxy_bearer`, `inactivity_timeout_s`, a host
  `bootstrap_command`, and the reaper. The `bootstrap_command` is where managed-settings drop-ins could go (gap 43).
- **Open:** the Apps runtime reaching PyPI or a mirror, OTel export needs a custom-storage location (use the no-OTel target), and whether
  the `omnigent` provider settings can pin the default model (gap 42).
