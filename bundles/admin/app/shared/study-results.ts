// One Step 10 interpretation and aggregate JSON export for all clients.
// Callers supply the verified readout for a single visible study revision.
import { METRIC_NAME_RE } from './metric-spec-contract';
import { PILOT_LIMIT } from './study-calibration';
import { READER_ARM, STUDIO_MCP_TOOLS } from './studio-arm-pins';
import {
  READOUT_UNAVAILABLE,
  UNVERIFIED_READERS,
  isGenieService,
  mapReadoutResponseToLoadState,
  parseStudyReadoutResponse,
  projectReadoutRun,
  validReaderPlan,
} from './study-results-readout';
import {
  isSafeObservedName,
  primaryCasesMatch,
  validateBusinessOutcome,
  type StudyArmsPlan,
  type StudyObservedSetup,
  type StudyReadoutResponse,
  type StudyReadoutRun,
  type StudyRunEvidence,
  type StudySpecRevision,
} from './study-types';

export {
  UNVERIFIED_READERS,
  isGenieService,
  mapReadoutResponseToLoadState,
  parseStudyReadoutResponse,
  projectReadoutRun,
};

export const readoutPercent = (rate: number) => (100 * rate).toFixed(1) + '%';

export const SDK_EVIDENCE_NOTE =
  'These settings describe intended SDK availability. Package presence or absence and actual SDK use remain unverified.';

export const READER_EVIDENCE_NOTE =
  'Studio verified distinct data readers. Both setups had the same model service and the same three read-only Unity Ontology tools configured. A call alone cannot show which data came back or explain a score difference.';

export function isZeroWidthTie({ delta, low, high }: Pick<StudyRunEvidence, 'delta' | 'low' | 'high'>) {
  return delta === 0 && low === 0 && high === 0;
}

function matchedTasks(paired: StudyRunEvidence, current: StudyReadoutRun, candidate: StudyReadoutRun) {
  const tasks = paired.tasks;
  const currentVersions = new Map(current.evidence?.tasks.map((task) => [task.name, task.checksum]));
  const safeTasks = tasks.filter(
    ({ name, checksum }) => name.split('/').every(isSafeObservedName) && /^[a-f0-9]{64}$/.test(checksum)
  );
  const examples = safeTasks.flatMap(({ name, checksum, pairedOutcome: result }) => {
    if (!result) return [];
    const { currentPassed, currentTrials, passed, trials } = result;
    if (
      ![currentPassed, currentTrials, passed, trials].every(Number.isSafeInteger) ||
      currentTrials < 1 ||
      trials < 1 ||
      currentPassed < 0 ||
      passed < 0 ||
      currentPassed > currentTrials ||
      passed > trials
    )
      return [];
    if (current.evidence && currentVersions.get(name) !== checksum) return [];
    return [{ name, checksum, currentPassed, currentTrials, passed, trials }];
  });
  const sum = (get: (row: (typeof examples)[number]) => number) => examples.reduce((total, row) => total + get(row), 0);
  const currentTrials = sum((r) => r.currentTrials);
  const trials = sum((r) => r.trials);
  const verified =
    examples.length > 0 &&
    examples.length === tasks.length &&
    new Set(examples.map((row) => row.name)).size === examples.length &&
    currentTrials === current.observedSetup?.trials &&
    trials === candidate.observedSetup?.trials &&
    Math.abs(sum((row) => row.currentPassed / row.currentTrials) / examples.length - paired.baselineRate!) < 1e-12 &&
    Math.abs(sum((row) => row.passed / row.trials) / examples.length - paired.passRate!) < 1e-12;
  if (!verified) return { shared: safeTasks.filter((task) => currentVersions.get(task.name) === task.checksum) };
  return { examples, currentTrials, trials, currentPassed: sum((r) => r.currentPassed), passed: sum((r) => r.passed) };
}

function explainTie(matched: ReturnType<typeof matchedTasks>, suggestRetest: boolean) {
  const { examples } = matched;
  let observation = 'The averages tied. Individual task results could still differ.';
  if (examples) {
    const same = examples.every((r) => r.currentPassed / r.currentTrials === r.passed / r.trials);
    const scope = examples.length === 1 ? 'the only shared task' : `all ${examples.length} shared tasks`;
    observation = same
      ? `Pass rates matched on ${scope}. Current passed ${matched.currentPassed}/${matched.currentTrials} trials and the candidate passed ${matched.passed}/${matched.trials}.`
      : 'Gains on some tasks offset losses on others.';
  }
  const note = `${observation} This tie cannot tell us which setup is better or prove they are equivalent.`;
  return suggestRetest
    ? note + ' Retest both setups on more representative tasks where you expect a difference.'
    : note;
}

type ReadoutScope = Pick<StudySpecRevision, 'arms_plan' | 'revision_num'> &
  Partial<Pick<StudySpecRevision, 'claims_matrix'>>;

export function hasReaderPlan(plan: ReadoutScope['arms_plan']) {
  return !!plan && ('reader_pair' in plan || plan.arms?.some((arm) => 'reader_pair' in arm));
}

// A revision is the only reader attestation sent by the server. Check it on
// both sides, including an unscored first current run. Arm names alone cannot
// turn a legacy tool comparison into a data comparison (or vice versa).
function readerBinding(
  study: ReadoutScope,
  id: string,
  group: StudyReadoutRun[],
  current: StudyReadoutRun | undefined,
  comparison: StudyReadoutRun | undefined,
  paired: StudyRunEvidence | undefined
) {
  const plan = study.arms_plan;
  if (!plan || !hasReaderPlan(plan)) {
    return group.some((run) => run.observedSetup?.readerPairRevision !== undefined) ? 'invalid' : 'legacy';
  }
  if (!validReaderPlan(plan) || !isSafeObservedName(id)) return 'invalid';
  const modeledId = id + '-' + READER_ARM;
  const only = group[0];
  if (
    group.length === 1 &&
    [id, modeledId].includes(only.runId) &&
    only.verdict === 'incomplete' &&
    only.costUsd === null &&
    !only.observedSetup &&
    !only.evidence &&
    !only.pair &&
    !only.comparisonMetrics
  )
    return 'pending';
  const base = current?.observedSetup;
  const modeled = comparison?.observedSetup;
  if (
    !current ||
    !comparison ||
    comparison.runId !== modeledId ||
    !base ||
    !modeled ||
    base.harnessVersion !== modeled.harnessVersion ||
    base.policyDigestPrefix !== modeled.policyDigestPrefix ||
    base.mcpServers?.[0] !== modeled.mcpServers?.[0] ||
    modeled.noPriorBaseline ||
    (base.noPriorBaseline && (current.evidence || current.verdict !== 'incomplete'))
  )
    return 'invalid';
  for (const run of group) {
    const s = run.observedSetup;
    const ev = run.evidence;
    if (
      !s?.ontologyReadOnly ||
      s.readerPairRevision !== study.revision_num ||
      !s.harnessVersion ||
      !s.policyDigestPrefix ||
      s.harness !== (plan.job_key === 'cap_harbor_codex' ? 'codex' : 'claude-code') ||
      s.modelService !== plan.current_model?.split('/')[1] ||
      run.comparison !== id ||
      run.originalReference ||
      run.referenceAfterExclusion ||
      run.pair ||
      (ev &&
        (ev.revision !== study.revision_num ||
          ev.arm !== (run === current ? 'current' : READER_ARM) ||
          ev.unpinned ||
          ev.configDigest ||
          ev.requirementsDigest ||
          ev.wheelhouseDigest))
    )
      return 'invalid';
    // A narrative, table or download must not preserve a directional claim
    // when only a standalone score survives the gate checks.
    if (
      (run.comparisonMetrics?.length ||
        ev?.baselineRate != null ||
        ev?.delta != null ||
        ev?.low != null ||
        ev?.high != null ||
        ['safe', 'better', 'worse', 'no_breakage'].includes(run.verdict)) &&
      (run !== comparison ||
        !paired ||
        (current.evidence &&
          (current.evidence.passRate === null || Math.abs(current.evidence.passRate - paired.baselineRate!) > 1e-12)))
    )
      return 'invalid';
  }
  return 'paired';
}

export function comparisonEvidence(study: ReadoutScope, id: string, group: StudyReadoutRun[]) {
  const baseline = study.arms_plan?.baseline_only;
  const pair = study.arms_plan?.report_pair;
  const current = group.find((r) => r.runId === id);
  const others = group.filter((r) => r !== current);
  const comparison = !baseline && !pair && current && others.length === 1 ? others[0] : undefined;
  const ev = comparison?.evidence;
  const paired =
    ev &&
    current &&
    ev.arm !== 'current' &&
    ev.revision === study.revision_num &&
    comparison.runId === `${current.runId}-${ev.arm}` &&
    ['safe', 'better', 'worse', 'no_breakage', 'inconclusive'].includes(comparison.verdict) &&
    ((current.verdict === 'incomplete' && current.observedSetup?.noPriorBaseline && !current.evidence) ||
      (['safe', 'better', 'worse', 'no_breakage', 'inconclusive', 'measured', 'no_baseline'].includes(
        current.verdict
      ) &&
        current.evidence?.arm === 'current' &&
        current.evidence.suiteDigest === ev.suiteDigest &&
        current.evidence.revision === ev.revision)) &&
    current.observedSetup &&
    comparison.observedSetup &&
    group.length === 2 &&
    ev.baselineRate !== null &&
    ev.passRate !== null &&
    ev.delta !== null &&
    ev.passRate >= 0 &&
    ev.passRate <= 1 &&
    ev.baselineRate >= 0 &&
    ev.baselineRate <= 1 &&
    Math.abs(ev.passRate - ev.baselineRate - ev.delta) < 1e-8
      ? ev
      : undefined;
  const readers = readerBinding(study, id, group, current, comparison, paired);
  return { current, others, comparison, paired: readers === 'invalid' ? undefined : paired, readers };
}

// Group projected runs before interpreting configuration or tool evidence.
function measurements(study: ReadoutScope, runs: StudyReadoutRun[]) {
  const groups = new Map<string, StudyReadoutRun[]>();
  for (const run of runs) {
    if (!groups.has(run.comparison)) groups.set(run.comparison, []);
    groups.get(run.comparison)!.push(run);
  }
  return [...groups].map(([id, group]) => {
    const { current, others, comparison, paired, readers } = comparisonEvidence(study, id, group);
    const mcp = readers === 'legacy' && paired && current && comparison ? interpretMcp(current, comparison) : undefined;
    return { id, group, current, others, comparison, paired, mcp, readers };
  });
}

export function readoutMatchesReaders(study: ReadoutScope, runs: StudyReadoutRun[]) {
  if (!hasReaderPlan(study.arms_plan)) return runs.every((run) => run.observedSetup?.readerPairRevision === undefined);
  return measurements(study, runs.map(projectReadoutRun)).every(({ readers }) => readers !== 'invalid');
}

// Apply the same checks to a server read and a browser refresh, including the
// reader attestation on a current run that has no historical comparison.
export function resolveStudyReadout(raw: unknown, study: ReadoutScope & Pick<StudySpecRevision, 'study_id'>) {
  const parsed = parseStudyReadoutResponse(raw, study.study_id);
  if (parsed.state === 'partial') {
    if (parsed.runs.some((r) => r.evidence && r.evidence.revision !== study.revision_num))
      return { kind: 'query_failed', error: 'Study changed. Reload Studio before reviewing the evidence.' } as const;
    if (!readoutMatchesReaders(study, parsed.runs)) return { kind: 'query_failed', error: UNVERIFIED_READERS } as const;
  }
  return mapReadoutResponseToLoadState(parsed);
}

export function setupComparisons(study: StudySpecRevision, runs: StudyReadoutRun[]) {
  return measurements(study, runs.map(projectReadoutRun))
    .filter(({ readers }) => readers !== 'invalid')
    .map((measurement) => {
      const { current, comparison, paired, mcp } = measurement;
      const matched = paired && current && comparison ? matchedTasks(paired, current, comparison) : undefined;
      const tieNote =
        paired && isZeroWidthTie(paired) && comparison?.verdict === 'inconclusive' && matched
          ? explainTie(matched, !mcp || mcp.status === 'called')
          : undefined;
      return { ...measurement, matched, tieNote };
    });
}

// These labels also appear in plain terminal output. Never echo arbitrary gate or study text.
function setupLabel(name: string, fallback: string) {
  return isSafeObservedName(name) ? name : fallback;
}

function lockedPair(plan: StudyArmsPlan['report_pair'], run: StudyReadoutRun, runs: StudyReadoutRun[]) {
  const pair = run.pair;
  if (
    pair &&
    plan &&
    pair.reference === plan.reference &&
    pair.candidate === plan.candidate &&
    pair.candidateRun === run.runId &&
    runs.some((r) => r.comparison === run.comparison && r.runId === pair.referenceRun)
  )
    return pair;
  return undefined;
}

// Only summarize one measurement at a time. A result for another run must
// never become the headline for a run whose results are still pending.
export function measurementSummary(study: StudySpecRevision, runs: StudyReadoutRun[], focusRun?: string) {
  const id = focusRun ?? runs[0]?.comparison;
  const [measurement] = measurements(study, runs.filter((r) => r.comparison === id).map(projectReadoutRun));
  if (!id || !measurement) return 'No matching measurement is available yet.';
  return summarizeMeasurement(study, measurement);
}

function summarizeMeasurement(study: ReadoutScope, measurement: ReturnType<typeof measurements>[number]) {
  const summary = describeMeasurement(study, measurement);
  return study.claims_matrix?.measurement_mode === 'pilot' ? summary + ' ' + PILOT_LIMIT : summary;
}

function describeMeasurement(study: ReadoutScope, measurement: ReturnType<typeof measurements>[number]) {
  const { group, current, comparison, paired, mcp, readers } = measurement;
  if (readers === 'invalid') return UNVERIFIED_READERS;
  if (readers === 'pending') return 'Both reader results are needed before comparing current and modeled data.';
  if (group.some((r) => r.integrityReview === true))
    return (
      (study.arms_plan?.report_pair ? 'The requested direct comparison is unavailable. ' : '') +
      'An integrity review is pending. Open the measurement in Evals and review the flagged attempts before interpreting scores. A flag alone does not establish a violation.'
    );
  const startup = group.find((r) => r.observedSetup?.startupFailure);
  if (startup?.observedSetup?.startupFailure) {
    const cause =
      startup.observedSetup.startupFailure === 'ontology_discovery'
        ? 'The runner couldn’t verify the required Unity Ontology tools.'
        : 'Sandbox setup failed before the agent started.';
    return cause + (group.length === 1 ? ' This setup has no score.' : ' This setup has no score to compare.');
  }
  if (study.arms_plan?.baseline_only) {
    const ev = current?.evidence;
    if (
      current &&
      ['measured', 'no_baseline'].includes(current.verdict) &&
      ev?.revision === study.revision_num &&
      ev.arm === 'current' &&
      ev.passRate !== null &&
      ev.passRate >= 0 &&
      ev.passRate <= 1 &&
      ev.tasks.length
    ) {
      const reference = current.originalReference
        ? ' This is the original reference. The accepted baseline is separate.'
        : current.referenceAfterExclusion
          ? ' This is the earliest eligible result. Earlier evidence is unavailable or ineligible.'
          : '';
      return `Your current setup averaged a ${readoutPercent(ev.passRate)} pass rate across ${ev.tasks.length} observed ${ev.tasks.length === 1 ? 'task' : 'tasks'}.${reference}`;
    }
    return 'This run has no verified starting score. Check the coverage and run status.';
  }
  if (study.arms_plan?.report_pair) {
    const plan = study.arms_plan.report_pair;
    const result = group.find((run) => lockedPair(plan, run, group))?.pair;
    if (result) {
      return `${setupLabel(plan.reference, 'Reference')} vs. ${setupLabel(plan.candidate, 'candidate')} · ${result.verdict.split('_').join(' ')} across ${result.tasks} matched tasks.`;
    }
    return 'The requested direct comparison is unavailable. A comparison against the current setup answers a different question.';
  }
  if (!paired || !comparison || !current)
    return 'Review each measured setup. There is no single verified comparison to summarize.';
  const uncertainty = comparison.verdict === 'inconclusive' ? ' The comparison is inconclusive.' : '';
  if (readers === 'paired') {
    const change =
      paired.delta === 0
        ? 'The pass rates tied.'
        : `The difference was ${paired.delta! > 0 ? '+' : ''}${(100 * paired.delta!).toFixed(1)} percentage points.`;
    return `Mean task pass rates were ${readoutPercent(paired.baselineRate!)} with the current data reader and ${readoutPercent(paired.passRate!)} with the modeled data reader. ${change}${uncertainty}`;
  }
  const caveat = mcp && mcp.status !== 'called' ? ' ' + mcp.summary : '';
  if (paired.delta === 0) return `Both setups averaged ${readoutPercent(paired.passRate!)}.${uncertainty}${caveat}`;
  const direction = paired.delta! > 0 ? 'higher' : 'lower';
  return `${setupLabel(paired.arm, 'The candidate')} averaged ${readoutPercent(paired.passRate!)}, ${(100 * Math.abs(paired.delta!)).toFixed(1)} percentage points ${direction} than the current setup (${readoutPercent(paired.baselineRate!)}).${uncertainty}${caveat}`;
}

export function startupFailureNote(s: StudyObservedSetup) {
  const next =
    s.startupFailure === 'ontology_discovery'
      ? 'Verify that the trial identity can discover all three Unity Ontology tools before retesting.'
      : 'Check sandbox startup for this setup before retesting.';
  const count =
    s.trials === 1 ? 'The only recorded attempt' : 'All ' + s.trials + ' recorded attempts, including any retries,';
  return count + ' stopped before the agent started. ' + next;
}

const ontologyTools = new Set(STUDIO_MCP_TOOLS.split(','));

interface McpInterpretation {
  status: 'called' | 'unverified' | 'discovery_only' | 'unused';
  summary: string;
  guidance: string;
}

// Interpret only the isolated candidate in an already verified comparison.
// usedTrials covers every MCP service, including unrelated ones.
function interpretMcp(current: StudyReadoutRun, candidate: StudyReadoutRun): McpInterpretation | undefined {
  const base = current.observedSetup;
  const setup = candidate.observedSetup;
  if (
    !base ||
    !setup ||
    current.originalReference ||
    current.referenceAfterExclusion ||
    candidate.originalReference ||
    candidate.referenceAfterExclusion ||
    base.startupFailure ||
    setup.startupFailure ||
    base.absentSdkPackage ||
    base.mcpServers?.length !== 0 ||
    setup.mcpServers?.length !== 1 ||
    base.skills?.length !== 0 ||
    setup.skills?.length !== 0 ||
    base.harness !== setup.harness ||
    base.harnessVersion !== setup.harnessVersion ||
    base.modelService !== setup.modelService
  )
    return;

  const server = setup.mcpServers[0];
  const ontology = setup.ontologyReadOnly;
  const capability = ontology ? 'Unity Ontology' : isGenieService(server) ? 'Genie One' : server;
  const usage = setup.mcpUsage;
  const services =
    usage?.services.filter((s) => (isGenieService(server) ? isGenieService(s.name) : s.name === server)) ?? [];
  const tools = services.flatMap((s) => s.tools);
  const discovery = ontology && tools.some((t) => t.name === 'ontology_list_domains');
  const lookup = ontology && tools.some((t) => t.name === 'ontology_search' || t.name === 'ontology_get_asset_info');
  const coverage = usage
    ? `Tool records cover ${usage.knownTrials} of ${setup.trials} candidate trials.`
    : 'Complete tool records are unavailable.';
  const complete = usage?.knownTrials === setup.trials;
  if (lookup || (!ontology && tools.length)) {
    return {
      status: 'called',
      summary: lookup ? 'Unity Ontology search or asset lookup was recorded.' : `The candidate called ${capability}.`,
      guidance: (complete ? '' : coverage + ' ') + 'A call does not confirm a successful answer.',
    };
  }
  if (!complete) {
    return {
      status: 'unverified',
      summary: discovery
        ? 'The candidate requested Unity Ontology domains. Search and asset lookup remain unverified.'
        : `The candidate’s use of ${capability} is unverified.`,
      guidance:
        `${coverage} Check tool logging before drawing conclusions about use.` +
        (discovery ? ' A call does not confirm a successful answer.' : ''),
    };
  }
  const limit = discovery
    ? 'Domain discovery alone cannot confirm a successful answer or show whether lookup helps.'
    : 'Tool records are complete. The scores cannot show whether using this tool helps.';
  const need = ontology ? 'a lookup' : 'the tool';
  return {
    status: discovery ? 'discovery_only' : 'unused',
    summary: discovery
      ? 'Unity Ontology calls were limited to domain discovery. No search or asset lookup was recorded.'
      : `${capability} was configured but unused (0 of ${setup.trials} candidate ${setup.trials === 1 ? 'trial' : 'trials'}).`,
    guidance: `${limit} Check the tasks for locally supplied definitions or offline-only instructions. Retest both setups on tasks that need ${need} and verify the calls.`,
  };
}

// A tool list records distinct names per trial. Only a service containing exclusively
// ontology tools gives a deduplicated trial count across those tools.
export function ontologyUsage(setup: StudyObservedSetup) {
  const usage = setup.mcpUsage;
  if (!usage) return 'Unity Ontology calls unknown. No complete tool records.';
  const services = usage.services.filter((s) => isGenieService(s.name));
  const tools = services.flatMap((s) => s.tools.filter((t) => ontologyTools.has(t.name)));
  const trials = tools.length ? services[0].trials : 0;
  const counts =
    tools.length && (services.length > 1 || tools.length !== services[0].tools.length)
      ? 'Unity Ontology calls by tool · ' +
        tools.map((t) => `${t.name} in ${t.trials} ${t.trials === 1 ? 'trial' : 'trials'}`).join(', ') +
        '. Trial counts can overlap.'
      : `Unity Ontology calls recorded in ${trials} of ${usage.knownTrials} trials with tool records.`;
  if (!setup.readerPairRevision) return counts;
  const partial = usage.knownTrials < setup.trials;
  const lookup = tools.some((tool) => tool.name === 'ontology_search' || tool.name === 'ontology_get_asset_info');
  const activity = lookup
    ? 'Unity Ontology search or asset lookup was recorded.'
    : (tools.length ? 'Domain discovery was recorded. ' : '') +
      (partial
        ? 'Search and asset lookup remain unverified.'
        : 'No Unity Ontology search or asset lookup was recorded.');
  return (
    counts + ' ' + activity + (partial ? ` Tool records cover ${usage.knownTrials} of ${setup.trials} trials.` : '')
  );
}

// The readout has already passed the server's lock checks and the shared parser.
// Keep the download a separate allowlist even if the API gains more fields.
const exportUnit = (unit: string | null) =>
  unit && unit.length <= 16 && /^[\p{L}\p{N}%$€£¥°µ_ -]+(?:\/(?:s|ms|min|hr|day|task|trial|request|run))?$/u.test(unit)
    ? unit
    : null;
const exportVerdicts = new Set([
  'measured',
  'no_baseline',
  'safe',
  'better',
  'worse',
  'no_breakage',
  'inconclusive',
  'broken',
  'incomplete',
  'not_tested',
  'sandbox_void',
]);

function pairMetricV1(m: NonNullable<StudyReadoutRun['pair']>['metrics'][number]) {
  const usable = m.n_tasks > 0 && m.delta !== null;
  return {
    name: m.metric_name,
    unit: exportUnit(m.unit),
    direction: m.direction,
    baselineMean: usable ? m.baseline_mean : null,
    candidateMean: usable ? m.arm_mean : null,
    delta: usable ? m.delta : null,
    low: usable && m.ci_status === 'ok' ? m.ci_low : null,
    high: usable && m.ci_status === 'ok' ? m.ci_high : null,
    ciStatus: m.ci_status,
    tasks: m.n_tasks,
    baselineTrials: m.baseline_trials,
    candidateTrials: m.cand_trials,
  };
}

type ReadoutState = ReturnType<typeof mapReadoutResponseToLoadState> | { kind: 'loading' | 'unavailable' };
type ReportStudy = ReadoutScope &
  Partial<Pick<StudySpecRevision, 'value_card'>> &
  Pick<StudySpecRevision, 'study_id' | 'status' | 'study_lock_digest' | 'value_card_digest' | 'metrics'>;

type AcceptedCounts = { passed: number; trials: number };

// Compute the customer's primary measure from verified task evidence. Keep
// diagnostic cases in the gate, but never let them change this denominator.
function businessReadout(study: ReportStudy, group: ReturnType<typeof measurements>[number]) {
  const outcome = validateBusinessOutcome(study.value_card?.business_outcome);
  const matrix = study.claims_matrix;
  const plan = study.arms_plan;
  const { current, comparison, paired } = group;
  if (
    !outcome ||
    !matrix?.sealed_suite_digest ||
    !primaryCasesMatch(outcome, matrix) ||
    !plan ||
    !current ||
    !current.observedSetup ||
    plan.report_pair ||
    plan.attempts !== study.value_card?.planned_attempts ||
    !Number.isSafeInteger(plan.attempts) ||
    plan.attempts < 1 ||
    group.readers === 'pending' ||
    group.readers === 'invalid'
  )
    return;
  const primary = new Set(outcome.primary_cases);
  const expected = new Set(matrix.rows.map((row) => row.task_slug));
  const validTrials = (count: AcceptedCounts) =>
    count.trials === plan.attempts &&
    Number.isSafeInteger(count.passed) &&
    count.passed >= 0 &&
    count.passed <= count.trials;
  const rows: { name: string; left: AcceptedCounts; right?: AcceptedCounts }[] = [];
  if (plan.baseline_only) {
    const ev = current.evidence;
    if (
      !ev ||
      !ev.runtimeDigest ||
      ev.unpinned ||
      ev.arm !== 'current' ||
      ev.suiteDigest !== matrix.sealed_suite_digest ||
      !['measured', 'no_baseline'].includes(current.verdict) ||
      group.group.length !== 1 ||
      plan.arms.length ||
      ev.passRate === null ||
      !Number.isFinite(ev.passRate)
    )
      return;
    for (const task of ev.tasks) {
      if (
        !task.standaloneOutcome ||
        !validTrials(task.standaloneOutcome) ||
        !/^[a-f0-9]{64}$/.test(task.checksum) ||
        !task.name.split('/').every(isSafeObservedName)
      )
        return;
      rows.push({ name: task.name, left: task.standaloneOutcome });
    }
    if (
      !rows.length ||
      rows.length * plan.attempts !== current.observedSetup.trials ||
      Math.abs(rows.reduce((n, t) => n + t.left.passed, 0) / current.observedSetup.trials - ev.passRate) > 1e-12
    )
      return;
  } else {
    if (
      !comparison ||
      !paired ||
      paired.unpinned ||
      !paired.runtimeDigest ||
      paired.suiteDigest !== matrix.sealed_suite_digest ||
      plan.arms.length !== 1 ||
      plan.arms[0].name !== paired.arm ||
      current.evidence?.unpinned
    )
      return;
    const { examples } = matchedTasks(paired, current, comparison);
    if (!examples) return;
    for (const t of examples) {
      const left = { passed: t.currentPassed, trials: t.currentTrials };
      const right = { passed: t.passed, trials: t.trials };
      if (!validTrials(left) || !validTrials(right)) return;
      rows.push({ name: t.name, left, right });
    }
  }
  const seen = new Set<string>();
  let accepted = 0,
    candidateAccepted = 0,
    higher = 0,
    lower = 0;
  for (const entry of rows) {
    const parts = entry.name.split('/');
    const slug = parts[parts.length - 1];
    if (parts.length > 2 || seen.has(slug) || !expected.has(slug)) return;
    seen.add(slug);
    if (!primary.has(slug)) continue;
    accepted += entry.left.passed;
    if (entry.right) {
      candidateAccepted += entry.right.passed;
      if (entry.right.passed > entry.left.passed) higher++;
      if (entry.right.passed < entry.left.passed) lower++;
    }
  }
  if (seen.size !== expected.size) return;
  const attempts = primary.size * plan.attempts;
  const otherCases = seen.size - primary.size;
  const targetPercent = outcome.target_percent ?? null;
  function side(count: number, cost: number | null) {
    return {
      accepted: count,
      attempts,
      rate: count / attempts,
      meetsTarget: targetPercent === null ? null : count * 100 >= targetPercent * attempts,
      // A whole-run cost cannot be allocated to a subset of business work.
      modelCostPerAcceptanceUsd:
        !otherCases && count > 0 && cost !== null && Number.isFinite(cost) && cost >= 0 ? cost / count : null,
    };
  }
  return {
    measure: outcome.measure,
    unit: outcome.unit,
    primaryCases: primary.size,
    otherCases,
    targetPercent,
    current: side(accepted, current.costUsd),
    candidate: comparison ? side(candidateAccepted, comparison.costUsd) : null,
    deltaPoints: comparison ? ((candidateAccepted - accepted) * 100) / attempts : null,
    higher: comparison ? higher : null,
    lower: comparison ? lower : null,
    tied: comparison ? primary.size - higher - lower : null,
  };
}

function projectStudyReport(study: ReportStudy, state: ReadoutState) {
  if (
    state.kind !== 'partial' ||
    !state.runs.length ||
    !Number.isSafeInteger(study.revision_num) ||
    study.revision_num < 1 ||
    !study.study_lock_digest ||
    !study.value_card_digest ||
    !['study_locked', 'calibrated', 'running', 'completed'].includes(study.status) ||
    state.runs.some(
      (r) => !/^[\w.:-]{1,128}$/.test(r.runId) || (r.evidence && r.evidence.revision !== study.revision_num)
    )
  )
    return null;

  const metrics = (study.metrics ?? [])
    .filter((m) => METRIC_NAME_RE.test(m.name))
    .map(({ name, unit, direction }) => ({ name, unit: exportUnit(unit), direction }));
  const plan = study.arms_plan?.report_pair;
  const baselineOnly = study.arms_plan?.baseline_only;
  const runIds = new Set(state.runs.map((r) => r.runId));
  const runs = state.runs.map(projectReadoutRun);
  const groups = measurements(study, runs);
  if (groups.some((g) => g.readers === 'invalid')) return null;
  const latest = groups[0];
  if (groups.every((g) => g.readers === 'pending')) return { latest, results: null };
  const mcpByCandidate = new Map(groups.map(({ comparison, mcp }) => [comparison, mcp]));
  const businessOutcome = businessReadout(study, latest);
  const results = {
    version: 1 as const,
    ...(businessOutcome && { businessOutcome }),
    revision: study.revision_num,
    ...(study.claims_matrix?.measurement_mode === 'pilot' && {
      measurementMode: 'pilot' as const,
      limitations: PILOT_LIMIT,
      consistencyChecked: false,
      eligibleForPromotion: false,
    }),
    ...(groups.some((g) => g.readers === 'paired') && { readerComparison: READER_EVIDENCE_NOTE }),
    metrics,
    runs: runs.map((run) => {
      const ev = ['broken', 'incomplete', 'not_tested', 'sandbox_void'].includes(run.verdict.toLowerCase())
        ? undefined
        : run.evidence;
      const current = ev?.arm === 'current';
      const reference =
        baselineOnly && current && ev.passRate != null && (run.originalReference || run.referenceAfterExclusion);
      const p = lockedPair(plan, run, runs);
      const mcp = mcpByCandidate.get(run);
      return {
        runId: run.runId,
        ...(run.observedSetup && { observedSetup: run.observedSetup }),
        ...(run.observedSetup?.readerPairRevision && {
          dataSetup: run.runId === run.comparison ? 'Current data' : 'Modeled data',
        }),
        ...(mcp && { mcpInterpretation: mcp }),
        currentRunId: runIds.has(run.comparison) ? run.comparison : null,
        verdict: exportVerdicts.has(run.verdict) ? run.verdict : null,
        costUsd: run.costUsd,
        evidence: ev
          ? {
              observedTasks: ev.tasks.length,
              passRate: ev.passRate,
              baselineRate: current || baselineOnly ? null : ev.baselineRate,
              delta: current || baselineOnly ? null : ev.delta,
              low: current || baselineOnly ? null : ev.low,
              high: current || baselineOnly ? null : ev.high,
            }
          : null,
        originalReference: Boolean(reference && run.originalReference),
        referenceAfterExclusion: Boolean(reference && run.referenceAfterExclusion),
        referenceMetrics: reference
          ? metrics.map(({ name }) => {
              const m = run.referenceMetrics?.find((score) => score.name === name);
              return { name, mean: m?.mean ?? null, observed: m?.observed ?? null, eligible: m?.eligible ?? null };
            })
          : null,
        comparisonMetrics:
          ev && !current && !baselineOnly && !plan
            ? metrics.map(({ name }) => {
                const m = run.comparisonMetrics?.find((score) => score.name === name);
                return {
                  name,
                  baselineMean: m?.baselineMean ?? null,
                  candidateMean: m?.candidateMean ?? null,
                  delta: m?.delta ?? null,
                  low: m?.low ?? null,
                  high: m?.high ?? null,
                  tasks: m?.tasks ?? null,
                  baselineTrials: m?.baselineTrials ?? null,
                  candidateTrials: m?.candidateTrials ?? null,
                };
              })
            : null,
        pair: p
          ? {
              referenceRun: p.referenceRun,
              candidateRun: p.candidateRun,
              verdict: p.verdict,
              tasks: p.tasks,
              margin: p.margin,
              delta: p.delta,
              low: p.low,
              high: p.high,
              metrics: p.metricsUnavailable
                ? null
                : p.metrics.filter((m) => METRIC_NAME_RE.test(m.metric_name)).map(pairMetricV1),
            }
          : null,
      };
    }),
  };
  return { latest, results };
}

/** The exact JSON downloaded by Step 10, including explicit gaps in a partial report. */
export function studyResultsV1(study: StudySpecRevision, state: ReadoutState) {
  return projectStudyReport(study, state)?.results ?? null;
}

export type StudyResultsV1 = NonNullable<ReturnType<typeof studyResultsV1>>;
export type StudyResultsResponseV1 = {
  version: 1;
  studyId: string;
  revision: number;
  summary: string;
} & ({ state: 'ready'; results: StudyResultsV1 } | { state: 'pending' | 'unavailable' | 'withheld'; results: null });

/** A published run can still have all of its scores withheld. A verified zero
 * or direct comparison is evidence even when the standalone verdict is missing. */
export function studyResultsResponseV1(study: ReportStudy, readout: StudyReadoutResponse): StudyResultsResponseV1 {
  const identity = { version: 1 as const, studyId: study.study_id, revision: study.revision_num };
  const empty = (state: 'pending' | 'unavailable' | 'withheld', summary: string): StudyResultsResponseV1 => ({
    ...identity,
    state,
    summary,
    results: null,
  });
  const state = resolveStudyReadout(readout, study);
  const unavailable = 'Unable to verify study results. Check read access and retry.';
  if (state.kind === 'unavailable') {
    if (state.reason === READOUT_UNAVAILABLE.readers) return empty('withheld', READOUT_UNAVAILABLE.readers);
    return empty('unavailable', Object.values(READOUT_UNAVAILABLE).find((s) => s === state.reason) ?? unavailable);
  }
  if (state.kind === 'query_failed') {
    if (readout.state === 'query_failed') return empty('unavailable', unavailable);
    return empty(
      'withheld',
      state.error === UNVERIFIED_READERS
        ? UNVERIFIED_READERS
        : 'The evidence could not be matched to this study revision. Reload the study and retry.'
    );
  }
  if (state.kind === 'confirmed_empty' || !state.runs.length)
    return empty('pending', 'No measurement results match this study revision yet. Check the run status.');

  const report = projectStudyReport(study, state);
  if (!report) return empty('withheld', 'The results could not be verified for this study revision.');
  const { latest, results } = report;
  const summary = summarizeMeasurement(study, latest);
  if (!results) return empty('pending', summary);
  if (!results.runs.some((r) => r.pair || r.evidence?.passRate != null))
    return empty(
      'withheld',
      latest.group.some((r) => r.observedSetup?.startupFailure || r.integrityReview === true)
        ? summary
        : 'No verified score is available. Review run status, coverage and integrity checks.'
    );
  return { ...identity, state: 'ready', summary, results };
}
