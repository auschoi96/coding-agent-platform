import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_NATIVE_OWNERSHIP_SPEC } from '../shared/agent-native-ownership';
import {
  ADMIN_ONLY_MODEL_SERVICES,
  ALLOWED_CODING_AGENTS,
  ALLOWED_HARNESS_CONFIG_KEYS,
  CODING_AGENT_UPDATE_MASK_KEYS,
  EDIT_CODING_AGENT_CONFIG_OPS,
  HARNESS_SETTING_KEYS,
  KIT_DEFAULT_MODEL_SERVICES,
  MAX_MCP_SERVER_FQN_LEN,
  OFFER_SYSTEM_AI_MODEL_RE,
} from './input-edits';
import { OFFER_SYSTEM_AI_WARNINGS } from '../shared/assistant-types';

const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..');
const PY_CAC_PATH = resolve(REPO_ROOT, 'ops', 'cap_kit_ops', 'coding_agent_config.py');
const PY_DRAFT_CHANGE_PATH = resolve(REPO_ROOT, 'evals', 'harbor', 'cap_harbor', 'draft_change.py');
const PY_OWNERSHIP_JSON_PATH = resolve(REPO_ROOT, 'ops', 'cap_kit_ops', 'data', 'agent_native_ownership.json');
const APP_OWNERSHIP_JSON_PATH = resolve(__dirname, '..', 'shared', 'agent-native-ownership.json');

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
    // Pre-rebase E13 bridge: while ops/cap_kit_ops/coding_agent_config.py has not yet landed E13's rename
    // on this branch, map legacy agent_native_settings -> agent_native_config; once Python lands E13, raw equality applies.
    if (pySet.has('agent_native_settings') && !pySet.has('agent_native_config')) {
      pySet.delete('agent_native_settings');
      pySet.add('agent_native_config');
    }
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

  it('matches HARNESS_SETTING_KEYS from draft_change.py 100%', () => {
    const pySet = extractPythonFrozenset(pyDraftSource, 'HARNESS_SETTING_KEYS');
    if (pySet.has('agent_native_settings') && !pySet.has('agent_native_config')) {
      pySet.delete('agent_native_settings');
      pySet.add('agent_native_config');
    }
    expect(new Set(HARNESS_SETTING_KEYS)).toEqual(pySet);
  });

  it('E13: pins shared/agent-native-ownership.json byte-for-byte against ops/cap_kit_ops/data/agent_native_ownership.json (or verifies design-E13 §1.2+§6 counts pre-rebase)', () => {
    const appBytes = readFileSync(APP_OWNERSHIP_JSON_PATH, 'utf8');
    if (existsSync(PY_OWNERSHIP_JSON_PATH)) {
      const pyBytes = readFileSync(PY_OWNERSHIP_JSON_PATH, 'utf8');
      expect(appBytes).toBe(pyBytes);
      expect(JSON.parse(appBytes) as unknown).toEqual(JSON.parse(pyBytes) as unknown);
    } else {
      // Pre-rebase placeholder verification against design-E13.md §1.2 & §6 exact table sizes
      expect(AGENT_NATIVE_OWNERSHIP_SPEC.provenance.commit).toBe('1d6e0abe3494aa05fae02c587fd49265e382755a');
      expect(AGENT_NATIVE_OWNERSHIP_SPEC.claude.ugReserved).toHaveLength(26);
      const claudeCondTotal =
        AGENT_NATIVE_OWNERSHIP_SPEC.claude.ugConditionallyReserved.smart_routing.length +
        AGENT_NATIVE_OWNERSHIP_SPEC.claude.ugConditionallyReserved.models.length +
        AGENT_NATIVE_OWNERSHIP_SPEC.claude.ugConditionallyReserved.tracing.length;
      expect(claudeCondTotal).toBe(12);
      expect(AGENT_NATIVE_OWNERSHIP_SPEC.claude.ugDefault).toHaveLength(2);
      expect(AGENT_NATIVE_OWNERSHIP_SPEC.claude.ugSharedList).toHaveLength(3);
      expect(AGENT_NATIVE_OWNERSHIP_SPEC.claude.kitRefusedArrays).toHaveLength(9);
      expect(AGENT_NATIVE_OWNERSHIP_SPEC.codex.requirements.ugReserved).toHaveLength(5);
      expect(AGENT_NATIVE_OWNERSHIP_SPEC.codex.config.ugReserved).toHaveLength(4);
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
