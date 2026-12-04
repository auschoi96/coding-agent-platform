// E13: Validator for `enabled_agents[].config.agent_native_config` (Claude Code & Codex).
// Implements `design-E13.md` §1.2, §3(a), §6 and E13-2b unified `reason_templates` + 4-tier
// priority order backed by `shared/agent-native-ownership.json` (byte-for-byte mirror of
// `ops/cap_kit_ops/data/agent_native_ownership.json`).

import {
  AGENT_NATIVE_OWNERSHIP_SPEC,
  type AgentNativeOwnershipSpec,
  type KitOwnedRule,
  type KitRefusedArrayRule,
  type UgOwnershipEntry,
} from '../shared/agent-native-ownership';

export interface AgentNativeActiveFeatures {
  models: boolean;
  tracing: boolean;
  smartRouting: boolean;
}

export interface CheckAgentNativeSectionOpts {
  activeFeatures: AgentNativeActiveFeatures;
  /** Active kit policy tiers (defaults to ['standard', 'tracing'] fail-closed). */
  policyTiers?: ReadonlySet<string>;
  spec?: AgentNativeOwnershipSpec;
}

export interface CheckAgentNativeSectionResult {
  errors: string[];
  warnings: string[];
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
// TOML 1.0 64-bit signed integer bounds: -2^63 <= v < 2^63 (both endpoints exact in IEEE-754).
const CODEX_TOML_INT64_MIN = -(2 ** 63);
const CODEX_TOML_INT64_MAX_EXCL = 2 ** 63;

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

function pathMatchesRule(candidatePath: string, rulePath: string): boolean {
  return candidatePath === rulePath || candidatePath.startsWith(`${rulePath}.`);
}

function mostSpecificRule<T extends { readonly path: string }>(candidatePath: string, rules: readonly T[]): T | null {
  let best: T | null = null;
  let bestLen = -1;
  for (const rule of rules) {
    if (pathMatchesRule(candidatePath, rule.path) && rule.path.length > bestLen) {
      best = rule;
      bestLen = rule.path.length;
    }
  }
  return best;
}

function iterLeafPaths(obj: Record<string, unknown>, prefix: string, out: Array<[string, unknown]>): void {
  for (const [k, v] of Object.entries(obj)) {
    const dotPath = prefix ? `${prefix}.${k}` : k;
    if (isPlainRecord(v) && Object.keys(v).length > 0) {
      iterLeafPaths(v, dotPath, out);
    } else {
      out.push([dotPath, v]);
    }
  }
}

function isFeatureActive(feature: string | null, activeFeatures: AgentNativeActiveFeatures): boolean {
  if (feature === 'smart_routing') return activeFeatures.smartRouting;
  if (feature === 'models') return activeFeatures.models;
  if (feature === 'tracing') return activeFeatures.tracing;
  return false;
}

function formatTemplate(template: string, vars: Readonly<Record<string, string>>): string {
  return template.replace(/\{([a-z_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match
  );
}

/**
 * Evaluates one `agent_native_config` section in strict 4-tier priority order using
 * `agent-native-ownership.json:reason_templates` (exact parity with Python
 * `ops/cap_kit_ops/coding_agent_config.py:check_agent_native_section`).
 *
 * Priority order (stop at first matching tier per leaf, deduplicated to one error per matched rule):
 *   1. UG `reserved` (most specific path);
 *   2. UG `conditionally_reserved` (when its feature is active, most specific path);
 *   3. Kit-owned scalar or table (most specific path; strict-tier scalars refuse if strict active else warn);
 *   4. Kit-refused array (most specific path).
 */
export function checkAgentNativeSection(
  variant: 'claude_code' | 'codex',
  section: 'managed_settings' | 'config' | 'requirements',
  payload: Record<string, unknown>,
  opts: CheckAgentNativeSectionOpts
): CheckAgentNativeSectionResult {
  const spec = opts.spec ?? AGENT_NATIVE_OWNERSHIP_SPEC;
  const templates = spec.reason_templates;
  const featureLabels = spec.feature_labels;
  const policyTiers = opts.policyTiers ?? DEFAULT_POLICY_TIERS;

  let ugRules: readonly UgOwnershipEntry[] = [];
  const kitOwnedRules: KitOwnedRule[] = [];
  const strictScalarRules: KitOwnedRule[] = [];
  let kitRefusedArrays: readonly KitRefusedArrayRule[] = [];
  let allowedArrays: ReadonlySet<string> = new Set();

  if (variant === 'claude_code' && section === 'managed_settings') {
    ugRules = spec.ug_ownership.claude_code.managed_settings;
    const kp = spec.kit_policy.claude_code.managed_settings;
    for (const r of kp.refused_scalars) {
      if (r.tier !== 'tracing' || policyTiers.has('tracing')) {
        kitOwnedRules.push(r);
      }
    }
    for (const r of kp.refused_tables) {
      kitOwnedRules.push(r);
    }
    for (const r of kp.strict_tier_scalars) {
      if (policyTiers.has('strict')) {
        kitOwnedRules.push(r);
      } else {
        strictScalarRules.push(r);
      }
    }
    kitRefusedArrays = kp.refused_arrays;
    allowedArrays = new Set(kp.allowed_add_only_arrays.map((r) => r.path));
  } else if (variant === 'codex' && section === 'requirements') {
    ugRules = spec.ug_ownership.codex.requirements;
    const kp = spec.kit_policy.codex.requirements;
    kitOwnedRules.push(...kp.refused_top_level_keys, ...kp.refused_tables);
  } else if (variant === 'codex' && section === 'config') {
    ugRules = spec.ug_ownership.codex.config;
    const kp = spec.kit_policy.codex.config;
    kitOwnedRules.push(...kp.refused_tables);
  }

  const ugReservedRules = ugRules.filter((r) => r.class === 'reserved');
  const ugCondRules = ugRules.filter(
    (r) => r.class === 'conditionally_reserved' && isFeatureActive(r.feature, opts.activeFeatures)
  );

  const errors: string[] = [];
  const warnings: string[] = [];
  const emitted = new Set<string>();
  const leaves: Array<[string, unknown]> = [];
  iterLeafPaths(payload, '', leaves);

  for (const [leafPath, val] of leaves) {
    // 1. UG reserved (most specific path).
    const ugRes = mostSpecificRule(leafPath, ugReservedRules);
    if (ugRes) {
      const key = `ug_reserved:${ugRes.path}`;
      if (!emitted.has(key)) {
        emitted.add(key);
        errors.push(formatTemplate(templates.ug_reserved, { path: ugRes.path, note: ugRes.note }));
      }
      continue;
    }

    // 2. UG conditionally_reserved (active feature, most specific path).
    const ugCond = mostSpecificRule(leafPath, ugCondRules);
    if (ugCond) {
      const key = `ug_conditional:${ugCond.path}`;
      if (!emitted.has(key)) {
        emitted.add(key);
        const feat = ugCond.feature ?? '';
        errors.push(
          formatTemplate(templates.ug_conditional, {
            path: ugCond.path,
            feature: featureLabels[feat] ?? feat,
            note: ugCond.note,
          })
        );
      }
      continue;
    }

    // 3. Kit-owned scalar or table (most specific path).
    const kitOwned = mostSpecificRule(leafPath, kitOwnedRules);
    if (kitOwned) {
      const key = `kit_owned:${kitOwned.path}`;
      if (!emitted.has(key)) {
        emitted.add(key);
        errors.push(
          formatTemplate(templates.kit_owned, {
            path: kitOwned.path,
            file: kitOwned.file,
            reason: kitOwned.reason,
          })
        );
      }
      continue;
    }

    // 3b. Strict-tier scalar when strict tier is not active -> warn using kit_owned template.
    const strictRule = mostSpecificRule(leafPath, strictScalarRules);
    if (strictRule) {
      const key = `kit_owned_warn:${strictRule.path}`;
      if (!emitted.has(key)) {
        emitted.add(key);
        warnings.push(
          formatTemplate(templates.kit_owned, {
            path: strictRule.path,
            file: strictRule.file,
            reason: strictRule.reason,
          })
        );
      }
      continue;
    }

    // 4. Kit-refused array (most specific path).
    const arrRule = mostSpecificRule(leafPath, kitRefusedArrays);
    if (arrRule) {
      const key = `kit_refused_array:${arrRule.path}`;
      if (!emitted.has(key)) {
        emitted.add(key);
        errors.push(
          formatTemplate(templates.kit_refused_array, {
            path: arrRule.path,
            tier: arrRule.tier,
            reason: arrRule.reason,
          })
        );
      }
      continue;
    }

    // 5. Allowed add-only arrays must be JSON arrays when set.
    if (allowedArrays.has(leafPath) && !Array.isArray(val)) {
      const key = `array_type:${leafPath}`;
      if (!emitted.has(key)) {
        emitted.add(key);
        errors.push(`${leafPath} must be a JSON array`);
      }
    }
  }

  return { errors, warnings };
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
      if (Number.isInteger(val) && (val < CODEX_TOML_INT64_MIN || val >= CODEX_TOML_INT64_MAX_EXCL)) {
        onError(`${loc} integer ${val} is outside TOML 64-bit signed integer range [-2^63, 2^63)`);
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

    const secWhere = `${where}.claude_code.managed_settings`;
    const res = checkAgentNativeSection('claude_code', 'managed_settings', settings, {
      activeFeatures,
      policyTiers,
      spec,
    });
    if (res.errors.length > 0) {
      return onError(`${secWhere}: ${res.errors[0]}`);
    }
    for (const w of res.warnings) {
      warnings.push(`${secWhere}: ${w}`);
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
      const reqWhere = `${where}.codex.requirements`;
      validateCodexTomlShape({
        obj: reqObj,
        where: reqWhere,
        maxTableDepth: spec.codex_max_depth,
        tableDepth: 0,
        bareKeyRe,
        forbiddenSubstrings: kitCodexReq.forbidden_value_substrings,
        onError,
      });

      const res = checkAgentNativeSection('codex', 'requirements', reqObj, {
        activeFeatures,
        policyTiers,
        spec,
      });
      if (res.errors.length > 0) {
        return onError(`${reqWhere}: ${res.errors[0]}`);
      }
      for (const w of res.warnings) {
        warnings.push(`${reqWhere}: ${w}`);
      }
    }

    if ('config' in codexObj && codexObj.config !== undefined) {
      const cfgObj = codexObj.config;
      if (!isPlainRecord(cfgObj)) {
        return onError(`${where}.codex.config must be a JSON object`);
      }
      const cfgWhere = `${where}.codex.config`;
      validateCodexTomlShape({
        obj: cfgObj,
        where: cfgWhere,
        maxTableDepth: spec.codex_max_depth,
        tableDepth: 0,
        bareKeyRe: null,
        forbiddenSubstrings: [],
        onError,
      });

      const res = checkAgentNativeSection('codex', 'config', cfgObj, {
        activeFeatures,
        policyTiers,
        spec,
      });
      if (res.errors.length > 0) {
        return onError(`${cfgWhere}: ${res.errors[0]}`);
      }
      for (const w of res.warnings) {
        warnings.push(`${cfgWhere}: ${w}`);
      }
    }

    return { warnings };
  }

  return onError(`${where}: unsupported coding agent ${JSON.stringify(agent)} for agent_native_config`);
}
