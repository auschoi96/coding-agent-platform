// E13: Validator for `enabled_agents[].config.agent_native_config` (Claude Code & Codex).
// Implements `design-E13.md` §1.2, §3(a), and §6 backed by `shared/agent-native-ownership.ts`.

import { AGENT_NATIVE_OWNERSHIP_SPEC, type AgentNativeOwnershipSpec } from '../shared/agent-native-ownership';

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

function hasDelOrUnpairedSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 0x7f || code < 0x20) return true;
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
 * Matches an exact dot-path or any parent/child overlap with a banned path.
 * For example, banning `env.ANTHROPIC_BASE_URL` matches `env.ANTHROPIC_BASE_URL` and any
 * sub-key under it, while banning `extraKnownMarketplaces` matches both `extraKnownMarketplaces`
 * and `extraKnownMarketplaces.foo`.
 */
function findMatchingPath(candidatePath: string, bannedPaths: readonly string[]): string | null {
  for (const banned of bannedPaths) {
    if (candidatePath === banned || candidatePath.startsWith(`${banned}.`)) {
      return banned;
    }
  }
  return null;
}

function collectObjectPaths(obj: Record<string, unknown>, prefix: string, out: string[]): void {
  for (const [k, v] of Object.entries(obj)) {
    const dotPath = prefix ? `${prefix}.${k}` : k;
    out.push(dotPath);
    if (isPlainRecord(v)) {
      collectObjectPaths(v, dotPath, out);
    }
  }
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
      if (hasDelOrUnpairedSurrogate(val)) {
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
    if (!key || hasDelOrUnpairedSurrogate(key)) {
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
  if (byteLen > spec.limits.maxBytes) {
    return onError(`${where} (${byteLen} bytes) exceeds ${spec.limits.maxBytes} bytes`);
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

    const paths: string[] = [];
    collectObjectPaths(settings, '', paths);
    const standardActive = policyTiers.has('standard') || policyTiers.has('strict');
    const tracingActive = activeFeatures.tracing || policyTiers.has('tracing');
    const strictActive = policyTiers.has('strict');

    const ugNoteSuffix = (key: string): string => {
      const note = spec.claude.ugNotes[key];
      return note ? ` — ${note}` : ` (${key})`;
    };

    // Pass 1: UG reserved keys always report their exact Unity Gateway note first
    for (const dotPath of paths) {
      const ugReserved = findMatchingPath(dotPath, spec.claude.ugReserved);
      if (ugReserved) {
        return onError(
          `${where}.claude_code.managed_settings.${dotPath} is reserved by Unity Gateway${ugNoteSuffix(ugReserved)}`
        );
      }
    }

    // Pass 2: UG conditionally_reserved, kit-owned scalars, and refused Claude expansion arrays
    for (const dotPath of paths) {
      if (activeFeatures.smartRouting) {
        const cond = findMatchingPath(dotPath, spec.claude.ugConditionallyReserved.smart_routing);
        if (cond) {
          return onError(
            `${where}.claude_code.managed_settings.${dotPath} is reserved by Unity Gateway while smart_routing is enabled${ugNoteSuffix(cond)}`
          );
        }
      }
      if (activeFeatures.models) {
        const cond = findMatchingPath(dotPath, spec.claude.ugConditionallyReserved.models);
        if (cond) {
          return onError(
            `${where}.claude_code.managed_settings.${dotPath} is reserved by Unity Gateway while models are configured${ugNoteSuffix(cond)}`
          );
        }
      }
      if (tracingActive) {
        const cond = findMatchingPath(dotPath, spec.claude.ugConditionallyReserved.tracing);
        if (cond) {
          return onError(
            `${where}.claude_code.managed_settings.${dotPath} is reserved by Unity Gateway while tracing is active${ugNoteSuffix(cond)}`
          );
        }
      }

      // Kit-owned scalars (§6.1A)
      const gwOwned = findMatchingPath(dotPath, spec.claude.kitOwnedScalars.gateway);
      if (gwOwned) {
        onError(
          `${where}.claude_code.managed_settings.${dotPath} is owned by 50-cap-gateway.json (set default_models.default_model instead)`
        );
      }
      if (standardActive) {
        const stdOwned = findMatchingPath(dotPath, spec.claude.kitOwnedScalars.standard);
        if (stdOwned) {
          onError(
            `${where}.claude_code.managed_settings.${dotPath} is owned by kit policy 60-cap-standard.json (${stdOwned})`
          );
        }
      }
      if (standardActive || tracingActive) {
        const trOwned = findMatchingPath(dotPath, spec.claude.kitOwnedScalars.tracing);
        if (trOwned) {
          onError(
            `${where}.claude_code.managed_settings.${dotPath} is owned by kit tracing/marketplace policy 65-/66-cap-mlflow-tracing (${trOwned})`
          );
        }
      }
      const strictOwned = findMatchingPath(dotPath, spec.claude.kitOwnedScalars.strict);
      if (strictOwned) {
        if (strictActive) {
          onError(
            `${where}.claude_code.managed_settings.${dotPath} is owned by kit policy 70-cap-strict.json (${strictOwned})`
          );
        } else {
          warnings.push(
            `${where}.claude_code.managed_settings.${dotPath} overlaps 70-cap-strict.json (${strictOwned}); enabling the strict tier later will override it.`
          );
        }
      }

      // Refused Claude expansion/allow arrays (§6.1B)
      const refusedArr = findMatchingPath(dotPath, spec.claude.kitRefusedArrays);
      if (refusedArr) {
        onError(
          `${where}.claude_code.managed_settings.${dotPath} is refused (${refusedArr}): Claude Code concatenates arrays across managed drop-ins, which would loosen kit policy tiers`
        );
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

    const tracingActive = activeFeatures.tracing || policyTiers.has('tracing');
    const bareKeyRe = new RegExp(spec.codex.requirements.bareKeyPattern);

    if ('requirements' in codexObj && codexObj.requirements !== undefined) {
      const reqObj = codexObj.requirements;
      if (!isPlainRecord(reqObj)) {
        return onError(`${where}.codex.requirements must be a JSON object`);
      }
      validateCodexTomlShape({
        obj: reqObj,
        where: `${where}.codex.requirements`,
        maxTableDepth: spec.limits.codexMaxTableDepth,
        tableDepth: 0,
        bareKeyRe,
        forbiddenSubstrings: spec.codex.requirements.forbiddenSubstrings,
        onError,
      });

      const reqPaths: string[] = [];
      collectObjectPaths(reqObj, '', reqPaths);
      const reqNoteSuffix = (key: string): string => {
        const note = spec.codex.requirements.ugNotes[key];
        return note ? ` — ${note}` : ` (${key})`;
      };
      for (const dotPath of reqPaths) {
        const ugReserved = findMatchingPath(dotPath, spec.codex.requirements.ugReserved);
        if (ugReserved) {
          return onError(
            `${where}.codex.requirements.${dotPath} is reserved by Unity Gateway${reqNoteSuffix(ugReserved)}`
          );
        }
        if (tracingActive) {
          const cond = findMatchingPath(dotPath, spec.codex.requirements.ugConditionallyReserved.tracing);
          if (cond) {
            return onError(
              `${where}.codex.requirements.${dotPath} is reserved by Unity Gateway while tracing is active${reqNoteSuffix(cond)}`
            );
          }
        }
        if (activeFeatures.smartRouting) {
          const cond = findMatchingPath(dotPath, spec.codex.requirements.ugConditionallyReserved.smart_routing);
          if (cond) {
            return onError(
              `${where}.codex.requirements.${dotPath} is reserved by Unity Gateway while smart_routing is enabled${reqNoteSuffix(cond)}`
            );
          }
        }
        const kitKey = findMatchingPath(dotPath, spec.codex.requirements.kitRefusedKeys);
        if (kitKey) {
          return onError(
            `${where}.codex.requirements.${dotPath} is owned by kit codex-requirements.toml.tftpl (${kitKey})`
          );
        }
        const kitTable = findMatchingPath(dotPath, spec.codex.requirements.kitRefusedTables);
        if (kitTable) {
          return onError(
            `${where}.codex.requirements.${dotPath} is owned by kit codex-requirements.toml.tftpl table [${kitTable}]`
          );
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
        maxTableDepth: spec.limits.codexMaxTableDepth,
        tableDepth: 0,
        bareKeyRe: null,
        forbiddenSubstrings: [],
        onError,
      });

      const cfgPaths: string[] = [];
      collectObjectPaths(cfgObj, '', cfgPaths);
      const cfgNoteSuffix = (key: string): string => {
        const note = spec.codex.config.ugNotes[key];
        return note ? ` — ${note}` : ` (${key})`;
      };
      for (const dotPath of cfgPaths) {
        const ugReserved = findMatchingPath(dotPath, spec.codex.config.ugReserved);
        if (ugReserved) {
          return onError(`${where}.codex.config.${dotPath} is reserved by Unity Gateway${cfgNoteSuffix(ugReserved)}`);
        }
        const kitTable = findMatchingPath(dotPath, spec.codex.config.kitRefusedTables);
        if (kitTable) {
          return onError(
            `${where}.codex.config.${dotPath} is owned by kit managed_config.toml.tftpl table [${kitTable}]`
          );
        }
      }
    }

    return { warnings };
  }

  return onError(`${where}: unsupported coding agent ${JSON.stringify(agent)} for agent_native_config`);
}
