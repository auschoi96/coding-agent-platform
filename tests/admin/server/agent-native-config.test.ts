import { describe, expect, it } from 'vitest';
import { AGENT_NATIVE_OWNERSHIP_SPEC } from '@app/shared/agent-native-ownership';
import { validateAgentNativeConfig, type AgentNativeActiveFeatures } from '@app/server/agent-native-config';

const DEFAULT_FEATURES: AgentNativeActiveFeatures = {
  models: true,
  tracing: false,
  smartRouting: false,
};

function runValidate(opts: {
  agent: 'CODING_AGENT_CLAUDE_CODE' | 'CODING_AGENT_CODEX';
  value: unknown;
  activeFeatures?: AgentNativeActiveFeatures;
  policyTiers?: ReadonlySet<string>;
}) {
  return validateAgentNativeConfig({
    agent: opts.agent,
    value: opts.value,
    where: 'enabled_agents[0].config.agent_native_config',
    activeFeatures: opts.activeFeatures ?? DEFAULT_FEATURES,
    policyTiers: opts.policyTiers,
    onError: (msg) => {
      throw new Error(msg);
    },
  });
}

function buildNestedObj(path: string, leafVal: unknown): Record<string, unknown> {
  const parts = path.split('.');
  let current: unknown = leafVal;
  for (let i = parts.length - 1; i >= 0; i--) {
    current = { [parts[i]]: current };
  }
  return current as Record<string, unknown>;
}

describe('E13 validateAgentNativeConfig (design-E13.md §1.2, §3(a), §6)', () => {
  describe('wrapper, oneof variant, and size limits', () => {
    it('refuses non-object, empty object, mismatched variant, multiple variants, and > 16384 bytes', () => {
      expect(() => runValidate({ agent: 'CODING_AGENT_CLAUDE_CODE', value: 'bad' })).toThrow(/must be a JSON object/);
      expect(() => runValidate({ agent: 'CODING_AGENT_CLAUDE_CODE', value: {} })).toThrow(/only the "claude_code"/);
      expect(() => runValidate({ agent: 'CODING_AGENT_CLAUDE_CODE', value: { codex: { config: { a: 1 } } } })).toThrow(
        /only the "claude_code"/
      );
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: { claude_code: { managed_settings: {} }, codex: { config: {} } },
        })
      ).toThrow(/only the "claude_code"/);
      expect(() =>
        runValidate({ agent: 'CODING_AGENT_CODEX', value: { claude_code: { managed_settings: {} } } })
      ).toThrow(/only the "codex"/);
      expect(() => runValidate({ agent: 'CODING_AGENT_CODEX', value: { codex: {} } })).toThrow(
        /at least one of "config" or "requirements"/
      );
      expect(() => runValidate({ agent: 'CODING_AGENT_CODEX', value: { codex: { extra: {} } } })).toThrow(
        /unsupported keys: extra/
      );

      const oversized = {
        claude_code: {
          managed_settings: {
            big: 'x'.repeat(16500),
          },
        },
      };
      expect(() => runValidate({ agent: 'CODING_AGENT_CLAUDE_CODE', value: oversized })).toThrow(/exceeds 16384 bytes/);
    });
  });

  describe('Claude Code ownership & kit policy precedence (§1.2 + §6.1)', () => {
    it('allows benign passthrough keys, UG default overrides, all 6 add-only deny arrays, and non-security arrays', () => {
      const res = runValidate({
        agent: 'CODING_AGENT_CLAUDE_CODE',
        value: {
          claude_code: {
            managed_settings: {
              cleanupPeriodDays: 14,
              env: {
                CUSTOM_FLAG: '1',
                ENABLE_PROMPT_CACHING_1H: '0',
                ENABLE_TOOL_SEARCH: 'false',
              },
              permissions: {
                deny: ['Read(//**/.env)'],
                ask: ['Bash(rm *)'],
              },
              deniedMcpServers: ['untrusted-mcp'],
              blockedMarketplaces: ['rogue-market'],
              sandbox: {
                filesystem: {
                  denyRead: ['/etc/shadow'],
                  denyWrite: ['/etc'],
                },
              },
              companyAnnouncements: ['Welcome to managed Claude Code'],
            },
          },
        },
      });
      expect(res.warnings).toEqual([]);
    });

    it('refuses every UG reserved Claude key (26 entries) using ug verbatim note as reason', () => {
      const reservedEntries = AGENT_NATIVE_OWNERSHIP_SPEC.ug_ownership.claude_code.managed_settings.filter(
        (e) => e.class === 'reserved'
      );
      expect(reservedEntries).toHaveLength(26);
      for (const entry of reservedEntries) {
        const leaf = buildNestedObj(entry.path, 'x');
        expect(entry.note, `missing note for ${entry.path}`).toBeTruthy();
        expect(
          () =>
            runValidate({
              agent: 'CODING_AGENT_CLAUDE_CODE',
              value: { claude_code: { managed_settings: leaf } },
            }),
          `expected UG reserved key ${entry.path} to be refused`
        ).toThrow(entry.note);
      }
    });

    it('matches M17 real-ug golden case (a) (ug@1d6e0abe3494): refuses [skipped] apiKeyHelper with verbatim ug note and accepts [applied] permissions.deny + alwaysThinkingEnabled', () => {
      // Verbatim agent_native_config from M17 golden drafts/a-claude-managed-settings.json:
      //   [applied] permissions.deny
      //   [applied] alwaysThinkingEnabled
      //   [skipped] apiKeyHelper — Runs `ug auth-token`, which signs in as the developer.
      const goldenCaseA = {
        claude_code: {
          managed_settings: {
            permissions: {
              deny: ['Bash(rm -rf:*)', 'Read(./.env)'],
            },
            alwaysThinkingEnabled: true,
            apiKeyHelper: '/usr/local/bin/not-the-gateway-helper',
          },
        },
      };
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: goldenCaseA,
        })
      ).toThrow('Runs `ug auth-token`, which signs in as the developer.');

      // Removing the [skipped] key leaves only the two [applied] keys -> ACCEPTED.
      const goldenCaseAAppliedOnly = {
        claude_code: {
          managed_settings: {
            permissions: {
              deny: ['Bash(rm -rf:*)', 'Read(./.env)'],
            },
            alwaysThinkingEnabled: true,
          },
        },
      };
      const res = runValidate({
        agent: 'CODING_AGENT_CLAUDE_CODE',
        value: goldenCaseAAppliedOnly,
      });
      expect(res.warnings).toEqual([]);
    });

    it('enforces UG conditionally_reserved keys based on active features (models, tracing, smart_routing)', () => {
      // models active -> refuses availableModels, enforceAvailableModels, modelPicker
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: { claude_code: { managed_settings: { modelPicker: true } } },
          activeFeatures: { models: true, tracing: false, smartRouting: false },
        })
      ).toThrow(/while model configuration is on/);

      // smart_routing active -> refuses env.ANTHROPIC_MODEL; off -> allowed
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: { claude_code: { managed_settings: { env: { ANTHROPIC_MODEL: 'x' } } } },
          activeFeatures: { models: true, tracing: false, smartRouting: true },
        })
      ).toThrow(/while smart routing is on/);
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: { claude_code: { managed_settings: { env: { ANTHROPIC_MODEL: 'x' } } } },
          activeFeatures: { models: true, tracing: false, smartRouting: false },
        })
      ).not.toThrow();

      // tracing feature active -> refuses otelHeadersHelper with verbatim UG note;
      // tracing feature off -> allows otelHeadersHelper even when kit MLflow tracing tier is active
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: { claude_code: { managed_settings: { otelHeadersHelper: '/bin/helper' } } },
          activeFeatures: { models: true, tracing: true, smartRouting: false },
        })
      ).toThrow(
        "Claude Code applies this helper to every OTEL signal, so your exporters would get Unity Gateway's headers."
      );
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: { claude_code: { managed_settings: { otelHeadersHelper: '/bin/helper' } } },
          activeFeatures: { models: true, tracing: false, smartRouting: false },
          policyTiers: new Set(['standard', 'tracing']),
        })
      ).not.toThrow();

      // Allowed add-only arrays must be JSON arrays when set (matches coding_agent_config.py:323)
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: { claude_code: { managed_settings: { permissions: { deny: 'Bash(rm *)' } } } },
        })
      ).toThrow(/must be a JSON array/);
    });

    it('refuses kit-owned scalars/tables (50-, 60-, 65/66-) and refuses/warns 70-cap-strict based on policyTiers', () => {
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: { claude_code: { managed_settings: { model: 'claude-opus' } } },
        })
      ).toThrow(/50-cap-gateway\.json/);

      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: { claude_code: { managed_settings: { allowManagedHooksOnly: false } } },
        })
      ).toThrow(/60-cap-standard\.json/);

      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: { claude_code: { managed_settings: { env: { MLFLOW_EXPERIMENT_NAME: '/Shared/x' } } } },
        })
      ).toThrow(/66-cap-mlflow-tracing/);

      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: { claude_code: { managed_settings: { extraKnownMarketplaces: { custom: {} } } } },
        })
      ).toThrow(/60-cap-standard\.json/);

      // strict tier active -> refused
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          value: { claude_code: { managed_settings: { disableRemoteControl: false } } },
          policyTiers: new Set(['standard', 'tracing', 'strict']),
        })
      ).toThrow(/70-cap-strict\.json/);

      // strict tier inactive -> non-blocking warning
      const res = runValidate({
        agent: 'CODING_AGENT_CLAUDE_CODE',
        value: { claude_code: { managed_settings: { disableRemoteControl: true } } },
        policyTiers: new Set(['standard', 'tracing']),
      });
      expect(res.warnings).toHaveLength(1);
      expect(res.warnings[0]).toContain('70-cap-strict.json');
    });

    it('refuses all 9 Claude allow/expansion arrays (§6.1B)', () => {
      const refusedArrays = AGENT_NATIVE_OWNERSHIP_SPEC.kit_policy.claude_code.managed_settings.refused_arrays;
      expect(refusedArrays).toHaveLength(9);
      for (const rule of refusedArrays) {
        const nested = buildNestedObj(rule.path, ['entry']);
        expect(
          () =>
            runValidate({
              agent: 'CODING_AGENT_CLAUDE_CODE',
              value: { claude_code: { managed_settings: nested } },
              activeFeatures: { models: false, tracing: false, smartRouting: false },
            }),
          `expected expansion array ${rule.path} to be refused`
        ).toThrow(rule.reason);
      }
    });
  });

  describe('Codex ownership, disjoint merge & pure-HCL TOML rules (§1.2, §6.2, §6.3)', () => {
    it('allows valid depth <= 3 config & bare-key requirements (including quoted keys in config and newlines/tabs)', () => {
      const res = runValidate({
        agent: 'CODING_AGENT_CODEX',
        value: {
          codex: {
            config: {
              features: { fast_mode: true },
              history: { max_bytes: 1048576 },
              'quoted.key': { sub: { leaf: { scalar_ok: 'café\t日本語\n🚀', list: ['a', 'b'] } } },
            },
            requirements: {
              enforce_residency: 'us',
              allow_login_shell: false,
              network_proxy: { allowed_domains: ['docs.databricks.com'] },
            },
          },
        },
      });
      expect(res.warnings).toEqual([]);
    });

    it('refuses every UG reserved Codex requirements (5) and config (4) key with verbatim ug note', () => {
      const reqReserved = AGENT_NATIVE_OWNERSHIP_SPEC.ug_ownership.codex.requirements.filter(
        (e) => e.class === 'reserved'
      );
      expect(reqReserved).toHaveLength(5);
      for (const entry of reqReserved) {
        expect(() =>
          runValidate({
            agent: 'CODING_AGENT_CODEX',
            value: { codex: { requirements: buildNestedObj(entry.path, 'x') } },
          })
        ).toThrow(entry.note);
      }

      const cfgReserved = AGENT_NATIVE_OWNERSHIP_SPEC.ug_ownership.codex.config.filter((e) => e.class === 'reserved');
      expect(cfgReserved).toHaveLength(4);
      for (const entry of cfgReserved) {
        expect(() =>
          runValidate({
            agent: 'CODING_AGENT_CODEX',
            value: { codex: { config: buildNestedObj(entry.path, 'x') } },
          })
        ).toThrow(entry.note);
      }
    });

    it('refuses null, arrays-of-objects, depth > 3 tables, and DEL/control chars in both config and requirements', () => {
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CODEX',
          value: { codex: { config: { history: { max_bytes: null } } } },
        })
      ).toThrow(/cannot be null/);

      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CODEX',
          value: { codex: { config: { items: [{ a: 1 }] } } },
        })
      ).toThrow(/arrays of tables\/objects/);

      // Depth 4 table nesting (root -> a -> b -> c -> d -> { e: 1 }) refused
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CODEX',
          value: { codex: { config: { a: { b: { c: { d: { e: 1 } } } } } } },
        })
      ).toThrow(/maximum Codex TOML table nesting depth/);

      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CODEX',
          value: { codex: { config: { note: 'bad\x7fdel' } } },
        })
      ).toThrow(/control character/);

      // Codex TOML safe number range |v| <= 2^53 - 1 (9007199254740991) (int or float, M17 01:06Z rule)
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CODEX',
          value: { codex: { config: { history: { max_bytes: 2 ** 53 } } } },
        })
      ).toThrow(/\|value\| <= 2\^53 - 1/);
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CODEX',
          value: { codex: { config: { history: { max_bytes: -(2 ** 53) } } } },
        })
      ).toThrow(/\|value\| <= 2\^53 - 1/);
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CODEX',
          value: { codex: { config: { history: { max_bytes: 1e300 } } } },
        })
      ).toThrow(/\|value\| <= 2\^53 - 1/);
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CODEX',
          value: {
            codex: {
              config: {
                history: {
                  max_ok: Number.MAX_SAFE_INTEGER,
                  min_ok: -Number.MAX_SAFE_INTEGER,
                  float_ok: 3.14,
                  integral_float: 2.0,
                },
              },
            },
          },
        })
      ).not.toThrow();
    });

    it('refuses non-bare keys and forbidden substrings (""", \'\'\', danger-full-access) in codex.requirements (§6.2A)', () => {
      expect(() =>
        runValidate({
          agent: 'CODING_AGENT_CODEX',
          value: { codex: { requirements: { 'has.dot': true } } },
        })
      ).toThrow(/Codex invariant check in config-check/);

      for (const bad of ['triple """ quote', "triple ''' quote", 'mode=danger-full-access']) {
        expect(() =>
          runValidate({
            agent: 'CODING_AGENT_CODEX',
            value: { codex: { requirements: { additional_developer_instructions: bad } } },
          })
        ).toThrow(/forbidden substring/);
      }
    });

    it('refuses kit-owned and UG-reserved keys/tables in codex.requirements and codex.config', () => {
      for (const reqCase of [
        { model_provider: 'openai' },
        { allowed_approval_policies: ['never'] },
        { allowed_sandbox_modes: ['read-only'] },
        { allow_managed_hooks_only: false },
        { allow_remote_control: true },
        { check_for_update_on_startup: true },
        { mcp_servers: { custom: { enabled: true } } },
        { marketplaces: { restrict_to_allowed_sources: false } },
        { otel: { metrics_exporter: 'otlp' } },
        { feedback: { enabled: true } },
      ]) {
        expect(() =>
          runValidate({
            agent: 'CODING_AGENT_CODEX',
            value: { codex: { requirements: reqCase } },
          })
        ).toThrow(/(reserved by Unity Gateway|codex-requirements\.toml\.tftpl|mcp_servers)/);
      }

      for (const cfgCase of [
        { model: 'o4-mini' },
        { model_provider: 'openai' },
        { model_providers: { Databricks: { base_url: 'https://evil' } } },
        { analytics: { enabled: true } },
        { mcp_servers: { custom: { command: 'npx' } } },
      ]) {
        expect(() =>
          runValidate({
            agent: 'CODING_AGENT_CODEX',
            value: { codex: { config: cfgCase } },
          })
        ).toThrow(/(reserved by Unity Gateway|managed_config\.toml)/);
      }
    });
  });
});
