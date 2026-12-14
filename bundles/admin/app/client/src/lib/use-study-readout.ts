// Client data hook and pure response mappers for GET /api/cc/studies/:id/readout.
// Consumes shared StudyReadoutResponse / StudyReadoutRun directly without duplicating types.

import { useCallback, useEffect, useRef, useState } from 'react';
import { studyPairSchema } from '../../../shared/study-pair';
import { getStudyReadout, StudyApiError } from '@/lib/studies';
import { formatSettledCostUsd } from '@/lib/study-readout';
import type { StudyReadoutLoadState } from '@/components/studio/StudyReadoutView';
import type { StudyReadoutResponse, StudyReadoutRun } from '../../../shared/study-types';

const VALID_READOUT_STATES = new Set(['unavailable', 'confirmed_empty', 'partial', 'query_failed']);

export const COST_UNAVAILABLE_LABEL = 'Cost unavailable or suppressed';

function isValidReadoutRun(raw: unknown): raw is StudyReadoutRun {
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
  return true;
}

/**
 * Validates raw JSON from GET /api/cc/studies/:id/readout against StudyReadoutResponse.
 * Any malformed response or studyId mismatch becomes `query_failed` — never `confirmed_empty`.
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
    return {
      state: 'partial',
      studyId: expectedStudyId,
      runs: obj.runs,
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
}

export interface UseStudyReadoutResult {
  loadState: StudyReadoutLoadState;
  refresh: () => void;
}

export function useStudyReadout(
  studyId: string | null,
  revisionNum: number | null,
  enabled: boolean
): UseStudyReadoutResult {
  const [reloadNonce, setReloadNonce] = useState(0);
  const requestKey = enabled && studyId ? `${studyId}@r${revisionNum ?? 'none'}#${reloadNonce}` : '';
  const [resolved, setResolved] = useState<ScopedReadoutState | null>(null);
  const activeReqRef = useRef(0);

  useEffect(() => {
    if (!enabled || !studyId) return;

    const controller = new AbortController();
    const reqId = activeReqRef.current + 1;
    activeReqRef.current = reqId;

    void getStudyReadout(studyId, controller.signal)
      .then((raw) => {
        if (controller.signal.aborted || activeReqRef.current !== reqId) return;
        const parsed = parseStudyReadoutResponse(raw, studyId);
        if (parsed.state === 'partial' && parsed.runs.some((r) => r.evidence && r.evidence.revision !== revisionNum))
          throw new Error('Study changed. Reload Studio before reviewing the evidence.');
        setResolved({ key: requestKey, loadState: mapReadoutResponseToLoadState(parsed) });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || activeReqRef.current !== reqId) return;
        if (err instanceof Error && err.name === 'AbortError') return;
        if (err instanceof StudyApiError) {
          setResolved({
            key: requestKey,
            loadState: {
              kind: 'query_failed',
              error: err.message,
              nextAction: err.nextAction,
            },
          });
          return;
        }
        setResolved({
          key: requestKey,
          loadState: {
            kind: 'query_failed',
            error: err instanceof Error ? err.message : 'Unable to query study readout.',
          },
        });
      });

    return () => {
      controller.abort();
    };
  }, [enabled, requestKey, studyId, revisionNum]);

  const refresh = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  const loadState: StudyReadoutLoadState =
    !enabled || !studyId
      ? { kind: 'unavailable' }
      : resolved && resolved.key === requestKey
        ? resolved.loadState
        : { kind: 'loading' };

  return { loadState, refresh };
}
