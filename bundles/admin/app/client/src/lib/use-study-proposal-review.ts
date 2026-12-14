// Self-contained hook managing B2 proposal handoff consumption, dirty-draft protection,
// conflict retention + separate server reload, and post-save next-question resumption.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { getStudy, StudyApiError } from '@/lib/studies';
import { useStudyProposalHandoff } from '@/lib/study-proposal-handoff';
import {
  getNextUnansweredInterviewQuestion,
  isStepDraftDirty,
  validateProposalAgainstOpenDraft,
  type StudyEditorDrafts,
  type StudyInterviewQuestion,
} from '@/lib/study-step-proposal';
import type {
  StudioProposalReviewState,
  StudioRevisionConflictState,
} from '@/components/studio/StudyProposalReviewBanner';
import type { StudySpecRevision, StudyStepProposal } from '../../../shared/study-types';

export interface UseStudyProposalReviewOptions {
  activeStudy: StudySpecRevision | null;
  canEdit: boolean;
  drafts: StudyEditorDrafts;
  baselineDrafts: StudyEditorDrafts;
  onStageLosslessProposal: (proposal: StudyStepProposal) => void;
  onNavigateStep: (step: number) => void;
  onDiscardToCanonical: (step: StudyStepProposal['step']) => void;
}

export interface UseStudyProposalReviewResult {
  reviewState: StudioProposalReviewState;
  conflict: StudioRevisionConflictState | null;
  nextQuestion: StudyInterviewQuestion | null;
  stagedExpectedRevision: number | null;
  handleSaveSuccess: (canonicalStudy: StudySpecRevision) => void;
  handleSaveConflict: (err: StudyApiError, attemptedExpectedRevision: number) => Promise<void>;
  discardStaged: () => void;
  dismissReview: () => void;
  dismissConflict: () => void;
  requestFreshDiff: (prompt: string) => void;
}

export function useStudyProposalReview({
  activeStudy,
  canEdit,
  drafts,
  baselineDrafts,
  onStageLosslessProposal,
  onNavigateStep,
  onDiscardToCanonical,
}: UseStudyProposalReviewOptions): UseStudyProposalReviewResult {
  const handoff = useStudyProposalHandoff();
  const [reviewState, setReviewState] = useState<StudioProposalReviewState>({ kind: 'idle' });
  const [conflict, setConflict] = useState<StudioRevisionConflictState | null>(null);
  const [nextQuestion, setNextQuestion] = useState<StudyInterviewQuestion | null>(null);

  useEffect(() => {
    handoff?.setActiveStudySnapshot(activeStudy);
  }, [activeStudy, handoff]);

  const handleIncomingProposal = useCallback(
    (proposal: StudyStepProposal) => {
      const isDirty = isStepDraftDirty(proposal.step, activeStudy, drafts, baselineDrafts);
      const verdict = validateProposalAgainstOpenDraft({
        proposal,
        activeStudy,
        isDirty,
        canEdit,
      });

      setNextQuestion(null);

      if (!verdict.ok) {
        setReviewState({
          kind: 'refused',
          proposal,
          refusalKind: verdict.kind,
          message: verdict.message,
        });
        return;
      }

      if (verdict.mode === 'read_only_lossy') {
        onNavigateStep(proposal.step);
        setReviewState({
          kind: 'read_only_lossy',
          proposal,
          diff: verdict.diff,
          reason: verdict.reason,
        });
        return;
      }

      onNavigateStep(proposal.step);
      onStageLosslessProposal(proposal);
      setConflict(null);
      setReviewState({
        kind: 'staged',
        proposal,
        diff: verdict.diff,
      });
    },
    [activeStudy, baselineDrafts, canEdit, drafts, onNavigateStep, onStageLosslessProposal]
  );

  const subscribeToProposals = handoff?.subscribeToProposals;

  useEffect(() => {
    if (!subscribeToProposals) return;
    return subscribeToProposals(handleIncomingProposal);
  }, [subscribeToProposals, handleIncomingProposal]);

  const stagedExpectedRevision = useMemo(
    () => (reviewState.kind === 'staged' ? reviewState.proposal.expectedRevision : null),
    [reviewState]
  );

  const handleSaveSuccess = useCallback((canonicalStudy: StudySpecRevision) => {
    setReviewState({ kind: 'idle' });
    setConflict(null);
    setNextQuestion(getNextUnansweredInterviewQuestion(canonicalStudy));
  }, []);

  const handleSaveConflict = useCallback(
    async (err: StudyApiError, attemptedExpectedRevision: number) => {
      let serverRevision: StudySpecRevision | null = null;
      if (activeStudy) {
        try {
          const detail = await getStudy(activeStudy.study_id);
          serverRevision = detail.study ?? null;
        } catch {
          serverRevision = null;
        }
      }
      setConflict({
        attemptedExpectedRevision,
        serverRevision,
        error: err.message,
        nextAction: err.nextAction,
      });
    },
    [activeStudy]
  );

  const discardStaged = useCallback(() => {
    if (reviewState.kind === 'staged') {
      onDiscardToCanonical(reviewState.proposal.step);
    }
    setReviewState({ kind: 'idle' });
  }, [onDiscardToCanonical, reviewState]);

  const dismissReview = useCallback(() => {
    setReviewState({ kind: 'idle' });
  }, []);

  const dismissConflict = useCallback(() => {
    setConflict(null);
  }, []);

  const requestFreshDiff = useCallback(
    (prompt: string) => {
      handoff?.openInterviewPrompt(prompt);
    },
    [handoff]
  );

  return {
    reviewState,
    conflict,
    nextQuestion,
    stagedExpectedRevision,
    handleSaveSuccess,
    handleSaveConflict,
    discardStaged,
    dismissReview,
    dismissConflict,
    requestFreshDiff,
  };
}
