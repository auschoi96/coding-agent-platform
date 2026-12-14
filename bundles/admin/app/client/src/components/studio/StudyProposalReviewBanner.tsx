// Studio-side proposal review, refusal, read-only lossy preview, conflict retention, and
// post-save interview resume banner (B2).

import { Alert, AlertDescription, AlertTitle, Badge, Button } from '@databricks/appkit-ui/react';
import { AlertTriangle, CheckCircle2, Eye, FileDiff, Sparkles, X } from 'lucide-react';
import { escapeInvisibleChars } from '@/lib/assistant';
import {
  formatProposalDiffValue,
  getStepEditorCapability,
  type StudyInterviewQuestion,
  type StudyProposalDiffEntry,
} from '@/lib/study-step-proposal';
import type { StudySpecRevision, StudyStepProposal } from '../../../../shared/study-types';

export type StudioProposalReviewState =
  | { kind: 'idle' }
  | {
      kind: 'staged';
      proposal: StudyStepProposal;
      diff: StudyProposalDiffEntry[];
    }
  | {
      kind: 'read_only_lossy';
      proposal: StudyStepProposal;
      diff: StudyProposalDiffEntry[];
      reason: string;
    }
  | {
      kind: 'refused';
      proposal: StudyStepProposal;
      refusalKind: string;
      message: string;
    };

export interface StudioRevisionConflictState {
  attemptedExpectedRevision: number;
  serverRevision: StudySpecRevision | null;
  error: string;
  nextAction?: string;
}

export interface StudyProposalReviewBannerProps {
  reviewState: StudioProposalReviewState;
  conflict: StudioRevisionConflictState | null;
  nextQuestion: StudyInterviewQuestion | null;
  onDiscardStaged: () => void;
  onDismissReview: () => void;
  onDismissConflict: () => void;
  onRequestFreshDiff: (prompt: string) => void;
}

export function StudyProposalReviewBanner({
  reviewState,
  conflict,
  nextQuestion,
  onDiscardStaged,
  onDismissReview,
  onDismissConflict,
  onRequestFreshDiff,
}: StudyProposalReviewBannerProps) {
  return (
    <div className="space-y-2">
      {conflict && (
        <Alert variant="destructive" data-testid="studio-revision-conflict">
          <AlertTriangle className="size-4" aria-hidden="true" />
          <AlertTitle className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>Revision conflict — local edits retained (save did not overwrite)</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onDismissConflict}
              data-testid="studio-conflict-dismiss-btn"
            >
              Dismiss
            </Button>
          </AlertTitle>
          <AlertDescription className="space-y-1.5 text-xs">
            <div>{conflict.error}</div>
            {conflict.serverRevision ? (
              <div className="font-mono" data-testid="studio-conflict-server-rev">
                Attempted save against rev {conflict.attemptedExpectedRevision}; latest server revision is rev{' '}
                {conflict.serverRevision.revision_num} (status: {conflict.serverRevision.status}, updated by{' '}
                {conflict.serverRevision.owner_user}). Your local edits are preserved below — review the difference and
                request a fresh diff before saving.
              </div>
            ) : (
              <div>
                Attempted save against rev {conflict.attemptedExpectedRevision}. Your local edits are preserved below —
                reload the latest server revision and request a fresh diff before saving.
              </div>
            )}
            {conflict.nextAction && <div className="text-muted-foreground">{conflict.nextAction}</div>}
            <div className="pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="studio-conflict-fresh-diff-btn"
                onClick={() =>
                  onRequestFreshDiff(
                    conflict.serverRevision
                      ? `My save conflicted on study "${conflict.serverRevision.study_id}" (server is now at revision ${conflict.serverRevision.revision_num}). Please inspect the latest saved revision and propose a fresh diff.`
                      : 'My save conflicted on the open study. Please inspect the latest saved revision and propose a fresh diff.'
                  )
                }
              >
                <Sparkles className="mr-1.5 size-3.5" aria-hidden="true" />
                Request fresh diff in Assistant
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {reviewState.kind === 'refused' && (
        <Alert variant="destructive" data-testid="studio-proposal-refused" data-refusal-kind={reviewState.refusalKind}>
          <AlertTriangle className="size-4" aria-hidden="true" />
          <AlertTitle className="flex items-center justify-between gap-2 text-xs">
            <span>Proposal not applied ({reviewState.refusalKind})</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onDismissReview}
              data-testid="studio-proposal-dismiss-btn"
            >
              <X className="mr-1 size-3.5" aria-hidden="true" />
              Dismiss
            </Button>
          </AlertTitle>
          <AlertDescription className="text-xs">{reviewState.message}</AlertDescription>
        </Alert>
      )}

      {reviewState.kind === 'read_only_lossy' && (
        <Alert data-testid="studio-proposal-readonly">
          <Eye className="size-4" aria-hidden="true" />
          <AlertTitle className="flex items-center justify-between gap-2 text-xs">
            <span>Read-only proposal preview — {getStepEditorCapability(reviewState.proposal.step).label}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onDismissReview}
              data-testid="studio-proposal-dismiss-btn"
            >
              Dismiss
            </Button>
          </AlertTitle>
          <AlertDescription className="space-y-2 text-xs">
            <div>{reviewState.reason}</div>
            <div className="space-y-1 rounded border border-border bg-muted/20 p-2 font-mono text-[11px]">
              {reviewState.diff.map((entry) => (
                <div key={`${entry.kind}:${entry.path}`}>
                  <span className="font-semibold">{escapeInvisibleChars(entry.path)}</span>{' '}
                  <Badge variant="outline" className="text-[10px]">
                    {entry.kind}
                  </Badge>
                  {entry.kind !== 'added' && (
                    <div className="text-destructive">
                      - {escapeInvisibleChars(formatProposalDiffValue(entry.before))}
                    </div>
                  )}
                  {entry.kind !== 'removed' && (
                    <div className="text-primary">+ {escapeInvisibleChars(formatProposalDiffValue(entry.after))}</div>
                  )}
                </div>
              ))}
            </div>
          </AlertDescription>
        </Alert>
      )}

      {reviewState.kind === 'staged' && (
        <Alert data-testid="studio-proposal-staged">
          <FileDiff className="size-4" aria-hidden="true" />
          <AlertTitle className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>
              Staged proposal in {getStepEditorCapability(reviewState.proposal.step).label} (rev{' '}
              {reviewState.proposal.expectedRevision}) — not saved yet
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onDiscardStaged}
              data-testid="studio-proposal-discard-btn"
            >
              Discard staged proposal
            </Button>
          </AlertTitle>
          <AlertDescription className="text-xs">
            Review the {reviewState.diff.length} proposed field change{reviewState.diff.length === 1 ? '' : 's'} in the
            editor below, then click Save explicitly to persist a new revision. Saving does not lock, stage, approve, or
            launch any run.
          </AlertDescription>
        </Alert>
      )}

      {nextQuestion && (
        <Alert data-testid="studio-next-question">
          <CheckCircle2 className="size-4 text-primary" aria-hidden="true" />
          <AlertTitle className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>Revision saved — next unresolved question (Step {nextQuestion.step})</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="studio-resume-interview-btn"
              onClick={() => onRequestFreshDiff(nextQuestion.question)}
            >
              <Sparkles className="mr-1.5 size-3.5" aria-hidden="true" />
              Continue in Assistant
            </Button>
          </AlertTitle>
          <AlertDescription className="text-xs">{nextQuestion.question}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
