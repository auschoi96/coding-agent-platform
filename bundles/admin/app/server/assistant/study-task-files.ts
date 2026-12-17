import { createHash } from 'node:crypto';
import { z } from 'zod';
import { offlineBlocker } from '../../shared/studio-readiness';
import type { StudyTaskFilesProposal } from '../../shared/assistant-types';
import { STUDY_ID_RE, studyTaskDraftMetrics, type StudySpecRevision } from '../../shared/study-types';
import { compileMetricTemplatesToTaskArtifacts } from '../metric-template';
import { normalizeUploadedTaskFiles } from '../tasks-staging';
import verifierFiles from './study-task-verifier.json';

const MAX_DRAFT_BYTES = 96 * 1024;
const testId = z.string().regex(/^checks\.test_task\.[A-Za-z_][A-Za-z0-9_]*\.test_[A-Za-z0-9_]+$/);
export const studyTaskDraftSchema = {
  instruction: z.string().min(1).max(12000),
  starterFiles: z
    .array(z.strictObject({ path: z.string().min(1).max(120), content: z.string().max(12000) }))
    .min(1)
    .max(12),
  solution: z.string().min(1).max(16000),
  weakSolution: z.string().min(1).max(16000),
  tests: z.string().min(1).max(24000),
  metricTests: z
    .array(z.strictObject({ name: z.string().min(1).max(64), tests: z.array(testId).min(1).max(12) }))
    .min(1)
    .max(5),
};

export type StudioTaskDraft = z.infer<z.ZodObject<typeof studyTaskDraftSchema>>;

export function correctMapping(
  original: StudioTaskDraft,
  revised: StudioTaskDraft,
  requiredNames: string[]
): StudioTaskDraft {
  const ids = (draft: StudioTaskDraft) => new Set(draft.metricTests.flatMap((m) => m.tests));
  const before = ids(original);
  const after = ids(revised);
  if (before.size !== after.size || [...before].some((id) => !after.has(id)))
    throw new Error('Correction changed test IDs.');
  for (const entry of original.metricTests) {
    if (!requiredNames.includes(entry.name)) continue;
    const next = revised.metricTests.find((m) => m.name === entry.name);
    if (!next || entry.tests.some((id) => !next.tests.includes(id)))
      throw new Error('Correction removed a mapped check.');
  }
  return { ...original, metricTests: revised.metricTests };
}

export class TaskMappingError extends Error {}

export const STUDY_TASK_DRAFT_GUIDE = [
  'Draft one self-contained offline Python/unittest Harbor task, not a session.',
  'Use the saved task and metric definitions unchanged. Synthetic fixture values are allowed when explicitly labelled synthetic.',
  'Return instruction, starterFiles [{path,content}] relative to /app, solution and weakSolution (bash scripts), tests (Python unittest module checks.test_task), and metricTests [{name,tests}] with complete unittest IDs.',
  'The instruction must specify the deliverable, how to run it and output format, without giving expected answers.',
  'The tests must independently compute/check correct outputs from fixtures, not compare prose or trust the reference implementation. Use relative paths from /app. Do not fetch data or use network, credentials, pip or external libraries.',
  'The reference solution must produce correct work; weakSolution must produce a plausible wrong result. Both run from /app. Keep fixture and reference code separate from hidden tests.',
  'Define unittest classes and test_ methods, with IDs checks.test_task.ClassName.test_method. Map every saved metric used by this task to one or more tests. Do not rename metrics or turn missing evidence into zero.',
  'The application supplies the fixed Dockerfile, task metadata, hardened verifier and metric files. Do not supply those through starterFiles. Do not use path traversal, absolute paths, symlinks, shell execution in tests or repository tests/ packages.',
  'Do not claim files have been executed or proven. Call propose_study_task_files once the draft is complete. A human must review and stage it before Sandbox proof or adoption.',
].join(' ');

export function taskPlanContext(study: StudySpecRevision, taskSlug: string) {
  if (!STUDY_ID_RE.test(taskSlug)) throw new Error('Invalid saved task name.');
  const task = study.claims_matrix?.rows.find((row) => row.task_slug === taskSlug);
  if (!task || !study.metrics?.length) throw new Error('The saved task or metric catalog is missing.');
  if (study.status !== 'card_locked')
    throw new Error('Draft task files after criteria are locked and before the test plan is sealed.');
  if (study.environment?.mode !== 'default_ubuntu')
    throw new Error('Plan-only task drafting currently supports the default Ubuntu runtime.');
  if (task.origin !== 'uploaded' || task.proof_status)
    throw new Error('Choose an unproven task that does not require session-based generation.');
  const blocker = offlineBlocker(study);
  if (blocker) throw new Error(blocker);
  const metrics = studyTaskDraftMetrics(task, study.metrics);
  if (!metrics) {
    throw new Error(
      'Plan-only task drafting requires test-backed metrics scored from 0 to 1, including report-only checks.'
    );
  }
  return { task, metrics, criteria: study.value_card, goal: study.purpose_brief };
}

export function compileStudyTaskFiles(
  study: StudySpecRevision,
  taskSlug: string,
  raw: unknown
): StudyTaskFilesProposal {
  const draft = z.strictObject(studyTaskDraftSchema).parse(raw);
  const { metrics } = taskPlanContext(study, taskSlug);
  if (!STUDY_ID_RE.test(study.study_id)) throw new Error('Invalid saved study ID.');
  // Mirrors PrepareTaskSuite. Bound the repo even for 64-character IDs and avoid
  // staging's hyphen normalization. Readout matches the unmodified /taskSlug.
  const repo = 'study-' + createHash('sha256').update(study.study_id).digest('hex').slice(0, 32);
  if (Buffer.byteLength(JSON.stringify(draft), 'utf8') > MAX_DRAFT_BYTES) throw new Error('Task draft is too large.');
  const byMetric: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const entry of draft.metricTests) {
    if (Object.prototype.hasOwnProperty.call(byMetric, entry.name))
      throw new TaskMappingError('Duplicate metric test mapping.');
    byMetric[entry.name] = entry.tests;
  }
  if (
    Object.keys(byMetric).length !== metrics.length ||
    metrics.some((metric) => !Object.prototype.hasOwnProperty.call(byMetric, metric.name))
  ) {
    throw new TaskMappingError('Map exactly the saved metrics for this task to independent tests.');
  }
  const expected = [...new Set(Object.values(byMetric).flat())].sort();
  const compiled = compileMetricTemplatesToTaskArtifacts(metrics, { testIdsByMetric: byMetric });
  if (!compiled.ok) throw new Error('The saved metrics could not be compiled to task tests.');
  const files: Array<{ path: string; content: string }> = [
    {
      path: 'task.toml',
      content: [
        'schema_version = "1.4"',
        'artifacts = ["/app"]',
        '',
        '[task]',
        `name = ${JSON.stringify(`${repo}/${taskSlug}`)}`,
        'version = "1.0.0"',
        'description = "Synthetic task drafted from a saved Study Studio plan."',
        'authors = []',
        '',
        '[metadata]',
        'kind = "feature"',
        'difficulty = "medium"',
        'category = "programming"',
        'tags = ["study-plan", "synthetic"]',
        'source_kind = "study-plan"',
        'license = "MIT"',
        '',
        '[verifier]',
        'timeout_sec = 300.0',
        'environment_mode = "separate"',
        '',
        '[agent]',
        'timeout_sec = 900.0',
        '',
        '[environment]',
        'build_timeout_sec = 600.0',
        'cpus = 1',
        'memory_mb = 2048',
        'storage_mb = 10240',
        'gpus = 0',
        'mcp_servers = []',
        '',
      ].join('\n'),
    },
    { path: 'instruction.md', content: draft.instruction },
    ...Object.entries(verifierFiles).map(([path, content]) => ({ path, content })),
    {
      path: 'tests/test.sh',
      content:
        '#!/bin/bash\nexport CAP_LANGUAGE="python"\nexport CAP_TEST_RUNNER="unittest"\nexport CAP_IMPORT_ROOTS="."\nexport CAP_TESTS="checks.test_task"\nexec bash "$(dirname "$0")/verify.sh"\n',
    },
    { path: 'tests/hidden/checks/__init__.py', content: '' },
    { path: 'tests/hidden/checks/test_task.py', content: draft.tests },
    { path: 'tests/expected_tests.json', content: JSON.stringify({ tests: expected }, null, 2) + '\n' },
    { path: 'tests/metrics.json', content: compiled.value.metricsJsonText },
    { path: 'solution/solve.sh', content: draft.solution },
    { path: 'solution/weak.sh', content: draft.weakSolution },
  ];
  for (const file of draft.starterFiles) {
    if (
      !/^[A-Za-z0-9_-][A-Za-z0-9_./-]*$/.test(file.path) ||
      file.path.split('/').some((part) => !part || part === '.' || part === '..') ||
      /(?:^|\/)(?:tests?|checks|solution|\.git|sitecustomize\.py|usercustomize\.py)(?:\/|$)/i.test(file.path) ||
      !/\.(?:py|json|csv|txt|md)$/.test(file.path)
    ) {
      throw new Error(
        'Starter files must be ordinary Python, JSON, CSV, TXT or Markdown files, outside test and solution directories.'
      );
    }
    files.push({ path: `environment/base/${file.path}`, content: file.content });
  }
  const normalized = normalizeUploadedTaskFiles(
    files.map(({ path, content }) => ({ path, bytes: Buffer.from(content) }))
  );
  if (normalized.suggestedRepo !== repo || normalized.suggestedSlug !== taskSlug)
    throw new Error('The task identity differs from the saved plan.');
  return {
    studyId: study.study_id,
    expectedRevision: study.revision_num,
    taskSlug,
    files: normalized.files.map(({ relPath, bytes }) => ({ path: relPath, content: bytes.toString('utf8') })),
  };
}
