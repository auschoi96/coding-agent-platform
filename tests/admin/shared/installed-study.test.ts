import { expect, it } from 'vitest';
import { ENV_NAME_RE } from '@app/server/input-edits';
import type { BenchmarkSuiteSummary, BenchmarkSuitesResponse } from '@app/shared/benchmark-types';
import { installedStudyTasks, reusedSuite, studioDestinationConflict } from '@app/shared/installed-study';
import { sha256Utf8Hex } from '@app/shared/metric-lock';
import { plannedMetrics } from '@app/shared/studio-metrics';
import { legacyStudioTaskRepo, studioTaskRepo } from '@app/shared/studio-task-repo';
import type { StudySpecRevision } from '@app/shared/study-types';

it.each(['prod', 'x'.repeat(32), 'x'.repeat(33), 'Prod', '1test', 'a_b', '../prod'])(
  'only infers canonical workspace targets for unstamped copies (%s)',
  (target) => {
    const suite_name = 'envs/' + target + '/suites/original.yaml';
    const study = { study_id: 'copy', claims_matrix: { suite_name, rows: [] } };
    expect(reusedSuite(study)).toBe(ENV_NAME_RE.test(target) ? suite_name : undefined);
    expect(reusedSuite({ ...study, study_id: 'original' })).toBeUndefined();
    expect(study.claims_matrix).not.toHaveProperty('reused_suite');
  }
);

it('preserves the source stamp after a verified copy switches to its own path', () => {
  const source = 'envs/prod/suites/original.yaml';
  const matrix = { suite_name: 'envs/prod/suites/copy.yaml', reused_suite: source, rows: [] };
  expect(reusedSuite({ study_id: 'copy', claims_matrix: matrix })).toBe(source);
});

const suitePath = 'envs/prod/suites/totals.yaml';
const study: StudySpecRevision = {
  study_id: 'copy',
  revision_num: 2,
  status: 'card_locked',
  current_step: 5,
  owner_user: 'author@example.invalid',
  subject: { example_ids: [] },
  purpose_brief: null,
  assistant_session_id: null,
  value_card: null,
  value_card_digest: 'a'.repeat(64),
  card_locked_at: null,
  card_locked_by: null,
  study_lock_digest: null,
  study_locked_at: null,
  study_locked_by: null,
  environment: { mode: 'default_ubuntu' },
  arms_plan: null,
  created_at: '2026-01-01',
  metrics: [
    {
      schema_version: 1,
      template_id: 'tests',
      name: 'correct',
      description: 'Matches the total',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: null,
      source: 'tests',
    },
  ],
  claims_matrix: {
    suite_name: suitePath,
    rows: ['first', 'last'].map((task_slug) => ({
      task_slug,
      claim_id: task_slug,
      origin: 'uploaded',
      work_type: 'Calculate totals',
      claims_covered: [],
      prompt_goal: task_slug,
      gating_reward_rule: 'correct == 1',
      report_only_metrics: [],
    })),
  },
};
const missing: BenchmarkSuitesResponse = {
  studioInventory: 'totals',
  activeEvalSuite: 'suites/calibrated.yaml',
  installInputsDigest: 'b'.repeat(64),
  suites: [],
  customTasks: [],
  problem: null,
  proofQueryError: null,
};
const member = {
  taskRepo: 'studio-copy',
  taskSlug: 'first',
  taskName: 'studio-copy/first',
  taskRelPath: 'tasks/studio-copy/first',
  taskChecksum: 'c'.repeat(64),
  studioMetricsDigest: plannedMetrics(study.claims_matrix!.rows[0], study.metrics),
  proofStatus: 'proven' as const,
  oraclePassed: true,
  nopFailed: true,
  lastOracleAt: null,
  lastNopAt: null,
  suites: [suitePath],
};
const suite: BenchmarkSuiteSummary = {
  suiteName: 'totals',
  suitePath,
  group: 'targeted',
  isEditable: true,
  isActiveDefault: false,
  tasks: [member.taskRelPath],
  unprovenTasks: [],
};
const partial = { ...missing, suites: [suite], customTasks: [member] };

it('checks only remaining destinations and permits the same slug in another repo', () => {
  expect(studioDestinationConflict(study, missing)).toBe(false);
  expect(installedStudyTasks(study, partial).state).toBe('partial');
  expect(studioDestinationConflict(study, partial)).toBe(false);
  const other = {
    ...member,
    taskRepo: 'other',
    taskSlug: 'last',
    taskName: 'other/last',
    taskRelPath: 'tasks/other/last',
    suites: ['envs/prod/suites/other.yaml'],
  };
  const conflict = (patch: Partial<typeof other>) =>
    studioDestinationConflict(study, { ...partial, customTasks: [member, { ...other, ...patch }] });
  expect(conflict({})).toBe(false);
  expect(conflict({ taskRepo: 'studio-copy' })).toBe(true);
  expect(conflict({ taskName: 'studio-copy/last' })).toBe(true);
  expect(conflict({ taskRelPath: 'tasks/studio-copy/last' })).toBe(true);
});

it.each([
  { studioInventory: undefined },
  { studioInventory: 'copy' },
  { studioInventory: 'totals.yaml' },
  { installInputsDigest: null },
  { proofQueryError: 'unavailable' },
  { activeEvalSuite: '' },
  { activeEvalSuite: 'totals' },
  { activeEvalSuite: 'totals.yaml' },
  { activeEvalSuite: suitePath },
  { activeEvalSuite: 'suites/totals.yaml' },
  { customTasks: [{ ...member, taskRelPath: '' }] },
  { customTasks: [{ ...member, taskRepo: '' }] },
  { suites: [{ ...suite, suitePath: 'suites/other.yaml', suiteName: '' }] },
])('requires verified inventory and a non-default destination for a new suite %j', (patch) => {
  expect(studioDestinationConflict(study, { ...missing, ...patch })).toBe(true);
});

it('refuses the shipped smoke suite even when its custom path is missing', () => {
  const smoke = {
    ...study,
    study_id: 'smoke',
    claims_matrix: { ...study.claims_matrix!, suite_name: 'envs/prod/suites/smoke.yaml' },
  };
  const shipped: BenchmarkSuiteSummary = {
    ...suite,
    suiteName: 'smoke',
    suitePath: 'suites/smoke.yaml',
    group: 'shipped',
    isEditable: false,
    tasks: [],
  };
  const data = { ...missing, studioInventory: 'smoke', suites: [shipped] };
  expect(installedStudyTasks(smoke, data).state).toBe('missing');
  expect(studioDestinationConflict(smoke, data)).toBe(true);
});

it.each([
  { suiteName: 'other' },
  { suitePath: 'envs/dev/suites/totals.yaml' },
  { group: 'general' },
  { group: 'shipped' },
  { isActiveDefault: true },
  { isEditable: false },
  { unprovenTasks: [member.taskName] },
] satisfies Partial<BenchmarkSuiteSummary>[])('rejects an incompatible destination suite %j', (patch) => {
  expect(studioDestinationConflict(study, { ...partial, suites: [{ ...suite, ...patch }] })).toBe(true);
});

it('rejects duplicates and task paths referenced by other suites even without a corresponding custom task', () => {
  expect(studioDestinationConflict(study, { ...partial, suites: [suite, suite] })).toBe(true);
  const other = {
    ...suite,
    suiteName: 'other',
    suitePath: 'envs/prod/suites/other.yaml',
    tasks: ['tasks/studio-copy/last'],
  };
  expect(studioDestinationConflict(study, { ...partial, suites: [suite, other] })).toBe(true);
});

it('derives the destination for long study IDs and honors the explicit legacy repo', () => {
  const long = { ...study, study_id: 's'.repeat(49) };
  const hash = sha256Utf8Hex(long.study_id);
  const current = studioTaskRepo(long.study_id, hash);
  const legacy = legacyStudioTaskRepo(hash);
  const data = { ...missing, customTasks: [{ ...member, taskName: current + '/last' }] };
  expect(studioDestinationConflict(long, data)).toBe(true);
  expect(studioDestinationConflict(long, data, legacy)).toBe(false);
  data.customTasks[0].taskName = legacy + '/last';
  expect(studioDestinationConflict(long, data)).toBe(false);
  expect(studioDestinationConflict(long, data, legacy)).toBe(true);
});
