import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_ALLOWED_EXECUTABLES,
  compileMetricTemplatesToTaskArtifacts,
  compileMetricTemplatesToV2,
  validateMetricTemplate,
  validateMetricTemplates,
  type MetricTemplateSpec,
} from './metric-template';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../..');

function resolveHarborPython(): string {
  const explicit = process.env.CAP_HARBOR_PYTHON?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const venvPy = path.join(os.homedir(), '.cap-dev', '.venv-evals-v026', 'bin', 'python');
  return fs.existsSync(venvPy) ? venvPy : 'python3';
}

function makeValidCollectorTemplate(overrides: Partial<MetricTemplateSpec> = {}): MetricTemplateSpec {
  return {
    schema_version: 1,
    template_id: 'external_json_gate_fraction',
    name: 'external_cli_gates',
    description: 'Fraction of external CLI gates passing cleanly',
    kind: 'gating',
    direction: 'higher_is_better',
    range: [0, 1],
    unit: null,
    gating_threshold: 1.0,
    source: 'collector',
    provenance: 'parent-process',
    command: {
      argv: ['ruff', 'check', '--output-format', 'json', '.'],
      cwd: '/app',
      timeout_sec: 120,
      restore_pristine_paths: ['pyproject.toml'],
    },
    parse: {
      mode: 'json_path_ratio',
      passed_expr: '$.summary.passed',
      total_expr: '$.summary.total',
      on_parse_error: 'fail_closed',
    },
    ...overrides,
  };
}

describe('G3 metric-template validator and metrics.json v2 compiler', () => {
  it('accepts allowlisted CLI collectors and compiles cleanly to metrics.json v2', () => {
    expect(BUILTIN_ALLOWED_EXECUTABLES.has('pytest')).toBe(true);
    expect(BUILTIN_ALLOWED_EXECUTABLES.has('ruff')).toBe(true);

    const spec = makeValidCollectorTemplate();
    const res = validateMetricTemplate(spec);
    expect(res.ok).toBe(true);

    const compiled = compileMetricTemplatesToV2([spec]);
    expect(compiled.ok).toBe(true);
    if (compiled.ok) {
      expect(compiled.metrics).toHaveLength(1);
      expect(compiled.metrics[0]).toMatchObject({
        name: 'external_cli_gates',
        kind: 'gating',
        source: 'collector',
        provenance: 'parent-process',
        gating_threshold: 1.0,
      });
    }
  });

  it('accepts subject-pinned CLI executables from Step 6 environment manifest while still blocking shells and paths', () => {
    const subjectSpec = makeValidCollectorTemplate({
      name: 'sdk_contract_gates',
      command: {
        argv: ['sdk-cli', 'check', '--json'],
        cwd: '/app',
        timeout_sec: 90,
      },
    });
    // Refused without subject allowlist
    expect(validateMetricTemplate(subjectSpec).ok).toBe(false);
    // Accepted when declared in Step 6 allowed_cli_executables
    expect(validateMetricTemplate(subjectSpec, { subjectAllowedExecutables: ['sdk-cli'] }).ok).toBe(true);
    // Even if someone tries to allowlist bash or a path, unconditionally refused
    const bashAttempt = makeValidCollectorTemplate({
      command: { argv: ['bash', '-c', 'echo 1'], cwd: '/app', timeout_sec: 30 },
    });
    expect(validateMetricTemplate(bashAttempt, { subjectAllowedExecutables: ['bash'] }).ok).toBe(false);
    const pathAttempt = makeValidCollectorTemplate({
      command: { argv: ['/app/fake-ruff', 'check'], cwd: '/app', timeout_sec: 30 },
    });
    expect(validateMetricTemplate(pathAttempt, { subjectAllowedExecutables: ['/app/fake-ruff'] }).ok).toBe(false);
  });

  it('unconditionally refuses shells and relative/absolute shadow paths in argv[0]', () => {
    for (const badBin of ['sh', 'bash', 'zsh', 'dash', 'env', 'xargs', 'awk', 'perl', './pytest', '/app/pytest']) {
      const bad = makeValidCollectorTemplate({
        command: { argv: [badBin, '--version'], cwd: '/app', timeout_sec: 30 },
      });
      const res = validateMetricTemplate(bad);
      expect(res.ok, `expected ${badBin} to be refused`).toBe(false);
    }
  });

  it('refuses inline-code flags (-c, -e, --eval, -m, -p, combined -Ic) on python3 and node and requires /tests/ script', () => {
    const badArgvs: string[][] = [
      ['python3', '-c', 'print(1)'],
      ['python3', '-Ic', 'print(1)'],
      ['python3', '-m', 'pytest'],
      ['python3', '-'],
      ['python3', '/app/agent_script.py'],
      ['python3', '/tests/../app/evil.py'],
      ['node', '-e', 'console.log(1)'],
      ['node', '--eval=console.log(1)'],
      ['node', '-p', '1+1'],
      ['node', '--print', '1+1'],
      ['node', '/app/run.js'],
    ];
    for (const argv of badArgvs) {
      const bad = makeValidCollectorTemplate({
        command: { argv, cwd: '/app', timeout_sec: 60 },
      });
      const res = validateMetricTemplate(bad);
      expect(res.ok, `expected ${JSON.stringify(argv)} to be refused`).toBe(false);
    }

    // Valid isolated python3 script strictly under /tests/
    const goodPy = makeValidCollectorTemplate({
      command: { argv: ['python3', '-I', '/tests/check_schema.py', '--json'], cwd: '/app', timeout_sec: 60 },
    });
    expect(validateMetricTemplate(goodPy).ok).toBe(true);
  });

  it('refuses in-container gating collectors, missing gating_threshold, LLM judge gating names, and > 5 templates', () => {
    // in-container gating collector refused
    const inContainerGating = makeValidCollectorTemplate({ provenance: 'in-container' });
    expect(validateMetricTemplate(inContainerGating).ok).toBe(false);

    // in-container report-only (side) collector allowed
    const inContainerSide = makeValidCollectorTemplate({
      name: 'latency_side',
      kind: 'side',
      gating_threshold: null,
      provenance: 'in-container',
    });
    expect(validateMetricTemplate(inContainerSide).ok).toBe(true);

    // LLM judge cannot be gating (G4)
    const judgeGating = makeValidCollectorTemplate({
      name: 'llm_judge_score',
      kind: 'gating',
    });
    expect(validateMetricTemplate(judgeGating).ok).toBe(false);

    // Exceeding MAX_REQUESTED_METRICS (5) refused
    const six = Array.from({ length: 6 }, (_, i) => makeValidCollectorTemplate({ name: `gate_metric_${i + 1}` }));
    expect(validateMetricTemplates(six).ok).toBe(false);
  });

  it('blocks every G3 interpreter argv bypass, banned interpreter alias/exec-wrapper, and allows legitimate post-script -p flags', () => {
    const bypassArgvs: string[][] = [
      ['node', '--require=/app/evil.js', '/tests/ok.js'],
      ['node', '--require', '/app/evil.js', '/tests/ok.js'],
      ['node', '-r', '/app/evil.js', '/tests/ok.js'],
      ['node', '--import=data:text/javascript,console.log(1)', '/tests/ok.js'],
      ['node', '--import', '/app/evil.mjs', '/tests/ok.js'],
      ['node', '--loader=/app/evil.mjs', '/tests/ok.js'],
      ['node', '--', '/tests/ok.js'],
      ['python3', '-W', '/tests/ok.py', '/app/evil.py'],
      ['python3', '-X', 'dev', '/tests/ok.py'],
      ['python3', '--', '/tests/ok.py'],
      ['python3', '-p', '/tests/ok.py'],
      ['node', '-p', '/tests/ok.js'],
    ];
    for (const argv of bypassArgvs) {
      const res = validateMetricTemplate(
        makeValidCollectorTemplate({ command: { argv, cwd: '/app', timeout_sec: 30 } })
      );
      expect(res.ok, `expected bypass ${JSON.stringify(argv)} to be refused`).toBe(false);
    }

    // Interpreter aliases and exec-wrappers MUST be rejected even when smuggled through subjectAllowedExecutables
    const bannedAliases = [
      'python',
      'python2',
      'python3.12',
      'pypy3',
      'nodejs',
      'npx',
      'bun',
      'deno',
      'uv',
      'pip',
      'pip3',
      'lua',
      'env',
      'xargs',
      'find',
      'awk',
      'sed',
      'perl',
      'ruby',
      'php',
    ];
    for (const alias of bannedAliases) {
      const attempt = makeValidCollectorTemplate({
        command: { argv: [alias, '-c', 'print(1)'], cwd: '/app', timeout_sec: 30 },
      });
      const res = validateMetricTemplate(attempt, { subjectAllowedExecutables: [alias] });
      expect(res.ok, `expected alias/exec-wrapper '${alias}' to be refused even if allowlisted`).toBe(false);
    }

    // Legitimate post-script flags (including -p, -e, -c, -m, -i passed to the /tests/ script itself) MUST be allowed
    const goodPyWithPostScriptFlags = makeValidCollectorTemplate({
      command: {
        argv: ['python3', '-I', '-B', '/tests/ok.py', '-p', 'strict', '--mode=check', '-c', 'config.json'],
        cwd: '/app',
        timeout_sec: 60,
      },
    });
    expect(validateMetricTemplate(goodPyWithPostScriptFlags).ok).toBe(true);

    const goodNodeWithPostScriptFlags = makeValidCollectorTemplate({
      command: {
        argv: ['node', '--no-warnings', '/tests/ok.js', '-p', 'json', '--profile=ci'],
        cwd: '/app',
        timeout_sec: 60,
      },
    });
    expect(validateMetricTemplate(goodNodeWithPostScriptFlags).ok).toBe(true);
  });

  it('G1 (Next12 Head 2): unconditionally refuses unsupported oracle-recomputed at declaration and compile time', () => {
    for (const kind of ['gating', 'continuous', 'side'] as const) {
      const bad = makeValidCollectorTemplate({
        name: `oracle_decl_${kind}`,
        kind,
        provenance: 'oracle-recomputed',
        ...(kind === 'gating' ? { gating_threshold: 1.0 } : { gating_threshold: undefined }),
      });
      const val = validateMetricTemplate(bad);
      expect(val.ok, `expected oracle-recomputed refused for kind=${kind}`).toBe(false);
      if (!val.ok) {
        expect(val.errors.some((e) => e.includes('oracle-recomputed'))).toBe(true);
      }
      const comp = compileMetricTemplatesToTaskArtifacts([bad]);
      expect(comp.ok).toBe(false);
    }
  });

  it('G3 (Next12 Head 2): compiles BOTH v2 tests/metrics.json dict (zero command/parse) AND tests/collectors.json list, verified against live Python validators', () => {
    const gatingCollector = makeValidCollectorTemplate({
      name: 'ruff_gate_ratio',
      kind: 'gating',
      provenance: 'parent-process',
      gating_threshold: 1.0,
    });
    const testMetric: MetricTemplateSpec = {
      schema_version: 1,
      template_id: 'pytest_unit_suite',
      name: 'unit_pass_ratio',
      description: 'Fraction of hidden pytest checks passing',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: null,
      source: 'tests',
    };

    // Missing test_ids_by_metric for source='tests' -> refused fail-closed
    const missingTests = compileMetricTemplatesToTaskArtifacts([testMetric]);
    expect(missingTests.ok).toBe(false);

    // Valid mixed compilation -> strict v2 dict + collectors list + provenance map
    const compiled = compileMetricTemplatesToTaskArtifacts([gatingCollector, testMetric], {
      subjectAllowedExecutables: ['sdk-cli'],
      testIdsByMetric: { unit_pass_ratio: ['tests/hidden/test_core.py::test_ok'] },
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const { metricsDoc, collectorsDoc, provenanceByMetric } = compiled.value;
    expect(metricsDoc.schema_version).toBe(2);
    expect(Object.keys(metricsDoc.metrics).sort()).toEqual(['ruff_gate_ratio', 'unit_pass_ratio']);
    // ZERO command/parse/template_id leaked into tests/metrics.json
    const metricKeys = Object.keys(metricsDoc.metrics.ruff_gate_ratio);
    expect(metricKeys).not.toContain('command');
    expect(metricKeys).not.toContain('parse');
    expect(metricKeys).not.toContain('template_id');
    expect(metricsDoc.metrics.ruff_gate_ratio.provenance).toBe('parent-process');
    expect(metricsDoc.metrics.unit_pass_ratio.tests).toEqual(['tests/hidden/test_core.py::test_ok']);

    expect(collectorsDoc).not.toBeNull();
    expect(collectorsDoc?.schema_version).toBe(1);
    expect(collectorsDoc?.allowed_cli_executables).toEqual(['sdk-cli']);
    expect(collectorsDoc?.collectors).toHaveLength(1);
    expect(collectorsDoc?.collectors[0]).toMatchObject({
      name: 'ruff_gate_ratio',
      source: 'collector',
      provenance: 'parent-process',
      gating_threshold: 1.0,
    });
    expect(provenanceByMetric).toEqual({
      ruff_gate_ratio: 'parent-process',
      unit_pass_ratio: 'tests',
    });

    // Cross-language live Python parity: validate metricsDoc via cap_harbor.benchmark_metrics
    // AND collectorsDoc via cap_harbor.run_metric_collectors!
    const py = resolveHarborPython();
    const pyScript = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'evals/harbor'))})`,
      'from cap_harbor.benchmark_metrics import validate_metrics_doc',
      'from cap_harbor.run_metric_collectors import validate_collector_spec',
      'payload = json.loads(sys.stdin.read())',
      'doc = validate_metrics_doc(payload["metricsDoc"], expected_tests=["tests/hidden/test_core.py::test_ok"])',
      'assert set(doc["metrics"].keys()) == {"ruff_gate_ratio", "unit_pass_ratio"}',
      'for c in payload["collectorsDoc"]["collectors"]:',
      '    errs = validate_collector_spec(c, subject_allowed_executables=payload["collectorsDoc"].get("allowed_cli_executables", []))',
      '    assert not errs, f"collector validation failed: {errs}"',
      'print("OK")',
    ].join('\n');
    const out = execFileSync(py, ['-c', pyScript], {
      input: JSON.stringify({ metricsDoc, collectorsDoc }),
      encoding: 'utf8',
    });
    expect(out.trim()).toBe('OK');
  });
});
