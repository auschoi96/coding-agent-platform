# Release notes

**In plain words:** What changed in each kit release, what you will notice after upgrading, and what to set up before using the new features. Written for workspace admins and approvers; takes about 3 minutes to read.

---

## Release R — Agent-native managed configuration

### What's new
- **Nested `agent_native_config` for Claude Code and Codex:** Publish harness-native settings directly inside `enabled_agents[].config.agent_native_config` — `claude_code.managed_settings` for Claude Code and `codex.config` / `codex.requirements` for Codex — through governed change sets with leaf-value secret redaction on approval cards.
- **Automatic delivery on kit-installed machines (no `ug` re-pin required):** Terraform `modules/client-files` renders `claude_code.managed_settings` into `52-cap-agent-native.json` (loading after `50-cap-gateway.json` so Unity Gateway default overrides work, and before `55-`/`60-`/`65-`/`66-`/`70-`), renders `codex.config` into `policies/codex/<env>/config.toml` (`/etc/codex/config.toml`), and merges disjoint `codex.requirements` into `policies/codex/<env>/requirements.toml` (`/etc/codex/requirements.toml`). The existing installer and 15-minute updater deliver and clean up these files under `/etc/cap-kit/record`.
- **Eval parity for Claude Code and Codex trials:** `52-cap-agent-native.json` flows automatically into Claude Code Harbor trials, and `cap-harbor-codex` now installs each environment's rendered `requirements.toml` and optional `config.toml` into every Databricks Sandbox trial (cleaning up stale `/etc/codex/config.toml` when unset).
- **Shared Unity Gateway ownership, kit policy-precedence, and Codex 0.166.0 schema validation:** A single pinned spec validates both CLI/CI and Command Center edits in a fixed priority order, refusing Unity Gateway reserved keys (with Unity Gateway's own reason text), active conditionally reserved keys, kit-owned scalars/tables/Codex invariants, expanding Claude arrays (`permissions.allow`, `allowedMcpServers`, `strictKnownMarketplaces`, etc.), Codex numbers with `|v| > 2^53 - 1` (int or float, matching JSON/JS `Number.MAX_SAFE_INTEGER`), Codex tables deeper than 3 levels (which also fail Terraform rendering), Codex arrays of tables (such as `remote_sandbox_config` and `network_proxy.header_injections`), Codex requirements legacy aliases (`feature_requirements`, `experimental_network`), and unknown or mistyped Codex requirements keys at every nesting level against the pinned Codex 0.166.0 schema — while allowing append-only Claude deny/tightening arrays (`permissions.deny`, etc.).
- **Pre-write Codex `config.toml` safety net in `clients/install.sh`:** Before writing changed Codex policy files, the installer stages the new `config.toml` into an isolated temporary `CODEX_HOME` and verifies it with the pinned Codex binary (`codex mcp list` from an empty working directory, skipping with a log line if Codex is not yet runnable). If Codex rejects the file, no Codex policy files are written, previous settings remain untouched, and a single notice is printed.

### Behaviour changes
- **Legacy `agent_native_settings` is removed:** Any config or change set using the untested flat `agent_native_settings` key is now refused with a migration message pointing to `agent_native_config.claude_code.managed_settings`.
- **Codex eval Job reads per-environment requirements:** `cap-harbor-codex` now reads `policies/codex/<env>/requirements.toml` and optional `policies/codex/<env>/config.toml` from the clients volume instead of the static `policies/codex/standard` directory.
- **Listing-based Codex policy fetch in `clients/install.sh`:** Presence of optional per-environment `config.toml` and fallback `requirements.toml` is now decided via `databricks fs ls` rather than parsing CLI error text.

### Prerequisites
- Nothing new to turn on: the **Unity Gateway Managed Configuration** preview is already a kit prerequisite (`docs/prerequisites.md`).

---

## Release Q — Eval experience

### What's new
- **Value suites from your own developer sessions:** Draw a seeded random sample of all eligible developer sessions, then keep the ones reviewers mark offline-testable that yield a proved task (reusing existing `offline_testable` labels without under-sampling flagged sessions, reviewing queued items in MLflow Review Queues, exporting a rank-ordered manifest on Databricks, 3-point proving `good = 1`, `weak < 1`, `nop = 0`, and adopting as a `value`-role suite with an auditable sample manifest and re-draw warning). See [Build a value suite from your own sessions](quickstart.md#optional-build-a-value-suite-from-your-own-sessions).
- **Measure it first groups (`value` / `guard` / `diagnostic`) with a pre-registered claim:** Launch 1 to 3 suites together in one same-window measurement group from the Command Center, fixing your claim (`Better` or `Safe`) before launch under one combined spend cap. All three Harbor Jobs (`cap-harbor-regression`, `cap-harbor-codex`, `cap-harbor-terminus`) accept the same measurement-group parameters.
- **The 3-line gate card:** Every measurement group renders three structured lines in percentage points — **Decision** (`value`), **Guard** (`guard`), and **Diagnostic** (`diagnostic`) — with no provisional verdict while any child run is still running, a mandatory cross-time caveat on after-change runs, and strict separation so diagnostic suites never approve a change or feed the Value page.
- **Approve integrity guard:** Approving a change set with a linked eval run now blocks automatically whenever the latest gate row reports an unresolved integrity hack, a passed canary, an excessive harness crash rate, or an unreviewed scanner flag (`awaiting integrity review`). Only non-integrity `stable_task` failures or ordinary non-integrity `incomplete` runs pass.
- **Measure an unlisted model before rollout:** Claude Code eval trials now add the arm's candidate model to their own managed trial drop-in (`58-trial-model.json`) without modifying developers' model lists, so you can measure a newly installed model service before offering it to developers.
- **Suite size planner:** Run `PYTHONPATH=evals/harbor python3 -m cap_harbor.plan_suite --job decide ...` (or `--job guard|safe|diagnose`) locally to size task count (`n`) and attempts (`k`), compute a pre-registration digest, and warn whenever `n * k` is too small for an unchanged run to prove `Safe`.

### Behaviour changes
- **Value page makes no value claim until a value suite runs:** Until a suite declared with `suite_role: value` has completed a run, the Command Center's Value page makes no value claim and shows counts of earlier runs instead, with a guided path to build a value suite.
- **One-time baseline reset on suites with canaries:** Canary task checksums are now excluded from `suite_digest` so per-run canary secret rotation never invalidates rolling or named baselines. Suites that include a canary will see a one-time `suite_digest` change and start a fresh baseline on their first run after upgrading.
- **Approve checks the linked eval (fail closed on legacy rows):** Approving a change set in the Command Center or the bootstrap notebook now checks structured integrity labels on the linked gate row (`card.verdict`, `card.broken_kinds`, `card.incomplete_kinds`). Gate rows written before this release that lack structured integrity labels fail closed with instructions to re-gate by repairing the gate task before approving.

### Before your first value measurement
1. **Price your models in `evals/harbor/envs/<env>/prices.yaml`** (via a governed change set, or a pull request in Git CI mode). Enter contracted rates as `kind: list` or estimate from workspace billing with `evals/harbor/fit_prices.py`. Unpriced models count as `max_launch_usd` toward the spend cap and report `$ per pass` as `unknown` (never `$0`).
2. **Raise `bundles.admin.max_launch_usd` and `bundles.admin.eval_daily_usd_cap` in `config/<env>/kit.yaml`** through a governed change set. The defaults (`$25.00` per launch, `$30.00` per day) are sized for small smoke or canary runs. A sized two-arm value measurement plus a guard suite is on the order of **~600 trials** (for example, ~50 value tasks × 5 attempts × 2 arms plus guard trials). Multiply your expected trial count by your own model's token rates and typical tokens per trial to set a cap that matches your workspace's budget before launching.
