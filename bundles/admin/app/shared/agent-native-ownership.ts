// E13: Unity Gateway `agent_native_config` ownership & kit policy precedence specification.
//
// Loaded from `shared/agent-native-ownership.json` (synced from canonical
// `ops/cap_kit_ops/data/agent_native_ownership.json`; pinned byte-for-byte by
// `server/coding-agent-config-parity.test.ts`).

import ownershipSpecJson from './agent-native-ownership.json';

export interface AgentNativeOwnershipSpec {
  readonly provenance: {
    readonly repo: string;
    readonly commit: string;
  };
  readonly limits: {
    readonly maxBytes: number;
    readonly codexMaxTableDepth: number;
  };
  readonly claude: {
    readonly ugReserved: readonly string[];
    readonly ugConditionallyReserved: {
      readonly smart_routing: readonly string[];
      readonly models: readonly string[];
      readonly tracing: readonly string[];
    };
    readonly ugDefault: readonly string[];
    readonly ugSharedList: readonly string[];
    readonly kitOwnedScalars: {
      readonly gateway: readonly string[];
      readonly standard: readonly string[];
      readonly tracing: readonly string[];
      readonly strict: readonly string[];
    };
    readonly kitRefusedArrays: readonly string[];
    readonly kitAllowedDenyArrays: readonly string[];
    readonly ugNotes: Readonly<Record<string, string>>;
  };
  readonly codex: {
    readonly requirements: {
      readonly ugReserved: readonly string[];
      readonly ugConditionallyReserved: {
        readonly tracing: readonly string[];
        readonly smart_routing: readonly string[];
      };
      readonly ugSharedTable: readonly string[];
      readonly kitRefusedKeys: readonly string[];
      readonly kitRefusedTables: readonly string[];
      readonly bareKeyPattern: string;
      readonly forbiddenSubstrings: readonly string[];
      readonly ugNotes: Readonly<Record<string, string>>;
    };
    readonly config: {
      readonly ugReserved: readonly string[];
      readonly ugSharedTable: readonly string[];
      readonly kitRefusedTables: readonly string[];
      readonly ugNotes: Readonly<Record<string, string>>;
    };
  };
}

export const AGENT_NATIVE_OWNERSHIP_SPEC: AgentNativeOwnershipSpec = ownershipSpecJson;

export const LEGACY_AGENT_NATIVE_SETTINGS_REMOVED_PREFIX = 'agent_native_settings is removed';

export function legacyAgentNativeSettingsError(where: string): string {
  return `${where}.config.agent_native_settings is removed; move its keys under agent_native_config.claude_code.managed_settings`;
}
