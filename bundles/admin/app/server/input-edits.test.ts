import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  ACCESS_KEYS,
  BUNDLE_IMMUTABLE_KEYS,
  IMMUTABLE_KIT_KEYS,
  InputEditError,
  MAX_EDITS_BYTES,
  MAX_EDITS_OPS,
  applyEditInputsAndDiff,
  applySetHarnessModelsAndDiff,
  detectYamlComments,
  installedInputFilePath,
  isAccessImpactingPath,
  parseEditInputsJson,
  parseJsonStrict,
  parsePlainKitYaml,
  parseSetHarnessModelsJson,
  readInstalledInputsObo,
  type InstalledInputsSnapshot,
} from './input-edits';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../..');
const DEV_CONFIG_DIR = path.join(REPO_ROOT, 'config/dev');

const SAMPLE_RELEASE = 'a'.repeat(64);
const SAMPLE_DIGEST = 'b'.repeat(64);

const SAMPLE_KIT_YAML_COMMENTED = [
  '# Top comment',
  'catalog: "cap_cat"',
  'workspace_host: "https://ws.example.invalid"',
  'workspace_id: "7474655965767547"',
  'account_id: "0d26daa6-5e44-4c97-a497-ef015f91254a"',
  'warehouse_id: "wh123"',
  'kit_folder: "/Workspace/Users/sp/kit"',
  'ci_client_id: "11111111-1111-1111-1111-111111111111"',
  'probe_client_id: "22222222-2222-2222-2222-222222222222"',
  'eval_client_id: "33333333-3333-3333-3333-333333333333"',
  'trial_client_id: "44444444-4444-4444-4444-444444444444"',
  'model_labels:',
  '  coding_default: "Coding default #1"',
  'bundles:',
  '  admin:',
  '    admin_user: "alice@example.com"',
  '  evals:',
  '    session_reviewers: "alice@example.com"',
  'terraform:',
  '  eval_job_deployers: ["users/alice@example.com"]',
  '  obs_readers: ["alice@example.com"]',
  '  eval_readers: ["alice@example.com"]',
  '  model_service_users: ["alice@example.com"]',
  '  extra_model_services: ["coding_opus"]',
  '  developer_owned_model_services: []',
  '  trace_table: "cap_cat.default.otel_spans"',
  '  trace_view_days: 30 # inline comment',
  '',
].join('\n');

const SAMPLE_KIT_YAML_NO_COMMENTS = SAMPLE_KIT_YAML_COMMENTED.split('\n')
  .filter((line) => !line.trim().startsWith('#'))
  .map((line) => line.replace(/ # inline comment$/, ''))
  .join('\n');

const SAMPLE_KILL_SWITCH = JSON.stringify({ killed_model_services: [] }, null, 2) + '\n';

const SAMPLE_CODING_AGENT_CONFIG = JSON.stringify(
  {
    default_agent: 'CODING_AGENT_CLAUDE_CODE',
    enabled_agents: [
      {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        config: {
          models: {
            model_services: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_fast'],
          },
          default_models: {
            default_model: 'cap_cat.cap_gateway.coding_default',
          },
        },
      },
      {
        agent: 'CODING_AGENT_CODEX',
        config: {
          models: {
            model_services: ['cap_cat.cap_gateway.coding_codex'],
          },
          default_models: {
            default_model: 'cap_cat.cap_gateway.coding_codex',
          },
        },
      },
    ],
  },
  null,
  2
);

function makeSnapshot(overrides: Partial<InstalledInputsSnapshot> = {}): InstalledInputsSnapshot {
  const kitYamlText = overrides.kitYamlText ?? SAMPLE_KIT_YAML_COMMENTED;
  const killSwitchText = overrides.killSwitchText === undefined ? SAMPLE_KILL_SWITCH : overrides.killSwitchText;
  const codingAgentConfigText =
    overrides.codingAgentConfigText === undefined ? SAMPLE_CODING_AGENT_CONFIG : overrides.codingAgentConfigText;
  return {
    baseRelease: overrides.baseRelease ?? SAMPLE_RELEASE,
    installedDigest: overrides.installedDigest ?? SAMPLE_DIGEST,
    kitYamlText,
    kitDoc: overrides.kitDoc ?? parsePlainKitYaml(kitYamlText),
    kitYamlHasComments: overrides.kitYamlHasComments ?? detectYamlComments(kitYamlText),
    killSwitchText,
    killSwitchDoc:
      overrides.killSwitchDoc !== undefined
        ? overrides.killSwitchDoc
        : killSwitchText
          ? (parseJsonStrict(killSwitchText, 'kill-switch.json') as Record<string, unknown>)
          : null,
    codingAgentConfigText,
    codingAgentConfigDoc:
      overrides.codingAgentConfigDoc !== undefined
        ? overrides.codingAgentConfigDoc
        : codingAgentConfigText
          ? (parseJsonStrict(codingAgentConfigText, 'coding-agent-config.json') as Record<string, unknown>)
          : null,
  };
}

describe('Plain YAML parser, comment detector, and strict JSON parser', () => {
  it('parses the real config/dev/kit.yaml, kill-switch.json, and coding-agent-config.json from disk', () => {
    const rawKit = fs.readFileSync(path.join(DEV_CONFIG_DIR, 'kit.yaml'), 'utf8');
    const rawKs = fs.readFileSync(path.join(DEV_CONFIG_DIR, 'kill-switch.json'), 'utf8');
    const rawCfg = fs.readFileSync(path.join(DEV_CONFIG_DIR, 'coding-agent-config.json'), 'utf8');

    expect(detectYamlComments(rawKit)).toBe(true);
    const kit = parsePlainKitYaml(rawKit);
    expect(kit.catalog).toBe('austin_choi_coding_agent_sandbox');
    expect((kit.terraform as Record<string, unknown>).model_service_users).toEqual(['austin.choi@databricks.com']);
    expect((kit.terraform as Record<string, unknown>).developer_owned_model_services).toEqual([]);
    expect((kit.bundles as Record<string, Record<string, unknown>>).admin.admin_user).toBe(
      'austin.choi@databricks.com'
    );

    const ks = parseJsonStrict(rawKs, 'kill-switch.json') as Record<string, unknown>;
    expect(ks.killed_model_services).toEqual([]);

    const cfg = parseJsonStrict(rawCfg, 'coding-agent-config.json') as Record<string, unknown>;
    expect(cfg.default_agent).toBe('CODING_AGENT_CLAUDE_CODE');
  });

  it('detectYamlComments distinguishes real comments from # inside quoted strings', () => {
    expect(detectYamlComments('# header\ncatalog: "a"\n')).toBe(true);
    expect(detectYamlComments('catalog: "a" # trailing\n')).toBe(true);
    expect(detectYamlComments('catalog: "team #1"\nlabel: \'foo # bar\'\n')).toBe(false);
    expect(detectYamlComments(SAMPLE_KIT_YAML_COMMENTED)).toBe(true);
    expect(detectYamlComments(SAMPLE_KIT_YAML_NO_COMMENTS)).toBe(false);
  });

  it('parsePlainKitYaml refuses non-plain YAML constructs and duplicate keys', () => {
    expect(() => parsePlainKitYaml('%YAML 1.2\ncatalog: "a"\n')).toThrow(/directive/i);
    expect(() => parsePlainKitYaml('---\ncatalog: "a"\n')).toThrow(/document marker/i);
    expect(() => parsePlainKitYaml('a: &anchor "x"\nb: *anchor\n')).toThrow(/anchors|aliases/i);
    expect(() => parsePlainKitYaml('flag: yes\n')).toThrow(/boolish/i);
    expect(() => parsePlainKitYaml('a: "1"\na: "2"\n')).toThrow(/duplicate key/i);
    expect(() => parsePlainKitYaml('\ufeffcatalog: "a"\n')).toThrow(/forbidden character/i);
  });

  it('parseJsonStrict refuses duplicate keys and prototype keys', () => {
    expect(() => parseJsonStrict('{"a": 1, "a": 2}', 'test')).toThrow(/duplicate JSON key/i);
    expect(() => parseJsonStrict('{"__proto__": {}}', 'test')).toThrow(/forbidden key/i);
  });
});

describe('OBO installed inputs reader (readInstalledInputsObo)', () => {
  it('reads versioned inputs from cap_ops/inputs/<target>/<digest>/config/<target>/<file>', async () => {
    const sqlQueries: string[] = [];
    const apiCall = vi.fn().mockResolvedValue({
      content: Buffer.from(
        JSON.stringify({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: SAMPLE_DIGEST }),
        'utf8'
      ).toString('base64'),
    });
    const runSql = vi.fn((stmt: string) => {
      sqlQueries.push(stmt);
      if (stmt.includes('/kit.yaml')) return Promise.resolve([[SAMPLE_KIT_YAML_COMMENTED]]);
      if (stmt.includes('/kill-switch.json')) return Promise.resolve([[SAMPLE_KILL_SWITCH]]);
      return Promise.resolve([]);
    });

    const snap = await readInstalledInputsObo({
      catalog: 'cap_cat',
      target: 'prod',
      kitFolder: '/Workspace/Users/sp/kit',
      apiCall,
      runSql,
      requireInputsDigest: true,
    });

    expect(snap.baseRelease).toBe(SAMPLE_RELEASE);
    expect(snap.installedDigest).toBe(SAMPLE_DIGEST);
    expect(snap.kitYamlHasComments).toBe(true);
    expect(sqlQueries).toEqual([
      `SELECT value FROM read_files('/Volumes/cap_cat/cap_ops/inputs/prod/${SAMPLE_DIGEST}/config/prod/kit.yaml', format => 'text', wholeText => true) LIMIT 1`,
      `SELECT value FROM read_files('/Volumes/cap_cat/cap_ops/inputs/prod/${SAMPLE_DIGEST}/config/prod/kill-switch.json', format => 'text', wholeText => true) LIMIT 1`,
    ]);
  });

  it('supports v0 releases path when requireInputsDigest is false and refuses with 409 when requireInputsDigest is true', async () => {
    expect(installedInputFilePath('cap_cat', 'prod', '', 'kit.yaml')).toBe(
      '/Volumes/cap_cat/cap_ops/releases/config/prod/kit.yaml'
    );

    const apiCall = vi.fn().mockResolvedValue({
      content: Buffer.from(
        JSON.stringify({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: null }),
        'utf8'
      ).toString('base64'),
    });
    const runSql = vi.fn((stmt: string) => {
      if (stmt.includes('/kit.yaml')) return Promise.resolve([[SAMPLE_KIT_YAML_NO_COMMENTS]]);
      if (stmt.includes('/kill-switch.json')) return Promise.resolve([[SAMPLE_KILL_SWITCH]]);
      return Promise.resolve([]);
    });

    const v0Snap = await readInstalledInputsObo({
      catalog: 'cap_cat',
      target: 'prod',
      kitFolder: '/Workspace/Users/sp/kit',
      apiCall,
      runSql,
      requireInputsDigest: false,
    });
    expect(v0Snap.installedDigest).toBe('');
    expect(runSql).toHaveBeenCalledWith(
      "SELECT value FROM read_files('/Volumes/cap_cat/cap_ops/releases/config/prod/kit.yaml', format => 'text', wholeText => true) LIMIT 1"
    );

    const v0Err = await readInstalledInputsObo({
      catalog: 'cap_cat',
      target: 'prod',
      kitFolder: '/Workspace/Users/sp/kit',
      apiCall,
      runSql,
      requireInputsDigest: true,
    }).catch((e: unknown) => e);
    expect(v0Err).toMatchObject({ status: 409 });
    expect((v0Err as Error).message).toMatch(/no inputs_digest/i);
  });
});

describe('applyEditInputsAndDiff (L1a parity, diff computation, and security refusals)', () => {
  it('computes server-side diff, kitYamlHasComments, and access flags for kit.yaml and kill-switch.json', () => {
    const snap = makeSnapshot();

    // Non-access edit on commented kit.yaml -> kitYamlHasComments=true, touchesAccess=false
    const daysEdit = applyEditInputsAndDiff(snap, [
      { file: 'kit.yaml', op: 'set', path: ['terraform', 'trace_view_days'], value: 60 },
    ]);
    expect(daysEdit.touchesAccess).toBe(false);
    expect(daysEdit.kitYamlHasComments).toBe(true);
    expect(daysEdit.diffLines).toEqual([
      {
        file: 'kit.yaml',
        path: 'terraform.trace_view_days',
        op: 'set',
        oldValue: 30,
        newValue: 60,
        accessImpact: false,
      },
    ]);

    // Access edit on model_service_users -> touchesAccess=true, accessImpact=true
    const accessEdit = applyEditInputsAndDiff(snap, [
      { file: 'kit.yaml', op: 'add_unique', path: ['terraform', 'model_service_users'], value: 'bob@example.com' },
    ]);
    expect(accessEdit.touchesAccess).toBe(true);
    expect(accessEdit.diffLines[0]).toMatchObject({
      file: 'kit.yaml',
      path: 'terraform.model_service_users',
      oldValue: ['alice@example.com'],
      newValue: ['alice@example.com', 'bob@example.com'],
      accessImpact: true,
    });

    // Kill-switch-only edit -> touchesAccess=true, kitYamlHasComments=false (kit.yaml not modified!)
    const killEdit = applyEditInputsAndDiff(snap, [
      { file: 'kill-switch.json', op: 'add_unique', path: ['killed_model_services'], value: 'coding_fast' },
    ]);
    expect(killEdit.touchesAccess).toBe(true);
    expect(killEdit.kitChanged).toBe(false);
    expect(killEdit.killSwitchChanged).toBe(true);
    expect(killEdit.kitYamlHasComments).toBe(false);
    expect(killEdit.diffLines).toEqual([
      {
        file: 'kill-switch.json',
        path: 'killed_model_services',
        op: 'add_unique',
        oldValue: [],
        newValue: ['coding_fast'],
        accessImpact: true,
      },
    ]);

    // Remove op on kill-switch.json
    const killedSnap = makeSnapshot({
      killSwitchText: JSON.stringify({ killed_model_services: ['coding_fast', 'cap_assistant'] }),
    });
    const restoreEdit = applyEditInputsAndDiff(killedSnap, [
      { file: 'kill-switch.json', op: 'remove', path: ['killed_model_services'], value: 'coding_fast' },
    ]);
    expect(restoreEdit.diffLines[0]).toMatchObject({
      oldValue: ['coding_fast', 'cap_assistant'],
      newValue: ['cap_assistant'],
      accessImpact: true,
    });

    // Comment-free kit.yaml -> kitYamlHasComments=false
    const uncommentedSnap = makeSnapshot({ kitYamlText: SAMPLE_KIT_YAML_NO_COMMENTS });
    const cleanEdit = applyEditInputsAndDiff(uncommentedSnap, [
      { file: 'kit.yaml', op: 'set', path: ['terraform', 'trace_view_days'], value: 45 },
    ]);
    expect(cleanEdit.kitYamlHasComments).toBe(false);

    // Delete optional key
    const delEdit = applyEditInputsAndDiff(snap, [
      { file: 'kit.yaml', op: 'delete', path: ['terraform', 'trace_view_days'] },
    ]);
    expect(delEdit.diffLines[0]).toMatchObject({ oldValue: 30, newValue: null, accessImpact: false });
  });

  it('flags every ACCESS_KEYS path (and nested grant_policies) and kill-switch.json as access-impacting', () => {
    expect(isAccessImpactingPath('kill-switch.json', ['killed_model_services'])).toBe(true);
    for (const key of ACCESS_KEYS) {
      expect(isAccessImpactingPath('kit.yaml', key.split('.')), `expected ${key} to be access-impacting`).toBe(true);
    }
    expect(isAccessImpactingPath('kit.yaml', ['terraform', 'grant_policies', 'devs', 'to_principals'])).toBe(true);
    expect(isAccessImpactingPath('kit.yaml', ['terraform', 'trace_view_days'])).toBe(false);
    expect(isAccessImpactingPath('kit.yaml', ['model_labels', 'coding_default'])).toBe(false);
  });

  it('hard refuses coding-agent-config.json, client.json, and unknown files in edit_inputs', () => {
    const snap = makeSnapshot();

    expect(() =>
      applyEditInputsAndDiff(snap, [
        { file: 'coding-agent-config.json', op: 'set', path: ['default_agent'], value: 'CODING_AGENT_CODEX' },
      ])
    ).toThrow(/coding-agent-config\.json is not editable via edit_inputs; use action='set_harness_models'/);

    expect(() =>
      applyEditInputsAndDiff(snap, [{ file: 'client.json', op: 'set', path: ['codex_version'], value: '9.9.9' }])
    ).toThrow(/client\.json is not editable via edit_inputs/);

    expect(() =>
      applyEditInputsAndDiff(snap, [{ file: 'identities.json', op: 'set', path: ['x'], value: 'y' }])
    ).toThrow(/edit_inputs allows only kit\.yaml and kill-switch\.json/);
  });

  it('hard refuses terraform.trace_table, every IMMUTABLE key, and every BUNDLE_IMMUTABLE key', () => {
    const snap = makeSnapshot();

    expect(() =>
      applyEditInputsAndDiff(snap, [
        { file: 'kit.yaml', op: 'set', path: ['terraform', 'trace_table'], value: 'other.schema.spans' },
      ])
    ).toThrow(/terraform\.trace_table cannot be edited/);

    expect(() =>
      applyEditInputsAndDiff(snap, [{ file: 'kit.yaml', op: 'delete', path: ['terraform', 'trace_table'] }])
    ).toThrow(/terraform\.trace_table cannot be edited/);

    for (const key of IMMUTABLE_KIT_KEYS) {
      expect(
        () => applyEditInputsAndDiff(snap, [{ file: 'kit.yaml', op: 'set', path: [key], value: 'new-value' }]),
        `expected immutable top-level key ${key} to be refused`
      ).toThrow(/immutable/i);
    }

    for (const key of BUNDLE_IMMUTABLE_KEYS) {
      expect(
        () =>
          applyEditInputsAndDiff(snap, [
            { file: 'kit.yaml', op: 'set', path: ['bundles', 'evals', key], value: 'hijack' },
          ]),
        `expected BUNDLE_IMMUTABLE key bundles.evals.${key} to be refused`
      ).toThrow(/immutable/i);
    }
  });

  it('refuses > 8192 UTF-8 bytes, > 50 ops, type mismatches, missing deletes/removes, and no-op edits', () => {
    const snap = makeSnapshot();

    // > 8192 bytes UTF-8
    const oversized = JSON.stringify([
      { file: 'kit.yaml', op: 'set', path: ['model_labels', 'coding_default'], value: 'x'.repeat(MAX_EDITS_BYTES) },
    ]);
    expect(() => parseEditInputsJson(oversized)).toThrow(/exceeds maximum allowed size of 8192 bytes/);

    // > 50 ops
    const tooManyOps = Array.from({ length: MAX_EDITS_OPS + 1 }, (_, i) => ({
      file: 'kit.yaml',
      op: 'set',
      path: ['model_labels', `svc_${i}`],
      value: `Label ${i}`,
    }));
    expect(() => applyEditInputsAndDiff(snap, tooManyOps)).toThrow(/at most 50 operations/);

    // Type mismatch (int -> str, int -> bool)
    expect(() =>
      applyEditInputsAndDiff(snap, [
        { file: 'kit.yaml', op: 'set', path: ['terraform', 'trace_view_days'], value: '60' },
      ])
    ).toThrow(/integer between 1 and 365/i);
    expect(() =>
      applyEditInputsAndDiff(snap, [
        { file: 'kit.yaml', op: 'set', path: ['terraform', 'trace_view_days'], value: true },
      ])
    ).toThrow(/integer between 1 and 365/i);

    // Missing delete & missing remove
    expect(() =>
      applyEditInputsAndDiff(snap, [{ file: 'kit.yaml', op: 'delete', path: ['terraform', 'admin_app_name'] }])
    ).toThrow(/cannot delete missing path/);
    expect(() =>
      applyEditInputsAndDiff(snap, [
        { file: 'kit.yaml', op: 'remove', path: ['terraform', 'model_service_users'], value: 'nobody@example.com' },
      ])
    ).toThrow(/not present in/);

    // Unchanged set -> refused
    expect(() =>
      applyEditInputsAndDiff(snap, [{ file: 'kit.yaml', op: 'set', path: ['terraform', 'trace_view_days'], value: 30 }])
    ).toThrow(/unchanged value/);

    // Duplicate add_unique alone -> refused ("nothing to draft")
    expect(() =>
      applyEditInputsAndDiff(snap, [
        { file: 'kit.yaml', op: 'add_unique', path: ['terraform', 'model_service_users'], value: 'alice@example.com' },
      ])
    ).toThrow(/nothing to draft/i);

    // cap_assistant in extra_model_services -> refused
    expect(() =>
      applyEditInputsAndDiff(snap, [
        { file: 'kit.yaml', op: 'add_unique', path: ['terraform', 'extra_model_services'], value: 'cap_assistant' },
      ])
    ).toThrow(/cap_assistant is admin-only/i);

    // Unknown service in kill-switch.json -> refused
    expect(() =>
      applyEditInputsAndDiff(snap, [
        { file: 'kill-switch.json', op: 'add_unique', path: ['killed_model_services'], value: 'not_a_service' },
      ])
    ).toThrow(/not in kit services/i);
  });
});

describe('applySetHarnessModelsAndDiff (L1a parity)', () => {
  it('computes server-side diff for coding-agent-config.json and refuses cap_assistant, ungranted services, and no-ops', () => {
    const snap = makeSnapshot();

    const ok = applySetHarnessModelsAndDiff(snap, {
      agent: 'CODING_AGENT_CLAUDE_CODE',
      model_services: [
        'cap_cat.cap_gateway.coding_default',
        'cap_cat.cap_gateway.coding_fast',
        'cap_cat.cap_gateway.coding_opus',
      ],
      default_models: {
        default_model: 'cap_cat.cap_gateway.coding_opus',
      },
    });
    expect(ok.touchesAccess).toBe(false);
    expect(ok.diffLines).toHaveLength(2);
    expect(ok.diffLines[0].file).toBe('coding-agent-config.json');

    // cap_assistant forbidden anywhere
    expect(() =>
      applySetHarnessModelsAndDiff(snap, {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model_services: ['cap_cat.cap_gateway.cap_assistant'],
      })
    ).toThrow(/cap_assistant/);

    // default_models must be subset of model_services
    expect(() =>
      applySetHarnessModelsAndDiff(snap, {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model_services: ['cap_cat.cap_gateway.coding_fast'],
        default_models: { default_model: 'cap_cat.cap_gateway.coding_default' },
      })
    ).toThrow(/is not in CODING_AGENT_CLAUDE_CODE's model_services/);

    // Ungranted service refused
    expect(() =>
      applySetHarnessModelsAndDiff(snap, {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model_services: ['cap_cat.cap_gateway.ungranted_model'],
      })
    ).toThrow(/not in granted org services/);

    // No-op refused
    expect(() =>
      applySetHarnessModelsAndDiff(snap, {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model_services: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_fast'],
      })
    ).toThrow(/nothing to draft/i);

    // Oversized > 8192 bytes refused
    const oversized = JSON.stringify({
      agent: 'CODING_AGENT_CLAUDE_CODE',
      model_services: [`cap_cat.cap_gateway.${'a'.repeat(MAX_EDITS_BYTES)}`],
    });
    expect(() => parseSetHarnessModelsJson(oversized)).toThrow(/exceeds maximum allowed size of 8192 bytes/);

    expect(new InputEditError('x').status).toBe(400);
  });
});
