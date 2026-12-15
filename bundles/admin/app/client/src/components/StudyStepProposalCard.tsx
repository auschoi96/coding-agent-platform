// Renders a typed StudyStepProposal inside AssistantDrawer as a field-level before/after diff
// (explicitly including removals), with Reject (discard without writing) and Review in Studio
// (typed React app-state handoff — never a URL or safeRelativeChangeUrl extension).

import { Badge, Button } from '@databricks/appkit-ui/react';
import { ArrowRight, Eye, FileDiff, XCircle } from 'lucide-react';
import { escapeInvisibleChars } from '@/lib/assistant';
import { computeStudyProposalDiff, formatProposalDiffValue, getStepEditorCapability } from '@/lib/study-step-proposal';
import type { StudyStepProposal } from '../../../shared/study-types';

export interface StudyStepProposalCardProps {
  proposal: StudyStepProposal;
  status: 'pending' | 'rejected' | 'handed_off';
  onReject: (proposal: StudyStepProposal) => void;
  onReviewInStudio: (proposal: StudyStepProposal) => void;
}

export function StudyStepProposalCard({ proposal, status, onReject, onReviewInStudio }: StudyStepProposalCardProps) {
  const diff = computeStudyProposalDiff(proposal);
  const capability = getStepEditorCapability(proposal.step);
  const removals = diff.filter((entry) => entry.kind === 'removed').length;

  return (
    <div
      className="rounded-lg border border-border bg-card p-3 space-y-2.5 text-xs"
      data-testid="study-step-proposal-card"
      data-study-id={proposal.studyId}
      data-step={String(proposal.step)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <FileDiff className="size-3.5 text-primary" aria-hidden="true" />
          <span>{capability.label}</span>
          <Badge variant="outline" className="font-mono text-[10px]">
            {proposal.studyId} &middot; rev {proposal.expectedRevision}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {!capability.lossless && (
            <Badge variant="secondary" className="text-[10px]" data-testid="study-proposal-lossy-badge">
              Read-only preview
            </Badge>
          )}
          <Badge variant="outline" className="text-[10px]">
            Not saved
          </Badge>
        </div>
      </div>

      {proposal.guardrailsChecked.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
          <span>Guardrails checked:</span>
          {proposal.guardrailsChecked.map((g) => (
            <Badge key={g} variant="outline" className="font-mono text-[10px]">
              {escapeInvisibleChars(g)}
            </Badge>
          ))}
        </div>
      )}

      {!capability.lossless && capability.readOnlyReason && (
        <p className="rounded border border-border bg-muted/40 px-2 py-1.5 text-[11px] text-muted-foreground">
          {capability.readOnlyReason}
        </p>
      )}

      {diff.length === 0 ? (
        <div className="text-[11px] text-muted-foreground" data-testid="study-proposal-diff-empty">
          No field differences relative to revision {proposal.expectedRevision}.
        </div>
      ) : (
        <details className="space-y-2" data-testid="study-proposal-details">
          <summary className="cursor-pointer text-link">
            Review {diff.length} {diff.length === 1 ? 'change' : 'changes'}
            {removals > 0 && ` including ${removals} ${removals === 1 ? 'removal' : 'removals'}`}
          </summary>
          <div
            className="space-y-1 rounded border border-border bg-muted/20 p-2 font-mono text-[11px]"
            data-testid="study-proposal-diff"
          >
            {diff.map((entry) => (
              <div
                key={`${entry.kind}:${entry.path}`}
                className="space-y-0.5 border-b border-border/60 pb-1 last:border-b-0 last:pb-0"
                data-testid={`study-diff-row-${entry.kind}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">{escapeInvisibleChars(entry.path)}</span>
                  <Badge variant="outline" className="text-[10px]">
                    {entry.kind}
                  </Badge>
                </div>
                {entry.kind !== 'added' && (
                  <div className="text-destructive break-all">
                    - {escapeInvisibleChars(formatProposalDiffValue(entry.before))}
                  </div>
                )}
                {entry.kind !== 'removed' && (
                  <div className="text-primary break-all">
                    + {escapeInvisibleChars(formatProposalDiffValue(entry.after))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </details>
      )}

      {status === 'rejected' ? (
        <div className="text-[11px] text-muted-foreground" data-testid="study-proposal-rejected-note">
          Proposal rejected — discarded with zero writes.
        </div>
      ) : status === 'handed_off' ? (
        <div className="text-[11px] text-muted-foreground" data-testid="study-proposal-handed-off-note">
          Sent to Studio for review. Explicit Save in Studio is required to persist a new revision.
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="study-proposal-reject-btn"
            onClick={() => onReject(proposal)}
          >
            <XCircle className="mr-1 size-3.5" aria-hidden="true" />
            Reject
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="study-proposal-review-btn"
            disabled={diff.length === 0}
            onClick={() => onReviewInStudio(proposal)}
          >
            {capability.lossless ? (
              <>
                <ArrowRight className="mr-1 size-3.5" aria-hidden="true" />
                Review in Studio
              </>
            ) : (
              <>
                <Eye className="mr-1 size-3.5" aria-hidden="true" />
                Inspect Read-Only in Studio
              </>
            )}
          </Button>
        </div>
      )}
    </div>
  );
}
