import type { EvalArmSpec, EvalJobKey } from '../../../shared/action-types';

export type CandidatePartKind = 'model' | 'mcp' | 'skill';

export interface MeasureCandidateTarget {
  kind: CandidatePartKind;
  /** Display / short name, e.g. `coding_sonnet_next`, `databricks_docs`, `release-notes` */
  name: string;
  /** Full FQN for the candidate arm, e.g. `<catalog>.cap_gateway.coding_sonnet_next`, `system.ai.databricks_docs`, `<catalog>.cap_skills_beta.release-notes-v2` */
  candidateValue: string;
  /** Authoritative LIVE destination model FQN for cost preview (never repo file!) */
  livePricingModel: string | null;
  /** Current arm's LIVE destination model FQN for 2-arm cost preview */
  currentLivePricingModel: string | null;
  /** Number of custom tasks declaring coverage via `task.toml [metadata] covers_*` */
  declaredTaskCount: number;
  declaredTasks: string[];
}

const SKILL_FOLDER_RE = /^skills\/([a-z0-9][a-z0-9_-]*)\/v([0-9]+)$/;
const SKILL_VERSION_SEGMENT_RE = /^([a-z0-9][a-z0-9_-]*)-v([0-9]+)$/;

/**
 * Maps a published Unity Catalog skill FQN (`<catalog>.<schema>.<name>-v<N>`)
 * to its repository/wheel folder (`skills/<name>/v<N>`), matching
 * `evals/harbor/harbor_job.py:skill_folder`. Already-normalized folder paths
 * pass through unchanged.
 */
export function ucSkillFqnToFolder(raw: string): string {
  const trimmed = raw.trim();
  if (SKILL_FOLDER_RE.test(trimmed)) return trimmed;
  const lastSegment = trimmed.split('.').pop()?.trim() ?? '';
  const match = SKILL_VERSION_SEGMENT_RE.exec(lastSegment);
  if (match) {
    return `skills/${match[1]}/v${match[2]}`;
  }
  return trimmed;
}

export function sanitizeCandidateArmName(rawName: string): string {
  const slug = rawName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-')
    .slice(0, 34);
  const candidate = slug ? `cand-${slug}`.slice(0, 40) : 'cand-part';
  return candidate === 'current' ? 'cand-current' : candidate;
}

/**
 * Builds the candidate arm spec matching both `server/actions/broker.ts`
 * (`EvalArmSpec`) and `evals/harbor/cap_harbor/arms.py` (`parse`).
 * `skills` and `mcp_servers` are comma-separated strings (never arrays), and
 * skill FQNs are converted to `skills/<name>/v<N>` wheel folders.
 */
export function buildCandidateArmSpec(target: MeasureCandidateTarget): EvalArmSpec {
  const name = sanitizeCandidateArmName(target.name);
  if (target.kind === 'model') {
    const val = target.candidateValue.trim();
    const model = val.includes('/') ? val : `anthropic/${val}`;
    return { name, model };
  }
  if (target.kind === 'mcp') {
    return { name, mcp_servers: target.candidateValue.trim() };
  }
  return { name, skills: ucSkillFqnToFolder(target.candidateValue) };
}

export interface MeasureProposeRequest {
  action_name: 'launch_eval_run';
  params: {
    job_key: EvalJobKey;
    suite: string;
    arms: EvalArmSpec[];
    attempts: number;
    n_concurrent: number;
  };
}

/**
 * Builds the exact JSON body sent to `POST /api/cc/actions/propose` (and
 * validated by `validatePrepareRequest` in `server/actions/broker.ts`).
 */
export function buildMeasureProposeRequest(opts: {
  target: MeasureCandidateTarget;
  jobKey: EvalJobKey;
  suite: string;
  attempts: number;
  nConcurrent: number;
}): MeasureProposeRequest {
  const armSpec = buildCandidateArmSpec(opts.target);
  return {
    action_name: 'launch_eval_run',
    params: {
      job_key: opts.jobKey,
      suite: opts.suite,
      arms: opts.jobKey === 'cap_harbor_codex' ? [] : [armSpec],
      attempts: opts.attempts,
      n_concurrent: opts.nConcurrent,
    },
  };
}

/**
 * Builds the 1-click CLI fallback command (`databricks jobs run-now`) using the
 * exact same arm spec (`skills` / `mcp_servers` as comma-separated strings, and
 * skill FQNs mapped to `skills/<name>/v<N>`).
 */
export function buildMeasureCliCommand(opts: {
  target: MeasureCandidateTarget;
  jobKey: EvalJobKey;
  selectedJobId: string | null;
  suite: string;
  attempts: number;
  nConcurrent: number;
}): string {
  const armSpec = buildCandidateArmSpec(opts.target);
  const jobIdPlaceholder = opts.selectedJobId ? Number(opts.selectedJobId) : '<job_id>';
  const jobParams: Record<string, string> = {
    suite: opts.suite,
    attempts: String(opts.attempts),
    n_concurrent: String(opts.nConcurrent),
    ...(opts.jobKey !== 'cap_harbor_codex' ? { arms: JSON.stringify([armSpec]) } : {}),
  };
  const jsonPayload = JSON.stringify({
    job_id: jobIdPlaceholder,
    job_parameters: jobParams,
  });
  return `databricks jobs run-now --json '${jsonPayload}' --no-wait`;
}
