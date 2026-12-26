// Self-contained React hook driving Step 8 Trust Check broker launches (Layer A & Layer B).
//
// Enforces:
// - When preconditions aren't met (not sealed, missing suite/job_key, read-only user), handlers
//   return `undefined` so `TrustCheckPanel` stays in H4's disabled "Not connected in this release" state.
// - Two-step broker flow: clicking a launch button calls `/api/cc/actions/prepare` and opens a review
//   card; `/api/cc/actions/confirm` runs ONLY on explicit human confirmation.
// - Study/revision/digest change immediately invalidates any pending confirmation token or in-flight request.

import { completedGraderCheck, useStudySubmission, useStudyIdentity, withLaunchLock } from './study-submission';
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
import { matchesStudyInstallation } from '../../../shared/study-launch-validation';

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
  studioOnce: boolean;
  beforeConfirm: () => Promise<boolean>;
  knownAnswerCompleted?: boolean;
}

export interface UseTrustCheckLaunchResult {
  state: TrustCheckLaunchState;
  busy: boolean;
  onLaunchKnownAnswer?: () => void;
  onLaunchCalibration?: (workers?: number) => void;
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

function verifyCheck(study: StudySpecRevision, prepared: PrepareActionResponse, kind: TrustCheckLaunchKind) {
  const card = prepared?.card;
  const binding = card?.study_binding;
  const known = kind === 'known_answer';
  if (
    !prepared?.confirm_token ||
    card?.studio_once !== true ||
    !matchesStudyInstallation(study, card) ||
    !binding ||
    binding.study_id !== study.study_id ||
    binding.study_revision !== study.revision_num ||
    binding.measurement_mode !== study.claims_matrix?.measurement_mode ||
    binding.study_run_kind !== 'calibration' ||
    binding.value_card_digest !== study.value_card_digest ||
    binding.study_lock_digest !== study.study_lock_digest ||
    card.suite !== study.claims_matrix?.suite_name ||
    card.has_invisible_unicode ||
    (card.estimated_cost_usd === null && !card.requires_unknown_cost_ack) ||
    (known
      ? card.action_name !== 'launch_known_answer' ||
        card.job_key !== 'cap_known_answer' ||
        card.dry_run ||
        card.estimated_cost_usd !== 0 ||
        card.arms.length !== 0
      : card.action_name !== 'launch_eval_run' ||
        !card.calibration_mode ||
        card.job_key !== study.arms_plan?.job_key ||
        card.arms.map((a) => a.name).join(',') !== 'aa-null,known-bad' ||
        card.attempts !== study.arms_plan?.attempts)
  ) {
    throw new Error('The check does not match this benchmark. Review the saved setup again.');
  }
}

const IDLE_STATE: TrustCheckLaunchState = { kind: 'idle' };

export function useTrustCheckLaunch({
  study,
  catalog,
  canEdit,
  guided = false,
  studioOnce,
  onLaunchSucceeded,
  beforeConfirm,
  knownAnswerCompleted = false,
}: UseTrustCheckLaunchOptions): UseTrustCheckLaunchResult {
  const user = useStudyIdentity();
  const studyKey = JSON.stringify([
    user,
    canEdit,
    catalog,
    study.status,
    `${study.study_id}:${study.revision_num}:${study.study_lock_digest ?? ''}:${study.value_card_digest ?? ''}`,
  ]);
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
  const receipt =
    canEdit && !(studioOnce && knownAnswerCompleted && tracker.submission?.kind === 'known_answer')
      ? tracker.submission
      : undefined;
  let state: TrustCheckLaunchState = scoped.studyKey === studyKey ? scoped.state : IDLE_STATE;
  if (
    studioOnce &&
    knownAnswerCompleted &&
    (state.kind === 'confirmed' || state.kind === 'error') &&
    state.launchKind === 'known_answer'
  )
    state = IDLE_STATE;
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
  const canKnownAnswer = !receipt && !(studioOnce && knownAnswerCompleted) && canLaunchStudyKnownAnswer(study, canEdit);
  const canCalibration =
    (studioOnce ? knownAnswerCompleted && !receipt : !receipt || completedGraderCheck(receipt)) &&
    canLaunchStudyCalibration(study, canEdit);
  const busy = state.kind === 'preparing' || state.kind === 'confirming' || state.kind === 'submitted';

  const prepareKnownAnswer = useCallback(
    async (options: KnownAnswerLaunchOptions = {}) => {
      if (!canKnownAnswer) return;
      const gen = generationRef.current + 1;
      generationRef.current = gen;
      setScoped({ studyKey, state: { kind: 'preparing', launchKind: 'known_answer' } });
      try {
        const prepared = await prepareKnownAnswerForStudy(study, options, studioOnce);
        if (generationRef.current !== gen || activeKeyRef.current !== studyKey) return;
        if (studioOnce) verifyCheck(study, prepared, 'known_answer');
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
    [canKnownAnswer, study, studyKey, studioOnce]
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
        const prepared = await prepareCalibrationForStudy(study, { ...options, knownBadInstructionsFile }, studioOnce);
        if (generationRef.current !== gen || activeKeyRef.current !== studyKey) return;
        if (
          knownBadInstructionsFile &&
          prepared.card.arms.find((arm) => arm.name === 'known-bad')?.instructions_file !== knownBadInstructionsFile
        ) {
          throw new Error('The calibration plan does not include the staged planning-only control. Launch refused.');
        }
        if (studioOnce) verifyCheck(study, prepared, 'calibration');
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
    [canCalibration, catalog, study, studyKey, studioOnce]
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
    if (activeKeyRef.current !== studyKey || !canEdit) return;
    submittedCards.current.add(prepared);
    const gen = generationRef.current + 1;
    generationRef.current = gen;
    setScoped({ studyKey, state: { kind: 'confirming', launchKind, prepared, ackUnknownCost } });
    const launched = await withLaunchLock(study.study_lock_digest ?? study.study_id, async () => {
      if (generationRef.current !== gen || activeKeyRef.current !== studyKey) return;
      if (studioOnce) {
        const verified = await beforeConfirm();
        if (generationRef.current !== gen || activeKeyRef.current !== studyKey) return;
        if (!verified) {
          setScoped({
            studyKey,
            state: { kind: 'error', launchKind, error: 'Recent activity changed. Review the check again.' },
          });
          return;
        }
      }
      const finish = tracker.begin(launchKind, guided, knownAnswerCompleted);
      if (!finish) {
        setScoped({ studyKey, state: IDLE_STATE });
        return;
      }
      try {
        const result = await confirmStudyTrustAction(prepared.confirm_token, ackUnknownCost, studioOnce);
        if (
          studioOnce &&
          (!result ||
            result.action_name !== prepared.card.action_name ||
            result.job_key !== prepared.card.job_key ||
            (!result.partial_launch && !/^[1-9]\d*$/.test(String(result.run_id))))
        )
          throw new Error('The check may have started. Checking activity.');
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
    }).catch(() => false);
    if (!launched && generationRef.current === gen && activeKeyRef.current === studyKey) {
      setScoped({
        studyKey,
        state: {
          kind: 'error',
          launchKind,
          error: 'Another tab may be submitting this study. Check recent activity before continuing.',
        },
      });
    }
  }, [guided, studioOnce, state, studyKey, tracker, canEdit, beforeConfirm, knownAnswerCompleted, study]);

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
    ? (workers?: number) => {
        void prepareCalibration({ nConcurrent: workers });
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
