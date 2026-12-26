import type { BenchmarkSuitesResponse } from './benchmark-types';
import {
  canonicalJsonStringify,
  matchesRequiredRule,
  STUDY_ID_RE,
  type StudyClaimsMatrixRow,
  type StudySpecRevision,
} from './study-types';
import { matchesInstalledMetrics } from './studio-metrics';
import { sha256Utf8Hex } from './metric-lock';
import { legacyStudioTaskRepo, studioTaskRepo } from './studio-task-repo';

// Mirrors ENV_NAME_RE and SUITE_NAME_RE in server/input-edits.ts.
const ownSuite = /^envs\/[a-z][a-z0-9-]{0,31}\/suites\/([a-z0-9][a-z0-9_-]{0,63})\.yaml$/;

// Older copies kept the original suite path without stamping reused_suite.
// Infer it only on read. Changing the stored matrix in place would invalidate
// existing study digests and the scope of the revision's operation journal.
export function reusedSuite(study: Pick<StudySpecRevision, 'study_id' | 'claims_matrix'>) {
  const matrix = study.claims_matrix;
  if (matrix?.reused_suite) return matrix.reused_suite;
  const path = matrix?.suite_name;
  if (!path) return undefined;
  const name = ownSuite.exec(path)?.[1];
  return name && name !== study.study_id ? path : undefined;
}

/** Reuse binds the instructions as well as the checks. A changed question
 * needs a distinct suite even if its slug and required metric names survive.
 * Changing the model or number of attempts alone preserves the work. */
export function changesReusedWork(
  study: StudySpecRevision,
  patch: Partial<Pick<StudySpecRevision, 'claims_matrix' | 'metrics' | 'value_card'>>
) {
  const original = study.claims_matrix;
  if (!original?.suite_name || original.suite_name !== reusedSuite(study)) return false;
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
  | { state: 'ready'; installed: Set<string>; suiteDigest: string }
  | { state: 'missing' | 'partial'; installed: Set<string> }
  | { state: 'unavailable' | 'manual' | 'different' | 'unproven' };

const digest = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function matchesQuestion(row: StudyClaimsMatrixRow, actual: string | null | undefined) {
  return row.protected_answer ? digest(row.question_digest) && row.question_digest === actual : actual === undefined;
}

// The approved task set is the sorted, distinct Harbor checksums. Even
// manual collector cases need a complete, unambiguous set at review time.
// Collector scoring and lookup contracts are checked again on the server.
export function reviewedTaskDigest(matrix: StudySpecRevision['claims_matrix'], data: BenchmarkSuitesResponse | null) {
  if (
    !matrix?.suite_name ||
    !matrix.rows.length ||
    !Array.isArray(data?.customTasks) ||
    !Array.isArray(data.suites) ||
    data.problem ||
    data.proofQueryError ||
    !digest(data.installInputsDigest)
  )
    return null;
  const matches = data.suites.filter((s) => s.suitePath === matrix.suite_name);
  const suite = matches[0];
  if (
    matches.length !== 1 ||
    suite.isEditable !== true ||
    !Array.isArray(suite.tasks) ||
    suite.tasks.length !== matrix.rows.length ||
    !Array.isArray(suite.unprovenTasks) ||
    suite.unprovenTasks.length
  )
    return null;
  const tasks = new Map(data.customTasks.map((t) => [t.taskRelPath, t]));
  const needed = new Map(matrix.rows.map((r) => [r.task_slug, r]));
  const checksums = new Set<string>();
  if (tasks.size !== data.customTasks.length) return null;
  for (const member of suite.tasks) {
    const task = tasks.get(member);
    const row = task && needed.get(task.taskSlug);
    if (
      !task ||
      !row ||
      !matchesQuestion(row, task.studioQuestionDigest) ||
      !needed.delete(task.taskSlug) ||
      task.proofStatus !== 'proven' ||
      task.oraclePassed !== true ||
      task.nopFailed !== true ||
      !digest(task.taskChecksum)
    )
      return null;
    checksums.add(task.taskChecksum);
  }
  return needed.size ? null : sha256Utf8Hex([...checksums].sort().join('\n'));
}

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
  // A new suite that still points at the source files cannot establish that
  // revised case text was verified. Studio assigns each study its own repo.
  const fork = matrix.reused_suite && matrix.suite_name !== matrix.reused_suite;
  const repos = new Set<string>();
  if (fork) {
    if (!STUDY_ID_RE.test(study.study_id) || ownSuite.exec(matrix.suite_name)?.[1] !== study.study_id)
      return { state: 'different' };
    const hash = sha256Utf8Hex(study.study_id);
    repos.add(studioTaskRepo(study.study_id, hash));
    repos.add(legacyStudioTaskRepo(hash));
  }
  for (const path of suite.tasks) {
    const task = tasks.get(path);
    const row = task && planned.get(task.taskSlug);
    if (!task || !row || installed.has(task.taskSlug)) return { state: 'different' };
    if (!matchesQuestion(row, task.studioQuestionDigest)) return { state: 'different' };
    if (fork && (!repos.has(task.taskRepo) || path !== 'tasks/' + task.taskRepo + '/' + task.taskSlug))
      return { state: 'different' };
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
  if (installed.size !== planned.size) return { state: 'partial', installed };
  const suiteDigest = reviewedTaskDigest(matrix, data);
  return suiteDigest ? { state: 'ready', installed, suiteDigest } : { state: 'unavailable' };
}

/** Check every remaining destination before drafting even one case. Only a
 * full inventory can rule out conflicts with shipped suites and unrelated tasks. */
export function studioDestinationConflict(
  study: StudySpecRevision,
  data: BenchmarkSuitesResponse,
  repo?: string
): boolean {
  const matrix = study.claims_matrix;
  const path = matrix?.suite_name;
  const name = path && ownSuite.exec(path)?.[1];
  if (
    !Array.isArray(matrix?.rows) ||
    !name ||
    data?.studioInventory !== name ||
    typeof data.activeEvalSuite !== 'string' ||
    typeof study.study_id !== 'string' ||
    !STUDY_ID_RE.test(study.study_id)
  )
    return true;
  const active = data.activeEvalSuite.trim().split('/').pop();
  if (!active || active === name || active === name + '.yaml') return true;
  if (
    !Array.isArray(data.suites) ||
    data.suites.some((s) => typeof s?.suitePath !== 'string' || !s.suiteName || !Array.isArray(s.tasks)) ||
    !Array.isArray(data.customTasks) ||
    data.customTasks.some((t) => !t?.taskRepo || !t.taskSlug || !t.taskRelPath)
  )
    return true;

  const check = installedStudyTasks(study, data);
  if (check.state !== 'missing' && check.state !== 'partial') return true;
  const destination = repo ?? studioTaskRepo(study.study_id, sha256Utf8Hex(study.study_id));
  if (!destination) return true;
  const names = new Set<string>();
  const paths = new Set<string>();
  for (const { task_slug } of matrix.rows) {
    if (check.installed.has(task_slug)) continue;
    const taskName = destination + '/' + task_slug;
    names.add(taskName);
    paths.add('tasks/' + taskName);
  }

  for (const suite of data.suites) {
    // installedStudyTasks already rejects duplicate entries at the exact path.
    if (suite.suiteName === name || suite.suitePath.endsWith('/' + name + '.yaml')) {
      if (
        suite.suitePath !== path ||
        suite.suiteName !== name ||
        suite.group !== 'targeted' ||
        suite.isActiveDefault !== false
      )
        return true;
    }
    if (suite.tasks.some((member) => paths.has(member))) return true;
  }
  // A slug alone is not an identity. Another repo can legitimately reuse it.
  return data.customTasks.some(
    (task) =>
      names.has(task.taskRepo + '/' + task.taskSlug) || names.has(task.taskName ?? '') || paths.has(task.taskRelPath)
  );
}
