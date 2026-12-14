// Self-contained two-step Prepare -> Review -> Confirm hook for Step 9 study-bound measurement runs.
// Automatically invalidates any pending confirmation token or in-flight prepare response whenever
// study, revision, digests, or calibration changes (including A -> B -> A switches), and fails
// closed on prepared `study_binding` verification.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppActionError } from '@/lib/actions';
import {
  confirmStep9Measurement,
  prepareStep9Measurement,
  resolveStep9LaunchContext,
  validatePreparedStudyBinding,
  type Step9LaunchContextResult,
} from '@/lib/study-launch-actions';
import type { ConfirmActionResponse, PrepareActionResponse } from '../../../shared/action-types';
import type { StudyCalibrationReceipt, StudySpecRevision } from '../../../shared/study-types';

export type Step9LaunchState =
  | { kind: 'idle' }
  | { kind: 'preparing' }
  | { kind: 'confirming_card'; prepared: PrepareActionResponse; ackUnknownCost: boolean }
  | { kind: 'submitting_confirm'; prepared: PrepareActionResponse; ackUnknownCost: boolean }
  | { kind: 'confirmed'; result: ConfirmActionResponse }
  | { kind: 'error'; error: string; nextAction?: string; code?: string };

export interface UseStudyLaunchOptions {
  study: StudySpecRevision;
  calibrations: ReadonlyArray<StudyCalibrationReceipt>;
  canEdit: boolean;
  catalog?: string;
  onLaunchSucceeded?: () => void;
}

export interface UseStudyLaunchResult {
  contextResult: Step9LaunchContextResult;
  canPrepare: boolean;
  canConfirm: boolean;
  state: Step9LaunchState;
  busy: boolean;
  prepareLaunch: () => Promise<void>;
  setAckUnknownCost: (ack: boolean) => void;
  confirmPending: () => Promise<void>;
  dismiss: () => void;
}

function toLaunchError(err: unknown): { error: string; nextAction?: string; code?: string } {
  if (err instanceof AppActionError) {
    return {
      error: err.message,
      nextAction: err.nextAction ?? undefined,
      code: err.code ?? undefined,
    };
  }
  return { error: err instanceof Error ? err.message : 'Unable to launch study measurement run.' };
}

export function useStudyLaunch({
  study,
  calibrations,
  canEdit,
  catalog,
  onLaunchSucceeded,
}: UseStudyLaunchOptions): UseStudyLaunchResult {
  const contextResult = useMemo(
    () => resolveStep9LaunchContext(study, calibrations, canEdit, catalog),
    [study, calibrations, canEdit, catalog]
  );

  const scopeKey = [
    study.study_id,
    study.revision_num,
    study.status,
    study.value_card_digest ?? '',
    study.study_lock_digest ?? '',
    contextResult.ok ? contextResult.context.calibrationId : '',
    contextResult.ok ? contextResult.context.studySuiteDigest : '',
    canEdit ? '1' : '0',
    catalog ?? '',
  ].join('|');

  const [scopedState, setScopedState] = useState<{ key: string; state: Step9LaunchState }>({
    key: scopeKey,
    state: { kind: 'idle' },
  });
  const reqIdRef = useRef(0);
  const scopeKeyRef = useRef(scopeKey);

  // Invalidate any in-flight prepare/confirm request whenever scopeKey changes so a delayed
  // response from an earlier visit (including A -> B -> A) can never hijack the card.
  useEffect(() => {
    scopeKeyRef.current = scopeKey;
    reqIdRef.current += 1;
  }, [scopeKey]);

  const state = useMemo<Step9LaunchState>(
    () => (scopedState.key === scopeKey ? scopedState.state : { kind: 'idle' }),
    [scopedState, scopeKey]
  );
  const busy = state.kind === 'preparing' || state.kind === 'submitting_confirm';

  const canConfirm = useMemo(() => {
    if (state.kind !== 'confirming_card' || !contextResult.ok) return false;
    if (state.prepared.card.requires_unknown_cost_ack && !state.ackUnknownCost) return false;
    return validatePreparedStudyBinding(state.prepared, contextResult.context).ok;
  }, [contextResult, state]);

  const setState = useCallback(
    (next: Step9LaunchState) => {
      setScopedState({ key: scopeKey, state: next });
    },
    [scopeKey]
  );

  const prepareLaunch = useCallback(async () => {
    if (!contextResult.ok) return;
    const expectedContext = contextResult.context;
    const capturedScopeKey = scopeKey;
    const reqId = reqIdRef.current + 1;
    reqIdRef.current = reqId;
    setState({ kind: 'preparing' });
    try {
      const prepared = await prepareStep9Measurement(expectedContext);
      if (reqIdRef.current !== reqId || scopeKeyRef.current !== capturedScopeKey) return;
      const bindingCheck = validatePreparedStudyBinding(prepared, expectedContext);
      if (!bindingCheck.ok) {
        setState({
          kind: 'error',
          error: bindingCheck.error,
          code: 'STUDY_PLAN_DRIFT',
          nextAction: 'Reload the study and prepare the launch again.',
        });
        return;
      }
      setState({ kind: 'confirming_card', prepared, ackUnknownCost: false });
    } catch (err) {
      if (reqIdRef.current !== reqId || scopeKeyRef.current !== capturedScopeKey) return;
      setState({ kind: 'error', ...toLaunchError(err) });
    }
  }, [contextResult, scopeKey, setState]);

  const setAckUnknownCost = useCallback(
    (ack: boolean) => {
      setScopedState((prev) => {
        if (prev.key !== scopeKey || prev.state.kind !== 'confirming_card') return prev;
        return { key: scopeKey, state: { ...prev.state, ackUnknownCost: ack } };
      });
    },
    [scopeKey]
  );

  const confirmPending = useCallback(async () => {
    if (state.kind !== 'confirming_card' || !contextResult.ok) return;
    const { prepared, ackUnknownCost } = state;
    if (prepared.card.requires_unknown_cost_ack && !ackUnknownCost) return;
    const bindingCheck = validatePreparedStudyBinding(prepared, contextResult.context);
    if (!bindingCheck.ok) {
      setState({
        kind: 'error',
        error: bindingCheck.error,
        code: 'STUDY_PLAN_DRIFT',
        nextAction: 'Reload the study and prepare the launch again.',
      });
      return;
    }
    const capturedScopeKey = scopeKey;
    const reqId = reqIdRef.current + 1;
    reqIdRef.current = reqId;
    setState({ kind: 'submitting_confirm', prepared, ackUnknownCost });
    try {
      const result = await confirmStep9Measurement(
        prepared.confirm_token,
        prepared.card.requires_unknown_cost_ack && ackUnknownCost
      );
      if (reqIdRef.current !== reqId || scopeKeyRef.current !== capturedScopeKey) return;
      setState({ kind: 'confirmed', result });
      onLaunchSucceeded?.();
    } catch (err) {
      if (reqIdRef.current !== reqId || scopeKeyRef.current !== capturedScopeKey) return;
      setState({ kind: 'error', ...toLaunchError(err) });
    }
  }, [contextResult, onLaunchSucceeded, scopeKey, setState, state]);

  const dismiss = useCallback(() => {
    reqIdRef.current += 1;
    setState({ kind: 'idle' });
  }, [setState]);

  return {
    contextResult,
    canPrepare: contextResult.ok && !busy,
    canConfirm,
    state,
    busy,
    prepareLaunch,
    setAckUnknownCost,
    confirmPending,
    dismiss,
  };
}
