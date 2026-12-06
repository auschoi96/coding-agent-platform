import { AlertTriangle, ShieldAlert } from 'lucide-react';
import { StatusBadge } from '@/components/ui';
import { escapeInvisibleChars } from '@/lib/format';
import {
  MCP_REPLAY_ESCAPE_UNCHECKED_INLINE,
  formatMcpReplayArmStat,
  formatMcpReplayCleanVerdictSentence,
  formatMcpReplayGap,
  formatMcpReplayPValue,
  formatMcpReplaySourceDescription,
  hasMcpEscapeUncheckedKind,
  parseMcpReplayLabel,
  resolveMcpReplayIncomplete,
  resolveMcpReplayMismatch,
} from '../../../shared/mcp-replay';

/**
 * Compact badge for `card.mcp_replay` divergence / expired cassette (amber caution)
 * or live escape (risk trust failure naming `escape_rows` — never softer than divergence).
 */
export function McpReplayIncompleteBadge({
  cardMcpReplay,
  cardIncompleteKinds,
  rung,
}: {
  cardMcpReplay: string | null | undefined;
  cardIncompleteKinds?: string | null;
  rung?: string | null;
}) {
  const info = resolveMcpReplayIncomplete(cardMcpReplay, rung, cardIncompleteKinds);
  if (!info) return null;
  return (
    <span data-testid={`mcp-replay-${info.status}-badge`} data-mcp-replay-severity={info.severity}>
      <StatusBadge tone={info.badgeTone}>{info.badgeText}</StatusBadge>
    </span>
  );
}

/**
 * Diagnostic MCP replay panel for `card.mcp_replay` (`design-E8-v3.9.md` §1b + 4c `10:13Z` & `10:37Z` rulings):
 * - Hidden when absent, empty, or `"none"`.
 * - Malformed non-empty labels render a calm neutral-grey unreadable diagnostic line.
 * - S1: `cassette_expired` shows an amber Incomplete callout with the 30-day re-record next step.
 * - S2: Non-Incomplete verdict paired with `divergent` / `cassette_expired` / `live_escape` shows a mismatch callout.
 * - `divergent` renders amber caution; `live_escape` renders risk trust failure with `escape_rows` (never softer than `divergent`).
 * - Per-setup unmatched-call rates are strictly diagnostic (derived from counts, never pass/fail, never candidate/current framing).
 * - `clean_verdict` renders as a plain sentence with no chip and no color ONLY when `status=ok`.
 * - Displays `source=<gateway_span|echo|mixed>` plainly with plain words and NO trust icon (raw `rule=` omitted).
 */
export function McpReplayPanel({
  cardMcpReplay,
  cardIncompleteKinds,
  rung,
  verdictLabel,
  compact = false,
}: {
  cardMcpReplay: string | null | undefined;
  cardIncompleteKinds?: string | null;
  rung?: string | null;
  verdictLabel?: string | null;
  compact?: boolean;
}) {
  const parsed = parseMcpReplayLabel(cardMcpReplay);
  const incompleteInfo = resolveMcpReplayIncomplete(cardMcpReplay, rung, cardIncompleteKinds);
  const mismatchInfo = resolveMcpReplayMismatch(cardMcpReplay, rung, verdictLabel, cardIncompleteKinds);

  if (!parsed && !incompleteInfo && !mismatchInfo) return null;

  if (parsed?.kind === 'unreadable') {
    return (
      <div
        data-testid="mcp-replay-panel"
        data-mcp-replay-state="unreadable"
        className="inline-flex flex-wrap items-center rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs font-medium text-muted-foreground"
      >
        {parsed.text}
      </div>
    );
  }

  const resolvedStatus = parsed?.status ?? incompleteInfo?.status ?? mismatchInfo?.status ?? 'divergent';
  const isLiveEscape = resolvedStatus === 'live_escape';
  // 4c 11:51Z N-2: when `card.incomplete_kinds` says `mcp_escape_unchecked` (or label has `escape_rows=na`),
  // never print a numeric "Live escape rows: 0" count alongside the "not done yet" callout.
  const escapeUnchecked =
    !isLiveEscape && (Boolean(parsed?.escapeRowsUnchecked) || hasMcpEscapeUncheckedKind(cardIncompleteKinds));
  const cleanVerdictSentence = parsed && !escapeUnchecked ? formatMcpReplayCleanVerdictSentence(parsed) : null;
  const showMetricsRow =
    parsed !== null &&
    (parsed.gapFraction !== null ||
      parsed.pValue !== null ||
      parsed.cleanTasks !== null ||
      parsed.escapeRows !== null ||
      escapeUnchecked);

  return (
    <div data-testid="mcp-replay-panel" data-mcp-replay-status={resolvedStatus} className="space-y-2">
      {incompleteInfo ? (
        <div
          role={incompleteInfo.severity === 'risk' ? 'alert' : 'status'}
          data-testid="mcp-replay-incomplete-callout"
          data-mcp-replay-severity={incompleteInfo.severity}
          className={
            incompleteInfo.severity === 'risk'
              ? 'flex items-start gap-2 rounded-md border border-destructive/45 bg-destructive/10 px-3 py-2 text-xs text-destructive'
              : 'flex items-start gap-2 rounded-md border border-warning/45 bg-warning-subtle/60 px-3 py-2 text-xs text-warning-foreground'
          }
        >
          {incompleteInfo.severity === 'risk' ? (
            <ShieldAlert className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          )}
          <div className="space-y-0.5 leading-relaxed">
            <div className="font-semibold text-foreground">{incompleteInfo.calloutTitle}</div>
            <div>{incompleteInfo.subtitle}</div>
          </div>
        </div>
      ) : mismatchInfo ? (
        <div
          role={mismatchInfo.severity === 'risk' ? 'alert' : 'status'}
          data-testid="mcp-replay-mismatch-callout"
          data-mcp-replay-severity={mismatchInfo.severity}
          className={
            mismatchInfo.severity === 'risk'
              ? 'flex items-start gap-2 rounded-md border border-destructive/45 bg-destructive/10 px-3 py-2 text-xs text-destructive'
              : 'flex items-start gap-2 rounded-md border border-warning/45 bg-warning-subtle/60 px-3 py-2 text-xs text-warning-foreground'
          }
        >
          {mismatchInfo.severity === 'risk' ? (
            <ShieldAlert className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          )}
          <div className="space-y-0.5 leading-relaxed">
            <div className="font-semibold text-foreground">{mismatchInfo.title}</div>
            <div>{mismatchInfo.message}</div>
          </div>
        </div>
      ) : null}

      {parsed && (
        <div
          data-testid="mcp-replay-diagnostics"
          className={`rounded-md border border-border bg-muted/30 text-muted-foreground space-y-1 ${
            compact ? 'px-2.5 py-1.5 text-[11px]' : 'px-3 py-2 text-xs'
          }`}
        >
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <span className="font-medium text-foreground">MCP replay (diagnostic)</span>
            <span data-testid="mcp-replay-source">
              <span className="font-mono text-foreground">source={parsed.source}</span> (
              {formatMcpReplaySourceDescription(parsed.source)})
            </span>
          </div>

          {parsed.arms.length > 0 && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5" data-testid="mcp-replay-arms">
              <span>Unmatched trials:</span>
              {parsed.arms.map((arm, idx) => (
                <span
                  key={`${idx}:${arm.arm}`}
                  className="font-mono text-foreground"
                  data-testid={`mcp-replay-arm-${idx}`}
                >
                  {escapeInvisibleChars(formatMcpReplayArmStat(arm))}
                </span>
              ))}
            </div>
          )}

          {showMetricsRow && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5" data-testid="mcp-replay-metrics">
              {(parsed.gapFraction !== null || parsed.status === 'ok' || parsed.status === 'divergent') && (
                <span>
                  Gap: <span className="font-mono text-foreground">{formatMcpReplayGap(parsed.gapFraction)}</span>
                </span>
              )}
              {(parsed.pValue !== null || parsed.status === 'ok' || parsed.status === 'divergent') && (
                <span>
                  Paired p: <span className="font-mono text-foreground">{formatMcpReplayPValue(parsed.pValue)}</span>
                </span>
              )}
              {parsed.cleanTasks && (
                <span>
                  Clean tasks:{' '}
                  <span className="font-mono text-foreground">
                    {parsed.cleanTasks.clean}/{parsed.cleanTasks.total}
                  </span>
                </span>
              )}
              {escapeUnchecked ? (
                <span data-testid="mcp-replay-escape-unchecked" className="text-foreground">
                  {MCP_REPLAY_ESCAPE_UNCHECKED_INLINE}
                </span>
              ) : parsed.escapeRows !== null ? (
                <span data-testid="mcp-replay-escape-rows">
                  Live escape rows:{' '}
                  <span
                    className={
                      parsed.escapeRows > 0 || isLiveEscape
                        ? 'font-mono font-semibold text-destructive'
                        : 'font-mono text-foreground'
                    }
                  >
                    {parsed.escapeRows}
                  </span>
                </span>
              ) : null}
            </div>
          )}

          {cleanVerdictSentence && (
            <p className="text-muted-foreground leading-relaxed" data-testid="mcp-replay-clean-verdict">
              {escapeInvisibleChars(cleanVerdictSentence)}
            </p>
          )}

          {!compact && (parsed.failWithMiss.length > 0 || parsed.failNoMiss.length > 0) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5" data-testid="mcp-replay-fail-splits">
              {parsed.failWithMiss.length > 0 && (
                <span>
                  Failed with miss:{' '}
                  <span className="font-mono text-foreground">
                    {parsed.failWithMiss
                      .map((s) => `${escapeInvisibleChars(s.arm)}: ${s.failed}/${s.total}`)
                      .join(', ')}
                  </span>
                </span>
              )}
              {parsed.failNoMiss.length > 0 && (
                <span>
                  Failed without miss:{' '}
                  <span className="font-mono text-foreground">
                    {parsed.failNoMiss.map((s) => `${escapeInvisibleChars(s.arm)}: ${s.failed}/${s.total}`).join(', ')}
                  </span>
                </span>
              )}
            </div>
          )}

          <p className="text-[11px] text-muted-foreground">
            Diagnostic counts only — unmatched rates are not pass or fail.
          </p>
        </div>
      )}
    </div>
  );
}
