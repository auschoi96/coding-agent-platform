import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compileStudyDesign } from '@app/server/assistant/study-design';
import {
  compileStudyTaskFiles,
  ObservationDraftError,
  TaskLayoutError,
  TaskScreeningError,
  taskPlanContext,
  validateReusableDraft,
} from '@app/server/assistant/study-task-files';
import { studioInstructions } from '@app/server/assistant/studio-skills';
import { computeValueCardDigest } from '@app/server/studies';
import { normalizeUploadedTaskFiles, parseTaskNameFromToml } from '@app/server/tasks-staging';
import type { StudyClaimsMatrixRow, StudySpecRevision } from '@app/shared/study-types';

const slug = 'refund-summary_2';
const subject = { subject_ref: 'Summarize synthetic transactions including refunds.', example_ids: [] };
const total = {
  name: 'net_total',
  description: 'The total includes refunds as negative amounts.',
  required: true,
  verify: 'Independently sum the signed amounts in the fixture.',
  fail: 'A refund increases the total.',
};
const count = {
  name: 'row_count',
  description: 'The count includes every transaction.',
  required: true,
  verify: 'Count every input row including refunds.',
  fail: 'The count excludes a refund.',
};
const design = compileStudyDesign(
  {
    mode: 'current',
    harness: 'codex',
    evidence: 'Synthetic transactions include both sales and refunds.',
    checks: [total, count],
    tasks: [{ slug, work: 'report', goal: subject.subject_ref, checks: [total.name, count.name] }],
  },
  subject
);
const study: StudySpecRevision = {
  ...design,
  study_id: 'monthly-report',
  revision_num: 2,
  current_step: 5,
  status: 'card_locked',
  subject,
  owner_user: 'owner',
  assistant_session_id: null,
  value_card_digest: computeValueCardDigest(design.value_card),
  card_locked_at: '2026-01-01T00:00:00Z',
  card_locked_by: 'owner',
  study_lock_digest: null,
  study_locked_at: null,
  study_locked_by: null,
  created_at: '2026-01-01T00:00:00Z',
};

function withTask(changes: Partial<StudyClaimsMatrixRow>): StudySpecRevision {
  return { ...study, claims_matrix: { rows: [{ ...design.claims_matrix.rows[0], ...changes }] } };
}

// Inert file contents only. The oracle includes the refund and the weak solution drops it.
const solution = `#!/bin/bash
set -eu
cat > report.py <<'PY'
import json
from pathlib import Path

rows = json.loads(Path("data/amounts.json").read_text())
Path("report.json").write_text(json.dumps({"total": sum(rows), "count": len(rows)}))
PY
python3 report.py
`;
const totalId = 'checks.test_task.Report.test_total';
const countId = 'checks.test_task.Report.test_count';
const reportChecks = `import json
import unittest
from pathlib import Path

class Report(unittest.TestCase):
    def test_total(self):
        self.assertEqual(json.loads(Path("report.json").read_text())["total"], 8 - 3 + 2)

    def test_count(self):`;
const draft = {
  instruction:
    'Read synthetic signed amounts from data/amounts.json. Write and run python3 report.py to produce report.json with integer fields total and count, including refunds.',
  starterFiles: [{ path: 'data/amounts.json', content: '[8, -3, 2]\n' }],
  solution,
  weakSolution: solution.replace('sum(rows)', 'sum(x for x in rows if x > 0)'),
  tests: reportChecks + '\n        self.assertEqual(json.loads(Path("report.json").read_text())["count"], 3)\n',
  metricTests: [
    { name: total.name, tests: [totalId] },
    { name: count.name, tests: [countId] },
  ],
};

describe('compileStudyTaskFiles', () => {
  function sdkStudy() {
    const fixture = structuredClone(study);
    fixture.purpose_brief!.execution = {
      kind: 'sdk',
      verification: 'offline',
      target: 'Example SDK v1.2.3',
      harness: 'codex',
    };
    fixture.value_card!.claims[0].pre_registered_claim = 'better';
    return fixture;
  }

  it('gives both setups the same conditional local package notice without changing any answers or checks', () => {
    const pilot = sdkStudy();
    const original = structuredClone(draft);
    const ordinary = compileStudyTaskFiles(study, slug, draft);
    expect(taskPlanContext(pilot, slug).optionalBuildPackage).toBe('example-sdk');
    const proposal = compileStudyTaskFiles(pilot, slug, draft);
    expect(proposal.files.filter((f) => f.path !== 'instruction.md')).toEqual(
      ordinary.files.filter((f) => f.path !== 'instruction.md')
    );
    const instructions = proposal.files.filter((f) => f.path === 'instruction.md');
    expect(instructions).toHaveLength(1);
    const text = instructions[0].content;
    expect(text.startsWith(draft.instruction)).toBe(true);
    expect(text).toContain('Python distribution `example-sdk`');
    expect(text).toContain('If it is absent, continue without it');
    expect(text).toContain('Do not install or download packages');
    expect(text).not.toMatch(/v1\.2\.3|with-sdk|import example|cap_images/);
    expect(compileStudyTaskFiles(pilot, slug, draft)).toEqual(proposal);
    expect(draft).toEqual(original);
  });

  it('applies size limits and restricted terms to the final brief including normalized package names', () => {
    const fixture = sdkStudy();
    expect(() => compileStudyTaskFiles(fixture, slug, draft, ['example-sdk'])).toThrow(TaskScreeningError);
    expect(() =>
      compileStudyTaskFiles(fixture, slug, {
        ...draft,
        instruction: 'a'.repeat(12000),
      })
    ).toThrow();
  });

  it('keeps optional build aids out of baselines, other kinds of work and unparseable targets', () => {
    const pilot = sdkStudy();
    const instruction = (fixture: StudySpecRevision) =>
      compileStudyTaskFiles(fixture, slug, draft).files.find((f) => f.path === 'instruction.md')!.content;
    const before = instruction(study);
    pilot.value_card = study.value_card;
    expect(instruction(pilot)).toBe(before);
    pilot.value_card = sdkStudy().value_card;
    const intent = pilot.purpose_brief!.execution!;
    intent.target = 'Example+SDK';
    expect(taskPlanContext(pilot, slug).optionalBuildPackage).toBeUndefined();
    intent.kind = 'offline';
    intent.target = 'Example SDK';
    expect(instruction(pilot)).toBe(before);
  });

  it('loads the handoff checks in the drafting skill and uses the comparison guidance during intake', () => {
    const design = studioInstructions('Does this SDK help recipients?');
    expect(design).toContain('one valid alternative presentation');
    expect(design).toContain('Invocation needs separate evidence');
    const guidance = studioInstructions('', true);
    expect(guidance).toContain('second correct solution');
    expect(guidance).toContain('Compare its values to independent expectations');
  });

  it('builds a review-only task from the saved revision with byte-identical Harbor verifier files', () => {
    const before = structuredClone(study);
    const proposal = compileStudyTaskFiles(study, slug, draft);
    expect(study).toStrictEqual(before);
    expect(proposal).toMatchObject({ studyId: 'monthly-report', expectedRevision: 2, taskSlug: slug });
    const files = new Map(proposal.files.map(({ path, content }) => [path, content]));
    const canonical = ['environment/Dockerfile', 'tests/run_tests.py', 'tests/verify.sh'];
    for (const path of canonical) {
      const source = new URL('../../../../evals/harbor/task-template/from-session/' + path, import.meta.url);
      expect(Buffer.from(files.get(path) ?? '').equals(readFileSync(source)), path).toBe(true);
    }
    expect(parseTaskNameFromToml(files.get('task.toml') ?? '')).toBe('studio-monthly-report/refund-summary_2');
    expect(files.get('task.toml')).toContain('environment_mode = "separate"');
    expect(files.get('tests/test.sh')).toContain('export CAP_TESTS="checks.test_task"');
    expect(files.get('tests/test.sh')).toContain('exec bash "$(dirname "$0")/verify.sh"');
    const payload = {
      'instruction.md': draft.instruction,
      'environment/base/data/amounts.json': draft.starterFiles[0].content,
      'solution/solve.sh': draft.solution,
      'solution/weak.sh': draft.weakSolution,
      'tests/hidden/checks/__init__.py': '',
      'tests/hidden/checks/test_task.py': draft.tests,
    };
    for (const [path, content] of Object.entries(payload)) expect(files.get(path), path).toBe(content);
    expect(proposal.files.map((file) => file.path).sort()).toEqual(
      [
        ...canonical,
        ...Object.keys(payload),
        'task.toml',
        'tests/test.sh',
        'tests/expected_tests.json',
        'tests/metrics.json',
      ].sort()
    );
  });

  it('isolates the same slug by saved study, even when staging would normalize the IDs alike', () => {
    const taskSlug = 's--' + 's'.repeat(60) + '-';
    const compile = (study_id: string, revision_num: number) => {
      const proposal = compileStudyTaskFiles(
        { ...withTask({ task_slug: taskSlug }), study_id, revision_num },
        taskSlug,
        draft
      );
      return normalizeUploadedTaskFiles(proposal.files.map((f) => ({ path: f.path, bytes: Buffer.from(f.content) })));
    };
    const first = compile('forecast-study', 1);
    expect(first.suggestedRepo).toBe('studio-forecast-study');
    expect(first.suggestedSlug).toBe(taskSlug);
    expect(first.taskName).toBe(first.suggestedRepo + '/' + taskSlug);
    expect(compile('forecast-study', 2).taskName).toBe(first.taskName);
    expect(compile('forecast--study', 1).suggestedRepo).not.toBe(first.suggestedRepo);
    expect(compile('a'.repeat(64), 1).taskName!.length).toBeLessThanOrEqual(128);
    expect(() => compile('../other', 1)).toThrow(/study ID/);
  });

  it('keeps both required gates and maps them by name, independent of mapping order', () => {
    const { files } = compileStudyTaskFiles(study, slug, draft);
    const reversed = compileStudyTaskFiles(study, slug, { ...draft, metricTests: [...draft.metricTests].reverse() });
    expect(reversed.files).toEqual(files);
    const gate = { kind: 'gating', direction: 'higher_is_better', range: [0, 1], source: 'tests' };
    const metrics = {
      schema_version: 2,
      metrics: {
        net_total: { description: total.description, ...gate, tests: [totalId] },
        row_count: { description: count.description, ...gate, tests: [countId] },
      },
    };
    expect(files.find((f) => f.path === 'tests/metrics.json')?.content).toBe(JSON.stringify(metrics, null, 2) + '\n');
    expect(files.find((f) => f.path === 'tests/expected_tests.json')?.content).toBe(
      JSON.stringify({ tests: [countId, totalId] }, null, 2) + '\n'
    );
  });

  it('uses the selected gates and defaults to all gates for legacy rows', () => {
    const selected = withTask({ required_metrics: [count.name], gating_reward_rule: 'row_count == 1' });
    expect(taskPlanContext(selected, slug).metrics).toEqual([design.metrics[1]]);
    expect(() => taskPlanContext(withTask({ required_metrics: [count.name] }), slug)).toThrow(/pass rules/);
    expect(taskPlanContext(withTask({ required_metrics: undefined }), slug).metrics).toEqual(design.metrics);
  });

  const side = { ...design.metrics[1], kind: 'side' as const };
  function linkedCountStudy(mode = 'explicit'): StudySpecRevision {
    return {
      ...withTask({
        required_metrics: mode === 'explicit' ? [total.name] : undefined,
        report_only_metrics: [count.name],
        gating_reward_rule: 'net_total == 1',
      }),
      metrics: [design.metrics[0], side, { ...side, name: 'other', template_id: 'other', source: 'collector' }],
    };
  }

  it.each(['explicit', 'legacy'])('preserves linked side tests and ignores an unlinked collector (%s)', (mode) => {
    const linked = linkedCountStudy(mode);
    expect(taskPlanContext(linked, slug).metrics).toEqual([design.metrics[0], side]);
    const { files } = compileStudyTaskFiles(linked, slug, draft);
    const output = files.find((file) => file.path === 'tests/metrics.json');
    const binary = { direction: 'higher_is_better', range: [0, 1], source: 'tests' };
    expect(JSON.parse(output?.content ?? 'null')).toEqual({
      schema_version: 2,
      metrics: {
        net_total: { ...binary, description: total.description, kind: 'gating', tests: [totalId] },
        row_count: { ...binary, description: count.description, kind: 'side', tests: [countId] },
      },
    });
    const missingSide = { ...draft, metricTests: [draft.metricTests[0]] };
    expect(() => compileStudyTaskFiles(linked, slug, missingSide)).toThrow(/Map exactly/);
  });

  it('requires a path to measured evidence before compilation, mapping repair or reuse', () => {
    const linked = linkedCountStudy();
    const checks = 'from cap_observation import MissingObservation\n' + reportChecks;
    const tests = checks + '\n        raise MissingObservation("no evidence")\n';
    const wrongMapping = [draft.metricTests[0], { name: 'unknown', tests: [countId] }];
    const overwritten = [...draft.metricTests, { name: count.name, tests: [totalId] }];
    for (const metricTests of [draft.metricTests, wrongMapping, overwritten]) {
      const candidate = { ...draft, tests, metricTests };
      expect(() => compileStudyTaskFiles(linked, slug, candidate)).toThrow(ObservationDraftError);
    }

    const conditional = `${checks}
        report = json.loads(Path("report.json").read_text())
        if "count" not in report:
            raise MissingObservation("no evidence")
        self.assertEqual(report["count"], 3)
`;
    const proposal = compileStudyTaskFiles(linked, slug, { ...draft, tests: conditional });
    expect(validateReusableDraft(linked, proposal, [])).toBeUndefined();
    const file = proposal.files.find((f) => f.path === 'tests/hidden/checks/test_task.py')!;
    expect(file.content).toBe(conditional);
    file.content = tests;
    expect(() => validateReusableDraft(linked, proposal, [])).toThrow(ObservationDraftError);
  });

  it('refuses a linked metric scored from 0 to 2', () => {
    const nonbinary: StudySpecRevision = {
      ...study,
      metrics: [design.metrics[0], { ...design.metrics[1], range: [0, 2] }],
    };
    expect(() => compileStudyTaskFiles(nonbinary, slug, draft)).toThrow(/0 to 1/);
  });

  const [first, second] = draft.metricTests;
  const extra = { ...second, name: 'other' };
  it.each([
    ['missing', [first]],
    ['renamed', [first, extra]],
    ['extra', [first, second, extra]],
    ['duplicate', [first, second, first]],
  ] as const)('rejects a %s metric mapping', (_, metricTests) => {
    expect(() => compileStudyTaskFiles(study, slug, { ...draft, metricTests })).toThrow(/metric/i);
  });

  it('requires a nonempty list of full unittest IDs in the hidden checks package', () => {
    for (const tests of [[], ['test_count'], ['tests.test_task.Report.test_count']]) {
      expect(() =>
        compileStudyTaskFiles(study, slug, { ...draft, metricTests: [first, { ...second, tests }] })
      ).toThrow(/metricTests/);
    }
  });

  it('stops on an invalid saved template even when both names match', () => {
    const metrics = [{ ...design.metrics[0], template_id: '' }, design.metrics[1]];
    expect(() => compileStudyTaskFiles({ ...study, metrics }, slug, draft)).toThrow(/could not be compiled/);
  });

  it('preserves ordinary plain bundle starters through the upload normalizer', () => {
    const starterFiles = [
      { path: 'databricks.yml', content: 'bundle:\n  name: sample\ninclude:\n  - resources/*.yaml\n' },
      {
        path: 'resources/report.job.yaml',
        content: `resources:
  jobs:
    report:
      name: "Report \${bundle.target}"
      max_concurrent_runs: 1
      tasks:
        - task_key: summarize
          spark_python_task:
            python_file: ../src/report.py
            parameters: ["on", "2026-01-01"]
`,
      },
      { path: 'src/report.py', content: '# Synthetic starter\n' },
    ];
    const { files } = compileStudyTaskFiles(study, slug, { ...draft, starterFiles });
    const uploaded = normalizeUploadedTaskFiles(files.map((f) => ({ path: f.path, bytes: Buffer.from(f.content) })));
    for (const { path, content } of starterFiles)
      expect(uploaded.files.find((f) => f.relPath === 'environment/base/' + path)?.bytes).toEqual(Buffer.from(content));
  });

  it('accepts the exact YAML example supplied to the task author', () => {
    const skill = new URL(
      '../../../../bundles/admin/app/server/assistant/skills/prepare-benchmark/SKILL.md',
      import.meta.url
    );
    const content = /```yaml\n([\s\S]*?)```/.exec(readFileSync(skill, 'utf8'))?.[1] ?? '';
    const starterFiles = [{ path: 'databricks.yml', content }];
    const { files } = compileStudyTaskFiles(study, slug, { ...draft, starterFiles });
    expect(files).toContainEqual({ path: 'environment/base/databricks.yml', content });
  });

  const unsupported = { path: 'data/queries.sql', content: 'select 1' };
  it('never preserves invalid files as a mapping-only repair', () => {
    const both = { ...draft, metricTests: [{ ...draft.metricTests[0], name: 'unknown' }] };
    expect(() => compileStudyTaskFiles(study, slug, { ...both, starterFiles: [unsupported] })).toThrow(TaskLayoutError);
    expect(() =>
      compileStudyTaskFiles(study, slug, { ...both, starterFiles: [{ path: 'job.yml', content: 'bundle: [' }] })
    ).toThrow(/plain YAML/);
  });
  it('classifies only an unsupported starter format and returns fixed feedback without draft details', () => {
    for (const path of [unsupported.path, 'script.sh', 'config.toml', 'notes.rst']) {
      const compile = () => compileStudyTaskFiles(study, slug, { ...draft, starterFiles: [{ ...unsupported, path }] });
      expect(compile).toThrow(TaskLayoutError);
      expect(compile).toThrow(new TaskLayoutError().message);
    }
  });

  function expectHardRefusal(compile: () => unknown) {
    try {
      compile();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(TaskLayoutError);
      return;
    }
    throw new Error('Expected the compiler to refuse the draft.');
  }

  it('rejects the Python plain YAML refusal corpus and malformed mappings without layout feedback', () => {
    const fixture = new URL('../../../harbor/fixtures/plain-yaml-cases.json', import.meta.url);
    const cases = JSON.parse(readFileSync(fixture, 'utf8')) as { both_refuse: string[]; binding_refuses: string[] };
    for (const content of [
      ...cases.both_refuse,
      ...cases.binding_refuses,
      'bundle: name: demo',
      'bundle: {name: demo, name: other}',
      'bundle:\n  name: one\n  name: two',
      'include: [a,,b]',
      'bundle: [',
      'bundle:\n  name: "unterminated',
      'bundle: {name: demo}\n---\nresources: {}',
      'bundle: {name: demo}\n--- # another document\nresources: {}',
      'bundle: {name: demo}\n... # explicit end',
      'bundle: {name: !!str demo}',
      'bundle: {name: &value demo}',
      'bundle: {name: *value}',
      'bundle: {name: demo, "<<": {name: other}}',
      'bundle: {name: demo, 1:30: ambiguous}',
      'bundle:\n  name: demo\n  "1": 1\n  1: 2',
      'bundle: {__proto__: {name: demo}}',
      'bundle: {name: demo, "client_secret": synthetic}',
      'bundle: {name: "host\\u002einternal"}',
    ]) {
      const starter = { path: 'databricks.yml', content };
      for (const starterFiles of [[starter], [unsupported, starter]]) {
        expectHardRefusal(() => compileStudyTaskFiles(study, slug, { ...draft, starterFiles }));
      }
    }
  });

  it('never echoes malformed YAML in parser errors', () => {
    const starterFiles = [{ path: 'databricks.yml', content: 'bundle: {name: rejected-input' }];
    expect(() => compileStudyTaskFiles(study, slug, { ...draft, starterFiles })).toThrow(
      /^Starter files must use plain YAML mappings\.$/
    );
  });

  it.each([
    'compose.yml',
    'resources/Docker-COMPOSE.dev.yaml',
    'data/decompose.yaml',
    '../databricks.yml',
    'src/.git/config.yaml',
    'src/.env.yaml',
    'src/credentials.yaml',
    'secrets.yml',
    'data/id_rsa',
    'data/cert.pem',
    'tests/fixture.yml',
    'solution/secret.sql',
    'src/-flag.yaml',
    'a/b/c/d/e/f/g/h/file.yml',
    'task.toml',
    'environment/Dockerfile',
  ])('never treats forbidden path %s as a format-only error', (path) => {
    const starterFiles = [unsupported, { path, content: 'bundle: {name: demo}\n' }];
    expectHardRefusal(() => compileStudyTaskFiles(study, slug, { ...draft, starterFiles }));
  });

  it('keeps size, identity, duplicate paths, control characters and sensitive data out of layout feedback', () => {
    const changed = 'refund/summary';
    const bad = { ...draft, starterFiles: [unsupported] };
    expectHardRefusal(() => compileStudyTaskFiles(withTask({ task_slug: changed }), changed, bad));
    expectHardRefusal(() => compileStudyTaskFiles(study, slug, { ...bad, instruction: 'host.internal' }));
    for (const second of [
      unsupported,
      { path: 'data.txt', content: 'x'.repeat(12001) },
      { path: 'data.txt', content: 'a\0b' },
      { path: 'data.txt', content: 'first line\npassword: synthetic' },
      { path: 'databricks.yml', content: 'password: synthetic\n' },
      { path: 'data.txt', content: 'reader@host.internal' },
    ]) {
      const starterFiles = [unsupported, second];
      expectHardRefusal(() => compileStudyTaskFiles(study, slug, { ...draft, starterFiles }));
    }
  });

  it.each([
    '../outside.py',
    'data/../../escape.json',
    '/app/absolute.csv',
    'data\\file.txt',
    'data/./file.md',
    'data//file.md',
    'tests/test_task.py',
    'src/Checks/test_task.py',
    'solution/reference.py',
    'data/.git/config.txt',
    'sitecustomize.py',
    'src/usercustomize.py',
    'environment/Dockerfile',
    'run.sh',
  ])('refuses starter path %s', (path) => {
    const starterFiles = [{ path, content: 'fixture' }];
    expect(() => compileStudyTaskFiles(study, slug, { ...draft, starterFiles })).toThrow(/Starter files/);
  });

  it('refuses duplicate starter paths even when the contents differ', () => {
    const starterFiles = [...draft.starterFiles, { path: draft.starterFiles[0].path, content: '[]' }];
    expect(() => compileStudyTaskFiles(study, slug, { ...draft, starterFiles })).toThrow(/duplicate file path/i);
  });

  it.each([
    ['instruction', 12000],
    ['solution', 16000],
    ['weakSolution', 16000],
    ['tests', 24000],
  ] as const)('rejects oversized %s instead of truncating the draft', (field, limit) => {
    const oversized = { ...draft, [field]: 'x'.repeat(limit + 1) };
    expect(() => compileStudyTaskFiles(study, slug, oversized)).toThrow(field);
  });

  it('enforces the aggregate 96 KiB draft limit in UTF-8 bytes even for individually valid files', () => {
    const starterFiles = Array.from({ length: 3 }, (_, i) => ({ path: i + '.txt', content: '界'.repeat(12000) }));
    const large = { ...draft, starterFiles };
    expect(JSON.stringify(large).length).toBeLessThan(96 * 1024);
    expect(() => compileStudyTaskFiles(study, slug, large)).toThrow(/too large/);
  });

  it.each(['draft', 'study_locked', 'calibrated', 'running', 'completed', 'archived'] as const)(
    'refuses to compile when the saved status is %s',
    (status) => {
      expect(() => compileStudyTaskFiles({ ...study, status }, slug, draft)).toThrow(/locked/);
    }
  );

  it('requires a saved, unproven uploaded task in the default environment', () => {
    expect(() => taskPlanContext(study, '../report')).toThrow(/Invalid saved task/);
    expect(() => taskPlanContext(study, 'another-report')).toThrow(/missing/);
    expect(() => taskPlanContext({ ...study, environment: null }, slug)).toThrow(/Ubuntu/);
    expect(() => taskPlanContext({ ...study, environment: { mode: 'custom_image' } }, slug)).toThrow(/Ubuntu/);
    for (const origin of ['from_session', 'from_pr'] as const) {
      expect(() => taskPlanContext(withTask({ origin }), slug)).toThrow(/unproven/);
    }
    const proof = { good: true, weak: true, nop: true, integrity: true };
    expect(() => taskPlanContext(withTask({ proof_status: proof }), slug)).toThrow(/unproven/);
  });

  it('refuses an incomplete or non-test-backed catalog', () => {
    expect(() => taskPlanContext({ ...study, metrics: null }, slug)).toThrow(/missing/);
    expect(() => taskPlanContext({ ...study, metrics: [design.metrics[0]] }, slug)).toThrow(/test-backed/);
    expect(() => taskPlanContext(withTask({ required_metrics: [] }), slug)).toThrow(/test-backed/);
    const metrics = [design.metrics[0], { ...design.metrics[1], source: 'collector' as const }];
    expect(() => taskPlanContext({ ...study, metrics }, slug)).toThrow(/test-backed/);
  });

  it('keeps distinct case IDs when reusing files that manual upload would give the same slug', () => {
    const rows = ['refund--summary', 'refund-summary'].map((task_slug) => ({
      ...design.claims_matrix.rows[0],
      task_slug,
    }));
    const plan = { ...study, claims_matrix: { rows } };
    const proposal = compileStudyTaskFiles(plan, 'refund--summary', draft);
    validateReusableDraft(plan, proposal, []);
    expect(() => validateReusableDraft(plan, { ...proposal, taskSlug: 'refund-summary' }, [])).toThrow(/verified/);
  });
});
