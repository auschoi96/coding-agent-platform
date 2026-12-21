import {
  STUDY_ID_RE,
  STUDY_TASK_SLUG_RE,
  validRequiredMetrics,
  type StudySpecRevision,
} from '../../../shared/study-types';
import {
  createMetricDraftRow,
  metricDraftRowError,
  serializeMetricRowForWire,
  validateRequestedMetricsSpec,
  type MetricDraftRow,
} from '../../../shared/metric-spec-contract';

import type { BenchmarkMetricSpec } from '../../../shared/benchmark-types';

export function generationPayload(input: {
  primaryExampleId: string;
  pairedIds: string[];
  taskSlug: string;
  model: string;
  workType: string;
  suiteGoal: string;
  metrics: BenchmarkMetricSpec[];
  previewDigest: string;
}) {
  const primaryExampleId = input.primaryExampleId.trim();
  return {
    confirmed: true,
    previewDigest: input.previewDigest,
    primaryExampleId,
    exampleIds: [primaryExampleId, ...input.pairedIds.filter((x) => x !== primaryExampleId)],
    taskSlug: input.taskSlug.trim(),
    model: input.model.trim(),
    workType: input.workType.trim(),
    suiteGoal: input.suiteGoal.trim(),
    ...(input.metrics.length ? { metrics: input.metrics } : {}),
  };
}

export interface TaskSeed {
  taskSlug: string;
  workType: string;
  suiteGoal: string;
  suiteName: string;
  metrics: MetricDraftRow[];
  checksToCompile: string[];
}

export function studyReference(id: string | null, revision: string | null) {
  if (
    !id ||
    !STUDY_ID_RE.test(id) ||
    !revision ||
    !/^[1-9]\d*$/.test(revision) ||
    !Number.isSafeInteger(Number(revision))
  )
    return null;
  return { id, revision: Number(revision) };
}

export function prepareStudyTask(
  study: Pick<StudySpecRevision, 'study_id' | 'revision_num' | 'claims_matrix' | 'metrics' | 'value_card'>,
  reference: { id: string; revision: number },
  index: number
): TaskSeed {
  if (study.study_id !== reference.id || study.revision_num !== reference.revision)
    throw new Error('Study changed. Reopen the current plan in Studio.');
  const task = study.claims_matrix?.rows[index];
  if (!task || !STUDY_TASK_SLUG_RE.test(task.task_slug)) throw new Error('Select a saved task with a valid task name.');
  if (task.lookup)
    throw new Error(
      'Draft the lookup from the saved plan. Session generation cannot retain the governing rule and its proof.'
    );
  if (task.origin !== 'from_session')
    throw new Error('For PR or uploaded tasks, use Suites & tasks to stage the files, compile metrics and run Prove.');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,63}$/.test(task.work_type))
    throw new Error('Use a work type accepted by both generation and adoption.');
  const goal = [task.prompt_goal.trim(), 'Acceptance check — ' + task.gating_reward_rule.trim()].join('\n');
  if (goal.length > 500)
    throw new Error('Shorten the goal and acceptance check in Studio to fit the 500-character generation limit.');
  const suite = /^envs\/[^/]+\/suites\/([a-z0-9][a-z0-9_-]{0,63})\.yaml$/.exec(study.claims_matrix?.suite_name ?? '');
  if (!suite)
    throw new Error(
      'Choose a customer suite such as envs/prod/suites/own-work.yaml in Studio. Built-in benchmarks stay unchanged.'
    );
  const metrics: MetricDraftRow[] = [];
  const checksToCompile: string[] = [];
  const catalog = study.metrics ?? [];
  const required = task.required_metrics;
  if (required !== undefined && !validRequiredMetrics(required, task.report_only_metrics, catalog))
    throw new Error(
      'A required or report-only metric is missing or invalid. Review the task and its gating metrics in Studio.'
    );
  for (const metric of catalog) {
    const linked =
      metric.kind === 'gating'
        ? required === undefined || required.includes(metric.name)
        : task.report_only_metrics.includes(metric.name);
    if (!linked) continue;
    // The session generator cannot preserve a pinned command, parser or parent-process provenance.
    if (metric.source === 'collector') {
      checksToCompile.push(metric.name);
      continue;
    }
    metrics.push(
      createMetricDraftRow('study-' + metric.template_id, {
        name: metric.name,
        description: metric.description,
        kind: metric.kind,
        source: metric.source,
        direction: metric.direction,
        range: metric.range,
        unit: metric.unit ?? undefined,
      })
    );
  }
  for (const requested of task.report_only_metrics) {
    if (!study.metrics?.some((m) => m.name === requested))
      throw new Error('A named metric is missing from the catalog. Review the task in Studio.');
  }
  for (const [i, m] of metrics.entries()) {
    const error = metricDraftRowError(m, i, metrics);
    if (error) throw new Error(error);
  }
  const valid = validateRequestedMetricsSpec(metrics.map(serializeMetricRowForWire));
  if (metrics.length && !valid.ok) throw new Error(valid.error);
  return {
    taskSlug: task.task_slug,
    workType: task.work_type,
    suiteGoal: goal,
    suiteName: suite[1],
    metrics,
    checksToCompile,
  };
}
