// Self-contained React hook driving Step 8 Trust Check broker launches (Layer A & Layer B).
//
// Enforces:
// - When preconditions aren't met (not sealed, missing suite/job_key, read-only user), handlers
//   return `undefined` so `TrustCheckPanel` stays in H4's disabled "Not connected in this release" state.
// - Two-step broker flow: clicking a launch button calls `/api/cc/actions/prepare` and opens a review
//   card; `/api/cc/actions/confirm` runs ONLY on explicit human confirmation.
// - Study/revision/digest change immediately invalidates any pending confirmation token or in-flight request.

import { completedGraderCheck, useStudySubmission } from './study-submission';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { AppActionError } from '@/lib/actions';
import {
  calibrationControl,
  canLaunchStudyCalibration,
  canLaunchStudyKnownAnswer,
  confirmStudyTrustAction,
  prepareCalibrationForStudy,
  prepareKnownAnswerForStudy,
  stagePlanOnlyControl,
  type CalibrationLaunchOptions,
  type KnownAnswerLaunchOptions,
} from '@/lib/trust-check-actions';
import type { ConfirmActionResponse, PrepareActionResponse } from '../../../shared/action-types';
import type { StudySpecRevision } from '../../../shared/study-types';

export type TrustCheckLaunchKind = 'known_answer' | 'calibration';

export type TrustCheckLaunchState =
  | { kind: 'idle' }
  | { kind: 'submitted'; launchKind: TrustCheckLaunchKind }
  | { kind: 'preparing'; launchKind: TrustCheckLaunchKind }
  | {
      kind: 'reviewing';
      launchKind: TrustCheckLaunchKind;
      prepared: PrepareActionResponse;
      ackUnknownCost: boolean;
    }
  | {
      kind: 'confirming';
      launchKind: TrustCheckLaunchKind;
      prepared: PrepareActionResponse;
      ackUnknownCost: boolean;
    }
  | {
      kind: 'confirmed';
      guided: boolean;
      launchKind: TrustCheckLaunchKind;
      result: ConfirmActionResponse;
    }
  | {
      kind: 'error';
      launchKind: TrustCheckLaunchKind;
      error: string;
      nextAction?: string;
      code?: string;
    };

export interface UseTrustCheckLaunchOptions {
  study: StudySpecRevision;
  catalog?: string;
  canEdit: boolean;
  guided?: boolean;
  onLaunchSucceeded?: () => void;
}

export interface UseTrustCheckLaunchResult {
  state: TrustCheckLaunchState;
  busy: boolean;
  onLaunchKnownAnswer?: () => void;
  onLaunchCalibration?: () => void;
  prepareKnownAnswer: (options?: KnownAnswerLaunchOptions) => Promise<void>;
  prepareCalibration: (options?: CalibrationLaunchOptions) => Promise<void>;
  setAckUnknownCost: (ack: boolean) => void;
  confirmPending: () => Promise<void>;
  dismiss: () => void;
}

function toLaunchError(err: unknown, fallback: string): { error: string; nextAction?: string; code?: string } {
  if (err instanceof AppActionError) {
    return {
      error: err.message,
      nextAction: err.nextAction ?? undefined,
      code: err.code ?? undefined,
    };
  }
  if (err instanceof Error) {
    return { error: err.message };
  }
  return { error: fallback };
}

interface ScopedLaunchState {
  studyKey: string;
  state: TrustCheckLaunchState;
}

const IDLE_STATE: TrustCheckLaunchState = { kind: 'idle' };

export function useTrustCheckLaunch({
  study,
  catalog,
  canEdit,
  guided = false,
  onLaunchSucceeded,
}: UseTrustCheckLaunchOptions): UseTrustCheckLaunchResult {
  const studyKey = `${study.study_id}:${study.revision_num}:${study.study_lock_digest ?? ''}:${study.value_card_digest ?? ''}`;
  const [scoped, setScoped] = useState<ScopedLaunchState>({ studyKey, state: IDLE_STATE });
  const generationRef = useRef(0);
  const activeKeyRef = useRef(studyKey);
  const submittedCards = useRef(new WeakSet<PrepareActionResponse>());

  const successRef = useRef(onLaunchSucceeded);
  useLayoutEffect(() => {
    successRef.current = onLaunchSucceeded;
  }, [onLaunchSucceeded]);
  useLayoutEffect(() => {
    activeKeyRef.current = studyKey;
    return () => {
      generationRef.current += 1;
    };
  }, [studyKey]);

  const tracker = useStudySubmission(study, 'trust');
  const receipt = canEdit ? tracker.submission : undefined;
  let state: TrustCheckLaunchState = scoped.studyKey === studyKey ? scoped.state : IDLE_STATE;
  if (receipt && receipt.kind !== 'measurement') {
    const launchKind = receipt.kind;
    if (receipt.state === 'unknown')
      state = {
        kind: 'error',
        launchKind,
        error: 'The check may have started. Check recent runs before submitting again.',
      };
    else if (state.kind === 'idle' && receipt.state === 'pending') state = { kind: 'submitted', launchKind };
    else if (state.kind === 'idle' && receipt.result)
      state = { kind: 'confirmed', result: receipt.result, launchKind, guided: receipt.guided };
  }
  const canKnownAnswer = !receipt && canLaunchStudyKnownAnswer(study, canEdit);
  const canCalibration = (!receipt || completedGraderCheck(receipt)) && canLaunchStudyCalibration(study, canEdit);
  const busy = state.kind === 'preparing' || state.kind === 'confirming' || state.kind === 'submitted';

  const prepareKnownAnswer = useCallback(
    async (options: KnownAnswerLaunchOptions = {}) => {
      if (!canKnownAnswer) return;
      const gen = generationRef.current + 1;
      generationRef.current = gen;
      setScoped({ studyKey, state: { kind: 'preparing', launchKind: 'known_answer' } });
      try {
        const prepared = await prepareKnownAnswerForStudy(study, options);
        if (generationRef.current !== gen || activeKeyRef.current !== studyKey) return;
        setScoped({
          studyKey,
          state: { kind: 'reviewing', launchKind: 'known_answer', prepared, ackUnknownCost: false },
        });
      } catch (err) {
        if (generationRef.current !== gen || activeKeyRef.current !== studyKey) return;
        const parsed = toLaunchError(err, 'Failed to prepare Layer A known-answer check.');
        setScoped({ studyKey, state: { kind: 'error', launchKind: 'known_answer', ...parsed } });
      }
    },
    [canKnownAnswer, study, studyKey]
  );

  const prepareCalibration = useCallback(
    async (options: CalibrationLaunchOptions = {}) => {
      if (!canCalibration) return;
      const gen = generationRef.current + 1;
      generationRef.current = gen;
      setScoped({ studyKey, state: { kind: 'preparing', launchKind: 'calibration' } });
      try {
        const knownBadInstructionsFile =
          calibrationControl(study) === 'plan-only' ? await stagePlanOnlyControl(study.study_id, catalog) : undefined;
        if (generationRef.current !== gen || activeKeyRef.current !== studyKey) return;
        const prepared = await prepareCalibrationForStudy(study, { ...options, knownBadInstructionsFile });
        if (generationRef.current !== gen || activeKeyRef.current !== studyKey) return;
        if (
          knownBadInstructionsFile &&
          prepared.card.arms.find((arm) => arm.name === 'known-bad')?.instructions_file !== knownBadInstructionsFile
        ) {
          throw new Error('The calibration plan does not include the staged planning-only control. Launch refused.');
        }
        setScoped({
          studyKey,
          state: { kind: 'reviewing', launchKind: 'calibration', prepared, ackUnknownCost: false },
        });
      } catch (err) {
        if (generationRef.current !== gen || activeKeyRef.current !== studyKey) return;
        const parsed = toLaunchError(err, 'Failed to prepare Layer B single-window calibration.');
        setScoped({ studyKey, state: { kind: 'error', launchKind: 'calibration', ...parsed } });
      }
    },
    [canCalibration, catalog, study, studyKey]
  );

  const setAckUnknownCost = useCallback(
    (ack: boolean) => {
      setScoped((prev) =>
        prev.studyKey === studyKey && prev.state.kind === 'reviewing'
          ? { studyKey, state: { ...prev.state, ackUnknownCost: ack } }
          : prev
      );
    },
    [studyKey]
  );

  const confirmPending = useCallback(async () => {
    if (state.kind !== 'reviewing') return;
    const { launchKind, prepared, ackUnknownCost } = state;
    if (prepared.card.requires_unknown_cost_ack && !ackUnknownCost) {
      return;
    }
    // Latch synchronously, before React disables Confirm, including across a mode switch.
    if (submittedCards.current.has(prepared)) return;
    const finish = tracker.begin(launchKind, guided);
    if (!finish) return;
    submittedCards.current.add(prepared);
    const gen = generationRef.current + 1;
    generationRef.current = gen;
    setScoped({ studyKey, state: { kind: 'confirming', launchKind, prepared, ackUnknownCost } });
    try {
      const result = await confirmStudyTrustAction(prepared.confirm_token, ackUnknownCost);
      finish(result);
      if (generationRef.current !== gen || activeKeyRef.current !== studyKey) return;
      setScoped({ studyKey, state: { kind: 'confirmed', launchKind, result, guided } });
    } catch (err) {
      finish(undefined, err instanceof AppActionError && err.status >= 400 && err.status < 500 && err.status !== 408);
      if (generationRef.current !== gen || activeKeyRef.current !== studyKey) return;
      const parsed = toLaunchError(err, 'Failed to confirm Step 8 launch.');
      setScoped({ studyKey, state: { kind: 'error', launchKind, ...parsed } });
      return;
    }
    if (!guided || launchKind === 'known_answer') successRef.current?.();
  }, [guided, state, studyKey, tracker]);

  const dismiss = useCallback(() => {
    if (!tracker.dismiss()) return;
    generationRef.current += 1;
    setScoped({ studyKey, state: IDLE_STATE });
  }, [studyKey, tracker]);

  const onLaunchKnownAnswer = canKnownAnswer
    ? () => {
        void prepareKnownAnswer();
      }
    : undefined;

  const onLaunchCalibration = canCalibration
    ? () => {
        void prepareCalibration();
      }
    : undefined;

  return {
    state,
    busy,
    onLaunchKnownAnswer,
    onLaunchCalibration,
    prepareKnownAnswer,
    prepareCalibration,
    setAckUnknownCost,
    confirmPending,
    dismiss,
  };
}
