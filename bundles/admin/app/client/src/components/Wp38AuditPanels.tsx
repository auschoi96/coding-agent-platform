import { AlertTriangle } from 'lucide-react';
import { ExternalLink, StatusBadge } from '@/components/ui';
import { parseReviewProvenance, resolveBaselineIncomplete, resolveIntegrityReviewIncomplete } from '@/lib/wp38-display';

/**
 * §1.1: Renders the amber badge distinguishing `expired_integrity_review`
 * (`Integrity review expired (>7d)`) from `awaiting_integrity_review` (`Awaiting integrity review`).
 * Never red Broken, never green Safe/Better.
 */
export function IntegrityReviewIncompleteBadge({
  cardIncompleteKinds,
  rung,
}: {
  cardIncompleteKinds: string | null | undefined;
  rung?: string | null;
}) {
  const resolved = resolveIntegrityReviewIncomplete(cardIncompleteKinds, rung);
  if (!resolved) return null;
  return (
    <span data-testid={`integrity-review-${resolved.kind}-badge`}>
      <StatusBadge tone={resolved.tone}>{resolved.badgeText}</StatusBadge>
    </span>
  );
}

/**
 * §1.1: Renders the amber callout subtitle for `expired_integrity_review` and `awaiting_integrity_review`
 * Incomplete runs, with distinct title "Why this is Incomplete" (never duplicating the chip text)
 * and an optional link to the eval experiment's review queues.
 */
export function IntegrityReviewIncompleteCallout({
  cardIncompleteKinds,
  rung,
  reviewQueuesHref,
}: {
  cardIncompleteKinds: string | null | undefined;
  rung?: string | null;
  reviewQueuesHref?: string | null;
}) {
  const resolved = resolveIntegrityReviewIncomplete(cardIncompleteKinds, rung);
  if (!resolved || !resolved.subtitle) return null;
  const testId =
    resolved.kind === 'expired_integrity_review'
      ? 'integrity-review-expired-callout'
      : 'integrity-review-awaiting-callout';
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex items-start gap-2 rounded-md border border-warning/45 bg-warning-subtle/60 px-3 py-2 text-xs text-warning-foreground"
    >
      <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
      <div className="space-y-0.5 leading-relaxed">
        {resolved.calloutTitle && <div className="font-semibold text-foreground">{resolved.calloutTitle}</div>}
        <div>{resolved.subtitle}</div>
        {reviewQueuesHref && (
          <div className="pt-0.5">
            <ExternalLink href={reviewQueuesHref}>Open eval experiment (review queues)</ExternalLink>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Renders the amber badge for `baseline_incomplete` Incomplete runs (`Baseline incomplete`).
 * Never red Broken, never green Safe/Better.
 */
export function BaselineIncompleteBadge({
  cardIncompleteKinds,
  rung,
}: {
  cardIncompleteKinds: string | null | undefined;
  rung?: string | null;
}) {
  const resolved = resolveBaselineIncomplete(cardIncompleteKinds, rung);
  if (!resolved) return null;
  return (
    <span data-testid="baseline-incomplete-badge">
      <StatusBadge tone={resolved.tone}>{resolved.badgeText}</StatusBadge>
    </span>
  );
}

/**
 * Renders the amber callout explaining `baseline_incomplete` Incomplete runs.
 */
export function BaselineIncompleteCallout({
  cardIncompleteKinds,
  rung,
}: {
  cardIncompleteKinds: string | null | undefined;
  rung?: string | null;
}) {
  const resolved = resolveBaselineIncomplete(cardIncompleteKinds, rung);
  if (!resolved) return null;
  return (
    <div
      role="status"
      data-testid="baseline-incomplete-callout"
      className="flex items-start gap-2 rounded-md border border-warning/45 bg-warning-subtle/60 px-3 py-2 text-xs text-warning-foreground"
    >
      <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
      <div className="space-y-0.5 leading-relaxed">
        <div className="font-semibold text-foreground">{resolved.calloutTitle}</div>
        <div>{resolved.subtitle}</div>
      </div>
    </div>
  );
}

/**
 * §1.2 (amended 02:45Z): Review provenance pill (`card.review_provenance`).
 * Hidden when `"none"` or absent; malformed non-empty labels show "Review answers: unreadable".
 * Uses commas (not "·", kit §7), never collapses `rule` or `expired` into `human`,
 * and emphasizes `{E} expired` in amber when `E > 0`.
 */
export function ReviewProvenancePill({ provenance }: { provenance: string | null | undefined }) {
  const parsed = parseReviewProvenance(provenance);
  if (!parsed) return null;
  if (parsed.kind === 'unreadable') {
    return (
      <div
        data-testid="review-provenance-pill"
        data-provenance-state="unreadable"
        className="inline-flex flex-wrap items-center rounded-md border border-warning/45 bg-warning-subtle/60 px-2.5 py-1 text-xs font-medium text-warning-foreground"
      >
        {parsed.text}
      </div>
    );
  }
  return (
    <div
      data-testid="review-provenance-pill"
      data-provenance-state="ok"
      className="inline-flex flex-wrap items-center gap-x-1 rounded-md border border-border bg-muted/35 px-2.5 py-1 text-xs text-muted-foreground"
    >
      <span className="font-medium text-foreground">Review answers:</span>
      <span>{parsed.human} human,</span>
      <span>{parsed.rule} rule,</span>
      <span
        data-testid="review-provenance-expired"
        className={parsed.expired > 0 ? 'font-semibold text-warning-foreground' : undefined}
      >
        {parsed.expired} expired,
      </span>
      <span>{parsed.pending} pending</span>
    </div>
  );
}
