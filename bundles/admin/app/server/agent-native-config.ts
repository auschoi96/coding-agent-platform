// E13: Validator for `enabled_agents[].config.agent_native_config` (Claude Code & Codex).
// Implements `design-E13.md` §1.2, §3(a), §6 and E13-2b unified `reason_templates`,
// 8-tier priority order, Codex 0.166.0 requirements schema, alias refusals, and
// 64-bit number/depth bounds backed by `shared/agent-native-ownership.json`
// (byte-for-byte mirror of `ops/cap_kit_ops/data/agent_native_ownership.json`).

import {
  AGENT_NATIVE_OWNERSHIP_SPEC,
  type AgentNativeOwnershipSpec,
  type CodexSchemaNode,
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

function iterLeafSegments(
  obj: Record<string, unknown>,
  prefix: readonly string[],
  out: Array<[readonly string[], unknown]>
): void {
  for (const [k, v] of Object.entries(obj)) {
    const segs = [...prefix, k];
    if (isPlainRecord(v) && Object.keys(v).length > 0) {
      iterLeafSegments(v, segs, out);
    } else {
      out.push([segs, v]);
    }
  }
}

function hasOutOfRangeCodexNumber(val: unknown, limit: number): boolean {
  if (typeof val === 'boolean') return false;
  if (typeof val === 'number') {
    return !Number.isFinite(val) || Math.abs(val) >= limit;
  }
  if (Array.isArray(val)) {
    return val.some((item) => hasOutOfRangeCodexNumber(item, limit));
  }
  return false;
}

function describeCodexSchemaType(node: CodexSchemaNode): string {
  const kind = node.type;
  if (kind === 'bool') return 'boolean';
  if (kind === 'string') return 'string';
  if (kind === 'int') {
    const lo = node.min;
    const hi = node.max;
    if (lo !== undefined && hi !== undefined) return `integer (${lo}..${hi})`;
    if (lo !== undefined) return `integer (>= ${lo})`;
    return 'integer';
  }
  if (kind === 'enum') {
    const vals = Array.isArray(node.values) ? node.values : [];
    return `one of: ${vals.join(', ')}`;
  }
  if (kind === 'list') {
    return `array of ${node.items ? describeCodexSchemaType(node.items) : 'unknown'}`;
  }
  if (kind === 'object' || kind === 'map') return 'table (object)';
  if (kind === 'array_of_tables') return "array of tables (not supported by the kit's TOML renderer)";
  return kind;
}

function checkCodexSchemaValue(val: unknown, node: CodexSchemaNode): boolean {
  const kind = node.type;
  if (kind === 'bool') return typeof val === 'boolean';
  if (kind === 'string') return typeof val === 'string';
  if (kind === 'int') {
    if (typeof val !== 'number' || !Number.isInteger(val)) return false;
    if (node.min !== undefined && val < node.min) return false;
    if (node.max !== undefined && val > node.max) return false;
    return true;
  }
  if (kind === 'enum') {
    return typeof val === 'string' && Array.isArray(node.values) && node.values.includes(val);
  }
  if (kind === 'list') {
    const itemNode = node.items;
    return Array.isArray(val) && itemNode !== undefined && val.every((item) => checkCodexSchemaValue(item, itemNode));
  }
  if (kind === 'object' || kind === 'map') return isPlainRecord(val);
  if (kind === 'array_of_tables') return false;
  return false;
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
 * Evaluates one `agent_native_config` section in strict priority order using
 * `agent-native-ownership.json:reason_templates` (exact parity with Python
 * `ops/cap_kit_ops/coding_agent_config.py:check_agent_native_section`).
 *
 * Priority order (stop at first matching tier per leaf, deduplicated to one error per matched rule):
 *   0. Codex requirements legacy aliases (`feature_requirements`, `experimental_network`);
 *   1. UG `reserved` (most specific path);
 *   2. UG `conditionally_reserved` (when its feature is active, most specific path);
 *   3. Kit-owned scalar or table (most specific path; strict-tier scalars refuse if strict active else warn);
 *   4. Kit-refused array (most specific path);
 *   5. Allowed add-only array type check (`claude_code.managed_settings`);
 *   6. Codex TOML max depth (> 3) and 64-bit number bound (|v| >= 2^63, int or float);
 *   7. Pinned Codex requirements schema (unknown keys at every level, wrong types/enums).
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
  const reqSchema = spec.codex_requirements_schema;
  const codexVersion = reqSchema.codex_version;
  const reqAliases = reqSchema.aliases;
  const maxDepth = spec.codex_max_depth;
  const numLimit = spec.codex_number_abs_limit_exclusive;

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
  const leaves: Array<[readonly string[], unknown]> = [];
  iterLeafSegments(payload, [], leaves);

  for (const [segments, val] of leaves) {
    const leafPath = segments.join('.');

    // 0. Codex requirements legacy aliases must be refused outright so they can't bypass ownership checks.
    if (
      variant === 'codex' &&
      section === 'requirements' &&
      Object.prototype.hasOwnProperty.call(reqAliases, segments[0])
    ) {
      const topKey = segments[0];
      const key = `codex_alias:${topKey}`;
      if (!emitted.has(key)) {
        emitted.add(key);
        errors.push(
          formatTemplate(templates.codex_alias, {
            path: topKey,
            canonical: reqAliases[topKey],
            version: codexVersion,
          })
        );
      }
      continue;
    }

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
      continue;
    }

    // 6. Codex TOML structural depth and 64-bit number range bounds.
    if (variant === 'codex') {
      const tableDepth = isPlainRecord(val) ? segments.length : segments.length - 1;
      if (tableDepth > maxDepth) {
        const offending = segments.slice(0, maxDepth + 1).join('.');
        const key = `codex_max_depth:${offending}`;
        if (!emitted.has(key)) {
          emitted.add(key);
          errors.push(formatTemplate(templates.codex_max_depth, { path: offending, max_depth: String(maxDepth) }));
        }
        continue;
      }
      if (hasOutOfRangeCodexNumber(val, numLimit)) {
        const key = `codex_number_range:${leafPath}`;
        if (!emitted.has(key)) {
          emitted.add(key);
          errors.push(formatTemplate(templates.codex_number_range, { path: leafPath }));
        }
        continue;
      }
    }

    // 7. Pinned Codex requirements schema check (refuse unknown keys at every level and wrong types/enums).
    if (variant === 'codex' && section === 'requirements') {
      let node: CodexSchemaNode = { type: 'object', fields: reqSchema.fields };
      let schemaFailed = false;
      for (let idx = 0; idx < segments.length; idx++) {
        const seg = segments[idx];
        if (node.type === 'object') {
          const fields = node.fields;
          if (fields && Object.prototype.hasOwnProperty.call(fields, seg)) {
            node = fields[seg];
          } else if (node.extra_values) {
            node = node.extra_values;
          } else {
            const unknownPath = segments.slice(0, idx + 1).join('.');
            const key = `codex_unknown_key:${unknownPath}`;
            if (!emitted.has(key)) {
              emitted.add(key);
              errors.push(formatTemplate(templates.codex_unknown_key, { version: codexVersion, path: unknownPath }));
            }
            schemaFailed = true;
            break;
          }
        } else if (node.type === 'map' && node.values && !Array.isArray(node.values) && 'type' in node.values) {
          node = node.values;
        } else {
          const parentPath = segments.slice(0, idx).join('.');
          const key = `codex_type_error:${parentPath}`;
          if (!emitted.has(key)) {
            emitted.add(key);
            errors.push(
              formatTemplate(templates.codex_type_error, {
                path: parentPath,
                version: codexVersion,
                expected: describeCodexSchemaType(node),
              })
            );
          }
          schemaFailed = true;
          break;
        }
      }
      if (!schemaFailed && !checkCodexSchemaValue(val, node)) {
        const key = `codex_type_error:${leafPath}`;
        if (!emitted.has(key)) {
          emitted.add(key);
          errors.push(
            formatTemplate(templates.codex_type_error, {
              path: leafPath,
              version: codexVersion,
              expected: describeCodexSchemaType(node),
            })
          );
        }
      }
    }
  }

  return { errors, warnings };
}

function validateCodexTomlShape(opts: {
  obj: Record<string, unknown>;
  where: string;
  bareKeyRe: RegExp | null;
  forbiddenSubstrings: readonly string[];
  allowArrayOfObjectsToSchema: boolean;
  onError: (msg: string) => never;
}): void {
  const { obj, where, bareKeyRe, forbiddenSubstrings, allowArrayOfObjectsToSchema, onError } = opts;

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
    if (typeof val === 'number') return;
    if (typeof val === 'boolean') return;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        const item: unknown = val[i];
        if (item === null) {
          onError(`${loc}[${i}] cannot be null (TOML has no null type)`);
        }
        if (isPlainRecord(item)) {
          if (!allowArrayOfObjectsToSchema) {
            onError(`${loc}[${i}] is an object inside an array (arrays of tables/objects are not supported in TOML)`);
          }
          continue;
        }
        checkScalarOrArray(item, `${loc}[${i}]`, true);
      }
      return;
    }
    if (isPlainRecord(val)) {
      if (insideArray) {
        if (!allowArrayOfObjectsToSchema) {
          onError(`${loc} is an object inside an array (arrays of tables/objects are not supported in TOML)`);
        }
        return;
      }
      validateCodexTomlShape({
        obj: val,
        where: loc,
        bareKeyRe,
        forbiddenSubstrings,
        allowArrayOfObjectsToSchema,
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
        `${where}.${key}: codex.requirements keys must match ${bareKeyRe.source} (quoted TOML keys are rejected by the Codex invariant check in config-check)`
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
        bareKeyRe,
        forbiddenSubstrings: kitCodexReq.forbidden_value_substrings,
        allowArrayOfObjectsToSchema: true,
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
        bareKeyRe: null,
        forbiddenSubstrings: [],
        allowArrayOfObjectsToSchema: false,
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
