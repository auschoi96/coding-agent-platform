// E13: Unity Gateway `agent_native_config` ownership & kit policy precedence specification.
//
// Loaded from `shared/agent-native-ownership.json` — a byte-for-byte mirror of canonical
// `ops/cap_kit_ops/data/agent_native_ownership.json` (pinned by
// `server/coding-agent-config-parity.test.ts`).

import ownershipSpecJson from './agent-native-ownership.json';

export type UgOwnershipClass = 'reserved' | 'conditionally_reserved' | 'default' | 'shared_list' | 'shared_table';

export type UgOwnershipFeature = 'models' | 'tracing' | 'smart_routing';

export interface UgOwnershipEntry {
  readonly path: string;
  readonly class: string;
  readonly feature: string | null;
  readonly in_managed_file: boolean;
  readonly note: string;
}

export interface KitOwnedRule {
  readonly path: string;
  readonly reason: string;
  readonly file: string;
  readonly tier?: string;
}

export interface KitRefusedArrayRule {
  readonly path: string;
  readonly reason: string;
  readonly tier: string;
}

export interface KitPathRule {
  readonly path: string;
  readonly reason: string;
}

export interface AgentNativeReasonTemplates {
  readonly ug_reserved: string;
  readonly ug_conditional: string;
  readonly kit_owned: string;
  readonly kit_refused_array: string;
  readonly legacy: string;
  readonly codex_alias: string;
  readonly codex_unknown_key: string;
  readonly codex_type_error: string;
  readonly codex_number_range: string;
  readonly codex_max_depth: string;
}

export interface CodexSchemaNode {
  readonly type: string;
  readonly min?: number;
  readonly max?: number;
  readonly values?: readonly string[] | CodexSchemaNode;
  readonly items?: CodexSchemaNode;
  readonly fields?: Readonly<Record<string, CodexSchemaNode>>;
  readonly extra_values?: CodexSchemaNode;
}

export interface CodexConfigAliasEntry {
  readonly legacy: string;
  readonly canonical: string;
  readonly source: string;
}

export interface CodexConfigAliasesSpec {
  readonly codex_version: string;
  readonly upstream_repo: string;
  readonly upstream_commit: string;
  readonly sources: readonly string[];
  readonly aliases: readonly CodexConfigAliasEntry[];
}

export interface CodexRequirementsSchemaSpec {
  readonly codex_version: string;
  readonly upstream_repo: string;
  readonly upstream_tag: string;
  readonly upstream_commit: string;
  readonly source_file: string;
  readonly source_sha256: string;
  readonly aliases: Readonly<Record<string, string>>;
  readonly fields: Readonly<Record<string, CodexSchemaNode>>;
}

export interface AgentNativeOwnershipSpec {
  readonly schema_version: number;
  readonly upstream_repo: string;
  readonly upstream_commit: string;
  readonly max_bytes: number;
  readonly codex_max_depth: number;
  readonly codex_bare_key_regex: string;
  readonly codex_number_abs_limit_exclusive: number;
  readonly legacy_key: string;
  readonly agents: Readonly<
    Record<
      string,
      {
        readonly variant: string;
        readonly sections: readonly string[];
      }
    >
  >;
  readonly ug_ownership: {
    readonly claude_code: {
      readonly managed_settings: readonly UgOwnershipEntry[];
    };
    readonly codex: {
      readonly requirements: readonly UgOwnershipEntry[];
      readonly config: readonly UgOwnershipEntry[];
    };
  };
  readonly kit_policy: {
    readonly claude_code: {
      readonly managed_settings: {
        readonly refused_scalars: readonly KitOwnedRule[];
        readonly strict_tier_scalars: readonly KitOwnedRule[];
        readonly refused_tables: readonly KitOwnedRule[];
        readonly refused_arrays: readonly KitRefusedArrayRule[];
        readonly allowed_add_only_arrays: readonly KitPathRule[];
      };
    };
    readonly codex: {
      readonly requirements: {
        readonly refused_top_level_keys: readonly KitOwnedRule[];
        readonly refused_tables: readonly KitOwnedRule[];
        readonly forbidden_value_substrings: readonly string[];
        readonly require_bare_keys: boolean;
      };
      readonly config: {
        readonly refused_tables: readonly KitOwnedRule[];
      };
    };
  };
  readonly reason_templates: AgentNativeReasonTemplates;
  readonly feature_labels: Readonly<Record<string, string>>;
  readonly codex_config_aliases: CodexConfigAliasesSpec;
  readonly codex_requirements_schema: CodexRequirementsSchemaSpec;
}

export const AGENT_NATIVE_OWNERSHIP_SPEC: AgentNativeOwnershipSpec = ownershipSpecJson;

export const LEGACY_AGENT_NATIVE_SETTINGS_REMOVED_PREFIX = 'agent_native_settings is removed';

export function legacyAgentNativeSettingsError(where: string): string {
  return `${where}.config.${AGENT_NATIVE_OWNERSHIP_SPEC.reason_templates.legacy}`;
}
