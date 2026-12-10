import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  ACCESS_KEYS,
  ADMIN_ONLY_MODEL_SERVICES,
  EVAL_ONLY_MODEL_SERVICES,
  BUNDLE_IMMUTABLE_KEYS,
  CODING_AGENT_UPDATE_MASK_KEYS,
  EDIT_INPUTS_FILES,
  EDIT_INPUTS_OPS,
  EVAL_PROFILE_KEYS,
  IMMUTABLE_KIT_KEYS,
  InputEditError,
  KIT_DEFAULT_MODEL_SERVICES,
  MAX_EDITS_BYTES,
  MAX_EDITS_OPS,
  MAX_PATH_DEPTH,
  applyEditCodingAgentConfigAndDiff,
  applyEditEvalSuiteAndDiff,
  applyEditInputsAndDiff,
  applyEditPricesAndDiff,
  applySetHarnessModelsAndDiff,
  buildAddModelServiceOps,
  buildToggledEvalSuitePayload,
  checkPlainYamlProblems,
  detectGateWeakeningWarnings,
  detectYamlComments,
  dumpPlainYaml,
  findForbiddenUnicodeChar,
  installedInputFilePath,
  isAccessImpactingPath,
  parseAddModelServiceJson,
  parseEditCodingAgentConfigJson,
  parseEditEvalSuiteJson,
  parseEditInputsJson,
  parseEditPricesJson,
  parseJsonStrict,
  parsePlainKitYaml,
  parseSetHarnessModelsJson,
  readInstalledInputsObo,
  type InstalledInputsSnapshot,
} from './input-edits';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../..');
const DEV_CONFIG_DIR = path.join(REPO_ROOT, 'config/dev');
const CHANGES_PY_PATH = path.resolve(THIS_DIR, '../../../../ops/cap_kit_ops/changes.py');
const DRAFT_CHANGE_PY_PATH = path.resolve(THIS_DIR, '../../../../evals/harbor/cap_harbor/draft_change.py');

function parsePythonIntConstant(pySource: string, name: string): number {
  const re = new RegExp(`^${name}\\s*=\\s*(\\d+)\\b`, 'm');
  const match = re.exec(pySource);
  if (!match) {
    throw new Error(`Python integer constant ${name} not found`);
  }
  return Number(match[1]);
}

function parsePythonStringCollection(pySource: string, name: string): string[] {
  const assignRe = new RegExp(`^${name}(?:\\s*:[^=]+)?\\s*=\\s*(?:frozenset\\(\\s*\\{|\\(|\\{)`, 'm');
  const match = assignRe.exec(pySource);
  if (!match) {
    throw new Error(`Python collection constant ${name} not found`);
  }
  const startIdx = match.index + match[0].indexOf(match[0].includes('{') ? '{' : '(');
  const openChar = pySource[startIdx];
  const closeChar = openChar === '{' ? '}' : ')';

  let depth = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let inComment = false;
  let current = '';
  const items: string[] = [];

  for (let i = startIdx; i < pySource.length; i++) {
    const ch = pySource[i];
    if (inComment) {
      if (ch === '\n') inComment = false;
      continue;
    }
    if (quote !== null) {
      if (escaped) {
        current += ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        items.push(current);
        current = '';
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '#') {
      inComment = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current = '';
      continue;
    }
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        if (items.length === 0) {
          throw new Error(`Python collection constant ${name} parsed 0 string literals`);
        }
        return items;
      }
    }
  }
  throw new Error(`Unterminated Python collection constant ${name}`);
}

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
    expect((kit.terraform as Record<string, unknown>).model_service_users).toEqual(['admin@example.com']);
    expect((kit.terraform as Record<string, unknown>).developer_owned_model_services).toEqual([]);
    expect((kit.bundles as Record<string, Record<string, unknown>>).admin.admin_user).toBe('admin@example.com');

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

  it('parsePlainKitYaml and parseJsonStrict refuse all Cf (including ZWNJ), Co (all planes), and Tag characters with line and U+XXXX', () => {
    const plainYamlCases = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'evals/harbor/tests/fixtures/plain-yaml-cases.json'), 'utf8')
    ) as { both_refuse: string[] };
    const invisibleFixtures = plainYamlCases.both_refuse.filter(
      (entry) =>
        entry.includes('200b') ||
        entry.includes('200c') ||
        entry.includes('202e') ||
        entry.includes('e0041') ||
        entry.includes('f0000') ||
        entry.includes('\u200b') ||
        entry.includes('\u200c') ||
        entry.includes('\u202e') ||
        entry.includes('\ue000') ||
        entry.includes('\u{F0000}')
    );
    expect(invisibleFixtures.length).toBeGreaterThanOrEqual(10);
    for (const badYaml of invisibleFixtures) {
      expect(() => parsePlainKitYaml(badYaml)).toThrow(/U\+[0-9A-F]{4,5}/);
    }

    expect(() => parsePlainKitYaml('catalog: "ok"\nlabel: "می\u200cخواهم"\n')).toThrow(/line 2.*U\+200C/);
    expect(() => parsePlainKitYaml('catalog: "ok"\nlabel: "می\\u200cخواهم"\n')).toThrow(/line 2.*U\+200C/);
    expect(() => parsePlainKitYaml('label: "bidi\\u202eoverride"\n')).toThrow(/line 1.*U\+202E/);
    expect(() => parsePlainKitYaml('label: "tag\\U000e0041char"\n')).toThrow(/line 1.*U\+E0041/);
    expect(() => parsePlainKitYaml('label: "pua\u{F0000}supp"\n')).toThrow(/line 1.*U\+F0000/);
    expect(() => parsePlainKitYaml('label: می\u200cخواهم\n')).toThrow(/line 1.*U\+200C/);
    expect(() => parsePlainKitYaml('catalog: "ok" # hidden \u202e comment\n')).toThrow(/line 1.*U\+202E/);

    expect(() => parseJsonStrict('{\n  "killed_model_services": ["svc\u202e"]\n}', 'kill-switch.json')).toThrow(
      /line 2.*U\+202E/
    );
    expect(() => parseJsonStrict('{"note": "می\\u200cخواهم"}', 'coding-agent-config.json')).toThrow(/line 1.*U\+200C/);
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
    });

    expect(snap.baseRelease).toBe(SAMPLE_RELEASE);
    expect(snap.installedDigest).toBe(SAMPLE_DIGEST);
    expect(snap.kitYamlHasComments).toBe(true);
    expect(sqlQueries).toEqual([
      `SELECT value FROM read_files('/Volumes/cap_cat/cap_ops/inputs/prod/${SAMPLE_DIGEST}/config/prod/kit.yaml', format => 'text', wholeText => true) LIMIT 1`,
      `SELECT value FROM read_files('/Volumes/cap_cat/cap_ops/inputs/prod/${SAMPLE_DIGEST}/config/prod/kill-switch.json', format => 'text', wholeText => true) LIMIT 1`,
    ]);
  });

  it('refuses missing or malformed inputs_digest with 409 (no dead v0 cap_ops/releases fallback)', async () => {
    expect(() => installedInputFilePath('cap_cat', 'prod', '', 'kit.yaml')).toThrow(
      /not a valid 64-character SHA-256 digest/i
    );
    expect(() => installedInputFilePath('cap_cat', 'prod', 'not-sha256', 'kit.yaml')).toThrow(
      /not a valid 64-character SHA-256 digest/i
    );

    const runSql = vi.fn();
    for (const badDigest of [null, '']) {
      const apiCall = vi.fn().mockResolvedValue({
        content: Buffer.from(
          JSON.stringify({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: badDigest }),
          'utf8'
        ).toString('base64'),
      });
      const v0Err = await readInstalledInputsObo({
        catalog: 'cap_cat',
        target: 'prod',
        kitFolder: '/Workspace/Users/sp/kit',
        apiCall,
        runSql,
      }).catch((e: unknown) => e);
      expect(v0Err).toMatchObject({ status: 409 });
      expect((v0Err as Error).message).toMatch(/no inputs_digest/i);
    }

    const malformedApiCall = vi.fn().mockResolvedValue({
      content: Buffer.from(
        JSON.stringify({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: 'bad-digest' }),
        'utf8'
      ).toString('base64'),
    });
    const malformedErr = await readInstalledInputsObo({
      catalog: 'cap_cat',
      target: 'prod',
      kitFolder: '/Workspace/Users/sp/kit',
      apiCall: malformedApiCall,
      runSql,
    }).catch((e: unknown) => e);
    expect(malformedErr).toMatchObject({ status: 409 });
    expect((malformedErr as Error).message).toMatch(/not a valid 64-character SHA-256 digest/i);
    expect(runSql).not.toHaveBeenCalled();
  });

  it('surfaces a clean 403 error matching benchmarks.ts READ_VOLUME shape and ending with "ask to be added to the approvers group" on PERMISSION_DENIED', async () => {
    const apiCall = vi.fn().mockResolvedValue({
      content: Buffer.from(
        JSON.stringify({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: SAMPLE_DIGEST }),
        'utf8'
      ).toString('base64'),
    });
    const permErrors = [
      Object.assign(new Error('User does not have READ VOLUME on Volume cap_cat.cap_ops.inputs'), {
        errorCode: 'PERMISSION_DENIED',
      }),
      new Error('INSUFFICIENT_PERMISSIONS: User does not have READ FILES on Volume cap_cat.cap_ops.inputs'),
    ];
    for (const permErr of permErrors) {
      const runSql = vi.fn().mockRejectedValue(permErr);
      const caught = await readInstalledInputsObo({
        catalog: 'cap_cat',
        target: 'prod',
        kitFolder: '/Workspace/Users/sp/kit',
        apiCall,
        runSql,
      }).catch((e: unknown) => e);
      expect(caught).toBeInstanceOf(InputEditError);
      expect((caught as InputEditError).status).toBe(403);
      expect((caught as Error).message).toContain(
        'Permission denied reading config/prod/kit.yaml: your account needs READ_VOLUME on cap_cat.cap_ops.inputs'
      );
      expect((caught as Error).message.endsWith('ask to be added to the approvers group')).toBe(true);
      expect((caught as InputEditError).nextAction).toMatch(/approvers group/i);
      expect((caught as InputEditError).nextAction).toContain(
        "If your install predates this release, a workspace admin runs the notebook's upgrade once."
      );
      expect((caught as InputEditError).nextAction).not.toMatch(/already in the approvers group/i);
      expect((caught as InputEditError).nextAction).not.toMatch(/Release [A-Z]\b|\bgap\s+\d+/i);
    }
  });
});

describe('Contract parity against ops/cap_kit_ops/changes.py and evals/harbor/cap_harbor/draft_change.py', () => {
  it('matches IMMUTABLE, BUNDLE_IMMUTABLE, ACCESS_KEYS in changes.py and caps/files/update_mask in draft_change.py byte-for-byte', () => {
    const changesPy = fs.readFileSync(CHANGES_PY_PATH, 'utf8');
    const draftChangePy = fs.readFileSync(DRAFT_CHANGE_PY_PATH, 'utf8');
    const codingAgentConfigPy = fs.readFileSync(
      path.resolve(REPO_ROOT, 'ops', 'cap_kit_ops', 'coding_agent_config.py'),
      'utf8'
    );

    const pyImmutable = parsePythonStringCollection(changesPy, 'IMMUTABLE');
    const pyBundleImmutable = parsePythonStringCollection(changesPy, 'BUNDLE_IMMUTABLE');
    const pyAccessKeys = parsePythonStringCollection(changesPy, 'ACCESS_KEYS');

    expect([...IMMUTABLE_KIT_KEYS].sort()).toEqual([...pyImmutable].sort());
    expect([...BUNDLE_IMMUTABLE_KEYS].sort()).toEqual([...pyBundleImmutable].sort());
    expect([...ACCESS_KEYS].sort()).toEqual([...pyAccessKeys].sort());

    const pyMaxBytes = parsePythonIntConstant(draftChangePy, 'MAX_EDITS_BYTES');
    const pyMaxOps = parsePythonIntConstant(draftChangePy, 'MAX_EDITS_OPS');
    const pyMaxDepth = parsePythonIntConstant(draftChangePy, 'MAX_PATH_DEPTH');
    const pyAllowedFiles = parsePythonStringCollection(draftChangePy, 'EDIT_INPUTS_FILES');
    const pyAllowedOps = parsePythonStringCollection(draftChangePy, 'EDIT_INPUTS_OPS');
    const pyUpdateMaskKeys = parsePythonStringCollection(codingAgentConfigPy, 'CODING_AGENT_UPDATE_MASK_KEYS');
    const pyDefaultModelServices = parsePythonStringCollection(codingAgentConfigPy, 'KIT_DEFAULT_MODEL_SERVICES');
    const pyAdminOnlyServices = parsePythonStringCollection(codingAgentConfigPy, 'ADMIN_ONLY_MODEL_SERVICES');
    const pyEvalOnlyServices = parsePythonStringCollection(codingAgentConfigPy, 'EVAL_ONLY_MODEL_SERVICES');

    expect(MAX_EDITS_BYTES).toBe(8192);
    expect(MAX_EDITS_BYTES).toBe(pyMaxBytes);
    expect(MAX_EDITS_OPS).toBe(50);
    expect(MAX_EDITS_OPS).toBe(pyMaxOps);
    expect(MAX_PATH_DEPTH).toBe(pyMaxDepth);
    expect([...EDIT_INPUTS_FILES]).toEqual(pyAllowedFiles);
    expect([...EDIT_INPUTS_OPS]).toEqual(pyAllowedOps);
    expect(pyUpdateMaskKeys).toHaveLength(5);
    expect([...CODING_AGENT_UPDATE_MASK_KEYS].sort()).toEqual([...pyUpdateMaskKeys].sort());
    expect([...KIT_DEFAULT_MODEL_SERVICES].sort()).toEqual([...pyDefaultModelServices].sort());
    expect([...ADMIN_ONLY_MODEL_SERVICES].sort()).toEqual([...pyAdminOnlyServices].sort());
    expect([...EVAL_ONLY_MODEL_SERVICES].sort()).toEqual([...pyEvalOnlyServices].sort());

    // Prove parser detects drift if a key is added or removed in Python source
    expect(parsePythonStringCollection('ACCESS_KEYS = ("a", "b")\n', 'ACCESS_KEYS')).toEqual(['a', 'b']);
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

    // Eval-only cap_judge is kill-switchable (value-proof plan §4), but refused in extra_model_services & pilot
    const judgeKill = applyEditInputsAndDiff(snap, [
      { file: 'kill-switch.json', op: 'set', path: ['killed_model_services'], value: ['cap_judge'] },
    ]);
    expect(judgeKill.killSwitchChanged).toBe(true);
    expect(() =>
      applyEditInputsAndDiff(snap, [
        { file: 'kit.yaml', op: 'set', path: ['terraform', 'extra_model_services'], value: ['cap_judge'] },
      ])
    ).toThrow(/cap_judge.*eval-only/i);
    expect(() =>
      applyEditInputsAndDiff(snap, [
        {
          file: 'kit.yaml',
          op: 'set',
          path: ['terraform', 'pilot_model_service_users'],
          value: { cap_judge: ['alice@example.com'] },
        },
      ])
    ).toThrow(/cap_judge.*eval-only/i);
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

    // Kill-switch-only edit -> touchesAccess=false (matches changes.py ACCESS_KEYS), kitYamlHasComments=false (kit.yaml not modified!)
    const killEdit = applyEditInputsAndDiff(snap, [
      { file: 'kill-switch.json', op: 'add_unique', path: ['killed_model_services'], value: 'coding_fast' },
    ]);
    expect(killEdit.touchesAccess).toBe(false);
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
        accessImpact: false,
      },
    ]);

    // Remove op on kill-switch.json
    const killedSnap = makeSnapshot({
      killSwitchText: JSON.stringify({ killed_model_services: ['coding_fast', 'cap_assistant'] }),
    });
    const restoreEdit = applyEditInputsAndDiff(killedSnap, [
      { file: 'kill-switch.json', op: 'remove', path: ['killed_model_services'], value: 'coding_fast' },
    ]);
    expect(restoreEdit.touchesAccess).toBe(false);
    expect(restoreEdit.diffLines[0]).toMatchObject({
      oldValue: ['coding_fast', 'cap_assistant'],
      newValue: ['cap_assistant'],
      accessImpact: false,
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

  it('flags every real changes.py ACCESS_KEYS path (and nested grant_policies) as access-impacting, and does NOT flag kill-switch.json', () => {
    const changesPy = fs.readFileSync(CHANGES_PY_PATH, 'utf8');
    const pyAccessKeys = parsePythonStringCollection(changesPy, 'ACCESS_KEYS');

    expect(isAccessImpactingPath('kill-switch.json', ['killed_model_services'])).toBe(false);
    for (const key of pyAccessKeys) {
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

  it('hard refuses terraform.trace_table, every real changes.py IMMUTABLE key, and every real changes.py BUNDLE_IMMUTABLE key', () => {
    const snap = makeSnapshot();
    const changesPy = fs.readFileSync(CHANGES_PY_PATH, 'utf8');
    const pyImmutable = parsePythonStringCollection(changesPy, 'IMMUTABLE');
    const pyBundleImmutable = parsePythonStringCollection(changesPy, 'BUNDLE_IMMUTABLE');

    expect(() =>
      applyEditInputsAndDiff(snap, [
        { file: 'kit.yaml', op: 'set', path: ['terraform', 'trace_table'], value: 'other.schema.spans' },
      ])
    ).toThrow(/terraform\.trace_table cannot be edited/);

    expect(() =>
      applyEditInputsAndDiff(snap, [{ file: 'kit.yaml', op: 'delete', path: ['terraform', 'trace_table'] }])
    ).toThrow(/terraform\.trace_table cannot be edited/);

    for (const key of pyImmutable) {
      expect(
        () => applyEditInputsAndDiff(snap, [{ file: 'kit.yaml', op: 'set', path: [key], value: 'new-value' }]),
        `expected immutable top-level key ${key} to be refused`
      ).toThrow(/immutable/i);
    }

    for (const key of pyBundleImmutable) {
      expect(
        () =>
          applyEditInputsAndDiff(snap, [
            { file: 'kit.yaml', op: 'set', path: ['bundles', 'evals', key], value: 'hijack' },
          ]),
        `expected BUNDLE_IMMUTABLE key bundles.evals.${key} to be refused`
      ).toThrow(/immutable/i);
    }

    // Release Y Slice 1: `reviewers_group` is always refused as immutable across every bundle (pairs with changes.py reserved/BUNDLE_IMMUTABLE)
    expect(BUNDLE_IMMUTABLE_KEYS.has('reviewers_group')).toBe(true);
    for (const bundleName of ['admin', 'evals'] as const) {
      expect(() =>
        applyEditInputsAndDiff(snap, [
          { file: 'kit.yaml', op: 'set', path: ['bundles', bundleName, 'reviewers_group'], value: 'admins' },
        ])
      ).toThrow(/immutable/i);
    }
  });

  it('hard refuses __proto__, constructor, and prototype path segments in parseEditInputsJson and applyEditInputsAndDiff', () => {
    const snap = makeSnapshot();
    const badPaths = [
      ['terraform', '__proto__', 'polluted'],
      ['model_labels', '__proto__'],
      ['model_labels', 'constructor'],
      ['model_labels', 'prototype'],
      ['bundles', 'evals', '__proto__'],
    ];
    for (const badPath of badPaths) {
      const rawJson = JSON.stringify([{ file: 'kit.yaml', op: 'set', path: badPath, value: 'polluted' }]);
      expect(() => parseEditInputsJson(rawJson), `expected parseEditInputsJson to refuse ${badPath.join('.')}`).toThrow(
        /path\[\d+\] must be a non-empty plain string key/
      );
      expect(
        () => applyEditInputsAndDiff(snap, [{ file: 'kit.yaml', op: 'set', path: badPath, value: 'polluted' }]),
        `expected applyEditInputsAndDiff to refuse ${badPath.join('.')}`
      ).toThrow(/path\[\d+\] must be a non-empty plain string key/);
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

  it('enforces exact parity bounds on bundles.admin spend controls (allow_eval_launch, eval_daily_usd_cap, max_launch_usd)', () => {
    const snap = makeSnapshot();
    const draftPy = fs.readFileSync(
      path.resolve(process.cwd(), '../../../evals/harbor/cap_harbor/draft_change.py'),
      'utf8'
    );
    expect(draftPy).toContain('MAX_EVAL_SPEND_CAP_USD = 1000.0');

    for (const validFlag of ['true', 'false']) {
      expect(() =>
        applyEditInputsAndDiff(snap, [
          { file: 'kit.yaml', op: 'set', path: ['bundles', 'admin', 'allow_eval_launch'], value: validFlag },
        ])
      ).not.toThrow();
    }
    for (const badFlag of ['yes', 'TRUE', '1', '0', 'on']) {
      expect(() =>
        applyEditInputsAndDiff(snap, [
          { file: 'kit.yaml', op: 'set', path: ['bundles', 'admin', 'allow_eval_launch'], value: badFlag },
        ])
      ).toThrow(/allow_eval_launch must be "true" or "false"/);
    }

    for (const key of ['eval_daily_usd_cap', 'max_launch_usd']) {
      for (const okVal of ['0.01', '25.00', '30.00', '1000', '1000.00']) {
        expect(() =>
          applyEditInputsAndDiff(snap, [{ file: 'kit.yaml', op: 'set', path: ['bundles', 'admin', key], value: okVal }])
        ).not.toThrow();
      }
      for (const badVal of ['0', '0.00', '-5', '1000.01', 'NaN', 'Infinity', '1e2', 'abc']) {
        expect(() =>
          applyEditInputsAndDiff(snap, [
            { file: 'kit.yaml', op: 'set', path: ['bundles', 'admin', key], value: badVal },
          ])
        ).toThrow(/must be/);
      }
    }
  });

  it('buildAddModelServiceOps builds coding_opus ops, Rule #204 + Gap 71 warnings, and refuses dev/base/external', () => {
    const snap = makeSnapshot();
    const res = buildAddModelServiceOps(
      snap,
      {
        service_name: 'coding_opus_v2',
        primary_model: 'system.ai.databricks-claude-opus-5-5',
        fallback_model: 'system.ai.databricks-claude-sonnet-5-5',
        acknowledged_fallback_compatibility: true,
        add_to_extra_model_services: true,
        add_to_claude_models: true,
      },
      'prod'
    );
    expect(res.touchesAccess).toBe(true);
    expect(res.diffLines.some((d) => d.file === 'bundles/core/resources/model_services_prod.yml')).toBe(true);
    expect(res.diffLines.some((d) => d.file === 'kit.yaml' && d.path === 'terraform.extra_model_services')).toBe(true);
    expect(
      res.diffLines.some(
        (d) =>
          d.file === 'coding-agent-config.json' &&
          d.path === 'enabled_agents[CODING_AGENT_CLAUDE_CODE].config.models.model_services'
      )
    ).toBe(true);
    expect(res.warnings).toContain('Every developer gets this model.');
    expect(res.warnings.some((w) => w.includes('adaptive thinking'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('at their next ug launch'))).toBe(true);

    // Parity with parseAddModelServiceJson
    const parsed = parseAddModelServiceJson(res.editsJson, 'prod');
    expect(parsed.payload).toEqual(res.payload);

    // Refuses dev, base services, external models
    expect(() =>
      buildAddModelServiceOps(
        snap,
        { service_name: 'coding_opus', primary_model: 'system.ai.databricks-claude-opus-5-5' },
        'dev'
      )
    ).toThrow(/env='dev'/);
    expect(() =>
      buildAddModelServiceOps(
        snap,
        { service_name: 'coding_default', primary_model: 'system.ai.databricks-claude-opus-5-5' },
        'prod'
      )
    ).toThrow(/cannot override base service/);
    expect(() =>
      buildAddModelServiceOps(
        snap,
        { service_name: 'cap_assistant', primary_model: 'system.ai.databricks-claude-opus-5-5' },
        'prod'
      )
    ).toThrow(/cannot override base service/);
    expect(() =>
      buildAddModelServiceOps(snap, { service_name: 'coding_opus', primary_model: 'openai/gpt-5' }, 'prod')
    ).toThrow(/system\.ai\./);
  });

  it('buildAddModelServiceOps supports pilot_principals, defaults config listing off, requires strict Rule #204 ack, and refuses embeddings', () => {
    const snap = makeSnapshot();
    const pilotRes = buildAddModelServiceOps(
      snap,
      {
        service_name: 'coding_opus_v2',
        primary_model: 'system.ai.databricks-claude-opus-5-5',
        pilot_principals: ['austin@example.com'],
      },
      'prod'
    );
    expect(pilotRes.payload.add_to_claude_models).toBe(false);
    expect(pilotRes.payload.add_to_codex_models).toBe(false);
    expect(pilotRes.diffLines.some((d) => d.file === 'coding-agent-config.json')).toBe(false);
    expect(
      pilotRes.diffLines.some(
        (d) => d.file === 'kit.yaml' && d.path === 'terraform.pilot_model_service_users.coding_opus_v2'
      )
    ).toBe(true);
    expect(pilotRes.warnings).not.toContain('Every developer gets this model.');

    expect(() =>
      buildAddModelServiceOps(
        snap,
        {
          service_name: 'coding_opus_v2',
          primary_model: 'system.ai.databricks-claude-opus-5-5',
          pilot_principals: ['austin@example.com'],
          add_to_claude_models: true,
        },
        'prod'
      )
    ).toThrow(/pilot_principals cannot be combined/);

    for (const badAck of [undefined, false, 'true', 1]) {
      expect(() =>
        buildAddModelServiceOps(
          snap,
          {
            service_name: 'coding_opus_v2',
            primary_model: 'system.ai.databricks-claude-opus-5-5',
            fallback_model: 'system.ai.databricks-claude-sonnet-5-5',
            ...(badAck !== undefined ? { acknowledged_fallback_compatibility: badAck } : {}),
          },
          'prod'
        )
      ).toThrow(/acknowledged_fallback_compatibility/);
    }

    expect(() =>
      buildAddModelServiceOps(
        snap,
        { service_name: 'coding_embed', primary_model: 'system.ai.databricks-bge-large-en' },
        'prod'
      )
    ).toThrow(/embedding/);
  });
});

describe('applyEditCodingAgentConfigAndDiff (Family B)', () => {
  it('validates and diffs all 14 edit_coding_agent_config ops and enforces invariants', () => {
    const snap = makeSnapshot();

    // 1. Harnesses + default_agent
    const harnessRes = applyEditCodingAgentConfigAndDiff(snap, [{ op: 'disable_agent', agent: 'CODING_AGENT_CODEX' }]);
    expect(harnessRes.touchesAccess).toBe(false);
    expect(harnessRes.diffLines.some((d) => d.path.startsWith('enabled_agents'))).toBe(true);

    // Refuses disabling all agents
    expect(() =>
      applyEditCodingAgentConfigAndDiff(snap, [
        { op: 'disable_agent', agent: 'CODING_AGENT_CLAUDE_CODE' },
        { op: 'disable_agent', agent: 'CODING_AGENT_CODEX' },
      ])
    ).toThrow(/cannot disable all harnesses/i);

    // Refuses leaving default_agent disabled
    expect(() =>
      applyEditCodingAgentConfigAndDiff(snap, [{ op: 'disable_agent', agent: 'CODING_AGENT_CLAUDE_CODE' }])
    ).toThrow(/default_agent/i);

    // 2. Per-harness settings (http_headers, tracing scalar-only, clear)
    const settingRes = applyEditCodingAgentConfigAndDiff(snap, [
      {
        op: 'set_harness_setting',
        agent: 'CODING_AGENT_CLAUDE_CODE',
        key: 'http_headers',
        value: { 'X-Team-Env': 'prod' },
      },
    ]);
    expect(settingRes.diffLines[0].path).toBe('enabled_agents[CODING_AGENT_CLAUDE_CODE].config.http_headers');

    expect(() =>
      applyEditCodingAgentConfigAndDiff(snap, [
        {
          op: 'set_harness_setting',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          key: 'tracing',
          value: { nested: { bad: true } },
        },
      ])
    ).toThrow(/scalar value/i);

    // 3. MCP servers (add, remove, dashed collision)
    const mcpAdd = applyEditCodingAgentConfigAndDiff(snap, [{ op: 'add_mcp_server', name: 'system.ai.genie_one_mcp' }]);
    expect(mcpAdd.diffLines[0].newValue).toEqual(['system.ai.genie_one_mcp']);

    expect(() =>
      applyEditCodingAgentConfigAndDiff(snap, [
        {
          op: 'set_mcp_servers',
          names: ['a.b-c.d'],
        },
      ])
    ).toThrow(/must be <catalog>\.<schema>\.<name>/i);

    expect(() =>
      applyEditCodingAgentConfigAndDiff(snap, [
        {
          op: 'set_mcp_servers',
          names: ['a.b.c-d', 'a.b.c.d'],
        },
      ])
    ).toThrow(/collides/i);

    // 4. Skills (<catalog>.<schema>.<name>-v<N>)
    const skillAdd = applyEditCodingAgentConfigAndDiff(snap, [
      { op: 'add_skill', name: 'cap_cat.cap_skills_stable.my-skill-v1' },
    ]);
    expect(skillAdd.diffLines[0].newValue).toEqual(['cap_cat.cap_skills_stable.my-skill-v1']);

    expect(() => applyEditCodingAgentConfigAndDiff(snap, [{ op: 'add_skill', name: 'bad-skill-name' }])).toThrow(
      /<catalog>\.<schema>\.<name>-v<N>/i
    );

    // 5. Smart defaults (valid, invalid pct, cap_assistant forbidden)
    const sdRes = applyEditCodingAgentConfigAndDiff(snap, [
      {
        op: 'set_smart_defaults',
        budget_id: 'budget-123',
        tiers: [
          {
            spending_percentage: 0.8,
            recommended_agent: 'CODING_AGENT_CLAUDE_CODE',
            recommended_model: 'cap_cat.cap_gateway.coding_fast',
          },
        ],
      },
    ]);
    expect(sdRes.diffLines[0].path).toBe('smart_defaults');

    expect(() =>
      applyEditCodingAgentConfigAndDiff(snap, [
        {
          op: 'set_smart_defaults',
          budget_id: 'budget-123',
          tiers: [
            {
              spending_percentage: 1.5,
              recommended_agent: 'CODING_AGENT_CLAUDE_CODE',
              recommended_model: 'cap_cat.cap_gateway.coding_fast',
            },
          ],
        },
      ])
    ).toThrow(/0 < x <= 1/);

    expect(() =>
      applyEditCodingAgentConfigAndDiff(snap, [
        {
          op: 'set_smart_defaults',
          budget_id: 'budget-123',
          tiers: [
            {
              spending_percentage: 0.5,
              recommended_agent: 'CODING_AGENT_CLAUDE_CODE',
              recommended_model: 'cap_cat.cap_gateway.cap_assistant',
            },
          ],
        },
      ])
    ).toThrow(/cap_assistant/);

    // 6. parseEditCodingAgentConfigJson rejects unknown ops & non-object payload
    expect(() => parseEditCodingAgentConfigJson('{"ops": [{"op": "unknown_op"}]}')).toThrow(/unsupported op/);

    // 7. Aligned relaxed rules: unity_catalog_location & optional default_agent pass with org service; NEW system.ai.* in smart_defaults is refused
    const snapRelaxed = makeSnapshot({
      codingAgentConfigDoc: {
        enabled_agents: snap.codingAgentConfigDoc!.enabled_agents,
        mcp_servers: { unity_catalog_location: 'cap_cat.cap_mcp.bundle' },
        skills: { unity_catalog_location: 'cap_cat.cap_skills.bundle' },
      },
    });
    const sdOrg = applyEditCodingAgentConfigAndDiff(snapRelaxed, [
      {
        op: 'set_smart_defaults',
        budget_id: 'budget-123',
        tiers: [
          {
            spending_percentage: 0.5,
            recommended_agent: 'CODING_AGENT_CLAUDE_CODE',
            recommended_model: 'cap_cat.cap_gateway.coding_default',
          },
        ],
      },
    ]);
    expect(sdOrg.diffLines[0].path).toBe('smart_defaults');
    expect(() =>
      applyEditCodingAgentConfigAndDiff(snapRelaxed, [
        {
          op: 'set_smart_defaults',
          budget_id: 'budget-123',
          tiers: [
            {
              spending_percentage: 0.5,
              recommended_agent: 'CODING_AGENT_CLAUDE_CODE',
              recommended_model: 'system.ai.databricks-claude-sonnet-4-5',
            },
          ],
        },
      ])
    ).toThrow(/must be an org service/);
  });

  it('B14, invisible-Unicode, 255-cap, and fresh install minimal config', () => {
    const snap = makeSnapshot();

    // B14: http_headers refuses control and invisible Unicode characters (Cf, Co, Tag) naming U+XXXX
    for (const [label, badVal] of [
      ['NUL', 'val\x00x'],
      ['ZWSP (Cf)', 'val\u200Bx'],
      ['PUA (Co)', 'val\uE000x'],
      ['Tag (U+E0001)', 'val\u{E0001}x'],
    ]) {
      expect(
        () =>
          applyEditCodingAgentConfigAndDiff(snap, [
            {
              op: 'set_harness_setting',
              agent: 'CODING_AGENT_CLAUDE_CODE',
              key: 'http_headers',
              value: { 'X-Team': badVal },
            },
          ]),
        `expected ${label} to be refused`
      ).toThrow(/U\+[0-9A-F]{4,}/);
    }

    // Invisible Unicode refused in agent_native_config & smart_defaults.budget_id
    expect(() =>
      applyEditCodingAgentConfigAndDiff(snap, [
        {
          op: 'set_harness_setting',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          key: 'agent_native_config',
          value: { claude_code: { managed_settings: { note: 'hidden\u200Btext' } } },
        },
      ])
    ).toThrow(/U\+200B/);

    // E13: legacy agent_native_settings is explicitly refused with migration error (both op parsing and full config validation)
    expect(() =>
      parseEditCodingAgentConfigJson(
        JSON.stringify({
          ops: [
            {
              op: 'set_harness_setting',
              agent: 'CODING_AGENT_CLAUDE_CODE',
              key: 'agent_native_settings',
              value: { cleanupPeriodDays: 14 },
            },
          ],
        })
      )
    ).toThrow(/agent_native_settings is removed/);

    const legacySnap = makeSnapshot({
      codingAgentConfigDoc: {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {
              models: { model_services: ['cap_cat.cap_gateway.coding_default'] },
              default_models: { default_model: 'cap_cat.cap_gateway.coding_default' },
              agent_native_settings: { cleanupPeriodDays: 14 },
            },
          },
        ],
      },
    });
    expect(() =>
      applyEditCodingAgentConfigAndDiff(legacySnap, [
        {
          op: 'set_harness_setting',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          key: 'http_headers',
          value: { 'X-Team': 'eng' },
        },
      ])
    ).toThrow(
      /agent_native_settings is removed; move its keys under agent_native_config\.claude_code\.managed_settings/
    );

    // E13: valid Claude agent_native_config edit succeeds end-to-end
    const validNative = applyEditCodingAgentConfigAndDiff(snap, [
      {
        op: 'set_harness_setting',
        agent: 'CODING_AGENT_CLAUDE_CODE',
        key: 'agent_native_config',
        value: { claude_code: { managed_settings: { cleanupPeriodDays: 14, env: { ENABLE_PROMPT_CACHING_1H: '0' } } } },
      },
    ]);
    expect(validNative.diffLines[0].path).toBe('enabled_agents[CODING_AGENT_CLAUDE_CODE].config.agent_native_config');

    // E13: UG-reserved and kit-owned keys inside agent_native_config are refused by applyEditCodingAgentConfigAndDiff
    expect(() =>
      applyEditCodingAgentConfigAndDiff(snap, [
        {
          op: 'set_harness_setting',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          key: 'agent_native_config',
          value: { claude_code: { managed_settings: { permissions: { allow: ['Bash(*)'] } } } },
        },
      ])
    ).toThrow(/Arrays concatenate across managed drop-ins/);

    // E13 (01:06Z M17 rule): |v| <= 2^53 - 1 (9007199254740991) enforced BEFORE JSON.stringify on raw JSON inputs
    // so JS Number rounding (e.g. 9007199254740993 -> 9007199254740992, 9223372036854775807 -> 2^63) never ships silently.
    const okMaxSafe = parseEditCodingAgentConfigJson(
      '{"ops":[{"op":"set_harness_setting","agent":"CODING_AGENT_CODEX","key":"agent_native_config","value":{"codex":{"config":{"history":{"max_bytes":9007199254740991}}}}}]}'
    );
    expect(okMaxSafe.editsJson).toContain('9007199254740991');
    for (const badNumLiteral of ['9007199254740992', '-9007199254740992', '9007199254740993', '9223372036854775807']) {
      expect(() =>
        parseEditCodingAgentConfigJson(
          `{"ops":[{"op":"set_harness_setting","agent":"CODING_AGENT_CODEX","key":"agent_native_config","value":{"codex":{"config":{"history":{"max_bytes":${badNumLiteral}}}}}}]}`
        )
      ).toThrow(/\|value\| <= 2\^53 - 1 \(9007199254740991\)/);
    }
    expect(() =>
      parseEditInputsJson(
        '[{"file":"kit.yaml","op":"set","path":["bundles","admin","max_launch_usd"],"value":9007199254740993}]'
      )
    ).toThrow(/\|value\| <= 2\^53 - 1 \(9007199254740991\)/);
    expect(() =>
      parseEditCodingAgentConfigJson(
        '{"ops":[{"op":"clear_harness_setting","agent":"CODING_AGENT_CLAUDE_CODE","key":"agent_native_settings"}]}'
      )
    ).toThrow('agent_native_settings is removed; move its keys under agent_native_config.claude_code.managed_settings');

    expect(() =>
      applyEditCodingAgentConfigAndDiff(snap, [
        {
          op: 'set_smart_defaults',
          budget_id: 'budget\u{E0001}1',
          tiers: [
            {
              spending_percentage: 0.5,
              recommended_agent: 'CODING_AGENT_CLAUDE_CODE',
              recommended_model: 'cap_cat.cap_gateway.coding_default',
            },
          ],
        },
      ])
    ).toThrow(/U\+E0001/);

    // 255-char MCP FQN cap: 255 passes, 256 refused
    const prefix = 'cat.sch.';
    const fqn255 = prefix + 'a'.repeat(255 - prefix.length);
    const fqn256 = prefix + 'a'.repeat(256 - prefix.length);
    expect(fqn255.length).toBe(255);
    expect(fqn256.length).toBe(256);

    const ok255 = applyEditCodingAgentConfigAndDiff(snap, [{ op: 'add_mcp_server', name: fqn255 }]);
    expect(ok255.diffLines[0].path).toBe('mcp_servers.names');
    expect(() =>
      parseEditCodingAgentConfigJson(JSON.stringify({ ops: [{ op: 'add_mcp_server', name: fqn256 }] }))
    ).toThrow(/255 characters/);

    // Fresh install, no data: minimal config (default services only, no mcp_servers, no skills)
    const freshSnap = makeSnapshot({
      codingAgentConfigDoc: {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {
              models: { model_services: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_fast'] },
              default_models: { default_model: 'cap_cat.cap_gateway.coding_default' },
            },
          },
        ],
      },
    });
    const freshRes = applyEditCodingAgentConfigAndDiff(freshSnap, [
      {
        op: 'set_harness_setting',
        agent: 'CODING_AGENT_CLAUDE_CODE',
        key: 'tracing',
        value: { enabled: true },
      },
    ]);
    expect(freshRes.diffLines[0].path).toBe('enabled_agents[CODING_AGENT_CLAUDE_CODE].config.tracing');
  });
});

import { readFileSync as _readFixtureSync } from 'node:fs';
import { resolve as _resolveFixturePath } from 'node:path';
import { applyEditCodingAgentConfigAndDiff as _applyCacDiff32 } from './input-edits';

describe('shared 32-case config invisible-Unicode parity fixture (Family A/B v4)', () => {
  it('matches Python coding_agent_config.py and draft_change.py on all 32 pre-Unicode-13 cases', () => {
    const fixturePath = _resolveFixturePath(
      process.cwd(),
      '../../../evals/harbor/tests/fixtures/config-invisible-unicode-cases.json'
    );
    const data = JSON.parse(_readFixtureSync(fixturePath, 'utf8')) as {
      allowed: Array<{ id: string; value: string }>;
      refused: Array<{ id: string; value: string; codepoint: string }>;
    };
    expect(data.allowed.length).toBe(6);
    expect(data.refused.length).toBe(33);
    expect(data.allowed.length + data.refused.length).toBe(39);
    const snap = {
      installedDigest: 'a'.repeat(64),
      baseRelease: 'b'.repeat(64),
      kitDoc: { catalog: 'cat', terraform: { extra_model_services: [] } },
      kitYamlRaw: 'catalog: cat\n',
      killSwitchDoc: { disabled_services: [] },
      killSwitchRaw: '{"disabled_services":[]}\n',
      codingAgentConfigDoc: {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {
              models: { model_services: ['cat.cap_gateway.coding_default'] },
              default_models: { default_model: 'cat.cap_gateway.coding_default' },
            },
          },
        ],
      },
      codingAgentConfigRaw: '{}',
    };
    for (const c of data.allowed) {
      expect(() =>
        _applyCacDiff32(snap, [
          {
            op: 'set_harness_setting',
            agent: 'CODING_AGENT_CLAUDE_CODE',
            key: 'http_headers',
            value: { 'X-Test': c.value },
          },
        ])
      ).not.toThrow();
    }
    for (const c of data.refused) {
      expect(() =>
        _applyCacDiff32(snap, [
          {
            op: 'set_harness_setting',
            agent: 'CODING_AGENT_CLAUDE_CODE',
            key: 'http_headers',
            value: { 'X-Test': c.value },
          },
        ])
      ).toThrow();
    }
  });
});

describe('Family B v5: C1 controls and NEW-only system.ai refusal parity', () => {
  const baseSnapshotWithExistingSystemAi = {
    kitDoc: {
      catalog: 'cat',
      terraform: { extra_model_services: [] },
    },
    codingAgentConfigDoc: {
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: {
            models: {
              model_services: ['cat.cap_gateway.coding_default', 'system.ai.databricks-claude-sonnet-5-5'],
            },
            default_models: { default_model: 'cat.cap_gateway.coding_default' },
          },
        },
        {
          agent: 'CODING_AGENT_CODEX',
          config: {
            models: { model_services: ['cat.cap_gateway.coding_codex'] },
            default_models: { default_model: 'cat.cap_gateway.coding_codex' },
          },
        },
      ],
    },
  };

  it('preserves an existing system.ai entry across unrelated edit_coding_agent_config ops', () => {
    const res = _applyCacDiff32(baseSnapshotWithExistingSystemAi, {
      ops: [
        {
          op: 'set_harness_setting',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          key: 'tracing',
          value: { enabled: true },
        },
      ],
    });
    expect(res.diffLines.length).toBeGreaterThan(0);
  });

  it('refuses adding a NEW system.ai model in model_services, default_models, or smart_defaults.tiers', () => {
    expect(() =>
      _applyCacDiff32(baseSnapshotWithExistingSystemAi, {
        ops: [
          {
            op: 'set_harness_models',
            agent: 'CODING_AGENT_CODEX',
            model_services: ['cat.cap_gateway.coding_codex', 'system.ai.databricks-claude-sonnet-5-5'],
          },
        ],
      })
    ).toThrow(/must be an org service/);

    // Promoting an ALREADY-OFFERED system.ai model in Claude's model_services to default_models is allowed
    const promoted = _applyCacDiff32(baseSnapshotWithExistingSystemAi, {
      ops: [
        {
          op: 'set_harness_models',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          model_services: ['cat.cap_gateway.coding_default', 'system.ai.databricks-claude-sonnet-5-5'],
          default_models: { default_model: 'system.ai.databricks-claude-sonnet-5-5' },
        },
      ],
    });
    expect(promoted.diffLines.length).toBeGreaterThan(0);

    // Adding a NEW system.ai model (not in oldCfg) to default_models is still refused
    expect(() =>
      _applyCacDiff32(baseSnapshotWithExistingSystemAi, {
        ops: [
          {
            op: 'set_harness_models',
            agent: 'CODING_AGENT_CLAUDE_CODE',
            model_services: ['cat.cap_gateway.coding_default', 'system.ai.databricks-claude-opus-9'],
            default_models: { default_model: 'system.ai.databricks-claude-opus-9' },
          },
        ],
      })
    ).toThrow(/must be an org service/);

    expect(() =>
      _applyCacDiff32(baseSnapshotWithExistingSystemAi, {
        ops: [
          {
            op: 'set_smart_defaults',
            budget_id: 'b-1',
            tiers: [
              {
                spending_percentage: 0.8,
                recommended_agent: 'CODING_AGENT_CLAUDE_CODE',
                recommended_model: 'system.ai.databricks-claude-sonnet-5-5',
              },
            ],
          },
        ],
      })
    ).toThrow(/must be an org service/);
  });

  it('refuses C1 control U+009B in http_headers', () => {
    expect(() =>
      _applyCacDiff32(baseSnapshotWithExistingSystemAi, {
        ops: [
          {
            op: 'set_harness_setting',
            agent: 'CODING_AGENT_CLAUDE_CODE',
            key: 'http_headers',
            value: { 'X-Test': 'a\u009bb' },
          },
        ],
      })
    ).toThrow(/U\+009B/);
  });
});

import {
  applyOfferSystemAiModelAndDiff,
  applySetHarnessModelsAndDiff as _applySetHarnessModelsOfferSysAiTest,
  parseOfferSystemAiModelJson,
  validateOfferSystemAiModelPayload,
} from './input-edits';

describe('Tier 2 offer_system_ai_model validation, diffing & refusal preservation', () => {
  const baseSnap = {
    kitDoc: { catalog: 'cap_cat', terraform: { extra_model_services: [] } },
    codingAgentConfigDoc: {
      default_agent: 'CODING_AGENT_CLAUDE_CODE',
      enabled_agents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          config: {
            models: { model_services: ['cap_cat.cap_gateway.coding_default'] },
            default_models: { default_model: 'cap_cat.cap_gateway.coding_default' },
          },
        },
      ],
    },
  };

  it('adds strictly one system.ai.<model> entry in models.model_services when acknowledged_risks === true (PT7)', () => {
    const res1 = applyOfferSystemAiModelAndDiff(baseSnap, {
      agent: 'CODING_AGENT_CLAUDE_CODE',
      model: 'system.ai.databricks-claude-sonnet-4-5',
      acknowledged_risks: true,
    });
    expect(res1.touchesAccess).toBe(false);
    expect(res1.diffLines).toEqual([
      {
        file: 'coding-agent-config.json',
        path: 'enabled_agents[CODING_AGENT_CLAUDE_CODE].config.models.model_services',
        op: 'add_unique',
        oldValue: ['cap_cat.cap_gateway.coding_default'],
        newValue: ['cap_cat.cap_gateway.coding_default', 'system.ai.databricks-claude-sonnet-4-5'],
        accessImpact: false,
      },
    ]);
    // PT7: deep-compare newCodingAgentConfigDoc against oldCfg + strictly ONE entry in models.model_services
    const expectedDoc = structuredClone(baseSnap.codingAgentConfigDoc) as {
      enabled_agents: Array<{ agent: string; config: { models: { model_services: string[] } } }>;
    };
    expectedDoc.enabled_agents[0].config.models.model_services.push('system.ai.databricks-claude-sonnet-4-5');
    expect(res1.newCodingAgentConfigDoc).toEqual(expectedDoc);
  });

  it('fresh install, no data: succeeds on minimal fresh-install config with empty agent config', () => {
    const freshMinimalSnap = {
      kitDoc: { catalog: 'cap_cat', terraform: {} },
      codingAgentConfigDoc: {
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {},
          },
        ],
      },
    };
    const res = applyOfferSystemAiModelAndDiff(freshMinimalSnap, {
      agent: 'CODING_AGENT_CLAUDE_CODE',
      model: 'system.ai.databricks-claude-sonnet-4-5',
      acknowledged_risks: true,
    });
    expect(res.diffLines).toHaveLength(1);
    expect(res.diffLines[0].newValue).toEqual(['system.ai.databricks-claude-sonnet-4-5']);
  });

  it('post-offer lifecycle: MCP kill/add, harness setting, Codex models, and promoting offered model work; second system.ai refused', () => {
    const multiAgentSnap = {
      kitDoc: { catalog: 'cap_cat', terraform: { extra_model_services: [] } },
      codingAgentConfigDoc: {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {
              models: { model_services: ['cap_cat.cap_gateway.coding_default'] },
              default_models: { default_model: 'cap_cat.cap_gateway.coding_default' },
            },
          },
          {
            agent: 'CODING_AGENT_CODEX',
            config: {
              models: { model_services: ['cap_cat.cap_gateway.coding_codex'] },
              default_models: { default_model: 'cap_cat.cap_gateway.coding_codex' },
            },
          },
        ],
        mcp_servers: { names: ['system.ai.genie_one_mcp'] },
      },
    };
    const offered = applyOfferSystemAiModelAndDiff(multiAgentSnap, {
      agent: 'CODING_AGENT_CLAUDE_CODE',
      model: 'system.ai.databricks-claude-sonnet-4-5',
      acknowledged_risks: true,
    });
    const postSnap = {
      installedDigest: 'a'.repeat(64),
      baseRelease: 'b'.repeat(64),
      kitDoc: multiAgentSnap.kitDoc,
      kitYamlRaw: 'catalog: cap_cat\n',
      killSwitchDoc: { disabled_services: [] },
      killSwitchRaw: '{"disabled_services":[]}\n',
      codingAgentConfigDoc: offered.newCodingAgentConfigDoc,
      codingAgentConfigRaw: '{}',
    };
    expect(
      _applyCacDiff32(postSnap, [{ op: 'remove_mcp_server', name: 'system.ai.genie_one_mcp' }]).diffLines.length
    ).toBeGreaterThan(0);
    expect(
      _applyCacDiff32(postSnap, [{ op: 'add_mcp_server', name: 'cap_cat.cap_mcp.docs' }]).diffLines.length
    ).toBeGreaterThan(0);
    expect(
      _applyCacDiff32(postSnap, [
        { op: 'set_harness_setting', agent: 'CODING_AGENT_CLAUDE_CODE', key: 'tracing', value: { enabled: true } },
      ]).diffLines.length
    ).toBeGreaterThan(0);
    expect(
      _applySetHarnessModelsOfferSysAiTest(postSnap, {
        agent: 'CODING_AGENT_CODEX',
        model_services: ['cap_cat.cap_gateway.coding_codex', 'cap_cat.cap_gateway.coding_fast'],
        default_models: { default_model: 'cap_cat.cap_gateway.coding_codex' },
      }).diffLines.length
    ).toBeGreaterThan(0);
    expect(
      _applySetHarnessModelsOfferSysAiTest(postSnap, {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model_services: ['cap_cat.cap_gateway.coding_default', 'system.ai.databricks-claude-sonnet-4-5'],
        default_models: { default_model: 'system.ai.databricks-claude-sonnet-4-5' },
      }).diffLines.length
    ).toBeGreaterThan(0);
    expect(() =>
      _applySetHarnessModelsOfferSysAiTest(postSnap, {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model_services: [
          'cap_cat.cap_gateway.coding_default',
          'system.ai.databricks-claude-sonnet-4-5',
          'system.ai.databricks-claude-opus-4-6',
        ],
      })
    ).toThrow(/org model service/);
  });

  it('verifies all 4 OFFER_SYSTEM_AI_WARNINGS match .agents/skills/kit-admin/change.md', async () => {
    const { OFFER_SYSTEM_AI_WARNINGS } = await import('../shared/assistant-types');
    const changeMdPath = _resolveFixturePath(process.cwd(), '../../../.agents/skills/kit-admin/change.md');
    const normMd = _readFixtureSync(changeMdPath, 'utf8').replace(/`/g, '').toLowerCase().replace(/\s+/g, ' ');
    expect(OFFER_SYSTEM_AI_WARNINGS).toHaveLength(4);
    for (const w of OFFER_SYSTEM_AI_WARNINGS) {
      expect(normMd).toContain(w.replace(/\.$/, '').toLowerCase());
    }
  });

  it('enforces strict boolean acknowledged_risks === true, strict regex, invisible Unicode, cap_assistant, and disabled agent', () => {
    for (const badAck of [false, undefined, 'true', 'True', 'yes', 1, 0, null, {}, []]) {
      expect(() =>
        validateOfferSystemAiModelPayload({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          model: 'system.ai.databricks-claude-sonnet-4-5',
          acknowledged_risks: badAck,
        })
      ).toThrow(/acknowledged_risks/);
    }
    expect(() =>
      parseOfferSystemAiModelJson(
        JSON.stringify({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          model: 'system.ai.databricks-claude-sonnet-4-5',
          acknowledged_risks: 'true',
        })
      )
    ).toThrow(/acknowledged_risks/);

    for (const badSad of [true, false, 'true']) {
      expect(() =>
        validateOfferSystemAiModelPayload({
          agent: 'CODING_AGENT_CLAUDE_CODE',
          model: 'system.ai.databricks-claude-sonnet-4-5',
          set_as_default: badSad,
          acknowledged_risks: true,
        })
      ).toThrow(/unknown keys: set_as_default/);
    }

    const ok128 = `system.ai.${'a'.repeat(128)}`;
    expect(
      validateOfferSystemAiModelPayload({
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model: ok128,
        acknowledged_risks: true,
      }).payload.model
    ).toBe(ok128);

    for (const badModel of [
      'cap_cat.cap_gateway.coding_default',
      'databricks-claude-sonnet-4-5',
      'system.ai.',
      'system.ai.-claude',
      'system.ai._claude',
      'system.ai..claude',
      'system.ai.claude..sonnet',
      'system.ai.claude/sonnet',
      'system.ai.claude\\sonnet',
      'system.ai.cap_assistant',
      'system.ai.claude\n',
      'system.ai.claude\u200B',
      'system.ai.claude\u202E',
      'system.ai.claude\uFFF9',
      'system.ai.claude\uE000',
      'system.ai.claude\u{E0001}',
      `system.ai.${'a'.repeat(129)}`,
    ]) {
      expect(
        () =>
          validateOfferSystemAiModelPayload({
            agent: 'CODING_AGENT_CLAUDE_CODE',
            model: badModel,
            acknowledged_risks: true,
          }),
        `expected ${JSON.stringify(badModel)} to be refused`
      ).toThrow();
    }

    // Disabled agent refused
    expect(() =>
      applyOfferSystemAiModelAndDiff(baseSnap, {
        agent: 'CODING_AGENT_CODEX',
        model: 'system.ai.databricks-gpt-5-2',
        acknowledged_risks: true,
      })
    ).toThrow(/not enabled/);

    // set_harness_models and edit_coding_agent_config STILL refuse system.ai.*
    expect(() =>
      _applySetHarnessModelsOfferSysAiTest(baseSnap, {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model_services: ['cap_cat.cap_gateway.coding_default', 'system.ai.databricks-claude-sonnet-4-5'],
      })
    ).toThrow(/org model service/);

    expect(() =>
      _applyCacDiff32(baseSnap, [
        {
          op: 'set_harness_models',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          model_services: ['cap_cat.cap_gateway.coding_default', 'system.ai.databricks-claude-sonnet-4-5'],
        },
      ])
    ).toThrow(/must be an org service/);
  });

  it('allows a second offer for a different system.ai model and adds strictly one more entry (refuses already-listed)', () => {
    const first = 'system.ai.databricks-claude-sonnet-4-5';
    const second = 'system.ai.databricks-claude-opus-4-6';
    const snapWithFirst = {
      ...baseSnap,
      codingAgentConfigDoc: {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {
              models: { model_services: ['cap_cat.cap_gateway.coding_default', first] },
              default_models: { default_model: 'cap_cat.cap_gateway.coding_default' },
            },
          },
        ],
      },
    };

    expect(() =>
      applyOfferSystemAiModelAndDiff(snapWithFirst, {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model: first,
        acknowledged_risks: true,
      })
    ).toThrow(/nothing to draft/i);

    const res = applyOfferSystemAiModelAndDiff(snapWithFirst, {
      agent: 'CODING_AGENT_CLAUDE_CODE',
      model: second,
      acknowledged_risks: true,
    });
    expect(res.diffLines).toHaveLength(1);
    expect(res.diffLines[0]?.newValue).toEqual(['cap_cat.cap_gateway.coding_default', first, second]);
    const agents = res.newCodingAgentConfigDoc.enabled_agents as Array<{
      agent: string;
      config: { models: { model_services: string[] } };
    }>;
    expect(agents[0]?.config.models.model_services).toEqual(['cap_cat.cap_gateway.coding_default', first, second]);
  });
});

describe('edit_prices (I-6) & edit_eval_suite (I-7) validation and diff', () => {
  it('fresh install, no data: edit_prices creates prices.yaml from empty state and remove_price reverts to unknown', () => {
    const parsed = parseEditPricesJson(
      JSON.stringify([
        {
          op: 'set_price',
          model: 'claude-sonnet-5-5',
          input_per_1m_usd: 3.0,
          output_per_1m_usd: 15.0,
          cache_read_per_1m_usd: 0.3,
          kind: 'list',
          source: 'contracted workspace rate',
        },
      ])
    );
    const diff = applyEditPricesAndDiff({
      target: 'prod',
      currentPrices: {},
      ops: parsed.ops,
      editsJson: parsed.editsJson,
    });
    expect(diff.touchesAccess).toBe(false);
    expect(diff.diffLines).toHaveLength(1);
    expect(diff.diffLines[0]).toMatchObject({
      file: 'evals/harbor/envs/prod/prices.yaml',
      path: 'claude-sonnet-5-5',
      op: 'set',
      oldValue: null,
      accessImpact: false,
    });
    expect(checkPlainYamlProblems(diff.renderedYaml)).toEqual([]);

    // Removing the only entry renders "{}\n" (never $0)
    const rm = parseEditPricesJson(JSON.stringify([{ op: 'remove_price', model: 'claude-sonnet-5-5' }]));
    const rmDiff = applyEditPricesAndDiff({
      target: 'prod',
      currentPrices: diff.newPrices,
      ops: rm.ops,
      editsJson: rm.editsJson,
    });
    expect(rmDiff.renderedYaml).toBe('{}\n');
    expect(rmDiff.diffLines[0].op).toBe('delete');
    expect(rmDiff.diffLines[0].newValue).toBeNull();
  });

  it('edit_prices refuses non-positive, non-finite, missing/invalid kind (P5), missing/blank source (P6), absent remove (P7), >50 ops (P9), unknown keys, and invisible Unicode', () => {
    expect(() =>
      parseEditPricesJson(
        JSON.stringify([
          { op: 'set_price', model: 'm1', input_per_1m_usd: 0, output_per_1m_usd: 1, kind: 'list', source: 'x' },
        ])
      )
    ).toThrow(/input_per_1m_usd must be a positive number \(> 0\)/);
    // $0 or negative OUTPUT price is refused (unpriced = unknown, never $0).
    for (const nonPosOut of [0, -0.01, -1]) {
      expect(() =>
        parseEditPricesJson(
          JSON.stringify([
            {
              op: 'set_price',
              model: 'm1',
              input_per_1m_usd: 3.0,
              output_per_1m_usd: nonPosOut,
              kind: 'list',
              source: 'x',
            },
          ])
        )
      ).toThrow(/output_per_1m_usd must be a positive number \(> 0\)/);
    }
    expect(() =>
      parseEditPricesJson(
        JSON.stringify([
          {
            op: 'set_price',
            model: 'm1',
            input_per_1m_usd: 1,
            output_per_1m_usd: 1,
            cache_read_per_1m_usd: -0.1,
            kind: 'list',
            source: 'x',
          },
        ])
      )
    ).toThrow(/non-negative/);
    expect(() =>
      parseEditPricesJson(
        JSON.stringify([
          {
            op: 'set_price',
            model: 'm1',
            input_per_1m_usd: 1,
            output_per_1m_usd: 2,
            kind: 'list',
            source: 'x',
            extra: 1,
          },
        ])
      )
    ).toThrow(/unknown keys/);

    // P5: kind is required ('fitted' or 'list'); missing, null, empty, or invalid kind refused.
    for (const validKind of ['fitted', 'list'] as const) {
      const ok = parseEditPricesJson(
        JSON.stringify([
          {
            op: 'set_price',
            model: 'm1',
            input_per_1m_usd: 1,
            output_per_1m_usd: 2,
            kind: validKind,
            source: 'contracted',
          },
        ])
      );
      expect(ok.ops[0]).toMatchObject({ op: 'set_price', kind: validKind });
    }
    for (const badKindEntry of [
      { op: 'set_price', model: 'm1', input_per_1m_usd: 1, output_per_1m_usd: 2, source: 'x' },
      { op: 'set_price', model: 'm1', input_per_1m_usd: 1, output_per_1m_usd: 2, kind: null, source: 'x' },
      { op: 'set_price', model: 'm1', input_per_1m_usd: 1, output_per_1m_usd: 2, kind: '', source: 'x' },
      { op: 'set_price', model: 'm1', input_per_1m_usd: 1, output_per_1m_usd: 2, kind: 'vendor', source: 'x' },
      { op: 'set_price', model: 'm1', input_per_1m_usd: 1, output_per_1m_usd: 2, kind: 123, source: 'x' },
    ]) {
      expect(() => parseEditPricesJson(JSON.stringify([badKindEntry]))).toThrow(/kind/);
    }

    // P6: source is required and cannot be missing or blank.
    for (const badSourceEntry of [
      { op: 'set_price', model: 'm1', input_per_1m_usd: 1, output_per_1m_usd: 2, kind: 'list' },
      { op: 'set_price', model: 'm1', input_per_1m_usd: 1, output_per_1m_usd: 2, kind: 'list', source: null },
      { op: 'set_price', model: 'm1', input_per_1m_usd: 1, output_per_1m_usd: 2, kind: 'list', source: '' },
      { op: 'set_price', model: 'm1', input_per_1m_usd: 1, output_per_1m_usd: 2, kind: 'list', source: '   ' },
    ]) {
      expect(() => parseEditPricesJson(JSON.stringify([badSourceEntry]))).toThrow(/source/);
    }

    // P9: op-count cap enforced (50 allowed, 51 refused well under MAX_EDITS_BYTES).
    const ops50 = Array.from({ length: MAX_EDITS_OPS }, (_, i) => ({ op: 'remove_price', model: `m-${i}` }));
    expect(parseEditPricesJson(JSON.stringify(ops50)).ops).toHaveLength(MAX_EDITS_OPS);
    const ops51 = Array.from({ length: MAX_EDITS_OPS + 1 }, (_, i) => ({ op: 'remove_price', model: `m-${i}` }));
    expect(Buffer.byteLength(JSON.stringify(ops51), 'utf8')).toBeLessThan(MAX_EDITS_BYTES);
    expect(() => parseEditPricesJson(JSON.stringify(ops51))).toThrow(/exceeds 50 operations/);

    expect(() =>
      parseEditPricesJson(
        JSON.stringify([
          { op: 'set_price', model: 'm\u200b1', input_per_1m_usd: 1, output_per_1m_usd: 2, kind: 'list', source: 'x' },
        ])
      )
    ).toThrow(/U\+200B/);
    expect(() =>
      parseEditPricesJson(
        JSON.stringify([
          {
            op: 'set_price',
            model: 'm1',
            input_per_1m_usd: 1,
            output_per_1m_usd: 2,
            kind: 'list',
            source: 'x\u{F0001}',
          },
        ])
      )
    ).toThrow(/U\+F0001/);
    expect(() =>
      parseEditPricesJson(
        JSON.stringify([
          {
            op: 'set_price',
            model: 'm1',
            input_per_1m_usd: 1,
            output_per_1m_usd: 2,
            kind: 'list',
            source: 'x\u{E0001}',
          },
        ])
      )
    ).toThrow(/U\+E0001/);
    expect(() =>
      parseEditPricesJson(
        JSON.stringify([
          {
            op: 'set_price',
            model: 'm1',
            input_per_1m_usd: 1,
            output_per_1m_usd: 2,
            kind: 'list',
            source: 'x\u{E0010}',
          },
        ])
      )
    ).toThrow(/U\+E0010/);
    expect(findForbiddenUnicodeChar('ok\u0085bad')).toBe('U+0085');

    // P7: remove_price on absent model is refused both standalone and alongside a valid set_price (never a silent no-op).
    expect(() =>
      applyEditPricesAndDiff({
        target: 'prod',
        currentPrices: {},
        ops: [{ op: 'remove_price', model: 'missing-model' }],
        editsJson: '[]',
      })
    ).toThrow(/not in prices\.yaml/);
    expect(() =>
      applyEditPricesAndDiff({
        target: 'prod',
        currentPrices: {},
        ops: [
          {
            op: 'set_price',
            model: 'm1',
            input_per_1m_usd: 1,
            output_per_1m_usd: 2,
            cache_read_per_1m_usd: 0,
            kind: 'list',
            source: 'x',
          },
          { op: 'remove_price', model: 'missing-model' },
        ],
        editsJson: '[]',
      })
    ).toThrow(/not in prices\.yaml/);
    expect(() =>
      applyEditPricesAndDiff({
        target: 'prod',
        currentPrices: {
          legacy: { input: 3, cache_read: 0, output: 0, kind: 'list', source: 'old' },
        },
        ops: [
          {
            op: 'set_price',
            model: 'm1',
            input_per_1m_usd: 1,
            output_per_1m_usd: 2,
            cache_read_per_1m_usd: 0,
            kind: 'list',
            source: 'x',
          },
        ],
        editsJson: '[]',
      })
    ).toThrow(/prices\.yaml\["legacy"\]\.output must be a positive number/);
  });

  it('fresh install, no data: edit_eval_suite creates suite & profile YAML cleanly, preserves/bounds margin (P12/P13/T1/T7), and detects gate-weakening edits', () => {
    const parsed = parseEditEvalSuiteJson(
      JSON.stringify({
        suite_name: 'own-work-smoke',
        suite: {
          tasks: [{ path: 'tasks/cap-fix-median' }],
          environment: { force_build: true },
        },
        profile: {
          work_types: { general: { weight: 1, tasks: ['cap-fix-median'] } },
          anchors: ['cap-fix-median'],
          margin: 0.1,
          kind: 'capability',
        },
      })
    );
    // T7: profile.margin is preserved on the parsed payload and rendered YAML (never silently ignored).
    expect(parsed.payload.profile?.margin).toBe(0.1);

    const diff = applyEditEvalSuiteAndDiff({
      target: 'prod',
      oldSuiteYaml: null,
      oldProfileYaml: null,
      payload: parsed.payload,
      editsJson: parsed.editsJson,
    });
    expect(diff.touchesAccess).toBe(false);
    expect(diff.gateWeakeningWarnings).toEqual([]);
    expect(diff.diffLines).toHaveLength(2);
    expect(diff.diffLines[0].file).toBe('evals/harbor/envs/prod/suites/own-work-smoke.yaml');
    expect(diff.diffLines[1].file).toBe('evals/harbor/envs/prod/suites/own-work-smoke.profile.yaml');
    expect(diff.newProfileYaml).toContain('margin: 0.1');
    expect(checkPlainYamlProblems(diff.newSuiteYaml!)).toEqual([]);
    expect(checkPlainYamlProblems(diff.newProfileYaml!)).toEqual([]);

    // P13: margin <= 0 refused.
    for (const nonPos of [0, -0.01, -1]) {
      expect(() =>
        parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok-suite', profile: { margin: nonPos } }))
      ).toThrow(/must be a positive number \(> 0\)/);
    }

    // Margin floor < 0.001 refused so Python and TS float formatting never diverge on tiny floats; 0.001 accepted.
    for (const tiny of [1e-9, 0.00001, 0.000999]) {
      expect(() =>
        parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok-suite', profile: { margin: tiny } }))
      ).toThrow(/between 0\.001 \(inclusive\) and 1 \(exclusive\)/);
    }
    expect(
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok-suite', profile: { margin: 0.001 } })).payload.profile
        ?.margin
    ).toBe(0.001);

    // P12 & T1: margin >= 1 refused (exact boundary 1 tested); < 1 accepted.
    for (const geOne of [1, 1.0, 1.0001, 1.5]) {
      expect(() =>
        parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok-suite', profile: { margin: geOne } }))
      ).toThrow(/between 0\.001 \(inclusive\) and 1 \(exclusive\)/);
    }
    expect(
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok-suite', profile: { margin: 0.99 } })).payload.profile
        ?.margin
    ).toBe(0.99);

    // Invalid profile.kind values refused against allowlist ('capability' | 'regression').
    for (const badProfileKind of ['smoke', 'invalid', '', 123, true, null]) {
      expect(() =>
        parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok-suite', profile: { kind: badProfileKind } }))
      ).toThrow(/profile\.kind must be 'capability' or 'regression'/);
    }

    // Gate-weakening detection: (a) raising margin (looser), (b) removing margin, (c) kind -> regression, vs tightening/lowering margin.
    const oldProfileYaml = 'margin: 0.05\nkind: "capability"\n';

    const raised = parseEditEvalSuiteJson(
      JSON.stringify({ suite_name: 'own-work-smoke', profile: { margin: 0.1, kind: 'capability' } })
    );
    const raisedDiff = applyEditEvalSuiteAndDiff({
      target: 'prod',
      oldSuiteYaml: null,
      oldProfileYaml,
      payload: raised.payload,
      editsJson: raised.editsJson,
    });
    expect(raisedDiff.gateWeakeningWarnings).toEqual(['This weakens the gate: margin 0.05 → 0.1']);

    const removed = parseEditEvalSuiteJson(
      JSON.stringify({ suite_name: 'own-work-smoke', profile: { anchors: ['cap-fix-median'], kind: 'capability' } })
    );
    const removedDiff = applyEditEvalSuiteAndDiff({
      target: 'prod',
      oldSuiteYaml: null,
      oldProfileYaml,
      payload: removed.payload,
      editsJson: removed.editsJson,
    });
    expect(removedDiff.gateWeakeningWarnings).toEqual(['This weakens the gate: margin 0.05 → none']);

    const regression = parseEditEvalSuiteJson(
      JSON.stringify({ suite_name: 'own-work-smoke', profile: { margin: 0.05, kind: 'regression' } })
    );
    const regressionDiff = applyEditEvalSuiteAndDiff({
      target: 'prod',
      oldSuiteYaml: null,
      oldProfileYaml,
      payload: regression.payload,
      editsJson: regression.editsJson,
    });
    expect(regressionDiff.gateWeakeningWarnings).toEqual([
      "This weakens the gate: kind capability → regression — Safe and Better can't be shown; regression suites only catch Worse and Broken",
    ]);

    // Tightening/lowering margin (0.05 -> 0.02) MUST NOT emit "This weakens the gate".
    const lowered = parseEditEvalSuiteJson(
      JSON.stringify({ suite_name: 'own-work-smoke', profile: { margin: 0.02, kind: 'capability' } })
    );
    const loweredDiff = applyEditEvalSuiteAndDiff({
      target: 'prod',
      oldSuiteYaml: null,
      oldProfileYaml,
      payload: lowered.payload,
      editsJson: lowered.editsJson,
    });
    expect(loweredDiff.gateWeakeningWarnings).toEqual([]);
    expect(detectGateWeakeningWarnings({ kind: 'regression' }, { kind: 'capability', margin: 0.1 })).toEqual([]);

    expect(() =>
      parseEditEvalSuiteJson(
        JSON.stringify({ suite_name: 'bad.name', suite: { tasks: [{ path: 'tasks/cap-fix-median' }] } })
      )
    ).toThrow(/suite_name/);
    expect(() =>
      parseEditEvalSuiteJson(
        JSON.stringify({
          suite_name: 'ok-suite',
          suite: { tasks: [{ path: './tasks/cap-fix-median' }] },
        })
      )
    ).toThrow(/shortest relative path/);
    expect(() =>
      parseEditEvalSuiteJson(
        JSON.stringify({
          suite_name: 'ok-suite',
          suite: { tasks: [{ path: '../other/task' }] },
        })
      )
    ).toThrow(/outside allowed task folders/);
    expect(() =>
      parseEditEvalSuiteJson(
        JSON.stringify({
          suite_name: 'ok-suite',
          suite: { tasks: [{ path: 'tasks/cap-fix-median' }], user_agent: {} },
        })
      )
    ).toThrow(/disallowed keys/);
    expect(() =>
      parseEditEvalSuiteJson(
        JSON.stringify({
          suite_name: 'ok-suite',
          profile: { work_types: { unassigned: { weight: 1, tasks: ['a'] } } },
        })
      )
    ).toThrow(/reserved/);
    expect(() =>
      parseEditEvalSuiteJson(
        JSON.stringify({
          suite_name: 'ok-suite',
          profile: { anchors: ['a\ue000b'] },
        })
      )
    ).toThrow(/U\+E000/);
  });

  it('E1: accepts all 6 Release Q profile keys, defaults anchors to [], enforces validation bounds, and matches Python PROFILE_KEYS', () => {
    const digest = 'a'.repeat(64);
    const parsed = parseEditEvalSuiteJson(
      JSON.stringify({
        suite_name: 'value-random-16',
        profile: {
          margin: 0.08,
          margin_rationale: '8-pt planner margin for 80% power at n=16',
          target_gain: 0.12,
          power: 0.8,
          pre_registration_digest: digest,
          suite_role: 'value',
          sample_manifest: {
            seed: 42,
            draw_count: 1,
            selection_rule: 'uniform_without_replacement_by_rank',
            adopted: 16,
          },
          kind: 'capability',
        },
      })
    );
    expect(parsed.payload.profile?.anchors).toEqual([]);
    expect(parsed.payload.profile?.margin_rationale).toBe('8-pt planner margin for 80% power at n=16');
    expect(parsed.payload.profile?.target_gain).toBe(0.12);
    expect(parsed.payload.profile?.power).toBe(0.8);
    expect(parsed.payload.profile?.pre_registration_digest).toBe(digest);
    expect(parsed.payload.profile?.suite_role).toBe('value');
    expect(parsed.payload.profile?.sample_manifest).toEqual({
      seed: 42,
      draw_count: 1,
      selection_rule: 'uniform_without_replacement_by_rank',
      adopted: 16,
    });

    const diff = applyEditEvalSuiteAndDiff({
      target: 'prod',
      oldSuiteYaml: null,
      oldProfileYaml: null,
      payload: parsed.payload,
      editsJson: parsed.editsJson,
    });
    expect(diff.newProfileYaml).toContain('margin_rationale:');
    expect(diff.newProfileYaml).toContain('target_gain: 0.12');
    expect(diff.newProfileYaml).toContain('power: 0.8');
    expect(diff.newProfileYaml).toContain(`pre_registration_digest: "${digest}"`);
    expect(diff.newProfileYaml).toContain('suite_role: "value"');
    expect(diff.newProfileYaml).toContain('sample_manifest:');
    expect(checkPlainYamlProblems(diff.newProfileYaml!)).toEqual([]);

    // K4: whitespace-only margin_rationale is refused; valid text is trimmed
    expect(() =>
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok', profile: { margin_rationale: '   ' } }))
    ).toThrow(/margin_rationale/);
    expect(() =>
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok', profile: { margin_rationale: '\t\n  ' } }))
    ).toThrow(/margin_rationale/);
    expect(
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok', profile: { margin_rationale: '  8-pt margin  ' } }))
        .payload.profile?.margin_rationale
    ).toBe('8-pt margin');
    expect(() =>
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok', profile: { margin_rationale: 'x'.repeat(301) } }))
    ).toThrow(/margin_rationale/);
    for (const bad of [0, -0.1, 1, 1.5]) {
      expect(() => parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok', profile: { target_gain: bad } }))).toThrow(
        /target_gain/
      );
      expect(() => parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok', profile: { power: bad } }))).toThrow(
        /power/
      );
    }
    expect(() =>
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok', profile: { pre_registration_digest: 'ABC123' } }))
    ).toThrow(/pre_registration_digest/);
    expect(() =>
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok', profile: { suite_role: 'canary' } }))
    ).toThrow(/suite_role/);
    expect(() =>
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok', profile: { sample_manifest: ['not-a-map'] } }))
    ).toThrow(/sample_manifest/);
    expect(() =>
      parseEditEvalSuiteJson(
        JSON.stringify({ suite_name: 'ok', profile: { sample_manifest: { note: 'bad\u200bchar' } } })
      )
    ).toThrow(/U\+200B/);

    // K5/K5b: sample_manifest nesting depth cap (exact depth 8 = 7 wraps around { leaf: 1 } accepted, depth 9 = 8 wraps refused)
    let depth8: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 7; i++) depth8 = { nested: depth8 };
    expect(
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok', profile: { sample_manifest: depth8 } })).payload.profile
        ?.sample_manifest
    ).toBeDefined();
    let depth9: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 8; i++) depth9 = { nested: depth9 };
    expect(() =>
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok', profile: { sample_manifest: depth9 } }))
    ).toThrow(/maximum nesting depth \(8\)/);

    // Cross-language parity with ops/cap_kit_ops/changes.py PROFILE_KEYS
    const changesPy = fs.readFileSync(CHANGES_PY_PATH, 'utf8');
    const pyBlock = /PROFILE_KEYS\s*=\s*\{([^}]+)\}/s.exec(changesPy);
    expect(pyBlock).not.toBeNull();
    const pyKeys = Array.from(pyBlock![1].matchAll(/"([a-z_]+)"/g), (m) => m[1]).sort();
    expect(Array.from(EVAL_PROFILE_KEYS).sort()).toEqual(pyKeys);
  });

  it('4c S-G + M17 11:18Z: validates profile.mcp_read_only_tools at draft time (valid list, non-list, empty, malformed, duplicates, plain YAML)', () => {
    const validTools = ['system-ai-genie_one_mcp.list_tables', 'system.ai.docs_mcp.get-page'];
    const parsed = parseEditEvalSuiteJson(
      JSON.stringify({
        suite_name: 'mcp-suite',
        profile: { mcp_read_only_tools: validTools },
      })
    );
    expect(parsed.payload.profile?.mcp_read_only_tools).toEqual(validTools);
    const diff = applyEditEvalSuiteAndDiff({
      target: 'prod',
      oldSuiteYaml: null,
      oldProfileYaml: null,
      payload: parsed.payload,
      editsJson: parsed.editsJson,
    });
    expect(diff.newProfileYaml).toContain('mcp_read_only_tools:');
    expect(diff.newProfileYaml).toContain('system-ai-genie_one_mcp.list_tables');

    // Empty list is allowed (means zero read-only MCP tools)
    expect(
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'mcp-suite', profile: { mcp_read_only_tools: [] } })).payload
        .profile?.mcp_read_only_tools
    ).toEqual([]);

    // Non-list refused
    for (const bad of ['system-ai-svc.list', { tool: 'a.b' }, 42]) {
      expect(() =>
        parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'mcp-suite', profile: { mcp_read_only_tools: bad } }))
      ).toThrow(/mcp_read_only_tools must be a list/);
    }

    // Empty / non-string entries refused
    for (const badEntry of ['', '   ', 123, null]) {
      expect(() =>
        parseEditEvalSuiteJson(
          JSON.stringify({ suite_name: 'mcp-suite', profile: { mcp_read_only_tools: [badEntry] } })
        )
      ).toThrow(/non-empty '<service-slug>\.<tool>'/);
    }

    // Malformed entries (missing dot, leading/trailing dot, double dot, whitespace, disallowed chars, forbidden Unicode) refused
    for (const malformed of [
      'no_dot_here',
      '.list_tables',
      'system-ai-svc.',
      'system..ai.list_tables',
      'system-ai-svc.list tables',
      ' system-ai-svc.list_tables',
      'system-ai-svc.list/tables',
      'system-ai-svc.list\u200btables',
    ]) {
      expect(() =>
        parseEditEvalSuiteJson(
          JSON.stringify({ suite_name: 'mcp-suite', profile: { mcp_read_only_tools: [malformed] } })
        )
      ).toThrow(/mcp_read_only_tools/);
    }

    // Duplicate entries (exact or dotted/hyphen-normalized equivalent) refused
    expect(() =>
      parseEditEvalSuiteJson(
        JSON.stringify({
          suite_name: 'mcp-suite',
          profile: { mcp_read_only_tools: ['svc.list', 'svc.list'] },
        })
      )
    ).toThrow(/duplicates/);
    expect(() =>
      parseEditEvalSuiteJson(
        JSON.stringify({
          suite_name: 'mcp-suite',
          profile: { mcp_read_only_tools: ['system.ai.svc.list', 'system-ai-svc.list'] },
        })
      )
    ).toThrow(/duplicates/);
  });

  it('refuses a legacy installed price entry with a blank source in applyEditPricesAndDiff', () => {
    const parsed = parseEditPricesJson(
      JSON.stringify([
        {
          op: 'set_price',
          model: 'claude-sonnet-5-5',
          input_per_1m_usd: 3.0,
          output_per_1m_usd: 15.0,
          kind: 'list',
          source: 'contracted workspace rate',
        },
      ])
    );
    for (const blankSource of ['', '   ']) {
      expect(() =>
        applyEditPricesAndDiff({
          target: 'prod',
          currentPrices: {
            'legacy-model': {
              input: 2.0,
              cache_read: 0.2,
              output: 10.0,
              kind: 'list',
              source: blankSource,
            },
          },
          ops: parsed.ops,
          editsJson: parsed.editsJson,
        })
      ).toThrow(/source/i);
    }
  });

  it('refuses Unicode 15.1 pinned Cf/Default_Ignorable (U+0890, U+13439) and lone U+FE0F in input edits and config values', () => {
    // Direct union predicate assertions
    expect(findForbiddenUnicodeChar('ok\u0890bad')).toBe('U+0890');
    expect(findForbiddenUnicodeChar('ok\u{13439}bad')).toBe('U+13439');
    expect(findForbiddenUnicodeChar('ok\ufe0fbad')).toBe('U+FE0F');

    // U+0890 and U+13439 refused in an input edit (kit.yaml)
    for (const [ch, code] of [
      ['\u0890', 'U+0890'],
      ['\u{13439}', 'U+13439'],
      ['\ufe0f', 'U+FE0F'],
    ] as const) {
      expect(() =>
        parseEditInputsJson(
          JSON.stringify([
            {
              file: 'kit.yaml',
              op: 'set',
              path: ['terraform', 'sensitive_tool_pattern'],
              value: `pat${ch}tern`,
            },
          ])
        )
      ).toThrow(new RegExp(code.replace('+', '\\+')));
    }

    // Single U+FE0F refused in JSON and YAML config values (matching Python check_config_invisible_unicode)
    expect(() => parseJsonStrict('{"reason":"ok\ufe0fval"}', 'kill-switch.json')).toThrow(/U\+FE0F/);
    expect(() => parseJsonStrict('{"reason":"ok\\ufe0fval"}', 'kill-switch.json')).toThrow(/U\+FE0F/);
    expect(() => parsePlainKitYaml('warehouse_id: "wh\ufe0f1"\n')).toThrow(/U\+FE0F/);
    expect(() => parsePlainKitYaml('warehouse_id: "wh\\ufe0f1"\n')).toThrow(/U\+FE0F/);
    expect(() => parsePlainKitYaml('warehouse_id: "wh\u08901"\n')).toThrow(/U\+0890/);
    expect(() => parsePlainKitYaml('warehouse_id: "wh\u{13439}1"\n')).toThrow(/U\+13439/);
  });
});

describe('Ext 1 v3: pilot_model_service_users bidirectional check & listed-and-granted', () => {
  it('Direction 1: applyEditCodingAgentConfigAndDiff & applySetHarnessModelsAndDiff refuse piloted services', () => {
    const pilotSnap = {
      kitDoc: {
        catalog: 'cat',
        terraform: {
          extra_model_services: ['coding_opus'],
          pilot_model_service_users: { coding_opus: ['austin@example.com'] },
        },
      },
      codingAgentConfigDoc: {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {
              models: { model_services: ['cat.cap_gateway.coding_default'] },
              default_models: { default_model: 'cat.cap_gateway.coding_default' },
            },
          },
        ],
      },
    };

    expect(() =>
      applySetHarnessModelsAndDiff(pilotSnap, {
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model_services: ['cat.cap_gateway.coding_default', 'cat.cap_gateway.coding_opus'],
      })
    ).toThrow(/pilot_model_service_users/);

    expect(() =>
      applyEditCodingAgentConfigAndDiff(pilotSnap, {
        ops: [
          {
            op: 'set_harness_models',
            agent: 'CODING_AGENT_CLAUDE_CODE',
            model_services: ['cat.cap_gateway.coding_default', 'cat.cap_gateway.coding_opus'],
          },
        ],
      })
    ).toThrow(/pilot_model_service_users/);

    expect(() =>
      applyEditCodingAgentConfigAndDiff(pilotSnap, {
        ops: [
          {
            op: 'set_smart_defaults',
            budget_id: 'b-1',
            tiers: [
              {
                spending_percentage: 0.8,
                recommended_agent: 'CODING_AGENT_CLAUDE_CODE',
                recommended_model: 'cat.cap_gateway.coding_opus',
              },
            ],
          },
        ],
      })
    ).toThrow(/pilot_model_service_users/);
  });

  it('Direction 2: applyEditInputsAndDiff refuses pilot_model_service_users naming a service in coding-agent-config.json', () => {
    const snap = {
      kitDoc: { catalog: 'cat', terraform: { extra_model_services: ['coding_opus'] } },
      kitYamlHasComments: false,
      killSwitchDoc: null,
      codingAgentConfigDoc: {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {
              models: { model_services: ['cat.cap_gateway.coding_default', 'cat.cap_gateway.coding_opus'] },
            },
          },
        ],
      },
    };

    expect(() =>
      applyEditInputsAndDiff(snap, [
        {
          file: 'kit.yaml',
          op: 'set',
          path: ['terraform', 'pilot_model_service_users'],
          value: { coding_opus: ['austin@example.com'] },
        },
      ])
    ).toThrow(/coding-agent-config\.json/);

    // Step 13 fold-in (2026-12-01 20:05Z, kills N18/N19): Direction 2 piloting a service listed ONLY in default_models
    // or ONLY in a smart_defaults tier (not in models.model_services) is also refused.
    const snapDefaultModelsOnly = {
      ...snap,
      codingAgentConfigDoc: {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {
              models: { model_services: ['cat.cap_gateway.coding_default'] },
              default_models: { default_opus_model: 'cat.cap_gateway.coding_opus' },
            },
          },
        ],
      },
    };
    expect(() =>
      applyEditInputsAndDiff(snapDefaultModelsOnly, [
        {
          file: 'kit.yaml',
          op: 'set',
          path: ['terraform', 'pilot_model_service_users'],
          value: { coding_opus: ['austin@example.com'] },
        },
      ])
    ).toThrow(/coding-agent-config\.json/);

    const snapSmartDefaultsOnly = {
      ...snap,
      codingAgentConfigDoc: {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {
              models: { model_services: ['cat.cap_gateway.coding_default'] },
            },
          },
        ],
        smart_defaults: {
          budget_id: 'b-1',
          tiers: [
            {
              spending_percentage: 0.5,
              recommended_agent: 'CODING_AGENT_CLAUDE_CODE',
              recommended_model: 'cat.cap_gateway.coding_opus[1m]',
            },
          ],
        },
      },
    };
    expect(() =>
      applyEditInputsAndDiff(snapSmartDefaultsOnly, [
        {
          file: 'kit.yaml',
          op: 'set',
          path: ['terraform', 'pilot_model_service_users'],
          value: { coding_opus: ['austin@example.com'] },
        },
      ])
    ).toThrow(/coding-agent-config\.json/);
  });

  it('Should-fix (c): parseAddModelServiceJson refuses add_to_claude_models/codex when add_to_extra_model_services is false', () => {
    expect(() =>
      parseAddModelServiceJson(
        JSON.stringify({
          service_name: 'coding_opus_new',
          primary_model: 'system.ai.databricks-claude-opus-5-5',
          add_to_extra_model_services: false,
          add_to_claude_models: true,
        }),
        'prod'
      )
    ).toThrow(/add_to_extra_model_services=true/);

    expect(() =>
      parseAddModelServiceJson(
        JSON.stringify({
          service_name: 'coding_opus_new',
          primary_model: 'system.ai.databricks-claude-opus-5-5',
          add_to_extra_model_services: false,
          add_to_codex_models: true,
        }),
        'prod'
      )
    ).toThrow(/add_to_extra_model_services=true/);
  });

  it('Step 16 command_center_group: allows top-level named group (flagged accessImpact), refuses bundles.<b>.command_center_group, users, and account users', () => {
    const baseSnap = {
      kitDoc: { catalog: 'cat', terraform: { extra_model_services: [] } },
      kitYamlHasComments: false,
      killSwitchDoc: null,
      codingAgentConfigDoc: null,
    };

    const ok = applyEditInputsAndDiff(baseSnap, [
      { file: 'kit.yaml', op: 'set', path: ['command_center_group'], value: 'platform-admins' },
    ]);
    expect(ok.touchesAccess).toBe(true);
    expect(ok.diffLines).toEqual([
      expect.objectContaining({
        file: 'kit.yaml',
        path: 'command_center_group',
        newValue: 'platform-admins',
        accessImpact: true,
      }),
    ]);

    for (const bundle of ['admin', 'core']) {
      expect(() =>
        applyEditInputsAndDiff(baseSnap, [
          { file: 'kit.yaml', op: 'set', path: ['bundles', bundle, 'command_center_group'], value: 'platform-admins' },
        ])
      ).toThrow(/top level/);
    }

    for (const bad of ['users', 'USERS', '  Users  ']) {
      expect(() =>
        applyEditInputsAndDiff(baseSnap, [{ file: 'kit.yaml', op: 'set', path: ['command_center_group'], value: bad }])
      ).toThrow(/"users" is every workspace user/);
    }

    for (const bad of ['account users', 'ACCOUNT USERS', '  Account Users  ']) {
      expect(() =>
        applyEditInputsAndDiff(baseSnap, [{ file: 'kit.yaml', op: 'set', path: ['command_center_group'], value: bad }])
      ).toThrow(/"account users" is every user in the account/);
    }
  });

  it('TR1: treats tracing as active only when config.tracing.enabled === true (never for { enabled: false })', () => {
    const mkSnap = (tracing: Record<string, unknown>) => ({
      kitDoc: { catalog: 'cap_cat', terraform: { extra_model_services: [] } },
      codingAgentConfigDoc: {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            config: {
              models: { model_services: ['cap_cat.cap_gateway.coding_default'] },
              default_models: { default_model: 'cap_cat.cap_gateway.coding_default' },
              tracing,
            },
          },
        ],
      },
      codingAgentConfigRaw: '{}',
    });

    const otelNativeOp = [
      {
        op: 'set_harness_setting' as const,
        agent: 'CODING_AGENT_CLAUDE_CODE',
        key: 'agent_native_config' as const,
        value: {
          claude_code: {
            managed_settings: {
              env: { OTEL_TRACES_EXPORTER: 'otlp' },
            },
          },
        },
      },
    ];

    // With tracing.enabled === false, tracing is NOT active, so custom OTEL native config is allowed.
    expect(() => applyEditCodingAgentConfigAndDiff(mkSnap({ enabled: false }), otelNativeOp)).not.toThrow();

    // With tracing.enabled === true, tracing IS active, so conditionally-reserved OTEL keys are refused.
    expect(() => applyEditCodingAgentConfigAndDiff(mkSnap({ enabled: true }), otelNativeOp)).toThrow(/tracing/i);
  });
});

describe('WP0.6 plan record in the profile edit payload', () => {
  it('keeps a plan_record through the payload, renders it as plain YAML, and refuses a non-mapping', () => {
    const planRecord = {
      schema: 'value_plan_record/1',
      measure: 'pass_rate',
      claim: 'better',
      margin: 0.08,
      margin_rationale: 'Pre-registered 8-point value bound.',
      effect: { shape: 'logit_uniform', target_gain: 0.05, target_gain_per_task: null, c: null, sd: 0.0 },
      attempts: 5,
      power: 0.8,
      alpha: 0.05,
      sizing_seed: 20261203,
      sample_seed: '6026-12-04-seed',
      frame: {
        field: 'started_at',
        requester_type: 'USER',
        start: '2026-12-01T00:00:00Z',
        end: '2026-12-04T00:00:00Z',
      },
      checker_version: null,
      judge_version: null,
      planned_tasks: 40,
      detection_chance: 0.85,
      detection_curve: [
        { tasks: 20, chance: 0.5 },
        { tasks: 40, chance: 0.85 },
      ],
      from_stand_in_pool: false,
      calibration_tasks: 20,
      draw_hash: 'a'.repeat(64),
      launch_hash: 'b'.repeat(64),
    };
    const parsed = parseEditEvalSuiteJson(
      JSON.stringify({
        suite_name: 'value-random-16',
        profile: {
          margin: 0.08,
          margin_rationale: 'Pre-registered 8-point value bound.',
          suite_role: 'value',
          plan_record: planRecord,
        },
      })
    );
    expect(parsed.payload.profile?.plan_record).toEqual(planRecord);
    const diff = applyEditEvalSuiteAndDiff({
      target: 'prod',
      oldSuiteYaml: null,
      oldProfileYaml: null,
      payload: parsed.payload,
      editsJson: parsed.editsJson,
    });
    expect(diff.newProfileYaml).toContain('plan_record:');
    expect(diff.newProfileYaml).toContain('detection_curve:');
    expect(checkPlainYamlProblems(diff.newProfileYaml!)).toEqual([]);
    expect(() =>
      parseEditEvalSuiteJson(JSON.stringify({ suite_name: 'ok', profile: { plan_record: ['not-a-map'] } }))
    ).toThrow(/plan_record/);
  });

  it('buildToggledEvalSuitePayload preserves datasets, environment, hub tasks, and indentless Python YAML across enable/disable byte-for-byte, and fails closed on extra keys or no-op', () => {
    // Realistic Python dump_plain_yaml suite with indentless block sequences under datasets[].task_names,
    // both local {path} and hub {name} tasks, and environment.force_build.
    const originalSuiteYaml = [
      'tasks:',
      '- path: "tasks/custom/existing-one"',
      '- name: "org/hub-task"',
      'datasets:',
      '- name: "terminal-bench"',
      '  version: "2.0"',
      '  task_names:',
      '  - "regex-log"',
      '  - "prove-plus-comm"',
      'environment:',
      '  force_build: true',
      '',
    ].join('\n');

    // Enable adds ONLY the toggled task and leaves profile null (preserving companion .profile.yaml work_types/canaries untouched).
    const enabled = buildToggledEvalSuitePayload({
      suiteName: 'hybrid-suite',
      taskRelPath: 'tasks/custom/toggled-task',
      enable: true,
      oldSuiteYaml: originalSuiteYaml,
    });
    expect(enabled.payload.profile).toBeNull();
    expect(enabled.payload.suite).toEqual({
      datasets: [{ name: 'terminal-bench', version: '2.0', task_names: ['regex-log', 'prove-plus-comm'] }],
      environment: { force_build: true },
      tasks: [{ path: 'tasks/custom/existing-one' }, { name: 'org/hub-task' }, { path: 'tasks/custom/toggled-task' }],
    });
    const enabledYaml = dumpPlainYaml(enabled.payload.suite);

    // Disable removes ONLY the toggled task and matches canonical original YAML byte-for-byte.
    const disabled = buildToggledEvalSuitePayload({
      suiteName: 'hybrid-suite',
      taskRelPath: 'tasks/custom/toggled-task',
      enable: false,
      oldSuiteYaml: enabledYaml,
    });
    expect(disabled.payload.profile).toBeNull();
    const originalCanonical = dumpPlainYaml(parsePlainKitYaml(originalSuiteYaml));
    const afterDisableYaml = dumpPlainYaml(disabled.payload.suite);
    expect(afterDisableYaml).toBe(originalCanonical);

    // Datasets-only suite (no initial tasks key): enable adds tasks, disable omits tasks cleanly -> byte-for-byte match.
    const datasetsOnlyYaml = dumpPlainYaml({
      datasets: [{ name: 'terminal-bench', version: '2.0', task_names: ['regex-log'] }],
      environment: { force_build: true },
    });
    const dsEnabled = buildToggledEvalSuitePayload({
      suiteName: 'ds-only',
      taskRelPath: 'tasks/custom/extra-one',
      enable: true,
      oldSuiteYaml: datasetsOnlyYaml,
    });
    expect(dsEnabled.payload.suite?.tasks).toEqual([{ path: 'tasks/custom/extra-one' }]);
    expect(dsEnabled.payload.suite?.datasets).toEqual([
      { name: 'terminal-bench', version: '2.0', task_names: ['regex-log'] },
    ]);
    const dsDisabled = buildToggledEvalSuitePayload({
      suiteName: 'ds-only',
      taskRelPath: 'tasks/custom/extra-one',
      enable: false,
      oldSuiteYaml: dumpPlainYaml(dsEnabled.payload.suite),
    });
    expect(dumpPlainYaml(dsDisabled.payload.suite)).toBe(datasetsOnlyYaml);

    // Fail-closed: extra per-task work_type or suite-level canaries in <suite>.yaml are NOT silently dropped.
    expect(() =>
      buildToggledEvalSuitePayload({
        suiteName: 'extra-keys',
        taskRelPath: 'tasks/custom/new-one',
        enable: true,
        oldSuiteYaml: 'tasks:\n  - path: "tasks/custom/a"\n    work_type: "bugfix"\ncanaries:\n  - "c1"\n',
      })
    ).toThrow(/disallowed keys|exactly one of 'path' or 'name'/);

    // Fail-closed: no-op (already enabled / not present), last task with no datasets, missing suite YAML.
    expect(() =>
      buildToggledEvalSuitePayload({
        suiteName: 'hybrid-suite',
        taskRelPath: 'tasks/custom/existing-one',
        enable: true,
        oldSuiteYaml: originalSuiteYaml,
      })
    ).toThrow(/already enabled/);
    expect(() =>
      buildToggledEvalSuitePayload({
        suiteName: 'hybrid-suite',
        taskRelPath: 'tasks/custom/absent-one',
        enable: false,
        oldSuiteYaml: originalSuiteYaml,
      })
    ).toThrow(/not present/);
    expect(() =>
      buildToggledEvalSuitePayload({
        suiteName: 'single-task',
        taskRelPath: 'tasks/custom/only-one',
        enable: false,
        oldSuiteYaml: 'tasks:\n  - path: "tasks/custom/only-one"\n',
      })
    ).toThrow(/cannot disable the last task/);
    expect(() =>
      buildToggledEvalSuitePayload({
        suiteName: 'missing',
        taskRelPath: 'tasks/custom/only-one',
        enable: true,
        oldSuiteYaml: null,
      })
    ).toThrow(/was not found/);
  });
});
