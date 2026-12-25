// Step 10 readout validation for both the browser and the results API.
// Gate rows are required evidence. Optional setup telemetry is projected per run.
import { z } from 'zod';
import { MAX_EVAL_ATTEMPTS, MAX_EVAL_CONCURRENT } from './action-types';
import { METRIC_NAME_RE } from './metric-spec-contract';
import { studyPairSchema } from './study-pair';
import { READER_ARM, STUDIO_MCP_SERVER, STUDIO_SDK_PACKAGE_RE, studioArmPinError } from './studio-arm-pins';
import {
  isSafeObservedName,
  type StudyArmsPlan,
  type StudyObservedSetup,
  type StudyReadoutResponse,
  type StudyReadoutRun,
} from './study-types';

const VALID_READOUT_STATES = new Set(['unavailable', 'confirmed_empty', 'partial', 'query_failed']);

// Only these fixed reasons may appear in a results summary. A query failure can
// carry private evidence or SQL details and must never be copied into a report.
export const READOUT_UNAVAILABLE = {
  lock: 'A verified value card and sealed study plan are required.',
  calibration: 'Step 8 needs a current, unambiguous passing or warning calibration receipt.',
  limit: 'More than 200 runs matched. A complete cost summary is unavailable.',
  readers:
    'Studio could not verify the data readers and shared tool settings against this study revision. Check both setups before comparing results.',
} as const;
export const UNVERIFIED_READERS =
  'Studio could not match both data readers to this study revision. Reload the study before comparing results.';

// The evidence reader also binds the plan to the installed catalog.
export function validReaderPlan(plan: StudyArmsPlan, catalog?: string) {
  return (
    !studioArmPinError(plan, catalog) &&
    Number.isSafeInteger(plan.attempts) &&
    plan.attempts >= 1 &&
    plan.attempts <= MAX_EVAL_ATTEMPTS &&
    plan.n_concurrent !== undefined &&
    Number.isSafeInteger(plan.n_concurrent) &&
    plan.n_concurrent >= 1 &&
    plan.n_concurrent <= MAX_EVAL_CONCURRENT
  );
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
  [STUDIO_MCP_SERVER, STUDIO_MCP_SERVER.split('.').join('-'), STUDIO_MCP_SERVER.split('.').join('_')].includes(name);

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

export function mapReadoutResponseToLoadState(resp: StudyReadoutResponse) {
  if (resp.state === 'unavailable') {
    return { kind: 'unavailable', reason: resp.reason } as const;
  }
  if (resp.state === 'confirmed_empty') {
    return { kind: 'confirmed_empty' } as const;
  }
  if (resp.state === 'partial') {
    return { kind: 'partial', runs: resp.runs } as const;
  }
  return { kind: 'query_failed', error: resp.reason } as const;
}
