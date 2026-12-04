// E13: Validator for `enabled_agents[].config.agent_native_config` (Claude Code & Codex).
// Implements `design-E13.md` §1.2, §3(a), and §6 backed by the canonical
// `shared/agent-native-ownership.json` (byte-for-byte mirror of `ops/cap_kit_ops/data/agent_native_ownership.json`).

import {
  AGENT_NATIVE_OWNERSHIP_SPEC,
  type AgentNativeOwnershipSpec,
  type KitPathRule,
  type KitTieredRule,
  type UgOwnershipEntry,
} from '../shared/agent-native-ownership';

export interface AgentNativeActiveFeatures {
  models: boolean;
  tracing: boolean;
  smartRouting: boolean;
}

export interface ValidateAgentNativeConfigOpts {
  agent: string;
  value: unknown;
  where: string;
  activeFeatures: AgentNativeActiveFeatures;
  /** Active kit policy tiers (defaults to ['standard', 'tracing'] fail-closed). */
  policyTiers?: ReadonlySet<string>;
  /** Error factory so callers can throw their domain error (e.g. InputEditError). */
  onError: (message: string) => never;
  /** Optional custom check for plain JSON values (invisible Unicode, control chars, etc.). */
  checkPlainJson?: (val: unknown, path: string, rejectInvisible: boolean) => void;
  spec?: AgentNativeOwnershipSpec;
}

export interface ValidateAgentNativeConfigResult {
  warnings: string[];
}

const DEFAULT_POLICY_TIERS: ReadonlySet<string> = new Set(['standard', 'tracing']);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

function hasForbiddenControlOrSurrogate(s: string, allowTabNewlineCr: boolean): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 0x7f) return true;
    if (code < 0x20 && !(allowTabNewlineCr && (code === 0x09 || code === 0x0a || code === 0x0d))) {
      return true;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Matches an exact dot-path or any parent/child overlap with a rule path.
 * For example, banning `env.ANTHROPIC_BASE_URL` matches `env.ANTHROPIC_BASE_URL` and any
 * sub-key under it, while banning `extraKnownMarketplaces` matches both `extraKnownMarketplaces`
 * and `extraKnownMarketplaces.foo`.
 */
function findMatchingEntry<T extends { readonly path: string }>(
  candidatePath: string,
  entries: readonly T[]
): T | null {
  for (const entry of entries) {
    if (candidatePath === entry.path || candidatePath.startsWith(`${entry.path}.`)) {
      return entry;
    }
  }
  return null;
}

function collectObjectPaths(obj: Record<string, unknown>, prefix: string, out: Array<[string, unknown]>): void {
  for (const [k, v] of Object.entries(obj)) {
    const dotPath = prefix ? `${prefix}.${k}` : k;
    out.push([dotPath, v]);
    if (isPlainRecord(v)) {
      collectObjectPaths(v, dotPath, out);
    }
  }
}

function isFeatureActive(feature: string | null, activeFeatures: AgentNativeActiveFeatures): boolean {
  if (feature === 'smart_routing') return activeFeatures.smartRouting;
  if (feature === 'models') return activeFeatures.models;
  if (feature === 'tracing') return activeFeatures.tracing;
  return false;
}

function featureLabel(feature: string | null): string {
  if (feature === 'smart_routing') return 'smart_routing is enabled';
  if (feature === 'models') return 'models are configured';
  if (feature === 'tracing') return 'tracing is active';
  return `${feature ?? 'feature'} is active`;
}

function validateCodexTomlShape(opts: {
  obj: Record<string, unknown>;
  where: string;
  maxTableDepth: number;
  tableDepth: number;
  bareKeyRe: RegExp | null;
  forbiddenSubstrings: readonly string[];
  onError: (msg: string) => never;
}): void {
  const { obj, where, maxTableDepth, tableDepth, bareKeyRe, forbiddenSubstrings, onError } = opts;

  const checkScalarOrArray = (val: unknown, loc: string, insideArray: boolean): void => {
    if (val === null) {
      onError(`${loc} cannot be null (TOML has no null type; remove the key instead)`);
    }
    if (typeof val === 'string') {
      if (hasForbiddenControlOrSurrogate(val, true)) {
        onError(`${loc} contains forbidden control character or unpaired surrogate`);
      }
      for (const bad of forbiddenSubstrings) {
        if (val.includes(bad)) {
          onError(`${loc} contains forbidden substring ${JSON.stringify(bad)} (rejected by verify_codex_requirements)`);
        }
      }
      return;
    }
    if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        onError(`${loc} must be a finite number`);
      }
      return;
    }
    if (typeof val === 'boolean') return;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        const item: unknown = val[i];
        if (item === null) {
          onError(`${loc}[${i}] cannot be null (TOML has no null type)`);
        }
        if (isPlainRecord(item)) {
          onError(`${loc}[${i}] is an object inside an array (arrays of tables/objects are not supported in TOML)`);
        }
        checkScalarOrArray(item, `${loc}[${i}]`, true);
      }
      return;
    }
    if (isPlainRecord(val)) {
      if (insideArray) {
        onError(`${loc} is an object inside an array (arrays of tables/objects are not supported in TOML)`);
      }
      const nextDepth = tableDepth + 1;
      if (nextDepth > maxTableDepth) {
        onError(`${loc} exceeds maximum Codex TOML table nesting depth (${maxTableDepth})`);
      }
      validateCodexTomlShape({
        obj: val,
        where: loc,
        maxTableDepth,
        tableDepth: nextDepth,
        bareKeyRe,
        forbiddenSubstrings,
        onError,
      });
      return;
    }
    onError(`${loc} has unsupported TOML value type ${typeof val}`);
  };

  for (const [key, val] of Object.entries(obj)) {
    if (!key || hasForbiddenControlOrSurrogate(key, false)) {
      onError(`${where} contains invalid key ${JSON.stringify(key)}`);
    }
    if (bareKeyRe && !bareKeyRe.test(key)) {
      onError(
        `${where}.${key}: codex.requirements keys must match ${bareKeyRe.source} (quoted TOML keys are rejected by install.sh verify_codex_requirements)`
      );
    }
    checkScalarOrArray(val, `${where}.${key}`, false);
  }
}

function checkUgReservedPass(
  entriesWithVals: ReadonlyArray<readonly [string, unknown]>,
  entries: readonly UgOwnershipEntry[],
  prefix: string,
  onError: (msg: string) => never
): void {
  const reservedEntries = entries.filter((e) => e.class === 'reserved');
  for (const [dotPath] of entriesWithVals) {
    const hit = findMatchingEntry(dotPath, reservedEntries);
    if (hit) {
      onError(`${prefix}.${dotPath} is reserved by Unity Gateway — ${hit.note}`);
    }
  }
}

function checkUgConditionallyReserved(
  dotPath: string,
  entries: readonly UgOwnershipEntry[],
  activeFeatures: AgentNativeActiveFeatures,
  prefix: string,
  onError: (msg: string) => never
): void {
  const condEntries = entries.filter(
    (e) => e.class === 'conditionally_reserved' && isFeatureActive(e.feature, activeFeatures)
  );
  const hit = findMatchingEntry(dotPath, condEntries);
  if (hit) {
    onError(`${prefix}.${dotPath} is reserved by Unity Gateway while ${featureLabel(hit.feature)} — ${hit.note}`);
  }
}

function isTierRuleActive(
  rule: KitTieredRule,
  standardActive: boolean,
  tracingActive: boolean,
  strictActive: boolean
): boolean {
  if (rule.tier === 'gateway') return true;
  if (rule.tier === 'standard') return standardActive;
  if (rule.tier === 'tracing') return tracingActive;
  if (rule.tier === 'strict') return strictActive;
  return true;
}

export function validateAgentNativeConfig(opts: ValidateAgentNativeConfigOpts): ValidateAgentNativeConfigResult {
  const { agent, value, where, activeFeatures, onError, checkPlainJson } = opts;
  const spec = opts.spec ?? AGENT_NATIVE_OWNERSHIP_SPEC;
  const policyTiers = opts.policyTiers ?? DEFAULT_POLICY_TIERS;
  const warnings: string[] = [];

  if (!isPlainRecord(value)) {
    return onError(`${where} must be a JSON object`);
  }

  if (checkPlainJson) {
    checkPlainJson(value, where, true);
  }

  const byteLen = Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (byteLen > spec.max_bytes) {
    return onError(`${where} (${byteLen} bytes) exceeds ${spec.max_bytes} bytes`);
  }

  const topKeys = Object.keys(value).sort();
  if (agent === 'CODING_AGENT_CLAUDE_CODE') {
    if (topKeys.length !== 1 || topKeys[0] !== 'claude_code') {
      return onError(
        `${where} for CODING_AGENT_CLAUDE_CODE must contain only the "claude_code" variant (got: ${topKeys.join(', ') || 'empty object'})`
      );
    }
    const claudeObj = value.claude_code;
    if (!isPlainRecord(claudeObj)) {
      return onError(`${where}.claude_code must be a JSON object`);
    }
    const claudeKeys = Object.keys(claudeObj).sort();
    if (claudeKeys.length !== 1 || claudeKeys[0] !== 'managed_settings') {
      return onError(
        `${where}.claude_code must contain only "managed_settings" (got: ${claudeKeys.join(', ') || 'empty object'})`
      );
    }
    const settings = claudeObj.managed_settings;
    if (!isPlainRecord(settings)) {
      return onError(`${where}.claude_code.managed_settings must be a JSON object`);
    }

    const pathEntries: Array<[string, unknown]> = [];
    collectObjectPaths(settings, '', pathEntries);
    const standardActive = policyTiers.has('standard') || policyTiers.has('strict');
    const tracingTierActive = policyTiers.has('tracing');
    const strictActive = policyTiers.has('strict');
    const ugEntries = spec.ug_ownership.claude_code.managed_settings;
    const kitClaude = spec.kit_policy.claude_code.managed_settings;
    const allowedAddOnlyArrays = new Set(kitClaude.allowed_add_only_arrays.map((r) => r.path));
    const prefix = `${where}.claude_code.managed_settings`;

    // Pass 1: UG reserved keys always report their exact verbatim Unity Gateway note first
    checkUgReservedPass(pathEntries, ugEntries, prefix, onError);

    // Pass 2: UG conditionally_reserved, kit-owned scalars/tables, strict-tier scalars, and refused/allowed arrays
    for (const [dotPath, val] of pathEntries) {
      checkUgConditionallyReserved(dotPath, ugEntries, activeFeatures, prefix, onError);

      const scalarHit = findMatchingEntry(dotPath, kitClaude.refused_scalars);
      if (scalarHit && isTierRuleActive(scalarHit, standardActive, tracingTierActive, strictActive)) {
        return onError(`${prefix}.${dotPath} is refused (${scalarHit.path}): ${scalarHit.reason}`);
      }

      const tableHit = findMatchingEntry(dotPath, kitClaude.refused_tables);
      if (tableHit && (standardActive || tracingTierActive)) {
        return onError(`${prefix}.${dotPath} is refused (${tableHit.path}): ${tableHit.reason}`);
      }

      const strictHit = findMatchingEntry(dotPath, kitClaude.strict_tier_scalars);
      if (strictHit) {
        if (strictActive) {
          return onError(`${prefix}.${dotPath} is refused (${strictHit.path}): ${strictHit.reason}`);
        }
        warnings.push(
          `${prefix}.${dotPath} overlaps ${strictHit.path} (${strictHit.reason}); enabling the strict tier later will override it.`
        );
      }

      const arrHit: KitPathRule | null = findMatchingEntry(dotPath, kitClaude.refused_arrays);
      if (arrHit) {
        return onError(`${prefix}.${dotPath} is refused (${arrHit.path}): ${arrHit.reason}`);
      }

      if (allowedAddOnlyArrays.has(dotPath) && !Array.isArray(val)) {
        return onError(`${prefix}.${dotPath} must be a JSON array`);
      }
    }

    return { warnings };
  }

  if (agent === 'CODING_AGENT_CODEX') {
    if (topKeys.length !== 1 || topKeys[0] !== 'codex') {
      return onError(
        `${where} for CODING_AGENT_CODEX must contain only the "codex" variant (got: ${topKeys.join(', ') || 'empty object'})`
      );
    }
    const codexObj = value.codex;
    if (!isPlainRecord(codexObj)) {
      return onError(`${where}.codex must be a JSON object`);
    }
    const codexKeys = Object.keys(codexObj).sort();
    const unknownCodex = codexKeys.filter((k) => k !== 'config' && k !== 'requirements');
    if (unknownCodex.length > 0) {
      return onError(`${where}.codex has unsupported keys: ${unknownCodex.join(', ')} (allowed: config, requirements)`);
    }
    if (codexKeys.length === 0) {
      return onError(`${where}.codex must specify at least one of "config" or "requirements"`);
    }

    const kitCodexReq = spec.kit_policy.codex.requirements;
    const bareKeyRe = kitCodexReq.require_bare_keys ? new RegExp(spec.codex_bare_key_regex) : null;

    if ('requirements' in codexObj && codexObj.requirements !== undefined) {
      const reqObj = codexObj.requirements;
      if (!isPlainRecord(reqObj)) {
        return onError(`${where}.codex.requirements must be a JSON object`);
      }
      validateCodexTomlShape({
        obj: reqObj,
        where: `${where}.codex.requirements`,
        maxTableDepth: spec.codex_max_depth,
        tableDepth: 0,
        bareKeyRe,
        forbiddenSubstrings: kitCodexReq.forbidden_value_substrings,
        onError,
      });

      const reqEntries: Array<[string, unknown]> = [];
      collectObjectPaths(reqObj, '', reqEntries);
      const ugReqEntries = spec.ug_ownership.codex.requirements;
      const reqPrefix = `${where}.codex.requirements`;

      checkUgReservedPass(reqEntries, ugReqEntries, reqPrefix, onError);

      for (const [dotPath] of reqEntries) {
        checkUgConditionallyReserved(dotPath, ugReqEntries, activeFeatures, reqPrefix, onError);

        const kitKeyHit = findMatchingEntry(dotPath, kitCodexReq.refused_top_level_keys);
        if (kitKeyHit) {
          return onError(`${reqPrefix}.${dotPath} is refused (${kitKeyHit.path}): ${kitKeyHit.reason}`);
        }
        const kitTableHit = findMatchingEntry(dotPath, kitCodexReq.refused_tables);
        if (kitTableHit) {
          return onError(`${reqPrefix}.${dotPath} is refused ([${kitTableHit.path}]): ${kitTableHit.reason}`);
        }
      }
    }

    if ('config' in codexObj && codexObj.config !== undefined) {
      const cfgObj = codexObj.config;
      if (!isPlainRecord(cfgObj)) {
        return onError(`${where}.codex.config must be a JSON object`);
      }
      validateCodexTomlShape({
        obj: cfgObj,
        where: `${where}.codex.config`,
        maxTableDepth: spec.codex_max_depth,
        tableDepth: 0,
        bareKeyRe: null,
        forbiddenSubstrings: [],
        onError,
      });

      const cfgEntries: Array<[string, unknown]> = [];
      collectObjectPaths(cfgObj, '', cfgEntries);
      const ugCfgEntries = spec.ug_ownership.codex.config;
      const kitCodexCfg = spec.kit_policy.codex.config;
      const cfgPrefix = `${where}.codex.config`;

      checkUgReservedPass(cfgEntries, ugCfgEntries, cfgPrefix, onError);

      for (const [dotPath] of cfgEntries) {
        const kitTableHit = findMatchingEntry(dotPath, kitCodexCfg.refused_tables);
        if (kitTableHit) {
          return onError(`${cfgPrefix}.${dotPath} is refused ([${kitTableHit.path}]): ${kitTableHit.reason}`);
        }
      }
    }

    return { warnings };
  }

  return onError(`${where}: unsupported coding agent ${JSON.stringify(agent)} for agent_native_config`);
}
