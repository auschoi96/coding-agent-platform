import { describe, expect, it } from 'vitest';
import { compileStudyDesign } from '@app/server/assistant/study-design';
import {
  compileStudyTaskFiles,
  TaskScreeningError,
  validateReusableDraft,
  type StudioTaskDraft,
} from '@app/server/assistant/study-task-files';
import { sha256Hex } from '@app/server/input-edits';
import { computeValueCardDigest } from '@app/server/studies';
import type { StudyTaskFilesProposal } from '@app/shared/assistant-types';
import { legacyStudioTaskRepo } from '@app/shared/studio-task-repo';
import type { StudySpecRevision } from '@app/shared/study-types';

const slug = 'signed-total';
const subject = { subject_ref: 'Sum synthetic amounts including refunds.', example_ids: [] };
function plan(sdk = false): StudySpecRevision {
  const design = compileStudyDesign(
    {
      mode: sdk ? 'compare' : 'current',
      harness: 'codex',
      ...(sdk && { execution: { kind: 'sdk', verification: 'offline', target: 'Example SDK v1.2.3' } }),
      evidence: 'Synthetic amounts include a refund.',
      checks: [
        {
          name: 'total',
          required: true,
          description: 'The signed sum is correct.',
          verify: 'Sum both amounts independently.',
          fail: 'Refunds increase the total.',
        },
        {
          name: 'newline',
          required: false,
          description: 'The output ends with a newline.',
          verify: 'Inspect the final character.',
          fail: 'The final newline is missing.',
        },
      ],
      tasks: [{ slug, work: 'report', goal: subject.subject_ref, checks: ['total', 'newline'] }],
    },
    subject
  );
  return {
    ...design,
    study_id: 'example-study',
    revision_num: 4,
    current_step: 5,
    status: 'card_locked',
    subject: { ...subject },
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
}

// Inert synthetic file contents. Validation must never run either solution or the checks.
const draft: StudioTaskDraft = {
  instruction: 'Sum the signed amounts in amounts.txt and write the result to total.txt with a final newline.',
  starterFiles: [{ path: 'amounts.txt', content: '8\n-3\n' }],
  solution: 'python3 -c "print(sum(map(int, open(\'amounts.txt\'))))" > total.txt\n',
  weakSolution: 'python3 -c "print(sum(abs(int(n)) for n in open(\'amounts.txt\')))" > total.txt\n',
  tests: `import unittest
from pathlib import Path

class Report(unittest.TestCase):
    def test_total(self):
        self.assertEqual(int(Path("total.txt").read_text()), 8 - 3)

    def test_newline(self):
        self.assertTrue(Path("total.txt").read_text().endswith("\\n"))
`,
  metricTests: [
    { name: 'newline', tests: ['checks.test_task.Report.test_newline'] },
    { name: 'total', tests: ['checks.test_task.Report.test_total'] },
  ],
};

const file = (proposal: StudyTaskFilesProposal, path: string) => proposal.files.find((f) => f.path === path)!;
function refused(study: StudySpecRevision, proposal: StudyTaskFilesProposal, denylist: string[] = []) {
  expect(() => validateReusableDraft(study, proposal, denylist)).toThrow(
    /^These files could not be verified against the current study task\.$/
  );
}

describe('validateReusableDraft', () => {
  it('round-trips linked gates, side checks and empty files without changing the reviewed snapshot', () => {
    const study = { ...plan(), study_id: 'example--study' };
    const proposal = compileStudyTaskFiles(study, slug, {
      ...draft,
      starterFiles: [...draft.starterFiles, { path: 'src/__init__.py', content: '' }],
    });
    expect(file(proposal, 'task.toml').content).toContain('name = "studyref-');
    expect(file(proposal, 'tests/hidden/checks/__init__.py').content).toBe('');
    proposal.files.reverse();
    const before = structuredClone({ study, proposal });
    expect(validateReusableDraft(study, proposal, ['unrelated'])).toBeUndefined();
    expect({ study, proposal }).toEqual(before);
  });

  it('requires a current envelope and checks the actual package even when a slug is reused', () => {
    const study = plan();
    const proposal = compileStudyTaskFiles(study, slug, draft);
    const next = { ...study, revision_num: study.revision_num + 1 };
    refused(next, proposal);
    expect(validateReusableDraft(next, { ...proposal, expectedRevision: next.revision_num }, [])).toBeUndefined();
    refused(study, { ...proposal, studyId: 'other' });
    refused(study, { ...proposal, taskSlug: 'other' });
    const toml = file(proposal, 'task.toml');
    const original = toml.content;
    for (const repo of ['studio-other', 'custom', legacyStudioTaskRepo(sha256Hex(study.study_id))]) {
      toml.content = original.replace('studio-example-study', repo);
      refused(study, proposal);
    }
    toml.content = original.replace('[metadata]', '[metadata]\nproof_status = "proven"');
    refused(study, proposal);
  });

  it('requires exactly one eligible, unproven uploaded row on the locked card', () => {
    const study = plan();
    const proposal = compileStudyTaskFiles(study, slug, draft);
    const row = study.claims_matrix!.rows[0];
    refused({ ...study, status: 'draft' }, proposal);
    refused({ ...study, status: 'study_locked' }, proposal);
    refused({ ...study, claims_matrix: { rows: [row, row] } }, proposal);
    for (const origin of ['from_session', 'from_pr'] as const)
      refused({ ...study, claims_matrix: { rows: [{ ...row, origin }] } }, proposal);
    row.proof_status = { good: false, weak: false, nop: false, integrity: false };
    refused(study, proposal);
  });

  it('rejects custom, BYO and live execution even if the task files still match', () => {
    const study = plan();
    const proposal = compileStudyTaskFiles(study, slug, draft);
    refused({ ...study, environment: { mode: 'custom_image' } }, proposal);
    refused({ ...study, environment: { mode: 'default_ubuntu', base_image: 'other' } }, proposal);
    refused(
      { ...study, environment: { mode: 'default_ubuntu', byo_runtime_pin: { strategy: 'custom_image' } } },
      proposal
    );
    const byo = { runtime_kind: 'cli_binary' as const, agent_dir_ref: 'fixture', driver_argv_json: '["/opt/example"]' };
    refused({ ...study, subject: { ...subject, byo_runtime: byo } }, proposal);
    refused({ ...study, subject: { ...subject, subject_kind: 'byo_agent_runtime' } }, proposal);
    refused({ ...study, arms_plan: { ...study.arms_plan!, arms: [{ name: 'custom', agent: 'command' }] } }, proposal);
    study.purpose_brief!.execution = { kind: 'workspace', verification: 'live_workspace', harness: 'codex' };
    refused(study, proposal);
  });

  it('recreates exactly one current SDK notice and rejects a stale, missing or duplicated notice', () => {
    const sdk = plan(true);
    const ordinary = plan();
    const proposal = compileStudyTaskFiles(sdk, slug, draft);
    const brief = file(proposal, 'instruction.md');
    const original = brief.content;
    expect(original).toContain('`example-sdk`');
    expect(validateReusableDraft(sdk, proposal, [])).toBeUndefined();
    refused(sdk, proposal, ['example-sdk']);
    refused(ordinary, proposal);
    for (const text of [
      draft.instruction,
      original.replace('example-sdk', 'other'),
      original + original.slice(draft.instruction.length),
    ]) {
      brief.content = text;
      refused(sdk, proposal);
    }
  });

  it('recompiles against the current metric definitions and rejects changes to the selected checks', () => {
    const study = plan();
    const proposal = compileStudyTaskFiles(study, slug, draft);
    const [gate, side] = study.metrics!;
    refused({ ...study, metrics: [gate, { ...side, description: 'Different evidence.' }] }, proposal);
    refused({ ...study, metrics: [{ ...gate, template_id: '' }, side] }, proposal);
    refused({ ...study, metrics: [{ ...gate, range: [0, 2] }, side] }, proposal);
    refused({ ...study, metrics: [gate, { ...side, source: 'collector' }] }, proposal);
    study.claims_matrix!.rows[0].report_only_metrics = [];
    refused(study, proposal);
  });

  it('rejects invalid or inconsistent test IDs and malformed, duplicate or additional metric fields', () => {
    const study = plan();
    const proposal = compileStudyTaskFiles(study, slug, draft);
    const metrics = file(proposal, 'tests/metrics.json');
    const original = metrics.content;
    for (const text of [
      original.replace('Report.test_total', 'Report.test_other'),
      original.replace('checks.test_task.', 'wrong.'),
      original.replace('{', '{"schema_version":2,'),
      original.replace('{', '{"unexpected":true,'),
      '{"metrics":{"untrusted text":',
    ]) {
      metrics.content = text;
      refused(study, proposal);
    }
  });

  it('requires every file and exact compiler-owned bytes, with no duplicate or ignored paths', () => {
    const study = plan();
    const proposal = compileStudyTaskFiles(study, slug, draft);
    for (const entry of proposal.files) {
      refused(study, { ...proposal, files: proposal.files.filter((f) => f !== entry) });
      if (
        ['task.toml', 'environment/Dockerfile'].includes(entry.path) ||
        (entry.path.startsWith('tests/') && !entry.path.endsWith('/test_task.py'))
      ) {
        const files = proposal.files.map((f) => (f === entry ? { ...f, content: f.content + ' ' } : f));
        refused(study, { ...proposal, files });
      }
    }
    for (const extra of [
      proposal.files[0],
      { path: '.DS_Store', content: '' },
      { path: 'tests/collectors.json', content: '{}' },
    ])
      refused(study, { ...proposal, files: [...proposal.files, extra] });
  });

  it('applies the original draft limits, path checks and plain YAML checks to recovered starters', () => {
    const study = plan();
    const proposal = compileStudyTaskFiles(study, slug, draft);
    const starter = file(proposal, 'environment/base/amounts.txt');
    for (const path of ['../other.py', 'tests/check.py', 'secrets.json', 'notes.sh', './amounts.txt']) {
      starter.path = 'environment/base/' + path;
      refused(study, proposal);
    }
    starter.path = 'environment/base/data.yml';
    starter.content = 'name: &anchor synthetic\n';
    refused(study, proposal);
    starter.path = 'environment/base/data.txt';
    starter.content = 'x'.repeat(12001);
    refused(study, proposal);
  });

  it('screens decoded YAML on both initial compilation and reuse, with safe error messages', () => {
    const study = plan();
    const starterFiles = [{ path: 'data.yml', content: 'name: "before\\trestricted\\u002dvalue"\n' }];
    const input = { ...draft, starterFiles };
    const proposal = compileStudyTaskFiles(study, slug, input);
    expect(validateReusableDraft(study, proposal, [])).toBeUndefined();
    expect(() => compileStudyTaskFiles(study, slug, input, ['restricted-value'])).toThrow(TaskScreeningError);
    refused(study, proposal, ['restricted-value']);
  });

  it('screens the current context, raw file contents and paths without returning untrusted details', () => {
    const study = plan();
    const proposal = compileStudyTaskFiles(study, slug, draft);
    for (const term of ['refunds', 'amounts.txt', 'test_newline', 'Dockerfile']) refused(study, proposal, [term]);
    for (const path of [
      'instruction.md',
      'environment/base/amounts.txt',
      'solution/solve.sh',
      'solution/weak.sh',
      'tests/hidden/checks/test_task.py',
    ]) {
      const changed = structuredClone(proposal);
      const entry = file(changed, path);
      entry.content += '\nRestrictedMarker\n';
      refused(study, changed, ['restrictedmarker']);
      entry.content = 'line one\npassword: synthetic';
      refused(study, changed);
      entry.content = 'fixture.internal';
      refused(study, changed);
    }
  });
});
