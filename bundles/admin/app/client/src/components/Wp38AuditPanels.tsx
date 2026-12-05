import {
  Badge,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import { AlertTriangle, Clock, ShieldAlert } from 'lucide-react';
import { StatusBadge } from '@/components/ui';
import { escapeInvisibleChars } from '@/lib/format';
import {
  formatRolloutMissingness,
  formatSampleManifestAudit,
  formatSessionReviewAuditRows,
  parseReviewProvenance,
  resolveIntegrityReviewIncomplete,
  type RolloutMissingnessInput,
  type SampleManifestAuditInput,
  type SessionReviewAuditInput,
} from '@/lib/wp38-display';
import { formatDeltaInPoints } from '../../../shared/measurement-group';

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
 * §1.1: Renders the amber callout subtitle for `expired_integrity_review` Incomplete runs.
 */
export function IntegrityReviewIncompleteCallout({
  cardIncompleteKinds,
  rung,
}: {
  cardIncompleteKinds: string | null | undefined;
  rung?: string | null;
}) {
  const resolved = resolveIntegrityReviewIncomplete(cardIncompleteKinds, rung);
  if (!resolved || !resolved.subtitle) return null;
  return (
    <div
      role="status"
      data-testid="integrity-review-expired-callout"
      className="flex items-start gap-2 rounded-md border border-warning/45 bg-warning-subtle/60 px-3 py-2 text-xs text-warning-foreground"
    >
      <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
      <div className="space-y-0.5 leading-relaxed">
        <div className="font-semibold text-foreground">{resolved.badgeText}</div>
        <div>{resolved.subtitle}</div>
      </div>
    </div>
  );
}

/**
 * §1.2: Review provenance pill (`card.review_provenance`).
 * Hidden when `"none"` or absent; never collapses `rule` or `expired` into `human`.
 * Emphasizes `{E} expired` in amber when `E > 0`.
 */
export function ReviewProvenancePill({ provenance }: { provenance: string | null | undefined }) {
  const parsed = parseReviewProvenance(provenance);
  if (!parsed) return null;
  return (
    <div
      data-testid="review-provenance-pill"
      className="inline-flex flex-wrap items-center gap-x-1 rounded-md border border-border bg-muted/35 px-2.5 py-1 text-xs text-muted-foreground"
    >
      <span className="font-medium text-foreground">Review answers:</span>
      <span>{parsed.human} human</span>
      <span aria-hidden="true">·</span>
      <span>{parsed.rule} rule</span>
      <span aria-hidden="true">·</span>
      <span
        data-testid="review-provenance-expired"
        className={parsed.expired > 0 ? 'font-semibold text-warning-foreground' : undefined}
      >
        {parsed.expired} expired
      </span>
      <span aria-hidden="true">·</span>
      <span>{parsed.pending} pending</span>
    </div>
  );
}

/**
 * §3.1: Value suite sample manifest provenance & rule breakdown panel.
 */
export function SampleManifestAuditPanel({ manifest }: { manifest: SampleManifestAuditInput }) {
  const display = formatSampleManifestAudit(manifest);
  return (
    <div
      data-testid="sample-manifest-audit-panel"
      data-suppress-value-claim={display.suppressValueClaim ? 'true' : 'false'}
      className="rounded-lg border border-border bg-card p-3.5 space-y-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div data-testid="sample-manifest-summary" className="font-medium text-foreground">
          {display.summaryLine}
        </div>
        {display.diagnosticOnlyBadge && (
          <span data-testid="sample-manifest-diagnostic-only-badge">
            <StatusBadge tone="warn">{display.diagnosticOnlyBadge}</StatusBadge>
          </span>
        )}
      </div>

      {display.warningCallout && (
        <div
          role="status"
          data-testid="sample-manifest-warning-callout"
          className="flex items-start gap-2 rounded-md border border-warning/45 bg-warning-subtle/60 px-3 py-2 text-xs text-warning-foreground"
        >
          <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{display.warningCallout}</span>
        </div>
      )}

      {display.ruleRows.length > 0 && (
        <details data-testid="sample-manifest-rule-breakdown" className="rounded-md border border-rule bg-muted/20">
          <summary className="cursor-pointer px-3 py-2 font-medium text-foreground hover:bg-muted/35">
            Objective rule exclusions ({display.ruleRows.length})
          </summary>
          <ul className="divide-y divide-rule border-t border-rule px-3 py-1">
            {display.ruleRows.map((row) => (
              <li
                key={row.ruleId}
                data-testid={`sample-manifest-rule-${row.ruleId}`}
                className="flex items-center justify-between gap-2 py-1.5"
              >
                <div className="min-w-0">
                  <div className="text-foreground">{escapeInvisibleChars(row.label)}</div>
                  <div className="font-mono text-xs text-muted-foreground">{escapeInvisibleChars(row.ruleId)}</div>
                </div>
                <Badge variant="secondary" className="font-mono text-xs shrink-0">
                  {row.count}
                </Badge>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/**
 * §3.2: Online Session Review audit table consuming `classify_session_review_answers(...)`.
 */
export function SessionReviewAuditTable({ audit }: { audit: SessionReviewAuditInput }) {
  const rows = formatSessionReviewAuditRows(audit);
  return (
    <div data-testid="session-review-audit-table" className="rounded-lg border border-border bg-card overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow className="bg-muted/35 hover:bg-muted/35">
            <TableHead className="pl-4">Question</TableHead>
            <TableHead className="text-right">Human</TableHead>
            <TableHead className="text-right">Objective rule</TableHead>
            <TableHead className="text-right">Expired (unreviewed)</TableHead>
            <TableHead className="pr-4 text-right">Pending</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.questionKey} data-testid={`session-review-audit-row-${row.questionKey}`}>
              <TableCell className="pl-4 font-mono text-xs font-medium text-foreground">{row.questionLabel}</TableCell>
              <TableCell className="text-right tabular-nums text-xs">{row.human}</TableCell>
              <TableCell className="text-right tabular-nums text-xs">
                <div>{row.objectiveRule}</div>
                {row.provisionalRuleCaveat && (
                  <div
                    data-testid="session-review-provisional-rule-caveat"
                    className="text-xs text-warning-foreground font-medium"
                  >
                    {row.provisionalRuleCaveat}
                  </div>
                )}
              </TableCell>
              <TableCell className="text-right tabular-nums text-xs">
                <div className={row.expiredUnreviewed > 0 ? 'font-medium text-warning-foreground' : undefined}>
                  {row.expiredUnreviewed}
                </div>
                {row.expiredDisplayLabel && (
                  <div
                    data-testid={`session-review-expired-label-${row.questionKey}`}
                    className="text-xs text-warning-foreground"
                  >
                    {row.expiredDisplayLabel}
                  </div>
                )}
              </TableCell>
              <TableCell className="pr-4 text-right tabular-nums text-xs">{row.pending}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/**
 * §4: Rollout comparison missingness & Manski worst-case bounds card consuming `check_rollout_missingness(...)`.
 */
export function RolloutMissingnessCard({ missingness }: { missingness: RolloutMissingnessInput }) {
  const display = formatRolloutMissingness(missingness);
  const deltaText = formatDeltaInPoints(
    missingness.observed_delta,
    missingness.observed_ci?.[0] ?? null,
    missingness.observed_ci?.[1] ?? null
  );

  return (
    <Card
      data-testid="rollout-missingness-card"
      data-rollout-status={display.status}
      className="gap-0 py-0 overflow-hidden shadow-xs"
    >
      <CardHeader className="border-b border-border/60 px-4 py-3 space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-sm font-semibold">Rollout review coverage</CardTitle>
            {display.badgeText && (
              <span data-testid="rollout-missingness-badge">
                <StatusBadge tone={display.badgeTone}>{display.badgeText}</StatusBadge>
              </span>
            )}
          </div>
          {display.status === 'eligible_for_confirmation' && (deltaText || display.manskiBoundsText) && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {deltaText && (
                <span data-testid="rollout-observed-delta" className="font-mono font-medium text-foreground">
                  Observed Δ = {deltaText}
                </span>
              )}
              {display.manskiBoundsText && (
                <Badge
                  variant="outline"
                  data-testid="rollout-manski-bounds"
                  className="font-mono text-xs text-foreground"
                >
                  {display.manskiBoundsText}
                </Badge>
              )}
            </div>
          )}
        </div>
        {display.subtitle && (
          <div
            data-testid="rollout-missingness-subtitle"
            className="flex items-center gap-1.5 text-xs text-muted-foreground"
          >
            <Clock className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{display.subtitle}</span>
          </div>
        )}
      </CardHeader>
      <CardContent className="px-4 py-3 space-y-2 text-xs">
        <div className="space-y-1 text-foreground">
          <div data-testid="rollout-arm-current" className="font-mono">
            {display.currentArmLine}
          </div>
          <div data-testid="rollout-arm-candidate" className="font-mono">
            {display.candidateArmLine}
          </div>
        </div>
        {display.status === 'inconclusive_missingness' && display.reasons.length > 0 && (
          <div
            role="status"
            data-testid="rollout-missingness-reasons"
            className="flex items-start gap-2 rounded-md border border-warning/45 bg-warning-subtle/60 px-3 py-2 text-xs text-warning-foreground"
          >
            <ShieldAlert className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
            <ul className="space-y-0.5">
              {display.reasons.map((reason) => (
                <li key={reason}>{escapeInvisibleChars(reason)}</li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
