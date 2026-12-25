import { MAX_SUITE_PATH_CHARS, type ActionConfirmCardData, type EvalJobKey } from './action-types';
import type { StudySpecRevision } from './study-types';

// A new lock includes the task digest. Older locks are still checked by
// the broker against the current files, proofs and any previous check.
export function matchesStudyInstallation(study: StudySpecRevision, card: ActionConfirmCardData) {
  const matrix = study.claims_matrix;
  if (!matrix?.suite_name?.startsWith('envs/')) return true;
  const digest = card.study_binding?.study_suite_digest;
  return (
    !!digest &&
    /^[0-9a-f]{64}$/.test(digest) &&
    (matrix.sealed_suite_digest === undefined || matrix.sealed_suite_digest === digest) &&
    /^[0-9a-f]{64}$/.test(card.installed_inputs_digest ?? '') &&
    /^[0-9a-f]{64}$/.test(card.installed_release ?? '') &&
    matrix.rows.length > 0 &&
    card.task_count === matrix.rows.length
  );
}

const SUITE_CHARS_RE = /^[A-Za-z0-9._/-]+$/;
const SUITE_ROOTS = ['evals/harbor/suites/', 'evals/kit-tests/suites/'] as const;
const OWN_SUITE_RE = /^evals\/harbor\/envs\/[a-z][a-z0-9-]{0,39}\/suites\/[a-z0-9][a-z0-9_-]*\.yaml$/;
const MODEL_FQN_RE = /^(anthropic|openai)\/([A-Za-z0-9_]+)\.cap_gateway\.([a-z0-9][a-z0-9_-]{0,62})$/;
const PLAIN_CATALOG_RE = /^[A-Za-z0-9_]+$/;
const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;

function hasAsciiControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizePosixPath(input: string): string {
  const parts = input.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else {
        stack.push('..');
      }
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

function relativePosixFromEvalsHarbor(resolved: string): string {
  const from = ['evals', 'harbor'];
  const to = resolved ? resolved.split('/') : [];
  let i = 0;
  while (i < from.length && i < to.length && from[i] === to[i]) i += 1;
  const ups = from.slice(i).map(() => '..');
  return [...ups, ...to.slice(i)].join('/');
}

/**
 * Mirrors server/actions/broker.ts validateSuitePath: accepts only canonical shortest relative
 * suite paths under suites/*.yaml, ../kit-tests/suites/*.yaml, or envs/<env>/suites/<name>.yaml.
 */
export function validateCanonicalSuitePathClient(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return 'Target suite path is required (e.g. suites/calibrated.yaml or envs/<env>/suites/<name>.yaml).';
  }
  if (raw !== raw.trim() || raw.length === 0) {
    return 'Target suite path must be a non-empty relative path without leading/trailing whitespace (e.g. envs/<env>/suites/<name>.yaml).';
  }
  if (raw.length > MAX_SUITE_PATH_CHARS) {
    return `Target suite path must be at most ${MAX_SUITE_PATH_CHARS} characters.`;
  }
  if (hasAsciiControlChars(raw) || INVISIBLE_UNICODE_RE.test(raw)) {
    return 'Target suite path contains forbidden control or invisible Unicode characters.';
  }
  if (raw.includes(':') || raw.startsWith('/') || raw.includes('\\') || !SUITE_CHARS_RE.test(raw)) {
    return 'Target suite path must be a relative path from evals/harbor using [A-Za-z0-9._/-] (e.g. envs/<env>/suites/<name>.yaml).';
  }
  const resolved = normalizePosixPath(`evals/harbor/${raw}`);
  const plain = relativePosixFromEvalsHarbor(resolved);
  if (raw !== plain) {
    return `Target suite path must be a shortest relative path from evals/harbor (write ${JSON.stringify(plain)}).`;
  }
  const release =
    SUITE_ROOTS.some((root) => resolved.startsWith(root)) &&
    resolved.endsWith('.yaml') &&
    !resolved.endsWith('.profile.yaml');
  if (!release && !OWN_SUITE_RE.test(resolved)) {
    return `Target suite path ${JSON.stringify(raw)} is neither a release suite (suites/*.yaml) nor an own-work suite (envs/<env>/suites/<name>.yaml).`;
  }
  return null;
}

/**
 * Mirrors server/actions/broker.ts validateModelFqn + job_key provider check:
 * expects <anthropic|openai>/<catalog>.cap_gateway.<service>.
 */
export function validateGatewayModelFqnClient(
  raw: unknown,
  opts?: { jobKey?: EvalJobKey; catalog?: string; fieldLabel?: string }
): string | null {
  const label = opts?.fieldLabel ?? 'model';
  if (typeof raw !== 'string' || !raw.trim()) {
    return `${label} must be a non-empty model string (<provider>/<catalog>.cap_gateway.<service>).`;
  }
  if (hasAsciiControlChars(raw) || INVISIBLE_UNICODE_RE.test(raw)) {
    return `${label} contains forbidden control or invisible characters.`;
  }
  const m = MODEL_FQN_RE.exec(raw);
  if (!m) {
    return `Invalid ${label} ${JSON.stringify(raw)} (expected <anthropic|openai>/<catalog>.cap_gateway.<service>).`;
  }
  if (opts?.catalog && PLAIN_CATALOG_RE.test(opts.catalog) && m[2] !== opts.catalog) {
    return `Invalid ${label} catalog ${JSON.stringify(m[2])} (expected ${opts.catalog}).`;
  }
  if (opts?.jobKey) {
    const requiredPrefix = opts.jobKey === 'cap_harbor_codex' ? 'openai/' : 'anthropic/';
    if (!raw.startsWith(requiredPrefix)) {
      return `${opts.jobKey} ${label} must use the ${requiredPrefix} provider prefix (${requiredPrefix}<catalog>.cap_gateway.<service>).`;
    }
  }
  return null;
}

export function isStudyStatusSealed(status: StudySpecRevision['status']): boolean {
  return (
    status === 'study_locked' ||
    status === 'calibrated' ||
    status === 'running' ||
    status === 'completed' ||
    status === 'archived'
  );
}

/**
 * Mirrors server/actions/broker.ts SEALED_STUDY_STATUSES: archived studies stay sealed read-only
 * but are strictly refused for Step 9 study-bound launches.
 */
export function isStudyStatusLaunchable(status: StudySpecRevision['status']): boolean {
  return status === 'study_locked' || status === 'calibrated' || status === 'running' || status === 'completed';
}
