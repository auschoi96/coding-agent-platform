import {
  MAX_EVAL_CANDIDATE_ARMS,
  type EvalArmSpec,
  type EvalJobKey,
  type EvalPreRegisteredClaim,
  type EvalSuiteRole,
  type SuiteLaunchSpec,
} from '../../../shared/action-types';
import type { BenchmarkSuiteSummary } from '../../../shared/benchmark-types';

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

export interface CodexModelCheckRow {
  shortName: string;
  isAdminOnly?: boolean;
  killed?: boolean;
  healthStatus?: 'live' | 'killed' | 'config_only' | 'uc_only' | 'unknown';
  live?: { apiTypes?: string[] } | null;
  listedInHarnesses?: string[];
}

/**
 * Positive check for Claude Code 2-arm candidate model services:
 * only live, non-admin, non-killed, non-unknown services whose Unity Catalog API types
 * include the Anthropic messages API (`anthropic/v1/messages`) are eligible Claude Code candidates.
 */
export function isClaudeCodeCandidateModelRow(row: CodexModelCheckRow): boolean {
  if (row.isAdminOnly || row.shortName === 'cap_assistant' || row.shortName === 'cap_judge') return false;
  if (row.killed || row.healthStatus === 'killed' || row.healthStatus === 'unknown') return false;
  const apis = row.live?.apiTypes ?? [];
  return apis.includes('anthropic/v1/messages');
}

/**
 * Returns true when a model service is NOT an Anthropic messages API candidate for Claude Code
 * (for example Codex `codex/v1/responses`, OpenAI chat completions, or services without Anthropic messages API).
 */
export function isCodexOnlyModelRow(row: CodexModelCheckRow): boolean {
  const apis = row.live?.apiTypes ?? [];
  if (apis.length > 0) {
    return !apis.includes('anthropic/v1/messages');
  }
  const harnesses = row.listedInHarnesses ?? [];
  if (harnesses.length > 0) {
    return !harnesses.includes('CODING_AGENT_CLAUDE_CODE');
  }
  return row.shortName === 'coding_codex';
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

export interface HarnessModelOption {
  fqn: string;
  shortName: string;
  pricingDestinationModel: string | null;
  isAdminOnly?: boolean;
}

export interface HarnessAgentDefaultsInput {
  agent: string;
  defaults: Record<string, string | undefined>;
  models?: string[];
}

export type InstalledHarnessDefaults = Partial<Record<EvalJobKey, string | null>>;

/**
 * Formats a model service FQN as Harbor's `<provider>/<catalog>.cap_gateway.<service>`
 * job parameter. Leaves already-prefixed values untouched.
 */
export function formatHarborModelParam(rawModel: string, jobKey: EvalJobKey = 'cap_harbor_regression'): string {
  const trimmed = rawModel.trim();
  if (!trimmed || trimmed.includes('/')) return trimmed;
  const provider = jobKey === 'cap_harbor_codex' ? 'openai' : 'anthropic';
  return `${provider}/${trimmed}`;
}

/**
 * Filters installed gateway model options strictly to non-admin models offered
 * by the selected harness in the applied `coding-agent-config.json`
 * (`HarnessAgentDefaultsInput.models`). Selecting an unlisted model would
 * silently fall back to `coding_default` at runtime (gap 77) and mislabel the
 * comparison.
 */
export function filterHarnessOfferedModels(opts: {
  jobKey: EvalJobKey;
  enabledAgents?: ReadonlyArray<HarnessAgentDefaultsInput>;
  modelOptions: ReadonlyArray<HarnessModelOption>;
}): HarnessModelOption[] {
  const nonAdmin = opts.modelOptions.filter(
    (m) => !m.isAdminOnly && m.shortName !== 'cap_assistant' && m.shortName !== 'cap_judge'
  );
  if (!opts.enabledAgents) return nonAdmin;
  const agentId = opts.jobKey === 'cap_harbor_codex' ? 'CODING_AGENT_CODEX' : 'CODING_AGENT_CLAUDE_CODE';
  const entry = opts.enabledAgents.find((a) => a.agent === agentId);
  if (!entry || !Array.isArray(entry.models)) return nonAdmin;
  const offered = new Set(
    entry.models
      .map((raw) => raw.trim())
      .filter(Boolean)
      .map((ref) => (ref.includes('/') ? ref.slice(ref.indexOf('/') + 1) : ref))
  );
  return nonAdmin.filter((m) => offered.has(m.fqn) || offered.has(m.shortName));
}

/**
 * Resolves the installed default model service FQN for a harness from the applied
 * `coding-agent-config.json` (as returned by `/api/cc/parts`), falling back to
 * `<catalog>.cap_gateway.coding_default` (Claude Code) or `coding_codex` (Codex)
 * only when no agent default is configured.
 */
export function resolveInstalledHarnessDefaultModel(opts: {
  jobKey: EvalJobKey;
  enabledAgents: ReadonlyArray<HarnessAgentDefaultsInput>;
  modelRows: ReadonlyArray<HarnessModelOption>;
  catalog: string;
}): { fqn: string; pricingDestinationModel: string | null } {
  const agentId = opts.jobKey === 'cap_harbor_codex' ? 'CODING_AGENT_CODEX' : 'CODING_AGENT_CLAUDE_CODE';
  const entry = opts.enabledAgents.find((a) => a.agent === agentId);
  const defs = entry?.defaults ?? {};
  const rawDefault =
    (typeof defs.default_model === 'string' && defs.default_model.trim()) ||
    (typeof defs.default === 'string' && defs.default.trim()) ||
    Object.values(defs)
      .find((d) => typeof d === 'string' && d.trim().length > 0)
      ?.trim() ||
    null;

  const isAdminModelRef = (ref: string): boolean => {
    const stripped = ref.includes('/') ? ref.slice(ref.indexOf('/') + 1) : ref;
    if (
      stripped === 'cap_assistant' ||
      stripped.endsWith('.cap_assistant') ||
      stripped === 'cap_judge' ||
      stripped.endsWith('.cap_judge')
    ) {
      return true;
    }
    const anyRow = opts.modelRows.find((r) => r.fqn === stripped || r.shortName === stripped);
    return Boolean(anyRow?.isAdminOnly);
  };

  const findRow = (ref: string | null): HarnessModelOption | undefined => {
    if (!ref) return undefined;
    const stripped = ref.includes('/') ? ref.slice(ref.indexOf('/') + 1) : ref;
    return opts.modelRows.find(
      (r) =>
        !r.isAdminOnly &&
        r.shortName !== 'cap_assistant' &&
        r.shortName !== 'cap_judge' &&
        (r.fqn === stripped || r.shortName === stripped)
    );
  };

  if (rawDefault && !isAdminModelRef(rawDefault)) {
    const matched = findRow(rawDefault);
    if (matched) {
      return { fqn: matched.fqn, pricingDestinationModel: matched.pricingDestinationModel };
    }
    const cleanCatalog = opts.catalog.trim();
    const normalized = rawDefault.includes('.')
      ? rawDefault
      : cleanCatalog
        ? `${cleanCatalog}.cap_gateway.${rawDefault}`
        : '';
    return { fqn: normalized, pricingDestinationModel: null };
  }

  const fallbackShort = opts.jobKey === 'cap_harbor_codex' ? 'coding_codex' : 'coding_default';
  const fallbackRow = findRow(fallbackShort);
  if (fallbackRow) {
    return { fqn: fallbackRow.fqn, pricingDestinationModel: fallbackRow.pricingDestinationModel };
  }
  const cleanCatalog = opts.catalog.trim();
  return {
    fqn: cleanCatalog ? `${cleanCatalog}.cap_gateway.${fallbackShort}` : '',
    pricingDestinationModel: null,
  };
}

/**
 * Human-readable labels naming BOTH arms' real model services (never hiding the
 * underlying model behind bare "current" / "candidate").
 */
export function describeArmModels(opts: {
  target: MeasureCandidateTarget;
  jobKey: EvalJobKey;
  currentModel: string | null | undefined;
}): { currentModelLabel: string; candidateModelLabel: string } {
  const currentNorm = opts.currentModel?.trim() || 'job default (coding_default)';
  if (opts.target.kind === 'model') {
    return {
      currentModelLabel: currentNorm,
      candidateModelLabel: opts.target.candidateValue.trim(),
    };
  }
  return {
    currentModelLabel: currentNorm,
    candidateModelLabel: `${currentNorm} + ${opts.target.kind} ${opts.target.name}`,
  };
}

/**
 * Builds the candidate arm spec matching both `server/actions/broker.ts`
 * (`EvalArmSpec`) and `evals/harbor/cap_harbor/arms.py` (`parse`).
 * `skills` and `mcp_servers` are comma-separated strings (never arrays), and
 * skill FQNs are converted to `skills/<name>/v<N>` wheel folders.
 */
export function buildCandidateArmSpec(
  target: MeasureCandidateTarget,
  jobKey: EvalJobKey = 'cap_harbor_regression'
): EvalArmSpec {
  const name = sanitizeCandidateArmName(target.name);
  if (target.kind === 'model') {
    const model = formatHarborModelParam(target.candidateValue, jobKey);
    return { name, model };
  }
  if (target.kind === 'mcp') {
    return { name, mcp_servers: target.candidateValue.trim() };
  }
  return { name, skills: ucSkillFqnToFolder(target.candidateValue) };
}

export function suiteRoleMismatchReason(suiteInfo: BenchmarkSuiteSummary | null, role: EvalSuiteRole): string | null {
  const profile = suiteInfo?.profile ?? null;
  if (profile?.raw_suite_role && !profile.suite_role) {
    return `Profile declares unrecognized suite_role "${profile.raw_suite_role}".`;
  }
  if (profile?.suite_role && profile.suite_role !== role) {
    return `Profile declares suite_role "${profile.raw_suite_role ?? profile.suite_role}", which cannot be tagged as "${role}".`;
  }
  if (role === 'value' && profile?.suite_role !== 'value') {
    return 'Value slot requires a suite whose .profile.yaml declares suite_role: value.';
  }
  return null;
}

export function filterSuitesForRole(
  suites: ReadonlyArray<BenchmarkSuiteSummary>,
  role: EvalSuiteRole,
  excludePaths: ReadonlySet<string> = new Set()
): BenchmarkSuiteSummary[] {
  return suites.filter((s) => !excludePaths.has(s.suitePath) && suiteRoleMismatchReason(s, role) === null);
}

export interface MeasureProposeRequest {
  action_name: 'launch_eval_run';
  params: {
    job_key: EvalJobKey;
    suite: string;
    suites?: SuiteLaunchSpec[];
    pre_registered_claim?: EvalPreRegisteredClaim;
    arms: EvalArmSpec[];
    attempts: number;
    n_concurrent: number;
    model?: string;
    variant?: string;
    reason?: string;
  };
}

export function makeUniqueCandidateArmName(rawName: string, existingNames: ReadonlySet<string>): string {
  const base = sanitizeCandidateArmName(rawName);
  if (!existingNames.has(base)) return base;
  for (let i = 2; i <= 99; i++) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (!existingNames.has(candidate)) return candidate;
  }
  return `${base.slice(0, 36)}-alt`;
}

export function validateCandidateArmSpecs(arms: ReadonlyArray<EvalArmSpec>): string | null {
  if (arms.length > MAX_EVAL_CANDIDATE_ARMS) {
    return `At most ${MAX_EVAL_CANDIDATE_ARMS} candidate arms are allowed (${1 + MAX_EVAL_CANDIDATE_ARMS} arms total including current).`;
  }
  const seen = new Set<string>();
  for (const arm of arms) {
    const clean = arm.name.trim();
    if (!clean || !/^[a-z][a-z0-9-]{0,39}$/.test(clean) || clean === 'current') {
      return `Invalid candidate arm name "${arm.name}". Use lowercase letters, digits, and hyphens (not "current").`;
    }
    if (seen.has(clean)) {
      return `Duplicate candidate arm name "${clean}". Give each candidate arm a distinct name.`;
    }
    seen.add(clean);
  }
  return null;
}

/**
 * Builds the exact JSON body sent to `POST /api/cc/actions/prepare` (and
 * validated by `validatePrepareRequest` in `server/actions/broker.ts`).
 */
export function buildMeasureProposeRequest(opts: {
  target: MeasureCandidateTarget;
  jobKey: EvalJobKey;
  suite: string;
  suites?: ReadonlyArray<SuiteLaunchSpec>;
  preRegisteredClaim?: EvalPreRegisteredClaim;
  attempts: number;
  nConcurrent: number;
  currentModel?: string | null;
  extraArms?: ReadonlyArray<EvalArmSpec>;
  variant?: string | null;
  reason?: string | null;
}): MeasureProposeRequest {
  const primaryArm = buildCandidateArmSpec(opts.target, opts.jobKey);
  const allArms = [primaryArm, ...(opts.extraArms ?? [])].slice(0, MAX_EVAL_CANDIDATE_ARMS);
  const formattedModel = opts.currentModel?.trim() ? formatHarborModelParam(opts.currentModel, opts.jobKey) : undefined;
  const groupSuites = opts.suites && opts.suites.length > 0 ? [...opts.suites] : undefined;
  const cleanVariant = opts.variant?.trim() || undefined;
  const cleanReason = opts.reason?.trim() || undefined;
  return {
    action_name: 'launch_eval_run',
    params: {
      job_key: opts.jobKey,
      suite: groupSuites ? groupSuites[0].suite : opts.suite,
      ...(groupSuites ? { suites: groupSuites } : {}),
      ...(groupSuites && opts.preRegisteredClaim ? { pre_registered_claim: opts.preRegisteredClaim } : {}),
      arms: opts.jobKey === 'cap_harbor_codex' ? [] : allArms,
      attempts: opts.attempts,
      n_concurrent: opts.nConcurrent,
      ...(formattedModel ? { model: formattedModel } : {}),
      ...(cleanVariant ? { variant: cleanVariant } : {}),
      ...(cleanReason ? { reason: cleanReason } : {}),
    },
  };
}

const CANONICAL_CLI_ROLE_ORDER: Record<SuiteLaunchSpec['role'], number> = {
  value: 0,
  guard: 1,
  diagnostic: 2,
};

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function resolveCliJobId(selectedJobId: string | null | undefined): number | string {
  const raw = typeof selectedJobId === 'string' ? selectedJobId.trim() : '';
  if (!/^\d+$/.test(raw)) return '<job_id>';
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : '<job_id>';
}

/**
 * Builds the 1-click CLI command(s) (`databricks jobs run-now`) using the
 * exact same arm spec (`skills` / `mcp_servers` as comma-separated strings, and
 * skill FQNs mapped to `skills/<name>/v<N>`), plus measurement-group parameters
 * when `suites` is non-empty, strict numeric `job_id` guarding, and POSIX
 * single-quote shell escaping.
 */
export function buildMeasureCliCommand(opts: {
  target: MeasureCandidateTarget;
  jobKey: EvalJobKey;
  selectedJobId: string | null;
  suite: string;
  suites?: ReadonlyArray<SuiteLaunchSpec>;
  preRegisteredClaim?: EvalPreRegisteredClaim;
  measurementGroupId?: string | null;
  attempts: number;
  nConcurrent: number;
  currentModel?: string | null;
  extraArms?: ReadonlyArray<EvalArmSpec>;
  variant?: string | null;
}): string {
  const primaryArm = buildCandidateArmSpec(opts.target, opts.jobKey);
  const allArms = [primaryArm, ...(opts.extraArms ?? [])].slice(0, MAX_EVAL_CANDIDATE_ARMS);
  const jobIdPlaceholder = resolveCliJobId(opts.selectedJobId);
  const formattedModel = opts.currentModel?.trim() ? formatHarborModelParam(opts.currentModel, opts.jobKey) : undefined;
  const cleanVariant = opts.variant?.trim() || undefined;
  const sharedParams: Record<string, string> = {
    ...(formattedModel ? { model: formattedModel } : {}),
    ...(cleanVariant ? { variant: cleanVariant } : {}),
    attempts: String(opts.attempts),
    n_concurrent: String(opts.nConcurrent),
    ...(opts.jobKey !== 'cap_harbor_codex' ? { arms: JSON.stringify(allArms) } : {}),
  };

  const renderOne = (jobParams: Record<string, string>): string => {
    const jsonPayload = JSON.stringify({
      job_id: jobIdPlaceholder,
      job_parameters: jobParams,
    });
    return `databricks jobs run-now --json ${shellSingleQuote(jsonPayload)} --no-wait`;
  };

  if (opts.suites && opts.suites.length > 0) {
    const orderedSuites = [...opts.suites].sort(
      (a, b) => CANONICAL_CLI_ROLE_ORDER[a.role] - CANONICAL_CLI_ROLE_ORDER[b.role]
    );
    const roster = Array.from(new Set(orderedSuites.map((s) => s.role))).join(',');
    const groupId = opts.measurementGroupId?.trim() || '<measurement_group_id>';
    const claim: EvalPreRegisteredClaim = opts.preRegisteredClaim ?? 'better';
    return orderedSuites
      .map((spec) =>
        renderOne({
          suite: spec.suite,
          ...sharedParams,
          measurement_group: groupId,
          measurement_group_roles: roster,
          suite_role: spec.role,
          launch_mode: 'measure_first',
          pre_registered_claim: claim,
        })
      )
      .join('\n');
  }

  return renderOne({
    suite: opts.suite,
    ...sharedParams,
  });
}
