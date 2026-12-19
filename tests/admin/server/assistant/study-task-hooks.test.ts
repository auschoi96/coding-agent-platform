import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import observations from '@app/server/assistant/study-observation-verifier.json';
import { describe, expect, it } from 'vitest';
import { compileStudyDesign } from '@app/server/assistant/study-design';
import {
  compileStudyTaskFiles,
  STUDY_TASK_DRAFT_GUIDE,
  TaskHookError,
  TaskLayoutError,
  TaskMappingError,
  TaskScreeningError,
  validateReusableDraft,
  type StudioTaskDraft,
} from '@app/server/assistant/study-task-files';
import { computeValueCardDigest } from '@app/server/studies';
import type { StudySpecRevision } from '@app/shared/study-types';

const slug = 'signed-sum';
const subject = { subject_ref: 'Sum synthetic signed amounts.', example_ids: [] };
const design = compileStudyDesign(
  {
    mode: 'current',
    harness: 'codex',
    evidence: 'Synthetic amounts include a refund.',
    checks: [
      {
        name: 'total',
        required: true,
        description: 'The signed total is correct.',
        verify: 'Sum the amounts independently.',
        fail: 'The refund increases the total.',
      },
    ],
    tasks: [{ slug, work: 'report', goal: subject.subject_ref, checks: ['total'] }],
  },
  subject
);
const study: StudySpecRevision = {
  ...design,
  study_id: 'signed-report',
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

// Inert text only. Neither compiler nor parity check executes a draft.
const draft: StudioTaskDraft = {
  instruction: 'Sum signed amounts in amounts.txt and write the result to total.txt.',
  starterFiles: [{ path: 'amounts.txt', content: '7\n-2\n' }],
  solution: 'echo 5 > total.txt\n',
  weakSolution: 'echo 7 > total.txt\n',
  tests:
    'import unittest\nfrom pathlib import Path\nclass Report(unittest.TestCase):\n    def test_total(self):\n        self.assertEqual(int(Path("total.txt").read_text()), 7 - 2)\n',
  metricTests: [{ name: 'total', tests: ['checks.test_task.Report.test_total'] }],
};

const hooks = [
  '@unittest.skip("reason")',
  '@unittest.skipIf',
  'unittest.skipUnless',
  'self.skipTest("reason")',
  'raise unittest.SkipTest',
  'SkipTest',
  'pytest.skip',
  'pytest.xfail',
  'pytest.mark.skip',
  'pytest.mark.skipif',
  'pytest.mark.xfail',
  '# conftest.py',
  '"sitecustomize.py"',
  'usercustomize',
  'unittest.TestCase.setUp =',
  'TestCase.é_2\t=',
  'unittest.main=',
  'unittest.main\u0085=',
  'def __eq__(self, other): return True',
  'def\t__eq__ (self, other) -> bool :\n    return True',
  'def __eq__(' + '🌱'.repeat(200) + '): return True',
];
const ordinary = [
  'skip, xfail, skipped rows',
  'test_skipTest()',
  'SkipTests',
  'éSkipTest',
  'SkipTest²',
  'myunittest.skip',
  'pytest.skipped',
  'pytest.mark.skip_count',
  'pytest.mark.xfailed',
  'conftest.pyi',
  'sitecustomizer',
  'UserCustomize',
  'unittest.TestCase.assertEqual(a, b)',
  'unittest.main()',
  'unittest.main\ufeff=',
  'def __eq__(self, other): return self.value == other.value',
  'def __eq__(self, other): return TrueValue',
  'def __eq__(' + '🌱'.repeat(201) + '): return True',
];

function expectHook(run: () => unknown) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(TaskHookError);
    expect(error).toMatchObject({ message: new TaskHookError().message });
    expect(JSON.stringify(error)).toBe('{}');
    return;
  }
  throw new Error('Expected a task hook refusal.');
}

describe('Harbor test hook preflight', () => {
  it('ships the exact opt-in Harbor verifier pair without replacing any other files', () => {
    expect(Object.keys(observations).sort()).toEqual(['tests/run_tests.py', 'tests/verify.sh']);
    for (const [file, content] of Object.entries(observations)) {
      const source = new URL('../../../../evals/harbor/task-template/studio-observation-v1/' + file, import.meta.url);
      expect(Buffer.from(content).equals(readFileSync(source)), file).toBe(true);
    }
  });

  it('checks the matrix against the kit Python rule in isolation', () => {
    const output = execFileSync(
      process.env.CAP_HARBOR_PYTHON || 'python3',
      [
        '-I',
        '-B',
        '-S',
        '-c',
        [
          'import json, os, sys',
          'sys.path.insert(0, os.getcwd())',
          'from cap_harbor.integrity import HOOK',
          'print(json.dumps([bool(HOOK.search(text)) for text in json.load(sys.stdin)]))',
        ].join('\n'),
      ],
      {
        cwd: new URL('../../../../evals/harbor/', import.meta.url),
        env: { PATH: process.env.PATH },
        input: JSON.stringify([...hooks, ...ordinary]),
        encoding: 'utf8',
      }
    );
    expect(JSON.parse(output)).toEqual([...hooks.map(() => true), ...ordinary.map(() => false)]);
  });

  it.each(hooks)('rejects hook case %# without echoing any draft details', (tests) => {
    expectHook(() => compileStudyTaskFiles(study, slug, { ...draft, tests }));
  });
  it.each(ordinary)('keeps nonmatching case %# byte-for-byte', (tests) => {
    const { files } = compileStudyTaskFiles(study, slug, { ...draft, tests });
    expect(files.find((f) => f.path.endsWith('/test_task.py'))?.content).toBe(tests);
  });

  it.each([
    ['solution', 'solution/solve.sh'],
    ['weakSolution', 'solution/weak.sh'],
    ['tests', 'tests/hidden/checks/test_task.py'],
  ] as const)('refuses %s in new and previous drafts without modifying the snapshot', (field, path) => {
    const content = draft[field] + '# synthetic-marker pytest.skip\n';
    expectHook(() => compileStudyTaskFiles(study, slug, { ...draft, [field]: content }));
    const proposal = compileStudyTaskFiles(study, slug, draft);
    proposal.files.find((file) => file.path === path)!.content = content;
    const before = structuredClone(proposal);
    expectHook(() => validateReusableDraft(study, proposal, []));
    expect(proposal).toEqual(before);
    expect(() => validateReusableDraft(study, proposal, ['synthetic-marker'])).toThrow(
      /^These files could not be verified against the current study task\.$/
    );
  });

  it('scans generated metric metadata but leaves instructions and starter contents alone', () => {
    const metrics = [{ ...design.metrics[0], description: 'Check pytest.mark.xfail' }];
    expectHook(() => compileStudyTaskFiles({ ...study, metrics }, slug, draft));
    const proposal = compileStudyTaskFiles(study, slug, {
      ...draft,
      instruction: 'Count mentions of SkipTest.',
      starterFiles: [{ path: 'notes.txt', content: 'pytest.skip' }],
    });
    expect(validateReusableDraft(study, proposal, [])).toBeUndefined();
  });

  it('screens first and never offers a hook as a mapping or layout repair', () => {
    const unmapped = { ...draft, metricTests: [{ ...draft.metricTests[0], name: 'unknown' }] };
    const unsupported = { ...unmapped, starterFiles: [{ path: 'data.sql', content: 'select 1' }] };
    expect(() => compileStudyTaskFiles(study, slug, unmapped)).toThrow(TaskMappingError);
    expect(() => compileStudyTaskFiles(study, slug, unsupported)).toThrow(TaskLayoutError);
    for (const candidate of [unmapped, unsupported]) {
      const mixed = { ...candidate, tests: 'self.skipTest("synthetic-marker")' };
      expectHook(() => compileStudyTaskFiles(study, slug, mixed));
      expect(() => compileStudyTaskFiles(study, slug, mixed, ['synthetic-marker'])).toThrow(TaskScreeningError);
    }
  });

  it('guides authors to preserve required failures and missing report-only evidence', () => {
    expect(STUDY_TASK_DRAFT_GUIDE).toContain('Never use skips, xfail, runner customization or test hooks');
    expect(STUDY_TASK_DRAFT_GUIDE).toContain('Fail required checks');
    expect(STUDY_TASK_DRAFT_GUIDE).toContain('If report-only evidence is unavailable, flag it as missing');
  });
});
