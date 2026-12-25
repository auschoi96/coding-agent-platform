import type { BenchmarkSuitesResponse } from './benchmark-types';
import { canonicalJsonStringify, matchesRequiredRule, type StudySpecRevision } from './study-types';
import { matchesInstalledMetrics } from './studio-metrics';

/** Reuse binds the instructions as well as the checks. A changed question
 * needs a distinct suite even if its slug and required metric names survive.
 * Changing the model or number of attempts alone preserves the work. */
export function changesReusedWork(
  study: StudySpecRevision,
  patch: Partial<Pick<StudySpecRevision, 'claims_matrix' | 'metrics' | 'value_card'>>
) {
  const original = study.claims_matrix;
  if (!original?.reused_suite || original.suite_name !== original.reused_suite) return false;
  const after = { ...study, ...patch };
  const work = (value: StudySpecRevision) =>
    canonicalJsonStringify({
      cases: value.claims_matrix?.rows ?? null,
      metrics: value.metrics,
      claims: value.value_card?.claims ?? null,
    });
  return work(study) !== work(after);
}

type InstalledStudyTasks =
  | { state: 'missing' | 'partial' | 'ready'; installed: Set<string> }
  | { state: 'unavailable' | 'manual' | 'different' | 'unproven' };

const digest = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

// The initial review, paid preparation and subsequent staging rechecks must
// agree on which cases are installed. A partial suite still needs full proof
// and the reviewed scoring contract for every member it already contains.
export function installedStudyTasks(
  study: StudySpecRevision,
  data: BenchmarkSuitesResponse | null
): InstalledStudyTasks {
  if (
    !data ||
    data.problem ||
    data.proofQueryError ||
    !digest(data.installInputsDigest) ||
    !Array.isArray(data.suites) ||
    !Array.isArray(data.customTasks)
  )
    return { state: 'unavailable' };
  const matrix = study.claims_matrix;
  if (!matrix?.suite_name || !matrix.rows.length) return { state: 'manual' };
  if (matrix.rows.some((row) => !matchesRequiredRule(row, study.metrics ?? []))) return { state: 'manual' };
  const planned = new Map(matrix.rows.map((row) => [row.task_slug, row]));
  const matches = data.suites.filter((s) => s.suitePath === matrix.suite_name);
  if (planned.size !== matrix.rows.length || matches.length > 1) return { state: 'different' };
  const suite = matches[0];
  const installed = new Set<string>();
  if (!suite) return { state: 'missing', installed };
  if (suite.isEditable !== true) return { state: 'manual' };
  if (!Array.isArray(suite.tasks) || !suite.tasks.length || !Array.isArray(suite.unprovenTasks))
    return { state: 'unavailable' };
  if (suite.unprovenTasks.length) return { state: 'unproven' };
  const tasks = new Map(data.customTasks.map((task) => [task.taskRelPath, task]));
  if (tasks.size !== data.customTasks.length) return { state: 'different' };
  for (const path of suite.tasks) {
    const task = tasks.get(path);
    const row = task && planned.get(task.taskSlug);
    if (!task || !row || installed.has(task.taskSlug)) return { state: 'different' };
    if (
      !digest(task.taskChecksum) ||
      task.proofStatus !== 'proven' ||
      task.oraclePassed !== true ||
      task.nopFailed !== true
    )
      return { state: 'unproven' };
    if (!task.studioMetricsDigest) return { state: 'manual' };
    if (!matchesInstalledMetrics(row, study.metrics, task.studioMetricsDigest)) return { state: 'different' };
    installed.add(task.taskSlug);
  }
  return { state: installed.size === planned.size ? 'ready' : 'partial', installed };
}
