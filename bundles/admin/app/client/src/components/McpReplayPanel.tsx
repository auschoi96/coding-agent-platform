import { AlertTriangle, ShieldAlert } from 'lucide-react';
import { StatusBadge } from '@/components/ui';
import { escapeInvisibleChars } from '@/lib/format';
import {
  formatMcpReplayArmStat,
  formatMcpReplayCleanVerdictSentence,
  formatMcpReplayGap,
  formatMcpReplayPValue,
  parseMcpReplayLabel,
  resolveMcpReplayIncomplete,
} from '../../../shared/mcp-replay';

/**
 * Compact badge for `card.mcp_replay` divergence (amber caution) or live escape (risk trust failure,
 * naming `escape_rows` — never softer than divergence).
 */
export function McpReplayIncompleteBadge({
  cardMcpReplay,
  rung,
}: {
  cardMcpReplay: string | null | undefined;
  rung?: string | null;
}) {
  const info = resolveMcpReplayIncomplete(cardMcpReplay, rung);
  if (!info) return null;
  return (
    <span data-testid={`mcp-replay-${info.status}-badge`} data-mcp-replay-severity={info.severity}>
      <StatusBadge tone={info.badgeTone}>{info.badgeText}</StatusBadge>
    </span>
  );
}

/**
 * Diagnostic MCP replay panel for `card.mcp_replay` (`design-E8-v3.9.md` §1b + 4c `10:13Z` rules):
 * - Hidden when absent, empty, or `"none"`.
 * - Malformed non-empty labels render a calm unreadable diagnostic line.
 * - `divergent` renders an amber caution Incomplete callout; `live_escape` renders a risk trust-failure
 *   callout with its `escape_rows` count (never softer than `divergent`).
 * - Per-setup unmatched-call rates are strictly diagnostic (never pass or fail, never candidate/current framing).
 * - `clean_verdict` renders as a plain sentence with no chip and no color, and is hidden on `divergent` / `live_escape`.
 * - Displays `source=<gateway_span|echo|mixed>` plainly with NO trust icon.
 */
export function McpReplayPanel({
  cardMcpReplay,
  rung,
  compact = false,
}: {
  cardMcpReplay: string | null | undefined;
  rung?: string | null;
  compact?: boolean;
}) {
  const parsed = parseMcpReplayLabel(cardMcpReplay);
  if (!parsed) return null;

  if (parsed.kind === 'unreadable') {
    return (
      <div
        data-testid="mcp-replay-panel"
        data-mcp-replay-state="unreadable"
        className="inline-flex flex-wrap items-center rounded-md border border-warning/45 bg-warning-subtle/60 px-2.5 py-1 text-xs font-medium text-warning-foreground"
      >
        {parsed.text}
      </div>
    );
  }

  const incompleteInfo = resolveMcpReplayIncomplete(cardMcpReplay, rung);
  const cleanVerdictSentence = formatMcpReplayCleanVerdictSentence(parsed);
  const isLiveEscape = parsed.status === 'live_escape';

  return (
    <div data-testid="mcp-replay-panel" data-mcp-replay-status={parsed.status} className="space-y-2">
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
      ) : isLiveEscape ? (
        // Defense in depth: even if rung was not passed as 'incomplete', live_escape is always a risk trust failure.
        <div
          role="alert"
          data-testid="mcp-replay-live-escape-risk"
          data-mcp-replay-severity="risk"
          className="flex items-start gap-2 rounded-md border border-destructive/45 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <ShieldAlert className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-0.5 leading-relaxed">
            <div className="font-semibold text-foreground">Live MCP escape: trust failure</div>
            <div>
              {parsed.escapeRows !== null
                ? `${parsed.escapeRows} live MCP_SERVICE gateway ${parsed.escapeRows === 1 ? 'row' : 'rows'} occurred during replay.`
                : 'Live MCP_SERVICE gateway traffic occurred during replay.'}
            </div>
          </div>
        </div>
      ) : null}

      <div
        data-testid="mcp-replay-diagnostics"
        className={`rounded-md border border-border bg-muted/30 text-muted-foreground space-y-1 ${
          compact ? 'px-2.5 py-1.5 text-[11px]' : 'px-3 py-2 text-xs'
        }`}
      >
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
          <span className="font-medium text-foreground">MCP replay (diagnostic)</span>
          <span className="font-mono text-foreground" data-testid="mcp-replay-source">
            source={parsed.source}
          </span>
          <span className="font-mono">rule={escapeInvisibleChars(parsed.rule)}</span>
          {parsed.status === 'cassette_expired' && (
            <span className="font-medium text-warning-foreground" data-testid="mcp-replay-cassette-expired">
              cassette expired
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5" data-testid="mcp-replay-arms">
          <span>Unmatched trials:</span>
          {parsed.arms.map((arm, idx) => (
            <span key={`${idx}:${arm.arm}`} className="font-mono text-foreground" data-testid={`mcp-replay-arm-${idx}`}>
              {escapeInvisibleChars(formatMcpReplayArmStat(arm))}
            </span>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5" data-testid="mcp-replay-metrics">
          <span>
            Gap: <span className="font-mono text-foreground">{formatMcpReplayGap(parsed.gapPts)}</span>
          </span>
          <span>
            Paired p: <span className="font-mono text-foreground">{formatMcpReplayPValue(parsed.pValue)}</span>
          </span>
          {parsed.cleanTasks && (
            <span>
              Clean tasks:{' '}
              <span className="font-mono text-foreground">
                {parsed.cleanTasks.clean}/{parsed.cleanTasks.total}
              </span>
            </span>
          )}
          {parsed.escapeRows !== null && (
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
          )}
        </div>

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
                  {parsed.failWithMiss.map((s) => `${escapeInvisibleChars(s.arm)}: ${s.failed}/${s.total}`).join(', ')}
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
    </div>
  );
}
