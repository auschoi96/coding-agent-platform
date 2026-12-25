// Browser polling and presentation for GET /api/cc/studies/:id/readout.
import { useCallback, useEffect, useState } from 'react';
import { hasMeasurementRows } from '../../../shared/studio-launch-history';
import { resolveStudyReadout } from '../../../shared/study-results';
import type { StudyReadoutRun, StudySpecRevision } from '../../../shared/study-types';
import { getStudyReadout, StudyApiError } from '@/lib/studies';
import { createVisibilityAwareScheduler, nextMeasureWatchPollDelayMs } from '@/lib/poll-visibility';
import { formatSettledCostUsd } from '@/lib/study-readout';
import type { StudyReadoutLoadState } from '@/components/studio/StudyReadoutView';

// Preserve the readout helpers used by Step 10 and its downloads.
export {
  READER_EVIDENCE_NOTE,
  SDK_EVIDENCE_NOTE,
  UNVERIFIED_READERS,
  comparisonEvidence,
  hasReaderPlan,
  isGenieService,
  isZeroWidthTie,
  mapReadoutResponseToLoadState,
  measurementSummary,
  ontologyUsage,
  parseStudyReadoutResponse,
  projectReadoutRun,
  readoutMatchesReaders,
  readoutPercent,
  setupComparisons,
  startupFailureNote,
  studyResultsV1,
} from '../../../shared/study-results';

export const COST_UNAVAILABLE_LABEL = 'Cost unavailable or suppressed';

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
        loadState = resolveStudyReadout(raw, {
          study_id: studyId,
          revision_num: revisionNum ?? 0,
          arms_plan: plan ?? null,
        });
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
