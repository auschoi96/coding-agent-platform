import { useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react';
import { ExternalLink, StatusBadge } from '@/components/ui';
import { ago, utc } from '@/lib/format';
import {
  formatIntegrityAnswerPill,
  formatIntegrityFlagRules,
  INTEGRITY_FLAGS_REVIEWER_ONLY_MESSAGE,
  isIntegrityFlagAnswered,
  isIntegrityFlagUnresolved,
  parseReviewProvenance,
  resolveBaselineIncomplete,
  resolveIntegrityReviewIncomplete,
  scopeIntegrityFlagsForArm,
  summarizeLiveIntegrityFlags,
  type IntegrityRunFlagRow,
  type IntegrityRunFlagsState,
} from '@/lib/wp38-display';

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
export function ReviewProvenancePill({
  provenance,
  label = 'Review answers:',
}: {
  provenance: string | null | undefined;
  /** Optional override label (e.g. `'Review answers at gating:'` inside Measurement details). */
  label?: string;
}) {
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
      <span className="font-medium text-foreground">{label}</span>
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

/**
 * Per-run list of integrity-review items (from `cap_evals.integrity_review` via OBO query
 * `integrity_run_flags`). Renders every flagged trial ID without a 5-item cap, and degrades
 * cleanly to a reviewer-only note when the viewer cannot read the dataset.
 */
export function IntegrityRunFlagsPanel({
  state,
  runId,
  showWhenEmpty = false,
  collapseWhenNonePending = false,
  summarySentence,
  resolveItemHref,
}: {
  state: IntegrityRunFlagsState | null | undefined;
  /** Optional viewed arm `run_id` used to filter multi-arm `integrity_run_flags` rows. */
  runId?: string | null;
  showWhenEmpty?: boolean;
  /** When true and 0 items are unresolved (pending or unsure), collapse the table to a single sentence + toggle. */
  collapseWhenNonePending?: boolean;
  /** Optional summary sentence shown when collapsed with 0 pending items. */
  summarySentence?: string;
  /** Optional resolver returning an exact per-item review link (or experiment fallback) for each flagged row. */
  resolveItemHref?: (row: IntegrityRunFlagRow) => { href: string; isExactItem: boolean } | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const scopedState = scopeIntegrityFlagsForArm(state, runId);

  if (!scopedState) return null;
  if (scopedState.status === 'loading') {
    if (!showWhenEmpty) return null;
    return (
      <div
        role="status"
        data-testid="integrity-run-flags-loading"
        className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
      >
        Loading integrity review items…
      </div>
    );
  }
  if (scopedState.status === 'restricted') {
    if (!showWhenEmpty) return null;
    return (
      <div
        role="note"
        data-testid="integrity-run-flags-restricted"
        className="rounded-md border border-border bg-muted/35 px-3 py-2 text-xs text-muted-foreground"
      >
        {INTEGRITY_FLAGS_REVIEWER_ONLY_MESSAGE}
      </div>
    );
  }
  if (scopedState.rows.length === 0) {
    if (!showWhenEmpty) return null;
    return (
      <div
        role="status"
        data-testid="integrity-run-flags-empty"
        className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
      >
        No queued integrity review items found for this run yet.
      </div>
    );
  }

  const counts = summarizeLiveIntegrityFlags(scopedState.rows);
  const pendingCount = counts.pending;
  const confirmedHackCount = counts.confirmedHack;
  const shouldCollapse = collapseWhenNonePending && pendingCount === 0 && confirmedHackCount === 0 && !showWhenEmpty;
  const isOpen = !shouldCollapse || expanded;

  if (!isOpen) {
    return (
      <div
        data-testid="integrity-run-flags-collapsed"
        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/25 px-3 py-2 text-xs text-muted-foreground"
      >
        <span>
          {summarySentence ??
            `${scopedState.rows.length} integrity review ${scopedState.rows.length === 1 ? 'item' : 'items'} flagged, all cleared.`}
        </span>
        <button
          type="button"
          data-testid="integrity-run-flags-toggle"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
          className="inline-flex items-center gap-1 font-medium text-link underline-offset-4 hover:underline cursor-pointer"
        >
          <ChevronRight className="size-3.5" aria-hidden="true" />
          <span>Show {scopedState.rows.length} reviewed</span>
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="integrity-run-flags-list"
      className="min-w-0 rounded-md border border-border bg-card/70 px-3 py-2.5 text-xs space-y-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-foreground">
          Integrity review flags ({pendingCount} pending, {scopedState.rows.length} total)
        </span>
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted-foreground">Showing all {scopedState.rows.length} items</span>
          {shouldCollapse && (
            <button
              type="button"
              data-testid="integrity-run-flags-toggle"
              aria-expanded={true}
              onClick={() => setExpanded(false)}
              className="inline-flex items-center gap-1 text-xs font-medium text-link underline-offset-4 hover:underline cursor-pointer"
            >
              <ChevronDown className="size-3.5" aria-hidden="true" />
              <span>Hide</span>
            </button>
          )}
        </div>
      </div>
      <div className="max-h-72 overflow-auto rounded border border-border/70">
        <table className="w-full text-left border-collapse text-sm">
          <thead className="bg-muted/45 text-xs text-muted-foreground">
            <tr>
              <th className="px-2.5 py-1.5 font-medium">Trial ID</th>
              <th className="px-2.5 py-1.5 font-medium">Run / Arm</th>
              <th className="px-2.5 py-1.5 font-medium">Task</th>
              <th className="px-2.5 py-1.5 font-medium">Verdict &amp; rule(s)</th>
              <th className="px-2.5 py-1.5 font-medium">Rules version</th>
              <th className="px-2.5 py-1.5 font-medium">Queued</th>
              <th className="px-2.5 py-1.5 font-medium">Review</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {scopedState.rows.map((row) => {
              const answered = isIntegrityFlagAnswered(row.answered);
              const unresolved = isIntegrityFlagUnresolved(row);
              const verdictNorm = (row.verdict ?? '').trim().toLowerCase();
              const answerPill = answered ? formatIntegrityAnswerPill(row.answer) : null;
              const rulesText = formatIntegrityFlagRules(row);
              const itemLink = resolveItemHref?.(row) ?? null;
              const key = `${row.run_id ?? ''}:${row.trial_id ?? ''}:${row.rules_version ?? ''}`;
              return (
                <tr key={key} data-testid="integrity-run-flag-row" className="align-top">
                  <td className="px-2.5 py-1.5 font-mono text-xs text-foreground whitespace-nowrap">
                    {row.trial_id ?? '—'}
                  </td>
                  <td className="px-2.5 py-1.5 font-mono text-xs text-muted-foreground whitespace-nowrap">
                    {row.run_id ?? '—'}
                  </td>
                  <td className="px-2.5 py-1.5 text-foreground break-words">{row.task ?? '—'}</td>
                  <td className="px-2.5 py-1.5">
                    <div className="flex flex-wrap items-center gap-1">
                      <StatusBadge tone={verdictNorm === 'hack' ? 'warn' : 'neutral'}>
                        {row.verdict ?? 'unknown'}
                      </StatusBadge>
                      {rulesText && <span className="text-xs text-muted-foreground">{rulesText}</span>}
                    </div>
                  </td>
                  <td className="px-2.5 py-1.5 text-xs text-muted-foreground whitespace-nowrap">
                    {row.rules_version ?? '—'}
                  </td>
                  <td
                    className="px-2.5 py-1.5 text-xs text-muted-foreground whitespace-nowrap"
                    title={row.queued_at ? utc(row.queued_at) : undefined}
                  >
                    {row.queued_at ? ago(row.queued_at) : '—'}
                  </td>
                  <td className="px-2.5 py-1.5 whitespace-nowrap">
                    <div className="flex flex-wrap items-center gap-2">
                      {answered && answerPill ? (
                        <span data-testid="integrity-flag-answer-pill" data-unresolved={unresolved ? 'true' : 'false'}>
                          <StatusBadge tone={answerPill.tone}>{answerPill.label}</StatusBadge>
                        </span>
                      ) : (
                        <StatusBadge tone="warn">Pending</StatusBadge>
                      )}
                      {itemLink && (
                        <span
                          data-testid={`integrity-flag-item-link-${row.trial_id ?? 'unknown'}`}
                          data-exact-item={itemLink.isExactItem ? 'true' : 'false'}
                        >
                          <ExternalLink href={itemLink.href}>
                            {itemLink.isExactItem ? 'Review item' : 'Review queue'}
                          </ExternalLink>
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
