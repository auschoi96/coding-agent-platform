import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_NATIVE_OWNERSHIP_SPEC, legacyAgentNativeSettingsError } from '@app/shared/agent-native-ownership';
import { checkAgentNativeSection, validateAgentNativeConfig } from '@app/server/agent-native-config';
import {
  ADMIN_ONLY_MODEL_SERVICES,
  ALLOWED_CODING_AGENTS,
  ALLOWED_HARNESS_CONFIG_KEYS,
  CODING_AGENT_UPDATE_MASK_KEYS,
  EDIT_CODING_AGENT_CONFIG_OPS,
  EVAL_ONLY_MODEL_SERVICES,
  HARNESS_SETTING_KEYS,
  KIT_DEFAULT_MODEL_SERVICES,
  MAX_MCP_SERVER_FQN_LEN,
  OFFER_SYSTEM_AI_MODEL_RE,
  OVERLAY_BASE_SERVICES,
} from '@app/server/input-edits';
import { OFFER_SYSTEM_AI_WARNINGS } from '@app/shared/assistant-types';

const REPO_ROOT = resolve(process.cwd(), '../../..');
const PY_CAC_PATH = resolve(REPO_ROOT, 'ops', 'cap_kit_ops', 'coding_agent_config.py');
const PY_OVERLAY_PATH = resolve(REPO_ROOT, 'ops', 'cap_kit_ops', 'model_services_overlay.py');
const PY_DRAFT_CHANGE_PATH = resolve(REPO_ROOT, 'evals', 'harbor', 'cap_harbor', 'draft_change.py');
const PY_OWNERSHIP_JSON_PATH = resolve(REPO_ROOT, 'ops', 'cap_kit_ops', 'data', 'agent_native_ownership.json');
const PY_PARITY_CASES_PATH = resolve(REPO_ROOT, 'tests', 'ops', 'fixtures', 'agent_native_parity_cases.json');
const APP_OWNERSHIP_JSON_PATH = resolve(process.cwd(), 'shared/agent-native-ownership.json');

function extractPythonFrozenset(source: string, name: string): Set<string> {
  const re = new RegExp(`${name}[^=]*=\\s*frozenset\\(\\{([\\s\\S]*?)\\}\\)`, 'm');
  const m = re.exec(source);
  if (!m) {
    throw new Error(`Could not find frozenset ${name} in Python source`);
  }
  const items = [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
  if (items.length === 0) {
    throw new Error(`Extracted 0 items for ${name}`);
  }
  return new Set(items);
}

function extractEditCodingAgentConfigOpsFromDraftChange(source: string): Set<string> {
  const fnMatch = /def _apply_coding_agent_config_op\([\s\S]*?\n\ndef _run_edit_coding_agent_config/m.exec(source);
  if (!fnMatch) {
    throw new Error('Could not find _apply_coding_agent_config_op in draft_change.py');
  }
  const ops = [...fnMatch[0].matchAll(/if op == "([a-z0-9_]+)"/g)].map((m) => m[1]);
  if (ops.length === 0) {
    throw new Error('Extracted 0 ops from _apply_coding_agent_config_op');
  }
  return new Set(ops);
}

describe('Python-to-TS source parity for coding-agent-config & draft_change.py', () => {
  const pyCacSource = readFileSync(PY_CAC_PATH, 'utf8');
  const pyDraftSource = readFileSync(PY_DRAFT_CHANGE_PATH, 'utf8');

  it('matches CODING_AGENT_UPDATE_MASK_KEYS 100%', () => {
    const pySet = extractPythonFrozenset(pyCacSource, 'CODING_AGENT_UPDATE_MASK_KEYS');
    expect(new Set(CODING_AGENT_UPDATE_MASK_KEYS)).toEqual(pySet);
  });

  it('matches ALLOWED_CODING_AGENTS 100%', () => {
    const pySet = extractPythonFrozenset(pyCacSource, 'ALLOWED_CODING_AGENTS');
    expect(new Set(ALLOWED_CODING_AGENTS)).toEqual(pySet);
  });

  it('matches ALLOWED_HARNESS_CONFIG_KEYS 100%', () => {
    const pySet = extractPythonFrozenset(pyCacSource, 'ALLOWED_HARNESS_CONFIG_KEYS');
    expect(new Set(ALLOWED_HARNESS_CONFIG_KEYS)).toEqual(pySet);
  });

  it('matches KIT_DEFAULT_MODEL_SERVICES 100%', () => {
    const pySet = extractPythonFrozenset(pyCacSource, 'KIT_DEFAULT_MODEL_SERVICES');
    expect(new Set(KIT_DEFAULT_MODEL_SERVICES)).toEqual(pySet);
  });

  it('matches ADMIN_ONLY_MODEL_SERVICES 100%', () => {
    const pySet = extractPythonFrozenset(pyCacSource, 'ADMIN_ONLY_MODEL_SERVICES');
    expect(new Set(ADMIN_ONLY_MODEL_SERVICES)).toEqual(pySet);
  });

  it('matches EVAL_ONLY_MODEL_SERVICES 100%', () => {
    const pySet = extractPythonFrozenset(pyCacSource, 'EVAL_ONLY_MODEL_SERVICES');
    expect(new Set(EVAL_ONLY_MODEL_SERVICES)).toEqual(pySet);
  });

  it('matches OVERLAY_BASE_SERVICES against model_services_overlay.py BASE_SERVICES 100%', () => {
    const pyOverlaySource = readFileSync(PY_OVERLAY_PATH, 'utf8');
    const pySet = extractPythonFrozenset(pyOverlaySource, 'BASE_SERVICES');
    expect(new Set(OVERLAY_BASE_SERVICES)).toEqual(pySet);
  });

  it('matches HARNESS_SETTING_KEYS from draft_change.py 100%', () => {
    const pySet = extractPythonFrozenset(pyDraftSource, 'HARNESS_SETTING_KEYS');
    expect(new Set(HARNESS_SETTING_KEYS)).toEqual(pySet);
  });

  it('E13: pins shared/agent-native-ownership.json byte-for-byte against ops/cap_kit_ops/data/agent_native_ownership.json', () => {
    const appBytes = readFileSync(APP_OWNERSHIP_JSON_PATH, 'utf8');
    const pyBytes = readFileSync(PY_OWNERSHIP_JSON_PATH, 'utf8');
    expect(appBytes).toBe(pyBytes);
    expect(JSON.parse(appBytes) as unknown).toEqual(JSON.parse(pyBytes) as unknown);
    const sha = createHash('sha256').update(appBytes, 'utf8').digest('hex');
    expect(sha).toBe(createHash('sha256').update(pyBytes, 'utf8').digest('hex'));
    expect(AGENT_NATIVE_OWNERSHIP_SPEC.schema_version).toBe(1);
    expect(AGENT_NATIVE_OWNERSHIP_SPEC.upstream_commit).toBe('1d6e0abe3494aa05fae02c587fd49265e382755a');
    expect(AGENT_NATIVE_OWNERSHIP_SPEC.ug_ownership.claude_code.managed_settings).toHaveLength(43);
    expect(AGENT_NATIVE_OWNERSHIP_SPEC.ug_ownership.codex.requirements).toHaveLength(9);
    expect(AGENT_NATIVE_OWNERSHIP_SPEC.ug_ownership.codex.config).toHaveLength(5);
    expect(AGENT_NATIVE_OWNERSHIP_SPEC.kit_policy.claude_code.managed_settings.refused_arrays).toHaveLength(9);
    expect(AGENT_NATIVE_OWNERSHIP_SPEC.kit_policy.claude_code.managed_settings.allowed_add_only_arrays).toHaveLength(6);
    expect(Object.keys(AGENT_NATIVE_OWNERSHIP_SPEC.reason_templates)).toHaveLength(10);
    expect(Object.keys(AGENT_NATIVE_OWNERSHIP_SPEC.codex_requirements_schema.fields)).toHaveLength(46);
  });

  it('E13-2b: matches every case in tests/ops/fixtures/agent_native_parity_cases.json (60 cases) with EXACT decision and reason string', () => {
    interface ParityCase {
      id: string;
      agent: string;
      variant: 'claude_code' | 'codex' | 'legacy';
      section: 'managed_settings' | 'config' | 'requirements' | 'agent_native_settings';
      path: string;
      value: unknown;
      active_features: string[];
      policy_tiers: string[];
      expected_decision: 'allow' | 'refuse' | 'warn';
      expected_reason: string | null;
    }
    const fixture = JSON.parse(readFileSync(PY_PARITY_CASES_PATH, 'utf8')) as { cases: ParityCase[] };
    expect(fixture.cases.length).toBeGreaterThanOrEqual(60);

    const nest = (dotPath: string, value: unknown): Record<string, unknown> => {
      let cur: unknown = value;
      for (const seg of dotPath.split('.').reverse()) {
        cur = { [seg]: cur };
      }
      return cur as Record<string, unknown>;
    };

    for (const c of fixture.cases) {
      if (c.variant === 'legacy') {
        expect(c.expected_decision, c.id).toBe('refuse');
        expect(legacyAgentNativeSettingsError('enabled_agents[0]'), c.id).toBe(
          `enabled_agents[0].config.${c.expected_reason}`
        );
        continue;
      }

      const activeFeatures = {
        models: c.active_features.includes('models'),
        tracing: c.active_features.includes('tracing'),
        smartRouting: c.active_features.includes('smart_routing'),
      };
      const policyTiers = new Set(c.policy_tiers);
      const payload = nest(c.path, c.value);

      const { errors, warnings } = checkAgentNativeSection(
        c.variant,
        c.section as 'managed_settings' | 'config' | 'requirements',
        payload,
        { activeFeatures, policyTiers }
      );

      if (c.expected_decision === 'allow') {
        expect(errors, `${c.id}: errors`).toEqual([]);
        expect(warnings, `${c.id}: warnings`).toEqual([]);
        expect(c.expected_reason, `${c.id}: expected_reason`).toBeNull();
      } else if (c.expected_decision === 'refuse') {
        expect(errors, `${c.id}: exact refusal reason`).toEqual([c.expected_reason]);
        expect(warnings, `${c.id}: warnings`).toEqual([]);
      } else {
        expect(errors, `${c.id}: errors`).toEqual([]);
        expect(warnings, `${c.id}: exact warning reason`).toEqual([c.expected_reason]);
      }

      // Also verify end-to-end validateAgentNativeConfig wrapper produces the exact same reason suffix
      const wrapped = { [c.variant]: { [c.section]: payload } };
      const where = 'enabled_agents[0].config.agent_native_config';
      const secWhere = `${where}.${c.variant}.${c.section}`;
      if (c.expected_decision === 'refuse') {
        expect(
          () =>
            validateAgentNativeConfig({
              agent: c.agent,
              value: wrapped,
              where,
              activeFeatures,
              policyTiers,
              onError: (msg) => {
                throw new Error(msg);
              },
            }),
          `${c.id}: validateAgentNativeConfig refusal`
        ).toThrow(`${secWhere}: ${c.expected_reason}`);
      } else {
        const res = validateAgentNativeConfig({
          agent: c.agent,
          value: wrapped,
          where,
          activeFeatures,
          policyTiers,
          onError: (msg) => {
            throw new Error(msg);
          },
        });
        expect(res.warnings, `${c.id}: validateAgentNativeConfig warnings`).toEqual(
          c.expected_decision === 'warn' ? [`${secWhere}: ${c.expected_reason}`] : []
        );
      }
    }
  });

  it('matches MAX_MCP_SERVER_FQN_LEN (255) in coding_agent_config.py 100%', () => {
    const m = pyCacSource.match(/^MAX_MCP_SERVER_FQN_LEN\s*=\s*(\d+)/m);
    expect(m).not.toBeNull();
    expect(MAX_MCP_SERVER_FQN_LEN).toBe(Number(m![1]));
    expect(MAX_MCP_SERVER_FQN_LEN).toBe(255);
  });

  it('matches all 14 edit_coding_agent_config op names in draft_change.py 100%', () => {
    const pyOps = extractEditCodingAgentConfigOpsFromDraftChange(pyDraftSource);
    expect(pyOps.size).toBe(14);
    expect(new Set(EDIT_CODING_AGENT_CONFIG_OPS)).toEqual(pyOps);
  });

  it('matches OFFER_SYSTEM_AI_WARNINGS and OFFER_SYSTEM_AI_MODEL_RE in draft_change.py 100%', () => {
    const warnBlock = /OFFER_SYSTEM_AI_WARNINGS[^=]*=\s*\(([\s\S]*?)\)/m.exec(pyDraftSource);
    expect(warnBlock).not.toBeNull();
    const pyWarnings = [...warnBlock![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(pyWarnings).toHaveLength(4);
    expect([...OFFER_SYSTEM_AI_WARNINGS]).toEqual(pyWarnings);

    const reMatch = /OFFER_SYSTEM_AI_MODEL_RE\s*=\s*re\.compile\(r"([^"]+)"\)/m.exec(pyDraftSource);
    expect(reMatch).not.toBeNull();
    const pyPatternAsJs = reMatch![1].replace(/\\Z$/, '$');
    expect(OFFER_SYSTEM_AI_MODEL_RE.source).toBe(pyPatternAsJs);
  });
});
