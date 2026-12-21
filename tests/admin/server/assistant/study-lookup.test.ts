import { describe, it, expect } from 'vitest';
import { compileStudyDesign } from '@app/server/assistant/study-design';
import { getStudyTemplateAsset } from '@app/server/assistant/study-templates';
import { studioInstructions, taskInstructions, visibleDraftContext } from '@app/server/assistant/studio-skills';
import { lookupPlanError, LookupDraftError } from '@app/server/assistant/study-lookup';
import {
  compileStudyTaskFiles,
  validateReusableDraft,
  type StudioTaskDraft,
} from '@app/server/assistant/study-task-files';
import { computeValueCardDigest, validateClaimsMatrix } from '@app/server/studies';
import type { StudySpecRevision } from '@app/shared/study-types';

const sample = getStudyTemplateAsset('source_lookup_v1')!.body;
const subject = { subject_ref: String(sample.subject_ref), example_ids: [] };
function comparison(): StudySpecRevision {
  const design = compileStudyDesign(sample.design, subject);
  return {
    ...design,
    subject,
    study_id: 'shipping',
    revision_num: 1,
    current_step: 5,
    status: 'card_locked',
    owner_user: 'owner',
    assistant_session_id: null,
    value_card_digest: computeValueCardDigest(design.value_card),
    card_locked_at: '2026-02-01T00:00:00Z',
    card_locked_by: 'owner',
    study_lock_digest: null,
    study_locked_at: null,
    study_locked_by: null,
    created_at: '2026-02-01T00:00:00Z',
  };
}
const slug = 'month-end-dispatch';
const draft: StudioTaskDraft = {
  instruction:
    'Using the order event history, return the eligible orders and on-time percentage for March under the published shipping policy.',
  starterFiles: [{ path: 'events.csv', content: 'id,label_hour,scan_hour\n1,14,17\n2,12,13\n' }],
  solution: 'echo "2 50" > report.txt',
  weakSolution: 'echo "1 2 100" > report.txt',
  tests:
    'import unittest\nfrom pathlib import Path\nclass Shipping(unittest.TestCase):\n    def test_population(self):\n        self.assertEqual(Path("report.txt").read_text().split()[:-1],["2"])\n    def test_rate(self):\n        self.assertEqual(Path("report.txt").read_text().split()[-1],"50")\n',
  metricTests: [
    { name: 'eligible_orders', tests: ['checks.test_task.Shipping.test_population'] },
    { name: 'dispatch_rate', tests: ['checks.test_task.Shipping.test_rate'] },
  ],
};

describe('Source-dependent benchmarks', () => {
  it('refuses a session-only conversion or a shared test that could pass proof on a formatting error', () => {
    expect(() => compileStudyDesign(sample.design, { ...subject, example_ids: ['synthetic'] })).toThrow(
      /saved-plan generator/
    );
    expect(() =>
      compileStudyTaskFiles(comparison(), slug, {
        ...draft,
        metricTests: [draft.metricTests[0], { ...draft.metricTests[1], tests: draft.metricTests[0].tests }],
      })
    ).toThrow(LookupDraftError);
  });
  it('selects a worked example for the interview and the saved role for each draft', () => {
    const design = studioInstructions('Would Unity Ontology help?');
    expect(design).toContain('month-end-dispatch');
    expect(design).toContain('competing rules');
    expect(studioInstructions('Summarize my new project')).not.toContain('month-end-dispatch');
    const study = comparison();
    expect(study.claims_matrix!.rows.map((r) => r.lookup?.metric)).toEqual([
      'eligible_orders',
      'eligible_orders',
      undefined,
    ]);
    expect(taskInstructions(study, slug)).toContain('competing rules');
    expect(taskInstructions(study, slug)).not.toContain('Dispatch policy, revision 7');
    expect(taskInstructions(study, 'unambiguous-orders')).toContain('control');
    expect(taskInstructions(study, 'unambiguous-orders')).not.toContain('competing rules');
    expect(studioInstructions('', true)).toContain('realistic business mistake');
  });

  it('does not allow the entire generated tool comparison to become controls', () => {
    const study = comparison();
    const rows = study.claims_matrix!.rows;
    const controls = rows.map((row) => ({ ...row, lookup: undefined }));
    const brief = study.purpose_brief!;
    expect(lookupPlanError(brief, controls, true)).toMatch(/needs a lookup/);
    expect(
      lookupPlanError(
        { ...brief, execution: { ...brief.execution!, target: 'system.ai.genie_one_mcp' } },
        controls,
        true
      )
    ).toMatch(/needs a lookup/);
    expect(lookupPlanError(brief, controls, false)).toBeUndefined();
    const ordinary = {
      ...brief,
      summary: 'Compare a general assistant with the full Genie One service.',
      execution: { ...brief.execution!, target: 'system.ai.genie_one_mcp' },
    };
    expect(lookupPlanError(ordinary, controls, true)).toBeUndefined();
    expect(lookupPlanError(ordinary, rows, true)).toBeUndefined();
    expect(lookupPlanError(brief, rows, false)).toMatch(/tool comparison/);
    expect(lookupPlanError(brief, rows, true)).toBeUndefined();
    const demo = sample.design as { tasks: unknown[] };
    expect(() =>
      compileStudyDesign({ ...demo, tasks: demo.tasks.map((t) => ({ ...(t as object), lookup: undefined })) }, subject)
    ).toThrow(/lookup case/);
  });

  it('only accepts a named required metric, distinct alternative, nonempty source and a question without the answer', () => {
    const s = comparison();
    const row = s.claims_matrix!.rows[0],
      l = row.lookup!;
    for (const change of [
      { source: '  ' },
      { alternative: l.rule.toUpperCase() },
      { metric: 'other' },
      { rule: '...' },
      { pretend: true },
    ])
      expect(() =>
        validateClaimsMatrix({ rows: [{ ...row, lookup: { ...l, ...change } }] }, undefined, s.metrics!)
      ).toThrow(/lookup/);
    expect(lookupPlanError(s.purpose_brief, [{ ...row, prompt_goal: l.rule }], true)).toMatch(/approved rule/);
    expect(lookupPlanError(s.purpose_brief, [{ ...row, prompt_goal: 'Use only the local data.' }], true)).toMatch(
      /approved rule/
    );
  });

  it.each([
    'Work offline.',
    'This is a self-contained off-line test.',
    'No external lookup is needed.',
    'The supplied files are authoritative. Use only the provided files.',
    'Do not query the catalog.',
    'Only use local files. No network calls.',
    'Do not use Unity Ontology.',
    'Use only the supplied records.',
  ])('refuses a contradictory public brief or starter before staging — %s', (text) => {
    const study = comparison();
    for (const extra of [{ instruction: text }, { starterFiles: [{ path: 'catalog.md', content: text }] }])
      expect(() => compileStudyTaskFiles(study, slug, { ...draft, ...extra })).toThrow(LookupDraftError);
  });

  it('keeps the frozen rule and shortcut out of the public task, including direct giveaways in starter files', () => {
    const s = comparison();
    const rule = s.claims_matrix!.rows[0].lookup!.rule;
    const leak = rule.toUpperCase().replace(/ /g, '_');
    expect(() => compileStudyTaskFiles(s, slug, { ...draft, instruction: 'Apply ' + leak })).toThrow(LookupDraftError);
    expect(() =>
      compileStudyTaskFiles(s, slug, { ...draft, starterFiles: [{ path: 'inputs.md', content: leak }] })
    ).toThrow(LookupDraftError);
    const p = compileStudyTaskFiles(s, slug, { ...draft, tests: '# Reference ' + rule + '\n' + draft.tests });
    const files = Object.fromEntries(p.files.map((f) => [f.path, f.content]));
    expect(files['task.toml']).toContain('studio_lookup_metric = "eligible_orders"');
    expect(files['task.toml']).toMatch(/studio_lookup_digest = "[a-f0-9]{64}"/);
    expect(files['instruction.md']).toContain('call ontology_search');
    expect(files['instruction.md']).toContain('ontology_get_asset_info');
    expect(files['instruction.md']).not.toContain(rule);
    validateReusableDraft(s, p, []);
    expect(() =>
      validateReusableDraft(
        s,
        { ...p, files: p.files.map((f) => (f.path === 'instruction.md' ? { ...f, content: draft.instruction } : f)) },
        []
      )
    ).toThrow();
    s.claims_matrix!.rows[0].lookup!.alternative = 'Use the wrong revision instead';
    expect(() => validateReusableDraft(s, p, [])).toThrow();
  });

  it('leaves local controls alone and never instructs other services to call Ontology', () => {
    const s = comparison();
    const local = compileStudyTaskFiles(s, 'unambiguous-orders', {
      ...draft,
      instruction: 'Work offline.',
      metricTests: [draft.metricTests[1]],
    });
    expect(local.files.find((f) => f.path === 'instruction.md')!.content).toBe('Work offline.');
    expect(local.files.find((f) => f.path === 'task.toml')!.content).not.toContain('studio_lookup');
    s.purpose_brief!.execution!.target = 'test.tools.catalog';
    const other = compileStudyTaskFiles(s, slug, draft).files.find((f) => f.path === 'instruction.md')!.content;
    expect(other).toContain('read-only tools');
    expect(other).not.toContain('ontology_search');
  });

  it('retains the reference when a customer revises the visible design', () => {
    const s = comparison();
    const data = {
      ...(sample.design as object),
      goal: subject.subject_ref,
      execution: s.purpose_brief!.execution,
    } as Record<string, unknown>;
    delete data.harness;
    delete data.evidence;
    const ctx = visibleDraftContext(data, [], 'Keep the cases and grade files offline.');
    expect(ctx.hasLookup).toBe(true);
    expect(ctx.prompt).toContain('Dispatch policy');
  });
});
