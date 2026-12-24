// Client data hook and pure response mappers for GET /api/cc/studies/:id/readout.
// Consumes shared StudyReadoutResponse / StudyReadoutRun directly without duplicating types.

import { useCallback, useEffect, useState } from 'react';
import { z } from 'zod';
import { MAX_EVAL_ATTEMPTS, MAX_EVAL_CONCURRENT } from '../../../shared/action-types';
import { METRIC_NAME_RE } from '../../../shared/metric-spec-contract';
import { studyPairSchema } from '../../../shared/study-pair';
import { hasMeasurementRows } from '../../../shared/studio-launch-history';
import {
  READER_ARM,
  STUDIO_MCP_SERVER,
  STUDIO_MCP_TOOLS,
  STUDIO_SDK_PACKAGE_RE,
  studioArmPinError,
} from '../../../shared/studio-arm-pins';
import { getStudyReadout, StudyApiError } from '@/lib/studies';
import { createVisibilityAwareScheduler, nextMeasureWatchPollDelayMs } from '@/lib/poll-visibility';
import { formatSettledCostUsd } from '@/lib/study-readout';
import { escapeInvisibleChars } from '@/lib/format';
import type { StudyReadoutLoadState } from '@/components/studio/StudyReadoutView';
import {
  isSafeObservedName,
  type StudyObservedSetup,
  type StudyReadoutResponse,
  type StudyReadoutRun,
  type StudyRunEvidence,
  type StudySpecRevision,
} from '../../../shared/study-types';

const VALID_READOUT_STATES = new Set(['unavailable', 'confirmed_empty', 'partial', 'query_failed']);

export const COST_UNAVAILABLE_LABEL = 'Cost unavailable or suppressed';

export const readoutPercent = (rate: number) => (100 * rate).toFixed(1) + '%';

export const SDK_EVIDENCE_NOTE =
  'These settings describe intended SDK availability. Package presence or absence and actual SDK use remain unverified.';

export const READER_EVIDENCE_NOTE =
  'Studio verified distinct data readers. Both setups had the same model service and the same three read-only Unity Ontology tools configured. A call alone cannot show which data came back or explain a score difference.';
export const UNVERIFIED_READERS =
  'Studio could not match both data readers to this study revision. Reload the study before comparing results.';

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

type ReadoutScope = Pick<StudySpecRevision, 'arms_plan' | 'revision_num'>;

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
  if (
    studioArmPinError(plan) ||
    !Number.isSafeInteger(plan.attempts) ||
    plan.attempts < 1 ||
    plan.attempts > MAX_EVAL_ATTEMPTS ||
    !plan.n_concurrent ||
    !Number.isSafeInteger(plan.n_concurrent) ||
    plan.n_concurrent < 1 ||
    plan.n_concurrent > MAX_EVAL_CONCURRENT ||
    !isSafeObservedName(id)
  )
    return 'invalid';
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

// Only summarize one measurement at a time. A result for another run must
// never become the headline for a run whose results are still pending.
export function measurementSummary(study: StudySpecRevision, runs: StudyReadoutRun[], focusRun?: string) {
  const id = focusRun ?? runs[0]?.comparison;
  const [measurement] = measurements(study, runs.filter((r) => r.comparison === id).map(projectReadoutRun));
  if (!id || !measurement) return 'No matching measurement is available yet.';
  const { group, current, comparison, paired, mcp, readers } = measurement;
  if (readers === 'invalid') return UNVERIFIED_READERS;
  if (readers === 'pending') return 'Both reader results are needed before comparing current and modeled data.';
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
      return `Your current setup averaged a ${readoutPercent(ev.passRate)} pass rate across ${ev.tasks.length} observed ${ev.tasks.length === 1 ? 'task' : 'tasks'}.`;
    }
    return 'This run has no verified starting score. Check the coverage and run status.';
  }
  if (study.arms_plan?.report_pair) {
    const plan = study.arms_plan.report_pair;
    const result = group.find((r) => r.pair?.candidateRun === r.runId)?.pair;
    if (
      result &&
      result.reference === plan.reference &&
      result.candidate === plan.candidate &&
      group.some((r) => r.runId === result.referenceRun)
    ) {
      return `${escapeInvisibleChars(plan.reference)} vs. ${escapeInvisibleChars(plan.candidate)} · ${result.verdict.replaceAll('_', ' ')} across ${result.tasks} matched tasks.`;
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
  return `${escapeInvisibleChars(paired.arm)} averaged ${readoutPercent(paired.passRate!)}, ${(100 * Math.abs(paired.delta!)).toFixed(1)} percentage points ${direction} than the current setup (${readoutPercent(paired.baselineRate!)}).${uncertainty}${caveat}`;
}

const mean = z.number().min(0).max(1);
const change = z.number().min(-1).max(1);
const comparisonMetric = z
  .strictObject({
    name: z.string().regex(METRIC_NAME_RE),
    baselineMean: mean,
    candidateMean: mean,
    delta: change,
    low: change.nullable(),
    high: change.nullable(),
    tasks: z.int().positive(),
    candidateTrials: z.int().positive(),
    baselineTrials: z.int().positive(),
  })
  .refine(
    (m) =>
      m.tasks <= Math.min(m.candidateTrials, m.baselineTrials) &&
      Math.abs(m.candidateMean - m.baselineMean - m.delta) <= 1e-12 &&
      ((m.low === null && m.high === null) ||
        (m.tasks > 1 && m.low !== null && m.high !== null && m.low <= m.delta && m.delta <= m.high))
  );
const comparisonMetrics = z
  .array(comparisonMetric)
  .refine((rows) => new Set(rows.map((m) => m.name)).size === rows.length);

const observedName = z.string().refine(isSafeObservedName);
const observedNames = z
  .array(observedName)
  .max(64)
  .refine((names) => new Set(names).size === names.length);
const toolUsage = z.object({ name: observedName, trials: z.int().positive() });

// Counts are distinct trials. One trial may use several services or tools, so their sum can exceed the union.
function coversTrials(rows: Array<{ name: string; trials: number }>, total: number) {
  return (
    new Set(rows.map((row) => row.name)).size === rows.length &&
    rows.every((row) => row.trials <= total) &&
    rows.reduce((sum, row) => sum + row.trials, 0) >= total
  );
}

const serviceUsage = toolUsage
  .extend({ tools: z.array(toolUsage).max(50) })
  .refine((service) => coversTrials(service.tools, service.trials));
const mcpUsage = z
  .object({
    knownTrials: z.int().positive(),
    usedTrials: z.int().nonnegative(),
    services: z.array(serviceUsage).max(64),
  })
  .refine((usage) => usage.usedTrials <= usage.knownTrials && coversTrials(usage.services, usage.usedTrials));

const sdkPin = z
  .string()
  .max(255)
  .regex(STUDIO_SDK_PACKAGE_RE)
  .refine((pin) => isSafeObservedName(pin.split('==')[0]) && !/\d{32}/.test(pin));
export const isGenieService = (name: string) =>
  [STUDIO_MCP_SERVER, STUDIO_MCP_SERVER.replaceAll('.', '-'), STUDIO_MCP_SERVER.replaceAll('.', '_')].includes(name);

// z.object projects only the named fields at every level, including nested service and tool records.
const observedSetupSchema: z.ZodType<StudyObservedSetup> = z
  .object({
    sdkPackage: sdkPin.optional(),
    absentSdkPackage: sdkPin.optional(),
    runtimeImageDigest: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .optional(),
    ontologyReadOnly: z.literal(true).optional(),
    readerPairRevision: z.int().positive().optional(),
    startupFailure: z.enum(['sandbox', 'ontology_discovery']).optional(),
    trials: z.int().positive(),
    noPriorBaseline: z.literal(true).optional(),
    harness: observedName.nullable(),
    harnessVersion: observedName.nullable(),
    modelService: observedName.nullable(),
    destinationModels: observedNames,
    gatewayVerifiedTrials: z.int().nonnegative(),
    policyDigestPrefix: z
      .string()
      .regex(/^[a-f0-9]{12}$/)
      .nullable(),
    skills: observedNames.nullable(),
    mcpServers: observedNames.nullable(),
    mcpUsage: mcpUsage.nullable(),
  })
  .refine(
    (setup) =>
      setup.gatewayVerifiedTrials <= setup.trials &&
      (setup.gatewayVerifiedTrials ? setup.destinationModels.length > 0 : setup.destinationModels.length === 0) &&
      (!setup.mcpUsage || setup.mcpUsage.knownTrials <= setup.trials)
  );

type GateRun = Omit<StudyReadoutRun, 'observedSetup'> & { observedSetup?: unknown };

function setupFields({
  observedSetup,
  runId,
  comparison,
  evidence,
  verdict,
}: GateRun): Pick<StudyReadoutRun, 'observedSetup'> {
  if (observedSetup === undefined) return {};
  const result = observedSetupSchema.safeParse(observedSetup);
  if (!result.success) return {};
  const s = result.data;
  const current = runId === comparison;
  if (
    s.readerPairRevision !== undefined &&
    (!s.ontologyReadOnly ||
      (!current && runId !== comparison + '-' + READER_ARM) ||
      (evidence && (evidence.revision !== s.readerPairRevision || evidence.arm !== (current ? 'current' : READER_ARM))))
  )
    return {};
  if (
    s.startupFailure &&
    (verdict !== 'incomplete' ||
      evidence ||
      s.noPriorBaseline ||
      s.gatewayVerifiedTrials ||
      s.mcpUsage?.usedTrials ||
      (s.startupFailure === 'ontology_discovery' && !s.ontologyReadOnly))
  ) {
    if (s.readerPairRevision) return {};
    delete s.startupFailure;
  }
  if (s.sdkPackage || s.absentSdkPackage || s.runtimeImageDigest || s.ontologyReadOnly) {
    if (s.skills?.length !== 0 || (evidence && (evidence.arm === 'current') !== current)) return {};
    if (s.ontologyReadOnly) {
      if (
        (current && !s.readerPairRevision) ||
        s.sdkPackage ||
        s.absentSdkPackage ||
        s.runtimeImageDigest ||
        s.mcpServers?.length !== 1 ||
        !isGenieService(s.mcpServers[0])
      )
        return {};
    } else if (
      s.mcpServers?.length !== 0 ||
      (current
        ? !s.absentSdkPackage || s.sdkPackage || s.runtimeImageDigest
        : s.absentSdkPackage || !s.sdkPackage || !s.runtimeImageDigest)
    )
      return {};
  }
  return { observedSetup: s };
}

export function projectReadoutRun(raw: GateRun): StudyReadoutRun {
  const { observedSetup, ...run } = raw;
  return observedSetup === undefined ? run : { ...run, ...setupFields(raw) };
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

function isValidReadoutRun(raw: unknown): raw is GateRun {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.runId !== 'string' || typeof obj.comparison !== 'string' || typeof obj.verdict !== 'string') {
    return false;
  }
  if (obj.costUsd !== null && (typeof obj.costUsd !== 'number' || !Number.isFinite(obj.costUsd))) {
    return false;
  }
  if (
    obj.referenceAfterExclusion !== undefined &&
    (obj.referenceAfterExclusion !== true || obj.originalReference !== undefined)
  )
    return false;
  if (obj.originalReference !== undefined && obj.originalReference !== true) return false;
  if (
    obj.referenceMetrics !== undefined &&
    ((!obj.originalReference && !obj.referenceAfterExclusion) ||
      !Array.isArray(obj.referenceMetrics) ||
      !obj.referenceMetrics.every((raw: unknown) => {
        if (!raw || typeof raw !== 'object') return false;
        const m = raw as Record<string, unknown>;
        return (
          typeof m.name === 'string' &&
          Number.isFinite(m.mean) &&
          typeof m.observed === 'number' &&
          typeof m.eligible === 'number' &&
          Number.isSafeInteger(m.observed) &&
          Number.isSafeInteger(m.eligible) &&
          m.observed > 0 &&
          m.eligible >= m.observed
        );
      }))
  )
    return false;
  if (obj.pair !== undefined) {
    const pair = studyPairSchema.safeParse(obj.pair);
    if (
      !pair.success ||
      pair.data.candidateRun !== obj.runId ||
      pair.data.referenceRun !== `${obj.comparison}-${pair.data.reference}` ||
      pair.data.candidateRun !== `${obj.comparison}-${pair.data.candidate}`
    )
      return false;
  }
  if (obj.evidence !== undefined) {
    const ev = obj.evidence;
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return false;
    const data = ev as Record<string, unknown>;
    if (
      [data.runtimeDigest, data.requirementsDigest, data.configDigest, data.wheelhouseDigest].some(
        (v) => v !== undefined && (typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v))
      )
    )
      return false;
    if (data.unpinned !== undefined && typeof data.unpinned !== 'boolean') return false;
    if (
      typeof data.revision !== 'number' ||
      !Number.isSafeInteger(data.revision) ||
      data.revision < 1 ||
      typeof data.arm !== 'string' ||
      !data.arm.trim() ||
      typeof data.suiteDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(data.suiteDigest)
    )
      return false;
    if (
      !['passRate', 'baselineRate', 'delta', 'low', 'high'].every((k) => data[k] === null || Number.isFinite(data[k]))
    )
      return false;
    if (
      !Array.isArray(data.tasks) ||
      !data.tasks.every(
        (t: unknown) =>
          !!t &&
          typeof t === 'object' &&
          'name' in t &&
          typeof t.name === 'string' &&
          'checksum' in t &&
          typeof t.checksum === 'string' &&
          t.checksum.trim() &&
          'metrics' in t &&
          Array.isArray(t.metrics) &&
          t.metrics.every((key: unknown) => typeof key === 'string')
      )
    )
      return false;
  }
  if (obj.comparisonMetrics !== undefined) {
    const result = comparisonMetrics.safeParse(obj.comparisonMetrics);
    if (!result.success) return false;
    if (result.data.length) {
      const evidence = obj.evidence as StudyReadoutRun['evidence'];
      if (!evidence || evidence.arm === 'current' || obj.originalReference || obj.referenceAfterExclusion) return false;
    }
  }
  return true;
}

/**
 * Validates raw JSON from GET /api/cc/studies/:id/readout against StudyReadoutResponse.
 * Invalid gate data or a studyId mismatch fails the read. Optional setup telemetry is isolated per run.
 */
export function parseStudyReadoutResponse(raw: unknown, expectedStudyId: string): StudyReadoutResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      state: 'query_failed',
      studyId: expectedStudyId,
      reason: 'Study readout endpoint returned an unexpected non-object response.',
    };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.state !== 'string' || !VALID_READOUT_STATES.has(obj.state)) {
    return {
      state: 'query_failed',
      studyId: expectedStudyId,
      reason: 'Study readout endpoint returned an unknown readout state.',
    };
  }
  if (obj.studyId !== expectedStudyId) {
    return {
      state: 'query_failed',
      studyId: expectedStudyId,
      reason: `Study readout response studyId mismatch (expected "${expectedStudyId}").`,
    };
  }
  if (obj.state === 'unavailable') {
    return {
      state: 'unavailable',
      studyId: expectedStudyId,
      reason:
        typeof obj.reason === 'string' && obj.reason.trim()
          ? obj.reason.trim()
          : 'Study results are not connected yet.',
    };
  }
  if (obj.state === 'confirmed_empty') {
    return { state: 'confirmed_empty', studyId: expectedStudyId };
  }
  if (obj.state === 'partial') {
    if (!Array.isArray(obj.runs) || !obj.runs.every(isValidReadoutRun)) {
      return {
        state: 'query_failed',
        studyId: expectedStudyId,
        reason: 'Study readout returned invalid run summary rows.',
      };
    }
    const runs = obj.runs.map(projectReadoutRun);
    if (
      obj.runs.some(
        ({ observedSetup }, i) =>
          observedSetup &&
          typeof observedSetup === 'object' &&
          'readerPairRevision' in observedSetup &&
          !runs[i].observedSetup?.readerPairRevision
      )
    )
      return { state: 'query_failed', studyId: expectedStudyId, reason: UNVERIFIED_READERS };
    return {
      state: 'partial',
      studyId: expectedStudyId,
      runs,
    };
  }
  return {
    state: 'query_failed',
    studyId: expectedStudyId,
    reason: typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : 'Study readout query failed.',
  };
}

export function mapReadoutResponseToLoadState(resp: StudyReadoutResponse): StudyReadoutLoadState {
  if (resp.state === 'unavailable') {
    return { kind: 'unavailable', reason: resp.reason };
  }
  if (resp.state === 'confirmed_empty') {
    return { kind: 'confirmed_empty' };
  }
  if (resp.state === 'partial') {
    return { kind: 'partial', runs: resp.runs };
  }
  return { kind: 'query_failed', error: resp.reason };
}

// The response already passed the server's lock checks and the client parser.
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

export function studyResultsV1(study: StudySpecRevision, state: StudyReadoutLoadState) {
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
  if (groups.some((g) => g.readers === 'invalid') || groups.every((g) => g.readers === 'pending')) return null;
  const mcpByCandidate = new Map(groups.map(({ comparison, mcp }) => [comparison, mcp]));
  return {
    version: 1,
    revision: study.revision_num,
    ...(groups.some((g) => g.readers === 'paired') && { readerComparison: READER_EVIDENCE_NOTE }),
    metrics,
    runs: runs.map((run) => {
      const ev = ['broken', 'incomplete', 'not_tested', 'sandbox_void'].includes(run.verdict.toLowerCase())
        ? undefined
        : run.evidence;
      const current = ev?.arm === 'current';
      const reference =
        baselineOnly && current && ev.passRate != null && (run.originalReference || run.referenceAfterExclusion);
      const p = run.pair;
      const mcp = mcpByCandidate.get(run);
      const lockedPair =
        p &&
        plan &&
        p.reference === plan.reference &&
        p.candidate === plan.candidate &&
        p.candidateRun === run.runId &&
        state.runs.some((r) => r.comparison === run.comparison && r.runId === p.referenceRun);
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
        pair: lockedPair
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
}

/**
 * Formats a StudyReadoutRun's estimated list cost (`costUsd`).
 * Missing or suppressed costs (`null` or non-finite) ALWAYS render as
 * `"Cost unavailable or suppressed"` — never `$0` or `$0.00`.
 */
export function formatReadoutRunCost(costUsd: number | null): { label: string; isUnknown: boolean } {
  if (costUsd === null || !Number.isFinite(costUsd)) {
    return { label: COST_UNAVAILABLE_LABEL, isUnknown: true };
  }
  return { label: formatSettledCostUsd(costUsd), isUnknown: false };
}

export interface PartialReadoutCostSummary {
  knownTotalUsd: number;
  knownCount: number;
  unknownCount: number;
  displayLabel: string;
}

export function summarizePartialReadoutCosts(runs: ReadonlyArray<StudyReadoutRun>): PartialReadoutCostSummary {
  let knownTotalUsd = 0;
  let knownCount = 0;
  let unknownCount = 0;
  for (const run of runs) {
    if (run.costUsd === null || !Number.isFinite(run.costUsd)) {
      unknownCount += 1;
    } else {
      knownTotalUsd += run.costUsd;
      knownCount += 1;
    }
  }
  let displayLabel: string;
  if (runs.length === 0) {
    displayLabel = '—';
  } else if (unknownCount > 0 && knownCount === 0) {
    displayLabel = COST_UNAVAILABLE_LABEL;
  } else if (unknownCount > 0) {
    displayLabel = `${formatSettledCostUsd(knownTotalUsd)} (+ ${unknownCount} unavailable or suppressed)`;
  } else {
    displayLabel = formatSettledCostUsd(knownTotalUsd);
  }
  return { knownTotalUsd, knownCount, unknownCount, displayLabel };
}

interface ScopedReadoutState {
  key: string;
  loadState: StudyReadoutLoadState;
  timedOut?: boolean;
}

export interface UseStudyReadoutResult {
  loadState: StudyReadoutLoadState;
  refresh: () => void;
  timedOut: boolean;
}

const READOUT_WAIT_MS = 2 * 60 * 60 * 1000;

export function hasStudyRun(state: StudyReadoutLoadState, runId: string, plan?: StudySpecRevision['arms_plan']) {
  return (
    state.kind === 'partial' &&
    (plan ? hasMeasurementRows(state.runs, runId, plan) : state.runs.some((run) => run.runId === runId))
  );
}

export function useStudyReadout(
  studyId: string | null,
  revisionNum: number | null,
  enabled: boolean,
  waitingForRun?: string,
  scope?: string,
  plan?: StudySpecRevision['arms_plan']
): UseStudyReadoutResult {
  const [reloadNonce, setReloadNonce] = useState(0);
  const requestKey =
    enabled && studyId ? JSON.stringify([scope, studyId, revisionNum, waitingForRun, reloadNonce]) : '';
  const [resolved, setResolved] = useState<ScopedReadoutState | null>(null);

  useEffect(() => {
    if (!enabled || !studyId) return;

    const controller = new AbortController();
    let lastReadout: StudyReadoutLoadState | undefined;
    let checks = 0;
    const scheduler = waitingForRun ? createVisibilityAwareScheduler(() => void read()) : undefined;
    const deadline = waitingForRun
      ? setTimeout(() => {
          scheduler?.stop();
          controller.abort();
          setResolved({
            key: requestKey,
            loadState: lastReadout ?? { kind: 'query_failed', error: 'Study readout request timed out.' },
            timedOut: true,
          });
        }, READOUT_WAIT_MS)
      : undefined;

    const read = async () => {
      let loadState: StudyReadoutLoadState;
      try {
        const raw = await getStudyReadout(studyId, controller.signal);
        if (controller.signal.aborted) return;
        const parsed = parseStudyReadoutResponse(raw, studyId);
        if (parsed.state === 'partial' && parsed.runs.some((r) => r.evidence && r.evidence.revision !== revisionNum))
          throw new Error('Study changed. Reload Studio before reviewing the evidence.');
        if (
          parsed.state === 'partial' &&
          !readoutMatchesReaders({ arms_plan: plan ?? null, revision_num: revisionNum ?? 0 }, parsed.runs)
        )
          throw new Error(UNVERIFIED_READERS);
        loadState = mapReadoutResponseToLoadState(parsed);
      } catch (err) {
        if (controller.signal.aborted) return;
        loadState = {
          kind: 'query_failed',
          error: err instanceof Error ? err.message : 'Unable to query study readout.',
          nextAction: err instanceof StudyApiError ? err.nextAction : undefined,
        };
      }
      lastReadout = loadState;
      setResolved({ key: requestKey, loadState });
      // Keep the last successful read visible while the next GET is in flight.
      if (
        waitingForRun &&
        (loadState.kind === 'confirmed_empty' || loadState.kind === 'partial') &&
        !hasStudyRun(loadState, waitingForRun, plan)
      ) {
        scheduler?.schedule(nextMeasureWatchPollDelayMs(++checks));
      } else {
        scheduler?.stop();
        clearTimeout(deadline);
      }
    };
    void read();

    return () => {
      scheduler?.stop();
      clearTimeout(deadline);
      controller.abort();
    };
  }, [enabled, requestKey, studyId, revisionNum, waitingForRun, plan]);

  const refresh = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  const loadState: StudyReadoutLoadState =
    !enabled || !studyId
      ? { kind: 'unavailable' }
      : resolved && resolved.key === requestKey
        ? resolved.loadState
        : { kind: 'loading' };

  return { loadState, refresh, timedOut: resolved?.key === requestKey && !!resolved.timedOut };
}
