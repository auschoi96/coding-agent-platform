import {
  matchesRequiredRule,
  protectedQuestions,
  studyTaskDraftMetrics,
  validateByoRuntimeIntake,
  validateByoRuntimePin,
} from './study-types';
import { MAX_EVAL_ATTEMPTS } from './action-types';
import {
  codexDefaults,
  nativeSetupError,
  ontologyRequested,
  requestedSkill,
  suggestInstalledSetup,
} from './studio-provision';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS, studioArmPinError } from './studio-arm-pins';
import {
  CONTROLLED_QUERY_NOTICE,
  RESTRICTED_SANDBOX_NOTICE,
  readerModelPolicyNotice,
  readerRequestCommand,
  type ReaderReview,
} from './studio-readers';
import type { StudySpecRevision, StudyDesign, StudyArmsPlan, StudyArmDraft } from './study-types';

export type DiscoveryState = 'checked' | 'unavailable' | 'partial';
type ReaderCheck = Omit<NonNullable<ReaderReview['preflight']>, 'run'>;
type ReaderInventory = Pick<
  ReaderReview,
  | 'state'
  | 'issue'
  | 'minutes'
  | 'seconds'
  | 'modelPolicy'
  | 'allowSyntheticNames'
  | 'protectedGrading'
  | 'restrictedSandbox'
  | 'controlledQuery'
  | 'broadMetastoreOwner'
  | 'visibility'
> & {
  preflight?: ReaderCheck;
  unverifiedCheck?: boolean;
};

const readerPolicyKey = /^(restricted[_-]?sandbox|controlled[_-]?query|(?:allow[_-]?)?synthetic[_-]?names)$/i;

export function validReaderPolicy(review: ReaderInventory) {
  const { restrictedSandbox, controlledQuery, allowSyntheticNames, broadMetastoreOwner } = review;
  return (
    [restrictedSandbox, controlledQuery, allowSyntheticNames, broadMetastoreOwner].every(
      (v) => v === undefined || v === true
    ) &&
    (!controlledQuery || restrictedSandbox === true) &&
    !(restrictedSandbox && allowSyntheticNames) &&
    !(restrictedSandbox && ['approved', 'available'].includes(review.state) && review.protectedGrading !== true) &&
    !(review.state === 'missing' && (restrictedSandbox || allowSyntheticNames)) &&
    !Object.keys(review).some(
      (key) =>
        !['restrictedSandbox', 'controlledQuery', 'allowSyntheticNames', 'broadMetastoreOwner'].includes(key) &&
        (readerPolicyKey.test(key) || /^broad_?metastore_?owner$/i.test(key))
    ) &&
    !Object.keys(review.preflight ?? {}).some((key) => readerPolicyKey.test(key))
  );
}

// Before sealing, the first-readout choice is still pending. Once sealed,
// require the pinned Codex/Astra High reader plan even for status-only replies.
export function controlledQueryStudy(study: StudyScope, review?: ReaderInventory | null) {
  const execution = study.purpose_brief?.execution;
  if (
    execution?.kind !== 'data' ||
    execution.verification !== 'live_workspace' ||
    execution.harness !== 'codex' ||
    !protectedQuestions(study.claims_matrix)
  )
    return false;
  if (!('study_lock_digest' in study && study.study_lock_digest))
    return (
      !review?.controlledQuery ||
      (study.claims_matrix?.measurement_mode === undefined &&
        !review.preflight &&
        ['available', 'expired'].includes(review.state))
    );
  const plan = study.arms_plan;
  return (
    study.claims_matrix?.measurement_mode === 'pilot' &&
    plan?.job_key === 'cap_harbor_codex' &&
    !!plan.arms?.[0]?.reader_pair &&
    !studioArmPinError(plan)
  );
}

export function validReaderVisibility(review: ReaderInventory, visibility: ReaderReview['visibility']) {
  if (!validReaderPolicy(review)) return false;
  if (review.restrictedSandbox) return visibility === 'hidden';
  return review.allowSyntheticNames ? visibility === 'hidden' || visibility === 'names_only' : visibility === undefined;
}

// The Job ID is needed by the launch controls only. Never pass the profile,
// identifiers, private probe details or free-form errors to the assistant.
export function readerInventory(review: ReaderInventory): ReaderInventory {
  const { state, issue, minutes, seconds, modelPolicy, preflight } = review;
  const result: ReaderInventory = { state, issue, minutes, seconds, modelPolicy };
  if (review.protectedGrading === true) result.protectedGrading = true;
  if (review.broadMetastoreOwner === true) result.broadMetastoreOwner = true;
  if (review.restrictedSandbox === true) result.restrictedSandbox = true;
  if (review.controlledQuery === true) result.controlledQuery = true;
  if (review.allowSyntheticNames === true) result.allowSyntheticNames = true;
  if (review.unverifiedCheck || !validReaderPolicy(review)) result.unverifiedCheck = true;
  if (review.visibility !== undefined || state === 'released') {
    if (validReaderVisibility(review, review.visibility)) result.visibility = review.visibility;
    else result.unverifiedCheck = true;
  }
  if (preflight) {
    const { state, seconds, issue, side, visibility } = preflight;
    result.preflight = { state, seconds, issue, side };
    if (review.controlledQuery && !issue && (side || state === 'blocked')) result.unverifiedCheck = true;
    if (visibility !== undefined || state === 'released') {
      if (validReaderVisibility(review, visibility)) result.preflight.visibility = visibility;
      else result.unverifiedCheck = true;
    }
  }
  return result;
}

export const readerDiagnosis = {
  sandbox_scope:
    'Studio could not verify the Sandbox restrictions. Ask an administrator to check restricted SQL, AI Gateway and denial of direct catalog API access. Confirm cleanup before proceeding.',
  metastore:
    'The built-in account users group owns this metastore. Every service principal inherits that authority, ' +
    'including any new reader here. Full reader access cannot isolate object definitions, even when SQL denies ' +
    'reads and only known names are allowed. Verify that a restricted execution path can enforce isolation, ' +
    'or ask an administrator to confirm narrow metastore ownership that excludes both readers. Then recheck reader access.',
  reader: 'A reader identity could not be verified.',
  membership:
    'Model group membership was not verified. Allow time for account and workspace changes to reach the SQL engine. Check the controller’s group manager role.',
  execution:
    'The execution check failed. Check the SQL engine, warehouse access and effective EXECUTE on the selected model.',
  credential: 'Check the controller’s permission to manage short-lived reader credentials.',
  identity: 'The active identity could not be verified. Check the assigned reader and its workspace access.',
  warehouse: 'Check that the dedicated reader group has CAN_USE on the evaluation warehouse.',
  model:
    'Ask an admin to verify the dedicated model group in this workspace, its execution permission and the kill switch. Use setup --study with this study ID to check the assignment.',
  tools: 'The required read-only Ontology tools could not be verified.',
  isolation: 'Studio could not verify that each reader sees only its assigned data.',
  metadata:
    'Known names were visible outside the approved scope or visibility differed between readers. Review metadata visibility with the data owner. This does not establish access to rows.',
  definition:
    'Studio could not rule out access to metadata beyond a known name. Check access to object definitions through SQL, catalog APIs and tools before retrying.',
  sql_definition:
    'SQL DESCRIBE succeeded for a restricted object. Read-only SQL permits this command even when reading rows is denied. Review inherited metadata access before retrying.',
  sql_columns:
    'The SQL information schema revealed restricted column metadata. Review which columns the reader can discover before retrying.',
  mcp_definition:
    'The MCP check could not confirm that restricted definitions were hidden. An Ontology lookup or search can return objects a reader cannot query. Review access through the tool before retrying.',
  access: 'The required data access could not be verified.',
  grader: 'Studio could not verify the protected reference. Check its version, approved table and question IDs.',
  approval: 'The approval is missing or no longer valid for this study.',
  cleanup: 'Removal of temporary access has not been verified.',
  timeout: 'The time limit was reached. Verify cleanup before continuing.',
  handoff: 'Studio could not confirm the access handoff. Check its status before retrying.',
} satisfies Record<NonNullable<ReaderReview['issue']>, string>;

// Only the service makes this finding. A metadata or definition failure by
// itself says nothing about who administers the metastore.
export function metastoreBlocked(review?: ReaderInventory | null) {
  return (
    [review, review?.preflight].some((r) => r?.state === 'blocked' && r.issue === 'metastore') ||
    (review?.broadMetastoreOwner === true &&
      !review.restrictedSandbox &&
      (review.state === 'approved' ||
        review.state === 'available' ||
        (review.state === 'missing' && !review.protectedGrading)))
  );
}

export function readerHoldMessage(review?: ReaderInventory | null, protectedStudy = false) {
  const states = [review, review?.preflight];
  if (states.some((r) => r?.state === 'attention' || r?.issue === 'cleanup'))
    return 'Cleanup is unverified. Ask an administrator to check temporary access before any further launch.';
  if (states.some((r) => r?.state === 'cleaning'))
    return 'Wait for temporary reader access to be removed and cleanup to be verified.';
  if (!metastoreBlocked(review)) return undefined;
  if (states.some((r) => r && ['preparing', 'checking', 'running'].includes(r.state)))
    return 'Reader activity is still in progress. Follow the current run through cleanup.';
  if (protectedStudy && !review?.restrictedSandbox)
    return (
      'The account users group owns this metastore. New readers inherit the same authority. This older registration cannot isolate object definitions. ' +
      'After confirming cleanup, keep the questions with eval reuse STUDY_ID --as NEW_ID. Prepare a fresh restricted Sandbox request with eval access NEW_ID --prepare-readers. Have an administrator register it, then review access and confirm each launch separately.'
    );
  return readerDiagnosis.metastore;
}

export function readerIssueMessage(issue: NonNullable<ReaderReview['issue']>, controlledQuery?: true) {
  return controlledQuery && issue === 'sandbox_scope'
    ? 'Studio could not verify the Sandbox restrictions. Check that agent commands have only AI Gateway access and that only the trusted runner can query approved tables. Confirm cleanup before proceeding.'
    : readerDiagnosis[issue];
}

export function readerDefinitionRecovery(study: StudyScope, review: ReaderInventory, issue: ReaderReview['issue']) {
  if (
    !issue ||
    !review.restrictedSandbox ||
    review.controlledQuery ||
    !controlledQueryStudy(study) ||
    !['definition', 'sql_definition', 'sql_columns', 'mcp_definition'].includes(issue)
  )
    return;
  return (
    'After confirming cleanup, keep this registration unchanged. Start a fresh study with eval reuse STUDY_ID --as NEW_ID, ' +
    'then prepare two existing readers with eval access NEW_ID --prepare-readers --controlled-query. ' +
    'Review the tool change with an administrator, approve access again and confirm each launch separately. ' +
    CONTROLLED_QUERY_NOTICE
  );
}

export function readerCheckMessage(check: ReaderCheck, controlledQuery?: true) {
  if (check.state === 'blocked' && check.issue === 'metastore') return readerDiagnosis.metastore;
  const status = {
    preparing: 'Preparing temporary reader and grader access for the known-answer check.',
    checking:
      'Checking both readers, isolation and grader access. Studio waits for the SQL engine to see new group membership. This can take several minutes.',
    running: 'The live access check is running.',
    cleaning: 'Removing temporary access from the known-answer check. Wait for confirmed cleanup.',
    released: 'Temporary access for the known-answer check was released.',
    blocked: 'The reader check failed.',
    attention: 'Cleanup needs administrator attention. Keep all launches on hold.',
  }[check.state];
  const side = check.side === 'current' ? 'Current data.' : check.side === 'modeled-data' ? 'Modeled data.' : '';
  return [status, side, check.issue && readerIssueMessage(check.issue, controlledQuery)].filter(Boolean).join(' ');
}

export interface StudioInventory {
  readers?: ReaderInventory;
  registry?: {
    state: DiscoveryState;
    matches: Array<{ name: string; tag: string; digest: string; accelerated: boolean }>;
  };
  installedSkills?: { state: DiscoveryState; paths: string[] };
  ontology?: { state: DiscoveryState; permitsReads: boolean };
  suites: {
    state: DiscoveryState;
    matches: Array<{
      name: string;
      taskCount: number;
      examples: string[];
      proofCount: number | null;
    }>;
  };
  runtime: {
    state: DiscoveryState;
    // Matching names are leads only. Never treat these as executable packages.
    matches: Array<{ kind: string; name: string }>;
  };
  published: {
    state: DiscoveryState;
    agents: Array<{ harness: 'claude-code' | 'codex'; model: string | null }>;
    // Offered services and verified routing metadata only. Empty arrays mean no destinations were verified.
    models?: Array<{ harness: 'codex'; service: string; destinations: string[]; fallbacks: string[] }>;
    skills: string[];
    tools: string[];
  };
}

export interface StudioExecution {
  kind: 'offline' | 'sdk' | 'factory' | 'tool' | 'skill' | 'workspace' | 'data';
  target?: string;
  verification: 'offline' | 'clean_install' | 'live_workspace';
  harness: 'claude-code' | 'codex';
}

export interface StudioReadiness {
  environmentChecks?: EnvironmentCheck[];
  suggestedPlan?: StudyArmsPlan;
  execution: StudioExecution;
  inventory: StudioInventory;
  canPrepare: boolean;
  blockers: string[];
  nextAction: string;
  taskCount: number;
  attempts: number | null;
  setups: number | null;
  trials: number | null;
  coverage: string;
}

type EnvironmentCheck = {
  role: 'Trial' | 'Runner' | 'Grader' | 'Both readers';
  resource: string;
  status: 'Review needed' | 'Configured' | 'Check at runtime' | 'Check released';
  detail: string;
};

// Derive dependencies from the proposed or saved setup. Only fixed labels
// enter chat. Never copy command arguments, object names or credentials.
function environmentChecks(
  study: StudyScope,
  execution: StudioExecution,
  inventory: StudioInventory,
  plan?: StudyArmsPlan | null
): EnvironmentCheck[] {
  const checks: EnvironmentCheck[] = [];
  const arms = plan?.arms ?? [];
  const paired = execution.kind === 'data' || arms.some((arm) => arm.reader_pair);
  const role = paired ? 'Both readers' : 'Trial';
  const components = !!plan && plan.shipped_components !== 'none';
  const configured =
    inventory.published.state === 'checked' && inventory.published.agents.some((a) => a.harness === execution.harness);
  checks.push({
    role,
    resource: 'Sandbox and model',
    status: configured ? 'Check at runtime' : 'Review needed',
    detail: configured
      ? 'Check the execution identity, Sandbox startup and selected model grants. Only an actual request proves inference.'
      : 'Confirm the selected harness and model are published. Check grants for the identity that runs the work.',
  });
  if (paired) {
    const readers = inventory.readers;
    const blocked = metastoreBlocked(readers);
    const ready =
      !blocked &&
      readers?.state === 'approved' &&
      !readers.unverifiedCheck &&
      !readers.issue &&
      !readers.preflight?.issue;
    const released = ready && readers.preflight?.state === 'released' && !readers.preflight.side;
    checks.push({
      role,
      resource: 'Warehouse and data isolation',
      status: released ? 'Check released' : ready ? 'Check at runtime' : 'Review needed',
      detail: blocked
        ? 'Metastore administration includes both readers. SQL read denials and the synthetic name exception cannot establish isolation of object definitions.'
        : readers?.controlledQuery
          ? released
            ? 'The controlled query and Sandbox checks reported hidden names and released access. This verifies setup only.'
            : 'Verify AI Gateway access only inside each Sandbox. The trusted runner must query only each reader’s approved tables. Check that restricted names, definitions and answers stay hidden.'
          : readers?.restrictedSandbox
            ? released
              ? 'The restricted Sandbox check reported hidden names and released access. This is setup evidence only. Account permissions outside the Sandbox can be broader.'
              : 'Verify restricted SQL and AI Gateway access inside each Sandbox, denial of direct catalog API access and hidden restricted names. The reader accounts can have wider permissions outside the Sandbox.'
            : readers?.allowSyntheticNames
              ? (released
                  ? readers.preflight?.visibility === 'names_only'
                    ? 'Both readers could confirm the same categories of known names.'
                    : 'Both readers were denied visibility of the checked names.'
                  : 'For synthetic inputs only, verify equivalent visibility of already-known names.') +
                ' Keep opposite-side data, definitions and the answer key inaccessible.'
              : 'Confirm SQL identity and warehouse use. Each reader must see only its assigned data and have no access to the reference.',
    });
  }
  if (
    paired ||
    execution.kind === 'tool' ||
    arms.some((arm) => arm.mcp_servers) ||
    (components && inventory.published.tools.length)
  ) {
    const named = arms.flatMap((arm) => arm.mcp_servers?.split(',').map((s) => s.trim()) ?? []);
    const needsTools = ontologyRequested(study) || arms.some((arm) => arm.mcp_tools);
    const declared = named.length > 0 && named.every((server) => inventory.published.tools.includes(server));
    checks.push({
      role,
      resource: 'MCP services',
      status:
        needsTools && inventory.ontology?.state === 'checked' && !inventory.ontology.permitsReads
          ? 'Review needed'
          : declared || (!named.length && components && inventory.published.tools.length && execution.kind !== 'tool')
            ? 'Configured'
            : 'Review needed',
      detail:
        paired && inventory.readers?.controlledQuery
          ? 'Verify read-only Ontology access separately for each reader. A successful query does not prove Ontology access.'
          : 'Verify the selected services and tool list from the Sandbox. Discovery alone cannot confirm a successful call or access to the underlying data.',
    });
  }
  if (execution.kind === 'sdk' || study.environment?.mode === 'custom_image' || arms.some((arm) => arm.runtime_image)) {
    const selected = arms.find((arm) => arm.runtime_image);
    const ready =
      selected &&
      inventory.registry?.matches.some((m) => m.accelerated && m.name + '@' + m.digest === selected.runtime_image);
    checks.push({
      role,
      resource: 'Runtime image and packages',
      status: ready ? 'Configured' : study.environment?.mode === 'custom_image' ? 'Check at runtime' : 'Review needed',
      detail:
        'Check the exact image digest, registry access and installed package versions. Check the control for an unintended copy.',
    });
  }
  if (
    execution.kind === 'skill' ||
    execution.kind === 'factory' ||
    arms.some((a) => a.skills || a.subagents_dir || a.command_argv_json) ||
    study.environment?.byo_runtime_pin ||
    (components && inventory.published.skills.length)
  ) {
    checks.push({
      role: 'Runner',
      resource: 'Workflow files and entry point',
      status: 'Check at runtime',
      detail:
        'Match the reviewed files, versions, driver and dependencies. Check execution separately from the output score.',
    });
  }
  if (!paired && (execution.verification !== 'offline' || execution.kind === 'workspace')) {
    checks.push({
      role: 'Trial',
      resource: execution.verification === 'clean_install' ? 'Clean installation' : 'Workspace access',
      status: 'Review needed',
      detail:
        'Identify the required resources and an approved live check. A local fixture cannot prove these operations.',
    });
  }
  checks.push({
    role: 'Grader',
    resource: protectedQuestions(study.claims_matrix) ? 'Protected reference and controls' : 'Acceptance checks',
    status: 'Check at runtime',
    detail: protectedQuestions(study.claims_matrix)
      ? 'Only the grader may read the reference. Verify the question IDs, version, controls and cleanup before measurement.'
      : 'Run the approved tests against references and plausible mistakes. Keep hidden checks separate from trial inputs.',
  });
  return checks;
}

export function parseStudioExecution(raw: unknown): StudioExecution {
  const invalid = () => new Error('Specify the workflow, how to test it and which agent to use.');
  if (typeof raw !== 'object' || !raw || Array.isArray(raw)) throw invalid();
  const data = raw as Record<string, unknown>;
  const { kind, target, verification, harness } = data;
  if (
    Object.keys(data).some((k) => !['kind', 'target', 'verification', 'harness'].includes(k)) ||
    (kind !== 'offline' &&
      kind !== 'sdk' &&
      kind !== 'factory' &&
      kind !== 'tool' &&
      kind !== 'skill' &&
      kind !== 'data' &&
      kind !== 'workspace') ||
    (kind === 'data' && verification !== 'live_workspace') ||
    (verification !== 'offline' && verification !== 'clean_install' && verification !== 'live_workspace') ||
    (harness !== 'claude-code' && harness !== 'codex')
  )
    throw invalid();
  if (
    target !== undefined &&
    (typeof target !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,79}$/u.test(target.trim()))
  )
    throw new Error('Use a short product or tool name, without a URL or a file path.');
  return { kind, verification, harness, ...(typeof target === 'string' ? { target: target.trim() } : {}) };
}

export type StudyScope = StudySpecRevision | StudyDesign;

export function unavailableStudioInventory(): StudioInventory {
  return {
    suites: { state: 'unavailable', matches: [] },
    runtime: { state: 'unavailable', matches: [] },
    published: { state: 'unavailable', agents: [], skills: [], tools: [] },
  };
}

// Old saved designs have no execution declaration. Prefer explicit requirements,
// but never allow an "offline" declaration to erase a conflicting acceptance test.
export function studioExecution(study: StudyScope): StudioExecution {
  return executionFor(study, false);
}

function executionFor(study: StudyScope, preparing: boolean): StudioExecution {
  const declared = study.purpose_brief?.execution;
  const rows = study.claims_matrix?.rows ?? [];
  const remaining =
    preparing && 'status' in study && study.status === 'card_locked'
      ? rows.filter((r) => r.origin === 'uploaded' && !r.proof_status)
      : rows;
  const subset = remaining.length > 0 && remaining.length < rows.length;
  let claims = study.value_card?.claims ?? [];
  let metrics = study.metrics ?? [];
  if (subset) {
    const covered = new Set(remaining.flatMap((r) => [r.claim_id, ...r.claims_covered]));
    const linked = new Set(remaining.flatMap((r) => studyTaskDraftMetrics(r, metrics) ?? []));
    claims = claims.filter((c) => covered.has(c.claim_id));
    metrics = metrics.filter((m) => linked.has(m));
  }
  const acceptance = [
    ...claims.flatMap((c) => [c.claim_text, c.ground_truth_ref]),
    ...metrics.map((m) => m.description),
    ...remaining.map((row) => row.prompt_goal),
  ].join('\n');
  const goal = [study.purpose_brief?.summary, 'subject' in study ? study.subject.subject_ref : ''].join(' ');
  const clean =
    /\b(?:clean|fresh|empty|isolated) (?:customer )?(?:install(?:ation)?|machine|environment|workspace|container)\b|\b(?:install|download|fetch) (?:all |its |the |project )?(?:dependencies|packages|wheels|libraries)\b|\b(?:pip|npm|pnpm) install\b|\b(?:execute|run) (?:the )?(?:documented |provided )?(?:shell |setup |installation )?commands?\b/i;
  const live =
    /\b(?:deploy(?:s|ed|ing)? (?:the |a |an )?(?:app|bundle|project|job|pipeline|to)|live (?:databricks|workspace|cluster|warehouse|api|service)|(?:use|query|call|access) (?:the |a )?(?:external api|sql warehouse|production database)|connect to (?:the |a )?(?:workspace|database)|(?:run|execute) (?:on|in) (?:a |the )?(?:databricks )?(?:cluster|workspace))\b/i;
  const verification =
    declared?.verification === 'live_workspace' || live.test(acceptance)
      ? 'live_workspace'
      : declared?.verification === 'clean_install' || clean.test(acceptance)
        ? 'clean_install'
        : 'offline';
  const inferred = /\bfactor(?:y|ies)\b/i.test(goal)
    ? 'factory'
    : /\bsdk\b/i.test(goal)
      ? 'sdk'
      : /\b(?:mcp|skill|tool)\b/i.test(goal)
        ? 'tool'
        : 'offline';
  const kind = declared?.kind && declared.kind !== 'offline' ? declared.kind : inferred;
  const harness = study.arms_plan
    ? study.arms_plan.job_key === 'cap_harbor_codex'
      ? 'codex'
      : 'claude-code'
    : (declared?.harness ?? (/\bcodex\b/i.test(goal) ? 'codex' : 'claude-code'));
  return { kind, verification, harness, ...(declared?.target ? { target: declared.target } : {}) };
}

// This is eligibility for the fixed Python task generator, never permission
// to launch a run or a restriction on manual benchmarks.
export function offlineBlocker(study: StudyScope): string | null {
  const { kind, verification } = executionFor(study, true);
  if (kind === 'data') {
    if (
      protectedQuestions(study.claims_matrix) &&
      study.purpose_brief?.execution?.verification === 'live_workspace' &&
      study.metrics?.length === 1 &&
      study.metrics[0].source === 'tests' &&
      study.metrics[0].name === 'answer_correct' &&
      study.metrics[0].kind === 'gating'
    )
      return null;
    return DATA_COMPARISON_BLOCKER;
  }
  if (verification === 'clean_install')
    return 'The offline tests cannot install dependencies or follow customer setup commands on a clean machine.';
  if (verification === 'live_workspace')
    return 'The offline tests cannot verify a deployment or call a live workspace.';
  if (study.claims_matrix?.rows.some((row) => !matchesRequiredRule(row, study.metrics ?? [])))
    return 'Review the pass rules in Step 5 before drafting test-backed cases. Each rule must match the required checks.';
  return null;
}

// The offline generator cannot substitute a simulated answer for paired access
// to live data. Use an enrolled reader pair and a verified benchmark.
const DATA_COMPARISON_BLOCKER = 'Design only until the separate data readers and a verified benchmark are ready.';

export function assessStudioReadiness(
  study: StudyScope,
  inventory: StudioInventory = unavailableStudioInventory()
): StudioReadiness {
  const execution = studioExecution(study);
  if (inventory.readers) {
    const readers = readerInventory(inventory.readers);
    if (readers.controlledQuery && !controlledQueryStudy(study, readers)) readers.unverifiedCheck = true;
    inventory = { ...inventory, readers };
  }
  const rows = study.claims_matrix?.rows ?? [];
  const taskCount = rows.length;
  const attempts = study.value_card?.planned_attempts ?? study.arms_plan?.attempts ?? null;
  const suggestedPlan = suggestInstalledSetup(study, inventory);
  const planned = study.arms_plan ?? suggestedPlan;
  const readersAssigned =
    execution.kind === 'data' && (inventory.readers?.state === 'available' || inventory.readers?.state === 'approved');
  const setups = planned ? 1 + planned.arms.length : readersAssigned ? 2 : null;
  const total = attempts && setups && taskCount ? taskCount * attempts * setups : null;
  const blocker = offlineBlocker(study);
  const reasons: string[] = [];
  const readers = execution.kind === 'data' || planned?.arms.some((a) => a.reader_pair) ? inventory.readers : undefined;
  const check = readers?.preflight;
  const blocked = metastoreBlocked(readers);
  function readerBlocker() {
    if (!readers) return;
    const hold = readerHoldMessage(readers, protectedQuestions(study.claims_matrix));
    if (hold) return hold;
    if (readers.restrictedSandbox && !protectedQuestions(study.claims_matrix))
      return 'Restricted Sandboxes require protected questions. Review the saved study and reader registration.';
    if (readers.unverifiedCheck)
      return 'The latest reader check could not be matched to a completed run. Review eval status and wait for confirmed cleanup before continuing.';
    if (readers.issue) {
      const recovery = readers.state === 'blocked' && readerDefinitionRecovery(study, readers, readers.issue);
      return [readerIssueMessage(readers.issue, readers.controlledQuery), recovery].filter(Boolean).join(' ');
    }
    if (readers.state === 'blocked') return 'Reader setup blocked the measurement. Review access before a new study.';
    if (check && (check.state !== 'released' || check.issue))
      return (
        readerCheckMessage(check, readers.controlledQuery) +
        (check.state === 'blocked'
          ? ' ' +
            (readerDefinitionRecovery(study, readers, check.issue) ??
              'Resolve the issue. Only after eval status confirms a failed run and cleanup, review and confirm eval known-answer again on the locked study.')
          : ' Measurement is on hold.')
      );
    return undefined;
  }
  const readerProblem = readerBlocker();
  if (readerProblem) reasons.push(readerProblem);
  if (blocker && !readersAssigned && !blocked) reasons.push(blocker);
  if (
    !blocked &&
    readersAssigned &&
    inventory.readers?.state === 'available' &&
    !protectedQuestions(study.claims_matrix)
  )
    reasons.push('Reader assignment found. Review the benchmark and access before measurement.');
  if (!taskCount) reasons.push('There are no cases to verify yet.');
  // Only the installed suite listing can identify the exact remaining batch.
  // AgentSetup and prepareMissingTests check every missing row and the batch limit.
  const locked = 'status' in study && study.status === 'card_locked';
  if (!locked && taskCount > 25) reasons.push('Automatic preparation supports up to 25 cases per batch.');
  if (study.environment?.mode !== 'default_ubuntu' || ('subject' in study && study.subject.byo_runtime))
    reasons.push('This environment needs its own verified tests.');
  const eligible = rows.filter(
    (r) => r.origin === 'uploaded' && !r.proof_status && studyTaskDraftMetrics(r, study.metrics)
  );
  if (taskCount && (locked ? !eligible.length : eligible.length !== taskCount))
    reasons.push('Some cases need existing files or a different verification method.');
  if (attempts && attempts > MAX_EVAL_ATTEMPTS)
    reasons.push(
      'The current runner supports at most ' + MAX_EVAL_ATTEMPTS + ' attempts per case. Choose a smaller count.'
    );
  // A live comparison cannot use generated offline tasks, including after access approval.
  const canPrepare = !blocker && !reasons.length;
  const hasRuntime = execution.kind === 'sdk' || execution.kind === 'factory';
  const target = execution.target || (execution.kind === 'factory' ? 'the factory' : 'the SDK');
  const setupError = study.arms_plan && studioSetupError(study, study.arms_plan);
  const needsRuntime = hasRuntime && (!planned || !!setupError);
  if (setupError) reasons.push(setupError);
  if (needsRuntime) {
    reasons.push(
      inventory.runtime.matches.length
        ? 'I found possible setup files, but haven’t verified a runnable version of ' + target + '.'
        : inventory.runtime.state === 'checked'
          ? 'I couldn’t find a verified setup for ' + target + ' in the study files.'
          : 'I couldn’t verify access to a runnable version of ' + target + '.'
    );
  }
  if (!planned && execution.kind !== 'data') reasons.push('The setups to compare have not been verified.');
  if (study.arms_plan && !study.arms_plan.baseline_only && hasRuntime && !needsRuntime)
    reasons.push('A runtime is specified. Version, execution and access still need verification.');
  if (ontologyRequested(study) && !suggestedPlan && !study.arms_plan)
    reasons.push(
      'I couldn’t confirm the three Unity Ontology read tools. Enabling all of Genie One would change this test.'
    );
  else if (
    execution.kind === 'tool' &&
    execution.target &&
    !ontologyRequested(study) &&
    !inventory.published.tools.includes(execution.target)
  )
    reasons.push('Access to the requested tool is unverified. A related tool is not interchangeable.');
  if (study.arms_plan && attempts !== study.arms_plan.attempts)
    reasons.push('The setup and the success criteria specify different attempt counts.');
  if (
    inventory.published.state === 'checked' &&
    !inventory.published.agents.some((a) => a.harness === execution.harness)
  )
    reasons.push('I couldn’t find the proposed agent in the published settings.');
  const suite = inventory.suites.matches.find((s) => study.claims_matrix?.suite_name?.endsWith('/' + s.name + '.yaml'));
  if (suite?.proofCount === null)
    reasons.push('I couldn’t confirm the installed verification records. Check the suite before continuing.');
  else if (suite && suite.proofCount !== suite.taskCount)
    reasons.push('The installed benchmark still needs verification.');
  function describeNextAction() {
    if (readerProblem) return readerProblem;
    if (execution.kind === 'data') {
      if (readers?.restrictedSandbox) {
        const notice = readers.controlledQuery ? CONTROLLED_QUERY_NOTICE : RESTRICTED_SANDBOX_NOTICE;
        if (readers.state === 'available')
          return 'Review the registered Sandbox restrictions and approve temporary access separately. ' + notice;
        if (readers.state === 'approved' && !check)
          return 'Confirm the model-free known-answer check to verify both Sandboxes and the grader. ' + notice;
        if (readers.controlledQuery && readers.state === 'approved' && check?.state === 'released')
          return (
            'Check the matching grader receipt in eval status before separately confirming measurement costs. ' + notice
          );
        if (readers.state === 'released')
          return (
            'Measurement access was released. Review the published results separately. Access checks do not score answers.' +
            (readers.controlledQuery ? ' ' + notice : '')
          );
      }
      if (readers?.state === 'approved' && (check || protectedQuestions(study.claims_matrix)))
        return check
          ? 'Reader access was released. Verify the matching known-answer result and grader receipt in eval status before reviewing measurement costs.'
          : 'Review the model-free known-answer check. It verifies live reader and grader access and removes added access before testing controls. Measurement requires separate confirmation.';
      if (readers?.state === 'available' && protectedQuestions(study.claims_matrix))
        return 'Review the readers, grader and expiry. Approve temporary access for the known-answer check and one measurement. Confirm each launch separately.';
      if (inventory.readers?.state === 'available')
        return 'Review the two assigned readers. Confirm the benchmark and scoring rules, then approve temporary access separately.';
      if (inventory.readers?.state === 'approved')
        return 'Temporary access is approved for one measurement. Launch and runtime checks are separate.';
      if (inventory.readers?.state === 'missing') {
        if ('study_lock_digest' in study && study.study_lock_digest)
          return 'Ask an administrator to check the original reader registration for this sealed plan.';
        if (readers?.protectedGrading && readers.broadMetastoreOwner && controlledQueryStudy(study))
          return (
            'Prepare two existing readers with ' +
            readerRequestCommand() +
            ' --controlled-query. Review the new registration, approve access and confirm each launch separately. ' +
            CONTROLLED_QUERY_NOTICE
          );
        if (readers?.protectedGrading && protectedQuestions(study.claims_matrix))
          return (
            'Prepare two existing readers with ' +
            readerRequestCommand() +
            '. New protected registrations default to restricted Sandboxes. Review the registration, access approval and launches separately. ' +
            RESTRICTED_SANDBOX_NOTICE
          );
        return (
          readerModelPolicyNotice(inventory.readers.modelPolicy) +
          ' Use /readers in terminal Studio or run ' +
          readerRequestCommand() +
          ' to inspect the two existing reader identities and prepare a private proposal for operator review. ' +
          'In the app, choose Download access request for an admin. Registration, access approval and launch are separate.'
        );
      }
      return 'Verify the benchmark version, matching facts, isolated readers and identical tools. Keep the independent answers private and available only to the grader.';
    }
    if (blocker) {
      if (suggestedPlan?.arms[0]?.runtime_image && execution.verification === 'clean_install')
        return 'I found a build image. Testing the customer’s installation still needs a separate clean environment. I can keep that goal or draft an output-only check.';
      return 'Keep this goal and supply a compatible test environment, or ask me for a narrower offline check. I’ll only change the goal if you choose to.';
    }
    if (setupError) return setupError;
    if (suggestedPlan)
      return 'I found a setup for this comparison. You can review it before locking. No evaluation has started.';
    if (!planned && ontologyRequested(study))
      return 'I need to confirm read-only Unity Ontology access before I can prepare this comparison.';
    if (!planned && execution.kind === 'skill') return 'Which installed skill name and version should I use?';
    if (needsRuntime && execution.kind === 'sdk') {
      if (inventory.registry?.state === 'partial')
        return 'I could only check part of the image registry. I’ll need a complete version match before selecting an image.';
      if (inventory.registry?.matches.length)
        return 'I found possible images but couldn’t select a single ready version. Tell me the exact SDK name and version.';
      if (inventory.registry?.state === 'unavailable')
        return 'I couldn’t check the image registry. Check access to image metadata or provide an approved package location.';
    }
    if (needsRuntime)
      return 'Ask your team for the approved package location, version and how to start ' + target + '.';
    if (reasons.length) return reasons[0];
    return 'status' in study && study.status === 'card_locked'
      ? 'The evaluation needs separate approval.'
      : 'Review the design before preparing tests. Running them requires separate approval.';
  }
  const nextAction = describeNextAction();
  const workTypes = new Set(rows.map((t) => t.work_type.toLowerCase().trim())).size;
  const coverage =
    taskCount +
    ' distinct ' +
    (taskCount === 1 ? 'case' : 'cases') +
    ' across ' +
    workTypes +
    ' ' +
    (workTypes === 1 ? 'type' : 'types') +
    ' of work. Repeating a case measures consistency, not broader coverage.';
  return {
    ...(suggestedPlan && { suggestedPlan }),
    environmentChecks: environmentChecks(study, execution, inventory, planned),
    execution,
    inventory,
    canPrepare,
    blockers: reasons,
    nextAction,
    taskCount,
    attempts,
    setups,
    trials: total,
    coverage,
  };
}

const toolName = /^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+){2}$/;
const packageName = (name: string) => name.toLowerCase().replace(/[ ._-]+/g, '-');

// Compare complete package identities. A comment, hash on another dependency,
// conflicting pin or a similar distribution name cannot establish a binding.
function lockedSdk(lock: string, name: string) {
  const entries = lock
    .replace(/\\[ \t]*\r?\n/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.split('#')[0].trim().split(/\s+/))
    .filter(([spec]) => packageName(spec.split('==')[0]) === name);
  if (entries.length !== 1) return null;
  const [spec, hash, ...extra] = entries[0];
  if (extra.length || !/^--hash=sha256:[0-9a-f]{64}$/i.test(hash ?? '')) return null;
  return { version: spec.split('==')[1], sha: hash.slice('--hash=sha256:'.length).toLowerCase() };
}

function requiresSdk(study: StudyScope, intent: StudioExecution): boolean {
  if (intent.kind !== 'factory') return intent.kind === 'sdk';
  if ('subject' in study && study.subject.byo_runtime?.runtime_kind === 'python_sdk') return true;
  const descriptions = [
    intent.target,
    study.purpose_brief?.summary,
    'subject' in study && study.subject.subject_ref,
    ...(study.purpose_brief?.citations?.filter((c) => c.source === 'Study intake').map((c) => c.ref) ?? []),
  ];
  return descriptions.some((text) => text && /(?:^|[^a-z0-9])sdk(?:$|[^a-z0-9])/i.test(text));
}

function matchesSdk(study: StudyScope, target: string | undefined, arm: StudyArmDraft): boolean {
  if (arm.agent !== 'command' || !('subject' in study) || !study.environment) return false;
  const intake = validateByoRuntimeIntake(study.subject.byo_runtime);
  const { byo_runtime_pin, mode, base_image } = study.environment;
  const checked = validateByoRuntimePin(byo_runtime_pin, mode, base_image);
  if (!intake.ok || !checked.ok) return false;
  const runtime = intake.value;
  const pin = checked.value;
  if (
    !pin.config_dir ||
    arm.command_config_dir !== pin.config_dir ||
    (runtime.agent_dir_ref.startsWith('/Volumes/') && runtime.agent_dir_ref !== pin.config_dir) ||
    arm.command_setup_requirements !== pin.setup_requirements_path ||
    arm.command_pip_find_links !== pin.pip_find_links_dir ||
    arm.command_argv_json?.trim() !== runtime.driver_argv_json ||
    JSON.stringify(arm.command_env_allowlist ?? []) !== JSON.stringify(runtime.env_allowlist ?? [])
  )
    return false;

  // Older BYO studies predate execution.target. Only a validated, unambiguous
  // intake pin can supply the missing distribution name.
  if (!target && !study.purpose_brief?.execution) {
    const locked = (runtime.setup_requirements_lock ?? '')
      .split(/\r?\n/)
      .map((line) => line.split('#')[0].trim())
      .filter((line) => line.includes('=='));
    target = runtime.sdk_package?.split('==')[0] ?? (locked.length === 1 ? locked[0].split('==')[0] : undefined);
  }
  if (!target) return false;
  const requested = target.replace(/(?:[- ]powered)?\s+factory$/i, '');
  const version = requested.match(/\s+v?(\d[\w.+-]*)$/i);
  const name = packageName(requested.slice(0, version?.index));
  const [pkg, release] = runtime.sdk_package?.split('==') ?? [];
  const intakePin = lockedSdk(runtime.setup_requirements_lock ?? '', name);
  const approved = pkg ? { version: release, sha: runtime.sdk_wheel_sha256 } : intakePin;
  if (!approved || (pkg && packageName(pkg) !== name) || (version && version[1] !== approved.version)) return false;
  if (runtime.setup_requirements_lock && (intakePin?.version !== approved.version || intakePin?.sha !== approved.sha))
    return false;
  if (pin.setup_requirements_path) {
    const actual = lockedSdk(pin.setup_requirements_lock ?? '', name);
    if (!actual || actual.version !== approved.version || actual.sha !== approved.sha) return false;
  }
  const wheels = pin.sdk_pins?.filter((p) => packageName(p.package_spec.split('==')[0]) === name) ?? [];
  return (
    (pin.strategy !== 'custom_image' && !wheels.length) ||
    (wheels.length === 1 &&
      wheels[0].package_spec.split('==')[1] === approved.version &&
      wheels[0].sha256 === approved.sha)
  );
}

// A proposed setup is a review aid. It cannot grant access, substitute a skill
// for an executable, or waive the broker's deployment and spend checks.
export function studioSetupError(study: StudyScope, plan: StudyArmsPlan): string | null {
  const declared = study.purpose_brief?.execution;
  if (declared?.kind === 'data' && !plan.arms?.[0]?.reader_pair) return DATA_COMPARISON_BLOCKER;
  const intent = studioExecution(study);
  const nativeError = nativeSetupError(study, plan);
  if (nativeError) return nativeError;
  const expected = declared?.harness === 'codex' ? 'cap_harbor_codex' : 'cap_harbor_regression';
  if (declared && plan.job_key !== expected) return 'Use the agent selected for this study.';
  if (plan.attempts > MAX_EVAL_ATTEMPTS)
    return 'The current runner allows up to ' + MAX_EVAL_ATTEMPTS + ' attempts per case.';
  if (plan.baseline_only) return null;
  const pair = plan.report_pair;
  const compared = pair ? plan.arms.filter((a) => a.name === pair.reference || a.name === pair.candidate) : plan.arms;
  const distinct = (matches: (a: StudyArmDraft) => boolean) =>
    pair ? compared.length === 2 && compared.filter(matches).length === 1 : compared.some(matches);
  const target = intent.target;
  if (ontologyRequested(study)) {
    return plan.shipped_components === 'none' &&
      plan.arms.length === 1 &&
      plan.arms[0].mcp_servers === STUDIO_MCP_SERVER &&
      plan.arms[0].mcp_tools === STUDIO_MCP_TOOLS
      ? null
      : 'Select only the Unity Ontology read tools on the second setup. The full Genie One service would also allow Genie answers.';
  }
  if (intent.kind === 'skill') {
    const arm = plan.arms[0];
    return plan.shipped_components === 'none' &&
      plan.arms.length === 1 &&
      Object.keys(arm).every((key) => ['name', 'skills', 'agent', 'model', 'kind'].includes(key)) &&
      (!arm.agent || arm.agent === intent.harness) &&
      (!arm.model || arm.model === plan.current_model) &&
      arm.kind !== 'command' &&
      requestedSkill(target, arm.skills)
      ? null
      : 'Use the requested versioned skill in one setup and exclude it from the control.';
  }
  if (declared?.kind === 'tool' && !target) return 'Enter the full tool service name before locking this comparison.';
  if (intent.kind === 'tool' && target) {
    const explicit = plan.shipped_components === 'none';
    if (
      !toolName.test(target) ||
      !explicit ||
      !distinct((a) => a.agent !== 'command' && !!a.mcp_servers?.split(',').some((s) => s.trim() === target))
    )
      return (
        'Use the exact reviewed tool name for ' + target + ' in one setup and explicitly exclude it from the other.'
      );
  }
  if (intent.kind === 'sdk' || intent.kind === 'factory') {
    const sdk = requiresSdk(study, intent);
    if (sdk && !distinct((arm) => !!arm.runtime_image || matchesSdk(study, target, arm)))
      return (
        'This comparison needs an executable setup for ' +
        (target ?? 'the requested SDK') +
        '. Match the SDK package, version and hash to the reviewed driver, configuration and runtime pins.'
      );
    if (!sdk && !distinct((a) => a.agent !== 'command' && !!a.subagents_dir?.trim()))
      return 'This factory comparison needs a distinct native subagent setup.';
  }
  return null;
}

// Suggest the isolated comparison only for an exact, unique service identity.
// Name fragments and a general service matching a specialized provider never qualify.
export function publishedToolComparison(
  study: StudySpecRevision,
  tools: readonly string[] | undefined,
  published?: StudioInventory['published']
): StudyArmsPlan | null {
  const intent = study.purpose_brief?.execution;
  const attempts = study.value_card?.planned_attempts;
  if (
    !intent ||
    intent.kind !== 'tool' ||
    !intent.target ||
    !attempts ||
    attempts > MAX_EVAL_ATTEMPTS ||
    study.arms_plan ||
    study.subject.byo_runtime ||
    study.value_card?.claims.every((c) => c.pre_registered_claim === 'baseline') ||
    !Array.isArray(tools)
  )
    return null;
  const name = intent.target;
  if (ontologyRequested(study)) return null;
  if (!toolName.test(name) || tools.filter((t) => t === name).length !== 1) return null;
  return {
    job_key: intent.harness === 'codex' ? 'cap_harbor_codex' : 'cap_harbor_regression',
    ...(intent.harness === 'codex' && codexDefaults(published)),
    attempts,
    n_concurrent: 2,
    shipped_components: 'none',
    arms: [{ name: 'with-tool', mcp_servers: name }],
  };
}

// Only a reviewed intake and the same pinned driver may populate an SDK setup.
// Discovery names or model-generated commands alone never supply this plan.
export function proposedSdkComparison(study: StudySpecRevision): StudyArmsPlan | null {
  const intent = study.purpose_brief?.execution;
  const runtime = study.subject.byo_runtime;
  const pin = study.environment?.byo_runtime_pin;
  const attempts = study.value_card?.planned_attempts;
  if (
    !intent ||
    intent.kind !== 'sdk' ||
    !intent.target ||
    !runtime ||
    !pin?.config_dir ||
    study.arms_plan ||
    study.status !== 'card_locked' ||
    !attempts ||
    attempts > MAX_EVAL_ATTEMPTS ||
    !study.value_card?.claims.some((c) => c.pre_registered_claim !== 'baseline')
  )
    return null;
  const candidate: StudyArmDraft = {
    name: 'with-sdk',
    kind: 'command',
    agent: 'command',
    command_argv_json: runtime.driver_argv_json,
    command_config_dir: pin.config_dir,
    ...(pin.setup_requirements_path ? { command_setup_requirements: pin.setup_requirements_path } : {}),
    ...(pin.pip_find_links_dir ? { command_pip_find_links: pin.pip_find_links_dir } : {}),
    ...(pin.claude_dropins_dir ? { claude_dropins_dir: pin.claude_dropins_dir } : {}),
    ...(runtime.env_allowlist?.length ? { command_env_allowlist: [...runtime.env_allowlist] } : {}),
  };
  const plan: StudyArmsPlan = {
    job_key: intent.harness === 'codex' ? 'cap_harbor_codex' : 'cap_harbor_regression',
    shipped_components: 'none',
    attempts,
    n_concurrent: 2,
    arms: [candidate],
  };
  return studioSetupError(study, plan) ? null : plan;
}
