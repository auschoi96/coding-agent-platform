# E13 Eval-Parity Golden Provenance

- **Upstream tool:** `databricks/unity-gateway` at commit `1d6e0abe3494aa05fae02c587fd49265e382755a` (`ug 0.2.1+383.g1d6e0ab`)
- **Harnesses:** Claude Code `2.1.312`, Codex `0.166.0`
- **Generation method:** Offline (`--network none`) Linux container executing:
  `ug configure --global --dry-run --from-file <draft>.json --workspace https://example.invalid --agents <claude|codex>`
- **Cases:**
  - `a-claude-managed-settings.json`: Claude Code `managed_settings` with `permissions.deny`, `alwaysThinkingEnabled`, and UG-reserved `apiKeyHelper`.
  - `b-codex-config-requirements.json`: Codex `config` (`model_reasoning_effort`, `history.persistence`) and kit-owned `requirements` (`allowed_sandbox_modes`, `allowed_approval_policies`).
  - `b2-codex-non-kit-owned-requirements.json`: Codex `config` (`model_reasoning_effort`, `history.persistence`) and non-kit-owned `requirements` (`allow_login_shell`, `allow_appshots`).
  - `c-legacy-agent-native-settings.json`: Legacy `agent_native_settings` (applied by `ug`, explicitly refused by the kit validator with migration guidance).
