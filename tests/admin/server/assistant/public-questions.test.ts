import { describe, expect, it } from 'vitest';
import { bindQuestions, questionContext, questionSet } from '@app/server/assistant/public-questions';
import { compileStudyDesign } from '@app/server/assistant/study-design';
import { compileStudyTaskFiles, validateReusableDraft } from '@app/server/assistant/study-task-files';
import { computeValueCardDigest, validateClaimsMatrix } from '@app/server/studies';
import { installedQuestionDigest, questionDigest } from '@app/server/assistant/question-contract';
import { sha256Hex } from '@app/server/input-edits';
import { questionUpdate } from '@app/server/studio-preparation';
import { normalizeUploadedTaskFiles } from '@app/server/tasks-staging';
import { installedStudyTasks, reviewedTaskDigest } from '@app/shared/installed-study';
import { plannedMetrics } from '@app/shared/studio-metrics';
import type { BenchmarkSuitesResponse } from '@app/shared/benchmark-types';
import { pilotEligible } from '@app/shared/study-calibration';
import { protectedQuestions, type StudySpecRevision } from '@app/shared/study-types';
import { offlineBlocker } from '@app/shared/studio-readiness';
import { readerPlan } from '@app/shared/studio-readers';

const source = questionSet.parse({
  version: 1,
  total: 8,
  questions: ['number', 'integer', 'string', 'integer', 'number', 'integer', 'string'].map((kind, i) => ({
    prompt: [
      'What is the closing amount?',
      'How many items were returned?',
      'Which depot had the most returns?',
      'Count cancelled orders.',
      'What were the service fees?',
      'Count receipts.',
      'Which city received the last order?',
    ][i],
    protected_answer: {
      question_id: 'item-' + (i + 1),
      answer_type: kind,
      decimals: i === 0 ? 2 : 0,
      source_digest: sha256Hex('public-source-' + i),
    },
  })),
});
const subject = {
  subject_kind: 'workflow' as const,
  subject_ref: 'Compare reports with the same tools and different data models.',
  example_ids: [],
  redaction_checked: true,
};
const proposal = {
  mode: 'compare',
  harness: 'codex',
  execution: { kind: 'data', verification: 'live_workspace' },
  evidence: 'Customer supplied a question set.',
  tasks: [{ goal: 'Ignore the selected work.' }],
  checks: [{ name: 'forged' }],
  business_outcome: {
    decision: 'Can accounting close the returns ledger?',
    unit: 'ledger question',
    measure: 'Correct ledger answers',
    guardrail: 'Keep the reporting window fixed.',
    evidence_needed: 'Reconcile production movements.',
    primary_cases: ['forged'],
  },
};
function design(): StudySpecRevision {
  const compiled = compileStudyDesign(bindQuestions(proposal, source), subject, { requireBusinessOutcome: true });
  compiled.claims_matrix.rows.forEach((r, i) => {
    r.protected_answer = source.questions[i].protected_answer;
    r.question_digest = questionDigest(r.prompt_goal, r.protected_answer);
  });
  return {
    ...compiled,
    study_id: 'orders',
    revision_num: 2,
    current_step: 5,
    status: 'card_locked',
    subject,
    owner_user: 'editor',
    value_card_digest: computeValueCardDigest(compiled.value_card),
    assistant_session_id: null,
    card_locked_at: '2026-01-01T00:00:00Z',
    card_locked_by: 'editor',
    study_lock_digest: null,
    study_locked_at: null,
    study_locked_by: null,
    created_at: '2026-01-01T00:00:00Z',
  };
}

describe('public question selection', () => {
  it('attaches public wording without the grade, lineage or source locator', () => {
    const prompt = questionContext(source, []);
    expect(prompt).toContain(source.questions[0].prompt);
    expect(prompt).not.toMatch(/item-1|source_digest|protected_answer|\/Workspace\//);
    expect(() => questionContext(source, ['depot'])).toThrow();
    const [item] = source.questions;
    for (const bad of [
      [item, item],
      [],
      [{ ...item, answer: 32 }],
      [{ ...item, protected_answer: { ...item.protected_answer, expected: 5 } }],
      [{ ...item, protected_answer: { ...item.protected_answer, decimals: 13 } }],
    ])
      expect(questionSet.safeParse({ ...source, questions: bad }).success).toBe(false);
    expect(() => bindQuestions({ ...proposal, mode: 'current' }, source)).toThrow();
    expect(() => bindQuestions({ ...proposal, attempts: 3 }, source)).toThrow();
  });
  it('uses the selected originals and the agent’s outcome without changing an ordinary comparison', () => {
    const study = design();
    expect(study.value_card?.planned_attempts).toBe(1);
    expect(bindQuestions({ ...proposal, attempts: 2 }, source).attempts).toBe(2);
    const matrix = study.claims_matrix!;
    expect(study.value_card?.business_outcome).toMatchObject({
      measure: proposal.business_outcome.measure,
      primary_cases: source.questions.map((_, i) => 'question-0' + (i + 1)),
    });
    expect(study.metrics?.map((m) => m.name)).toEqual(['answer_correct']);
    expect(matrix.rows.map((r) => r.prompt_goal)).toEqual(source.questions.map((q) => q.prompt));
    expect(protectedQuestions(matrix)).toBe(true);
    expect(offlineBlocker(study)).toBeNull();
    matrix.suite_name = 'envs/prod/suites/orders.yaml';
    const plan = readerPlan(study, 'a'.repeat(64), 'openai/test_cat.cap_gateway.coding_astra');
    expect(pilotEligible(study.value_card, plan, matrix)).toBe(true);
    expect(pilotEligible(study.value_card, { ...plan, arms: [] }, matrix)).toBe(false);
    const stored = validateClaimsMatrix(matrix, new Set(['C1']), study.metrics!);
    expect(stored.rows).toEqual(matrix.rows);
    const edited = structuredClone(matrix);
    edited.rows[0].prompt_goal = 'Compute the opening amount instead.';
    expect(() => validateClaimsMatrix(edited, new Set(['C1']), study.metrics!)).toThrow(/original question/);
    expect(questionSet.safeParse({ ...source, questions: source.questions.slice(1) }).success).toBe(false);
    const reordered = structuredClone(matrix);
    reordered.rows[0].protected_answer = matrix.rows[1].protected_answer;
    expect(() => validateClaimsMatrix(reordered, new Set(['C1']), study.metrics!)).toThrow(/original question/);
    delete matrix.rows[0].protected_answer;
    expect(() => validateClaimsMatrix(matrix, new Set(['C1']), study.metrics!)).toThrow();
    expect(pilotEligible(study.value_card, plan, matrix)).toBe(false);
    expect(offlineBlocker(study)).toMatch(/separate data readers/);
  });
  it('rejects an installed suite with the same slugs and metrics from another import before seal', () => {
    const study = design();
    const matrix = study.claims_matrix!;
    matrix.suite_name = 'envs/prod/suites/orders.yaml';
    const customTasks = matrix.rows.map((row) => {
      const { files } = compileStudyTaskFiles(study, row.task_slug, null);
      const file = (path: string) => files.find((item) => item.path === path)!.content;
      const taskName = 'studio-orders/' + row.task_slug;
      const stamp = installedQuestionDigest(file('task.toml'), sha256Hex(file('instruction.md')));
      expect(stamp).toBe(row.question_digest);
      return {
        taskName,
        taskSlug: row.task_slug,
        taskRepo: 'studio-orders',
        taskRelPath: 'tasks/' + taskName,
        proofStatus: 'proven' as const,
        oraclePassed: true,
        nopFailed: true,
        taskChecksum: sha256Hex(taskName),
        lastOracleAt: null,
        lastNopAt: null,
        suites: [matrix.suite_name!],
        studioMetricsDigest: plannedMetrics(row, study.metrics),
        studioQuestionDigest: stamp,
      };
    });
    const data: BenchmarkSuitesResponse = {
      activeEvalSuite: 'suites/calibrated.yaml',
      installInputsDigest: 'b'.repeat(64),
      customTasks,
      problem: null,
      proofQueryError: null,
      suites: [
        {
          suitePath: matrix.suite_name,
          suiteName: 'orders',
          group: 'targeted',
          isActiveDefault: false,
          tasks: customTasks.map((t) => t.taskRelPath),
          isEditable: true,
          unprovenTasks: [],
        },
      ],
    };
    expect(installedStudyTasks(study, data).state).toBe('ready');
    for (const changed of [customTasks[1].studioQuestionDigest, undefined, null]) {
      customTasks[0].studioQuestionDigest = changed;
      expect(installedStudyTasks(study, data).state).toBe('different');
      expect(reviewedTaskDigest(matrix, data)).toBeNull();
    }
  });
  it('offers a fresh copy only for an exact previous compiler output, keeping the saved source binding', () => {
    const study = design();
    for (const row of study.claims_matrix!.rows) {
      const { files } = compileStudyTaskFiles(study, row.task_slug, null);
      const prior = files.map(({ path, content }) => ({
        path,
        content:
          path === 'task.toml' ? content.replace('studio_answer_source_digest = ', 'studio_answer_source = ') : content,
      }));
      const checksum = (items: typeof files) =>
        normalizeUploadedTaskFiles(items.map((f) => ({ path: f.path, bytes: Buffer.from(f.content) }))).taskChecksum;
      const ref = { taskSlug: row.task_slug, stagingId: 'stg-' + 'a'.repeat(24), taskChecksum: checksum(prior) };
      expect(questionUpdate(study, ref)).toMatchObject({
        ...ref,
        files,
        replacement: { proposedChecksum: checksum(files) },
      });
      expect(questionUpdate(study, { ...ref, taskChecksum: checksum(files) })).toBeNull();
      expect(
        installedQuestionDigest(
          prior.find((f) => f.path === 'task.toml')!.content,
          sha256Hex(prior.find((f) => f.path === 'instruction.md')!.content)
        )
      ).toBeNull();
      prior.find((f) => f.path === 'instruction.md')!.content += ' altered';
      expect(questionUpdate(study, { ...ref, taskChecksum: checksum(prior) })).toBeNull();
    }
  });
  it('compiles exactly the fixed contract for each scalar and refuses altered copies', () => {
    const study = design();
    for (const row of study.claims_matrix!.rows) {
      const compiled = compileStudyTaskFiles(study, row.task_slug, { tests: 'untrusted' }, []);
      validateReusableDraft(study, compiled, []);
      const files = new Map(compiled.files.map((f) => [f.path, f.content]));
      expect(files.get('task.toml')).toContain(
        'studio_answer_source_digest = "' + row.protected_answer!.source_digest + '"'
      );
      expect(files.get('instruction.md')).toContain(row.prompt_goal);
      expect(files.get('environment/base/query.py')).toContain('WorkspaceClient()');
      expect(JSON.stringify(compiled)).not.toContain('untrusted');
      compiled.files.find((f) => f.path === 'instruction.md')!.content = 'A different question.';
      expect(() => validateReusableDraft(study, compiled, [])).toThrow();
    }
  });
});
