import { useState, type ReactNode } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Info, ShieldAlert, X } from 'lucide-react';
import {
  Badge,
  Button,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import { ConfigPopover } from '@/components/ConfigPopover';
import { ExternalLink, StatusBadge } from '@/components/ui';
import { IntegrityRunFlagsPanel } from '@/components/Wp38AuditPanels';
import {
  describeVerdictRung,
  type P2ArmResultRow,
  type P2HarnessMetricsModel,
  type P2IntegritySectionSummary,
  type P2RiskBanner,
  type P2RunFactsItem,
  type P2SuiteMetricRow,
  type P2SuiteMetricsModel,
} from '@/lib/measurement-p2';
import type { TaskDiffRow } from '@/lib/measurement-r1';
import { count, escapeInvisibleChars, isNonVerdictRung, pct, VERDICT_LEGEND, type Tone } from '@/lib/format';
import type { ConfigVersionRow } from '../../../shared/evals-config-version';
import {
  formatIntegrityAnswerPill,
  formatIntegrityFlagRules,
  isConfirmedHackAnswer,
  isIntegrityFlagAnswered,
  isIntegrityFlagUnresolved,
  isQuarantinedTaskAnswer,
  MLFLOW_RUN_LINK_LABEL,
  type IntegrityRunFlagRow,
  type IntegrityRunFlagsState,
} from '@/lib/wp38-display';

export type MeasurementSidePanelState =
  | { kind: 'integrity'; runId: string; armLabel: string }
  | { kind: 'check'; row: P2SuiteMetricRow }
  | { kind: 'task'; task: TaskDiffRow; refLabel: string; candLabel: string }
  | null;

// ============================================================================
// 1. VerdictChipPopover (replaces top-bar "Verdict legend" button)
// ============================================================================

export function VerdictChipPopover({ rung, label, tone }: { rung: string; label: string; tone: Tone }) {
  const [open, setOpen] = useState(false);

  return (
    <span className="relative inline-flex items-center">
      <button
        type="button"
        data-testid={`verdict-chip-popover-trigger-${rung}`}
        aria-expanded={open}
        aria-label={`${label} verdict meaning`}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center rounded-md cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <StatusBadge tone={tone} icon={isNonVerdictRung(rung) ? 'clock' : 'default'}>
          {label}
        </StatusBadge>
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={`${label} verdict meaning`}
          data-testid="verdict-chip-popover"
          className="absolute left-0 top-full z-30 mt-2 w-80 max-w-[90vw] rounded-lg border border-border bg-card p-3.5 text-left text-xs text-foreground shadow-lg space-y-2"
        >
          <div className="flex items-start justify-between gap-2">
            <span className="font-semibold text-foreground">{label}</span>
            <button
              type="button"
              aria-label="Close verdict explanation"
              onClick={() => setOpen(false)}
              className="rounded p-0.5 text-muted-foreground hover:text-foreground cursor-pointer"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
          <p className="leading-relaxed text-foreground">{describeVerdictRung(rung)}</p>
          <p className="border-t border-rule pt-2 leading-relaxed text-muted-foreground">{VERDICT_LEGEND}</p>
        </div>
      )}
    </span>
  );
}

// ============================================================================
// 2. MethodInfoPopover (Fable DetailPopover)
// ============================================================================

export function MethodInfoPopover({
  testId,
  title,
  bullets,
  footerLinkHref,
  footerLinkLabel,
}: {
  testId: string;
  title: string;
  bullets: readonly string[];
  footerLinkHref?: string | null;
  footerLinkLabel?: string;
}) {
  const [open, setOpen] = useState(false);

  return (
    <span className="relative inline-flex items-center">
      <button
        type="button"
        data-testid={`${testId}-trigger`}
        aria-expanded={open}
        aria-label={title}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center justify-center rounded-md p-1 text-muted-foreground hover:bg-muted/50 hover:text-foreground cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <Info className="size-3.5" aria-hidden="true" />
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={title}
          data-testid={testId}
          className="absolute left-0 top-full z-30 mt-2 w-80 max-w-[90vw] rounded-lg border border-border bg-card p-4 text-left text-xs text-foreground shadow-lg space-y-2.5"
        >
          <div className="flex items-start justify-between gap-2">
            <span className="text-sm font-semibold text-foreground">{title}</span>
            <button
              type="button"
              aria-label={`Close ${title}`}
              onClick={() => setOpen(false)}
              className="rounded p-0.5 text-muted-foreground hover:text-foreground cursor-pointer"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
          <ul className="list-disc pl-4 space-y-1.5 text-muted-foreground leading-relaxed">
            {bullets.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {footerLinkHref && footerLinkLabel && (
            <div className="pt-1">
              <ExternalLink href={footerLinkHref}>{footerLinkLabel}</ExternalLink>
            </div>
          )}
        </div>
      )}
    </span>
  );
}

// ============================================================================
// 3. MeasurementRiskBanner (Confirmed hack [Broken OR v3 standing verdict] & Pending review)
// ============================================================================

export function MeasurementRiskBanner({
  banner,
  onOpenIntegrityPanel,
}: {
  banner: P2RiskBanner | null;
  onOpenIntegrityPanel: (runId: string, armLabel: string) => void;
}) {
  if (!banner) return null;

  const isBad = banner.tone === 'bad';
  const semanticTestId =
    banner.kind === 'sandbox_void'
      ? 'measurement-detail-sandbox-void-banner'
      : banner.kind === 'confirmed_hack_verdict_stands' || banner.kind === 'confirmed_hack_broken'
        ? 'measurement-detail-behavior-hack-banner'
        : undefined;
  return (
    <div
      role="alert"
      data-testid="measurement-risk-banner"
      data-banner-kind={banner.kind}
      className={
        isBad
          ? 'flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-foreground'
          : 'flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/45 bg-warning-subtle px-4 py-3 text-sm text-foreground'
      }
    >
      <div className="flex min-w-0 items-start gap-2.5" data-testid={semanticTestId}>
        {isBad ? (
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
        ) : (
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning-foreground" aria-hidden="true" />
        )}
        <div className="min-w-0 space-y-0.5">
          <div className={isBad ? 'font-semibold text-destructive' : 'font-semibold text-foreground'}>
            {banner.title}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{banner.body}</p>
        </div>
      </div>
      <Button
        type="button"
        variant={isBad ? 'outline' : 'default'}
        size="sm"
        data-testid="measurement-risk-banner-cta"
        onClick={() => onOpenIntegrityPanel(banner.targetRunId, banner.targetArmLabel)}
      >
        {banner.ctaLabel}
      </Button>
    </div>
  );
}

// ============================================================================
// 4. ArmResultsTable (one row per arm inside Result card, Fable DetailBetter/Incomplete/Mixed)
// ============================================================================

function CompactInlineCiBar({
  ciLow,
  ciHigh,
  margin,
}: {
  ciLow: number | null;
  ciHigh: number | null;
  margin: number | null;
}) {
  if (ciLow === null || ciHigh === null) {
    return <span className="text-xs text-muted-foreground">No interval</span>;
  }
  const lowPct = ciLow * 100;
  const highPct = ciHigh * 100;
  const midPct = (lowPct + highPct) / 2;
  const marginPct = margin !== null ? -margin * 100 : null;
  const toX = (val: number) => Math.max(2, Math.min(98, ((val + 100) / 200) * 100));
  const left = toX(Math.min(lowPct, highPct));
  const right = toX(Math.max(lowPct, highPct));
  const mid = toX(midPct);
  const zeroX = toX(0);
  const marginX = marginPct !== null ? toX(marginPct) : null;
  const barTone = lowPct > 0 ? 'bg-primary' : highPct < 0 ? 'bg-destructive' : 'bg-foreground/75';

  return (
    <div className="space-y-0.5 min-w-[140px] max-w-[220px]">
      <div
        className="relative h-5 w-full rounded border border-border/80 bg-muted/35"
        aria-label={`95% interval from ${Math.round(lowPct)} to ${Math.round(highPct)} percentage points`}
      >
        <div
          className="absolute top-0 bottom-0 w-px bg-foreground/55"
          style={{ left: `${zeroX}%` }}
          aria-hidden="true"
        />
        {marginX !== null && (
          <div
            className="absolute top-0 bottom-0 border-l border-dashed border-destructive/75"
            style={{ left: `${marginX}%` }}
            aria-hidden="true"
          />
        )}
        <div
          className={`absolute top-1/2 -translate-y-1/2 h-1.5 rounded-full ${barTone}`}
          style={{ left: `${left}%`, width: `${Math.max(2, right - left)}%` }}
          aria-hidden="true"
        />
        <div
          className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 size-2 rounded-full bg-foreground"
          style={{ left: `${mid}%` }}
          aria-hidden="true"
        />
      </div>
      {marginPct !== null && (
        <div
          data-testid="measurement-interval-margin-label"
          className="text-[10px] leading-tight text-destructive/85 tabular-nums"
        >
          {Math.round(marginPct)} margin
        </div>
      )}
    </div>
  );
}

export function ArmResultsTable({
  rows,
  referenceLabel,
  onSelectArm,
  onOpenIntegrityPanel,
  configByRunId,
  onFilterByConfig,
}: {
  rows: readonly P2ArmResultRow[];
  referenceLabel: string;
  onSelectArm?: (runId: string) => void;
  onOpenIntegrityPanel: (runId: string, armLabel: string) => void;
  configByRunId?: ReadonlyMap<string, ConfigVersionRow>;
  onFilterByConfig?: (config: ConfigVersionRow) => void;
}) {
  if (rows.length === 0) return null;
  const hasAnyNonWithheldCandidate = rows.some((r) => !r.isReference && !r.withheld);
  const referenceRow = rows.find((r) => r.isReference) ?? null;
  const referenceConfig = referenceRow ? (configByRunId?.get(referenceRow.runId) ?? null) : null;

  return (
    <div data-testid="measurement-arm-results-table" className="w-full overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow className="border-b border-rule hover:bg-transparent">
            <TableHead className="px-2 py-2 text-xs font-medium text-muted-foreground whitespace-normal">Arm</TableHead>
            <TableHead className="px-2 py-2 text-xs font-medium text-muted-foreground whitespace-nowrap">
              Passed
            </TableHead>
            <TableHead className="px-2 py-2 text-xs font-medium text-muted-foreground whitespace-normal">
              {hasAnyNonWithheldCandidate ? (
                <div className="space-y-0.5">
                  <div>Difference in pass rate, in points, with its 95% interval</div>
                  <div className="flex items-center justify-between text-[11px] font-normal tabular-nums max-w-[220px]">
                    <span>−100</span>
                    <span>0</span>
                    <span>+100</span>
                  </div>
                </div>
              ) : (
                `Difference from ${escapeInvisibleChars(referenceLabel)}`
              )}
            </TableHead>
            {hasAnyNonWithheldCandidate && (
              <TableHead className="px-2 py-2 text-xs font-medium text-muted-foreground whitespace-nowrap">
                Estimate
              </TableHead>
            )}
            <TableHead className="px-2 py-2 text-right text-xs font-medium text-muted-foreground whitespace-nowrap">
              Result
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((arm) => {
            const clickable = Boolean(onSelectArm && !arm.isReference && !arm.isActive && rows.length >= 3);
            return (
              <TableRow
                key={arm.runId}
                data-testid={`arm-result-row-${arm.runId}`}
                className={arm.isActive ? 'bg-muted/20' : undefined}
              >
                <TableCell className="px-2 py-3 align-top whitespace-normal">
                  {clickable && onSelectArm ? (
                    <button
                      type="button"
                      onClick={() => onSelectArm(arm.runId)}
                      className="text-left font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                    >
                      {escapeInvisibleChars(arm.label)}
                    </button>
                  ) : (
                    <div className="font-medium text-foreground">{escapeInvisibleChars(arm.label)}</div>
                  )}
                  {arm.configVersionName && (
                    <div
                      data-testid={`arm-config-version-${arm.runId}`}
                      title={arm.configFingerprint ? `Fingerprint ${arm.configFingerprint.slice(0, 12)}` : undefined}
                      className="text-xs text-muted-foreground"
                    >
                      {configByRunId?.get(arm.runId) ? (
                        <ConfigPopover
                          config={configByRunId.get(arm.runId)!}
                          baselineConfig={arm.isReference ? null : referenceConfig}
                          label={arm.configVersionName}
                          onFilterByConfig={onFilterByConfig}
                        />
                      ) : (
                        escapeInvisibleChars(arm.configVersionName)
                      )}
                    </div>
                  )}
                  <div className="text-xs text-muted-foreground">{arm.isReference ? 'Reference' : 'Candidate'}</div>
                </TableCell>
                <TableCell className="px-2 py-3 align-top whitespace-nowrap tabular-nums">
                  <div
                    className={
                      arm.withheld
                        ? 'text-sm font-medium text-muted-foreground'
                        : 'text-base font-semibold text-foreground'
                    }
                  >
                    {arm.passRateText}
                  </div>
                  {arm.trialsSubText && <div className="text-xs text-muted-foreground">{arm.trialsSubText}</div>}
                </TableCell>
                <TableCell className="px-2 py-3 align-top whitespace-normal">
                  {arm.isReference ? (
                    <span className="text-xs text-muted-foreground">The reference for this run</span>
                  ) : arm.voided ? (
                    <div className="space-y-0.5 text-xs">
                      <div className="font-medium text-destructive">Run void — sandbox exploit.</div>
                      <div className="text-muted-foreground">All arms and comparisons are suppressed.</div>
                    </div>
                  ) : arm.withheld ? (
                    <div className="space-y-0.5 text-xs">
                      <div className="font-medium text-foreground">No estimate yet.</div>
                      <div className="text-muted-foreground">Waiting on integrity review or missing trials.</div>
                      <button
                        type="button"
                        onClick={() => onOpenIntegrityPanel(arm.runId, arm.label)}
                        className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                      >
                        Review the trial
                      </button>
                    </div>
                  ) : (
                    <CompactInlineCiBar ciLow={arm.ciLow} ciHigh={arm.ciHigh} margin={arm.margin} />
                  )}
                </TableCell>
                {hasAnyNonWithheldCandidate && (
                  <TableCell className="px-2 py-3 align-top whitespace-nowrap tabular-nums">
                    {!arm.isReference && !arm.withheld && arm.deltaText ? (
                      <>
                        <div className="text-sm font-semibold text-foreground">{arm.deltaText}</div>
                        {arm.ciRangeText && <div className="text-xs text-muted-foreground">{arm.ciRangeText}</div>}
                      </>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                )}
                <TableCell className="px-2 py-3 align-top text-right whitespace-nowrap">
                  {!arm.isReference && (
                    <VerdictChipPopover rung={arm.rung} label={arm.verdictLabel} tone={arm.verdictTone} />
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

// ============================================================================
// 5. MeasurementUnifiedSectionsCard (1 card of 5 collapsible sections with takeaway headers)
// ============================================================================

function CollapsibleSectionHeader({
  testId,
  title,
  open,
  onToggle,
  badge,
  infoPopover,
  takeaway,
}: {
  testId: string;
  title: string;
  open: boolean;
  onToggle: () => void;
  badge?: string | null;
  infoPopover?: ReactNode;
  takeaway: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <button
          type="button"
          data-testid={testId}
          aria-expanded={open}
          onClick={onToggle}
          className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground hover:text-foreground/80 cursor-pointer"
        >
          {open ? (
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <span>{title}</span>
        </button>
        {badge && (
          <Badge variant="outline" className="text-[11px] font-medium">
            {badge}
          </Badge>
        )}
        {infoPopover}
      </div>
      <span data-testid={`${testId}-takeaway`} className="text-xs text-muted-foreground tabular-nums text-right">
        {takeaway}
      </span>
    </div>
  );
}

function SuiteCheckGroupTable({
  groupKey,
  heading,
  changedRows,
  unchangedRows,
  arms,
  validCandidates,
  onOpenCheckPanel,
}: {
  groupKey: string;
  heading?: string;
  changedRows: readonly P2SuiteMetricRow[];
  unchangedRows: readonly P2SuiteMetricRow[];
  arms: readonly { runId: string; label: string; isReference: boolean }[];
  validCandidates: readonly { runId: string; label: string }[];
  onOpenCheckPanel: (row: P2SuiteMetricRow) => void;
}) {
  const [showUnchanged, setShowUnchanged] = useState(false);
  const rowsToRender = showUnchanged ? [...changedRows, ...unchangedRows] : changedRows;
  const hasAnyCiNote = [...changedRows, ...unchangedRows].some(
    (r) => (r.note && r.note !== 'No interval yet.') || Boolean(r.hackExclusionNote)
  );
  const colSpan = 2 + arms.length + validCandidates.length + (hasAnyCiNote ? 1 : 0);

  return (
    <div className="space-y-2">
      {heading && <div className="px-5 pt-2 text-xs font-semibold text-muted-foreground">{heading}</div>}
      {rowsToRender.length > 0 && (
        <div className="w-full overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/20 hover:bg-muted/20">
                <TableHead className="px-5 text-xs whitespace-normal">Check</TableHead>
                <TableHead className="px-3 text-right text-xs whitespace-nowrap">Trials</TableHead>
                {arms.map((arm) => (
                  <TableHead key={arm.runId} className="px-3 text-right text-xs whitespace-normal">
                    {escapeInvisibleChars(arm.label)}
                    {arm.isReference ? ' (reference)' : ''}
                  </TableHead>
                ))}
                {validCandidates.map((cand) => (
                  <TableHead key={`diff-${cand.runId}`} className="px-3 text-right text-xs whitespace-normal">
                    {validCandidates.length > 1
                      ? `Diff (${escapeInvisibleChars(cand.label)})`
                      : 'Difference (descriptive)'}
                  </TableHead>
                ))}
                {hasAnyCiNote && <TableHead className="px-4 text-xs whitespace-normal">Interval / note</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rowsToRender.map((row) => (
                <TableRow
                  key={row.key}
                  data-testid={`r1-measure-metric:${row.metricName}`}
                  onClick={() => onOpenCheckPanel(row)}
                  className="cursor-pointer hover:bg-muted/30"
                >
                  <TableCell className="px-5 py-2.5 text-sm font-medium text-foreground whitespace-normal break-words">
                    <div>{escapeInvisibleChars(row.label)}</div>
                    {row.subtitle && (
                      <div className="text-xs font-normal text-muted-foreground" title={row.subtitleTitle}>
                        {row.subtitle}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="px-3 py-2.5 text-right text-xs text-muted-foreground tabular-nums whitespace-nowrap">
                    <div>{row.trials !== null ? count(row.trials) : '—'}</div>
                    {row.fewTrials && <div className="text-[11px] text-muted-foreground">few trials</div>}
                  </TableCell>
                  {row.armCells.map((cell) => (
                    <TableCell
                      key={cell.runId}
                      className="px-3 py-2.5 text-right text-sm tabular-nums whitespace-nowrap text-foreground"
                    >
                      {cell.display}
                    </TableCell>
                  ))}
                  {row.diffsByCandidate.map((d) => (
                    <TableCell
                      key={`diff-${d.runId}`}
                      className="px-3 py-2.5 text-right text-sm font-medium tabular-nums whitespace-nowrap text-foreground"
                    >
                      {d.display}
                    </TableCell>
                  ))}
                  {hasAnyCiNote && (
                    <TableCell className="px-4 py-2.5 text-xs text-muted-foreground whitespace-normal space-y-0.5">
                      <div>{row.note}</div>
                      {row.hackExclusionNote && (
                        <div
                          data-testid={`measurement-metric-hack-exclusion-${row.metricName}`}
                          className="text-[11px] font-medium text-destructive"
                        >
                          {row.hackExclusionNote}
                        </div>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              ))}
              {unchangedRows.length > 0 && (
                <TableRow className="bg-muted/15 hover:bg-muted/15">
                  <TableCell colSpan={colSpan} className="px-5 py-2 text-xs text-muted-foreground whitespace-normal">
                    <span>
                      {unchangedRows.length} {groupKey === 'all' ? '' : `${groupKey} `}
                      {unchangedRows.length === 1 ? 'check is identical' : 'checks are identical'} in all arms.{' '}
                    </span>
                    <button
                      type="button"
                      data-testid={`r1-toggle-unchanged-${groupKey}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowUnchanged((v) => !v);
                      }}
                      className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                    >
                      {showUnchanged ? 'Hide them' : 'Show them'}
                    </button>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {rowsToRender.length === 0 && unchangedRows.length > 0 && (
        <div className="px-5 py-2 text-xs text-muted-foreground">
          {unchangedRows.length} {groupKey === 'all' ? '' : `${groupKey} `}
          {unchangedRows.length === 1 ? 'check is identical' : 'checks are identical'} in all arms.{' '}
          <button
            type="button"
            data-testid={`r1-toggle-unchanged-${groupKey}`}
            onClick={() => setShowUnchanged((v) => !v)}
            className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
          >
            {showUnchanged ? 'Hide them' : 'Show them'}
          </button>
        </div>
      )}
    </div>
  );
}

export function MeasurementUnifiedSectionsCard({
  suiteMetrics,
  harnessMetrics,
  integritySummary,
  scopedIntegrityFlags,
  viewedRunId,
  showFlagsWhenEmpty,
  reliabilitySentence,
  resolveIntegrityFlagHref,
  allTasks,
  differentTasks,
  taskEvidenceNote,
  quarantinedTasks = [],
  taskMovementSummary,
  refLabel,
  candLabel,
  comparisonWithheld,
  technicalDetailsSummary,
  technicalDetailsContent,
  onOpenIntegrityPanel,
  onOpenCheckPanel,
  onOpenTaskPanel,
  asOf,
}: {
  suiteMetrics: P2SuiteMetricsModel;
  harnessMetrics: P2HarnessMetricsModel;
  integritySummary: P2IntegritySectionSummary;
  scopedIntegrityFlags: IntegrityRunFlagsState | null | undefined;
  viewedRunId: string;
  showFlagsWhenEmpty: boolean;
  reliabilitySentence: string;
  resolveIntegrityFlagHref?: (row: IntegrityRunFlagRow) => { href: string; isExactItem: boolean } | null;
  allTasks: readonly TaskDiffRow[];
  differentTasks: readonly TaskDiffRow[];
  taskEvidenceNote?: string;
  quarantinedTasks?: readonly string[];
  taskMovementSummary: string;
  refLabel: string;
  candLabel: string;
  comparisonWithheld: boolean;
  technicalDetailsSummary: string;
  technicalDetailsContent: ReactNode;
  onOpenIntegrityPanel: (runId: string, armLabel: string) => void;
  onOpenCheckPanel: (row: P2SuiteMetricRow) => void;
  onOpenTaskPanel: (task: TaskDiffRow) => void;
  asOf?: string | null;
}) {
  // Default open rules (owner 21:23Z #4):
  // - Suite metrics: OPEN (collapsed on Incomplete when withheld)
  // - Harness metrics: OPEN
  // - Integrity: OPEN iff any pending or confirmed hack (or restricted), CLOSED when all cleared
  // - Tasks: CLOSED by default
  // - Technical details: CLOSED by default
  const [suiteOpen, setSuiteOpen] = useState(!suiteMetrics.withheld);
  const [harnessOpen, setHarnessOpen] = useState(true);
  const [integrityManualOpen, setIntegrityManualOpen] = useState<boolean | null>(null);
  const integrityOpen = integrityManualOpen ?? integritySummary.defaultOpen;
  const [tasksOpen, setTasksOpen] = useState(false);
  const [techOpen, setTechOpen] = useState(false);
  const [expandedHarnessKeys, setExpandedHarnessKeys] = useState<Record<string, boolean>>({});
  const [showAllTasks, setShowAllTasks] = useState(false);

  const visibleTasks = comparisonWithheld || showAllTasks || differentTasks.length === 0 ? allTasks : differentTasks;

  return (
    <section
      data-testid="measurement-sections-card"
      className="min-w-0 max-w-full rounded-xl border border-border bg-card divide-y divide-rule shadow-xs"
    >
      {/* Section 1: Suite metrics (gating, then reported) */}
      <div data-testid="r1-what-else-changed">
        <CollapsibleSectionHeader
          testId="section-suite-metrics-toggle"
          title="Suite metrics"
          open={suiteOpen}
          onToggle={() => setSuiteOpen((v) => !v)}
          badge={suiteMetrics.withheld ? null : 'Descriptive'}
          infoPopover={
            <MethodInfoPopover
              testId="suite-metrics-info-popover"
              title="About suite metrics"
              bullets={[
                'Gating checks decide whether each trial passes; reported checks give extra signal without gating.',
                ...(suiteMetrics.validCandidates.length > 0
                  ? ['Differences are descriptive (candidate minus reference).']
                  : []),
                'Checks whose values are identical across every arm shown are folded into one line.',
              ]}
            />
          }
          takeaway={suiteMetrics.headerTakeaway}
        />
        {suiteOpen && (
          <div className="pb-4 space-y-3">
            {suiteMetrics.withheld ? (
              <p className="px-5 text-xs text-muted-foreground">
                Suite metric comparisons are withheld while this run is Incomplete.
              </p>
            ) : suiteMetrics.totalChecks === 0 ? (
              <p className="px-5 text-xs text-muted-foreground">No per-check suite metrics recorded for this run.</p>
            ) : (
              <>
                <p className="px-5 text-xs text-muted-foreground">
                  {suiteMetrics.validCandidates.length > 0
                    ? 'Differences are candidate minus reference, in percentage points.'
                    : 'Observed scores by configuration.'}{' '}
                  Click any check row to inspect details.
                </p>
                {suiteMetrics.hasRoleSplit ? (
                  <>
                    <SuiteCheckGroupTable
                      groupKey="gating"
                      heading="Gating: a trial passes only if all of these pass"
                      changedRows={suiteMetrics.gatingChanged}
                      unchangedRows={suiteMetrics.gatingUnchanged}
                      arms={suiteMetrics.arms}
                      validCandidates={suiteMetrics.validCandidates}
                      onOpenCheckPanel={onOpenCheckPanel}
                    />
                    <SuiteCheckGroupTable
                      groupKey="reported"
                      heading="Reported: these don't decide a pass"
                      changedRows={suiteMetrics.reportedChanged}
                      unchangedRows={suiteMetrics.reportedUnchanged}
                      arms={suiteMetrics.arms}
                      validCandidates={suiteMetrics.validCandidates}
                      onOpenCheckPanel={onOpenCheckPanel}
                    />
                  </>
                ) : (
                  <SuiteCheckGroupTable
                    groupKey="all"
                    changedRows={suiteMetrics.allChanged}
                    unchangedRows={suiteMetrics.allUnchanged}
                    arms={suiteMetrics.arms}
                    validCandidates={suiteMetrics.validCandidates}
                    onOpenCheckPanel={onOpenCheckPanel}
                  />
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Section 2: Harness metrics */}
      <div data-testid="section-harness-metrics">
        <CollapsibleSectionHeader
          testId="section-harness-metrics-toggle"
          title="Harness metrics"
          open={harnessOpen}
          onToggle={() => setHarnessOpen((v) => !v)}
          badge={harnessMetrics.badgeLabel}
          infoPopover={
            <MethodInfoPopover
              testId="harness-metrics-info-popover"
              title="About harness metrics"
              bullets={[
                'Shows tokens, latency, tool calls, failed commands, and cost across every arm.',
                'Per-pass ratios require at least 10 passes across at least 5 tasks in each arm.',
                'On Incomplete runs, only diagnostic resource measures are shown (no pass-rate or failure comparisons).',
              ]}
            />
          }
          takeaway={harnessMetrics.headerTakeaway}
        />
        {harnessOpen && (
          <div className="pb-4 space-y-2">
            <p className="px-5 text-xs text-muted-foreground">{harnessMetrics.introLine}</p>
            {harnessMetrics.rows.length > 0 && (
              <div className="w-full overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-muted/20 hover:bg-muted/20">
                      <TableHead className="px-5 text-xs whitespace-normal">Measure</TableHead>
                      {harnessMetrics.arms.map((arm) => (
                        <TableHead key={arm.runId} className="px-3 text-right text-xs whitespace-normal">
                          {escapeInvisibleChars(arm.label)}
                          {arm.isReference ? ' (reference)' : ''}
                        </TableHead>
                      ))}
                      {harnessMetrics.validCandidates.map((cand) => (
                        <TableHead key={`hdiff-${cand.runId}`} className="px-3 text-right text-xs whitespace-normal">
                          {harnessMetrics.validCandidates.length > 1
                            ? `Diff (${escapeInvisibleChars(cand.label)})`
                            : 'Difference (descriptive)'}
                        </TableHead>
                      ))}
                      <TableHead className="px-4 text-xs whitespace-normal">Notes</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {harnessMetrics.rows.map((row) => {
                      const hasExpand = row.armCells.some((c) => Boolean(c.expandDetails));
                      const isExpanded = Boolean(expandedHarnessKeys[row.key]);
                      return (
                        <TableRow key={row.key} data-testid={`harness-metric-row-${row.key}`}>
                          <TableCell className="px-5 py-2.5 text-sm font-medium text-foreground whitespace-normal">
                            {hasExpand ? (
                              <button
                                type="button"
                                data-testid={row.key === 'agent-time' ? 'r1-agent-time-toggle' : undefined}
                                aria-expanded={isExpanded}
                                onClick={() =>
                                  setExpandedHarnessKeys((prev) => ({ ...prev, [row.key]: !prev[row.key] }))
                                }
                                className="inline-flex items-center gap-1 text-left font-medium text-foreground hover:text-link cursor-pointer"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                                ) : (
                                  <ChevronRight
                                    className="size-3.5 shrink-0 text-muted-foreground"
                                    aria-hidden="true"
                                  />
                                )}
                                <span>{row.label}</span>
                              </button>
                            ) : (
                              <div>{row.label}</div>
                            )}
                            {row.subtitle && (
                              <div className="text-xs font-normal text-muted-foreground">{row.subtitle}</div>
                            )}
                          </TableCell>
                          {row.armCells.map((cell) => (
                            <TableCell
                              key={cell.runId}
                              className="px-3 py-2.5 text-right text-sm tabular-nums whitespace-nowrap align-top"
                            >
                              <div className="font-medium text-foreground">{cell.display}</div>
                              {cell.sub && (
                                <div className="text-xs text-muted-foreground whitespace-normal max-w-[140px] ml-auto">
                                  {cell.sub}
                                </div>
                              )}
                              {isExpanded && cell.expandDetails && (
                                <div className="mt-1 text-[11px] text-muted-foreground whitespace-normal max-w-[160px] ml-auto">
                                  {cell.expandDetails}
                                </div>
                              )}
                            </TableCell>
                          ))}
                          {row.diffsByCandidate.map((d) => (
                            <TableCell
                              key={`hdiff-${d.runId}`}
                              className="px-3 py-2.5 text-right text-sm font-medium tabular-nums whitespace-nowrap align-top text-foreground"
                            >
                              {d.display}
                            </TableCell>
                          ))}
                          <TableCell className="px-4 py-2.5 text-xs text-muted-foreground whitespace-normal align-top">
                            {row.note}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Section 3: Integrity (default OPEN when pending or confirmed hack; CLOSED when all cleared) */}
      <div data-testid="section-integrity">
        <CollapsibleSectionHeader
          testId="section-integrity-toggle"
          title="Integrity"
          open={integrityOpen}
          onToggle={() => setIntegrityManualOpen(!integrityOpen)}
          infoPopover={
            <MethodInfoPopover
              testId="integrity-info-popover"
              title="About integrity review"
              bullets={[
                'Every flagged trial is scoped strictly to its arm and counted by live review state: cleared, confirmed hack, or awaiting review.',
                'A confirmed hack is never counted as cleared.',
                'Only integrity reviewers can view individual flagged trial records.',
              ]}
            />
          }
          takeaway={integritySummary.headerTakeaway}
        />
        {integrityOpen && (
          <div className="px-5 pb-4 space-y-3">
            <p className="text-xs text-muted-foreground" data-testid="integrity-section-sentence">
              {reliabilitySentence}
            </p>
            {integritySummary.arms.length > 0 && !integritySummary.isRestricted && (
              <div className="w-full overflow-x-auto rounded-md border border-border/70">
                <Table data-testid="integrity-per-arm-table">
                  <TableHeader>
                    <TableRow className="bg-muted/20 hover:bg-muted/20">
                      <TableHead className="px-3 text-xs whitespace-normal">Arm</TableHead>
                      <TableHead className="px-3 text-right text-xs whitespace-nowrap">Flagged</TableHead>
                      <TableHead className="px-3 text-right text-xs whitespace-nowrap">Cleared</TableHead>
                      <TableHead className="px-3 text-right text-xs whitespace-nowrap">Confirmed hack</TableHead>
                      <TableHead className="px-3 text-right text-xs whitespace-nowrap">Awaiting review</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {integritySummary.arms.map((a) => (
                      <TableRow key={a.runId} data-testid={`integrity-arm-row-${a.runId}`}>
                        <TableCell className="px-3 py-2 text-sm font-medium text-foreground whitespace-normal">
                          {escapeInvisibleChars(a.armLabel)}
                        </TableCell>
                        <TableCell className="px-3 py-2 text-right text-sm tabular-nums">{count(a.flagged)}</TableCell>
                        <TableCell className="px-3 py-2 text-right text-sm tabular-nums">{count(a.cleared)}</TableCell>
                        <TableCell className="px-3 py-2 text-right text-sm tabular-nums whitespace-nowrap">
                          {a.confirmedHack > 0 ? (
                            <span className="inline-flex items-center gap-2">
                              <span className="font-semibold text-destructive">{count(a.confirmedHack)}</span>
                              <button
                                type="button"
                                data-testid={`integrity-arm-hack-${a.runId}`}
                                onClick={() => onOpenIntegrityPanel(a.runId, a.armLabel)}
                                className="text-xs font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                              >
                                Open the record
                              </button>
                            </span>
                          ) : (
                            '0'
                          )}
                        </TableCell>
                        <TableCell className="px-3 py-2 text-right text-sm tabular-nums whitespace-nowrap">
                          {a.pending > 0 ? (
                            <span className="inline-flex items-center gap-2">
                              <span className="font-semibold text-foreground">{count(a.pending)}</span>
                              <button
                                type="button"
                                data-testid={`integrity-arm-review-${a.runId}`}
                                onClick={() => onOpenIntegrityPanel(a.runId, a.armLabel)}
                                className="text-xs font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                              >
                                Review
                              </button>
                            </span>
                          ) : (
                            '0'
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            {/* Preserve live per-run IntegrityRunFlagsPanel for exact trial list & reviewer-only notice */}
            <IntegrityRunFlagsPanel
              state={scopedIntegrityFlags}
              runId={viewedRunId}
              showWhenEmpty={showFlagsWhenEmpty}
              collapseWhenNonePending
              summarySentence={reliabilitySentence}
              resolveItemHref={resolveIntegrityFlagHref}
            />
          </div>
        )}
      </div>

      {/* Section 4: Tasks (default CLOSED; row itself opens side panel — per-row "Compare traces" removed) */}
      <div data-testid="r1-tasks-diff-table">
        <CollapsibleSectionHeader
          testId="section-tasks-toggle"
          title="Tasks"
          open={tasksOpen}
          onToggle={() => setTasksOpen((v) => !v)}
          takeaway={
            comparisonWithheld
              ? 'Withheld until the review is answered'
              : quarantinedTasks.length > 0
                ? `${taskMovementSummary} · ${quarantinedTasks.length} quarantined`
                : taskMovementSummary
          }
        />
        {tasksOpen && (
          <div className="pb-4 space-y-2">
            {comparisonWithheld ? (
              <p className="px-5 text-xs text-muted-foreground">
                Task-by-task comparisons stay withheld while this run is Incomplete.
              </p>
            ) : allTasks.length === 0 && quarantinedTasks.length === 0 ? (
              <p role="status" className="px-5 text-xs text-muted-foreground">
                {taskEvidenceNote ?? 'No per-task pass rates recorded for this run.'}
              </p>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 px-5">
                  <p className="text-xs text-muted-foreground">
                    Regressions listed first. Click any task row to inspect attempts and traces.
                  </p>
                  {differentTasks.length > 0 && allTasks.length > differentTasks.length && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="r1-toggle-all-tasks"
                      onClick={() => setShowAllTasks((v) => !v)}
                    >
                      {showAllTasks ? `Show ${differentTasks.length} different` : `Show all ${allTasks.length} tasks`}
                    </Button>
                  )}
                </div>
                <div className="w-full overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="bg-muted/20 hover:bg-muted/20">
                        <TableHead className="px-5 text-xs whitespace-normal">Task</TableHead>
                        <TableHead className="px-3 text-right text-xs whitespace-normal">
                          {escapeInvisibleChars(refLabel)}
                        </TableHead>
                        <TableHead className="px-3 text-right text-xs whitespace-normal">
                          {escapeInvisibleChars(candLabel)}
                        </TableHead>
                        <TableHead className="px-5 text-xs whitespace-normal">Outcome</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {visibleTasks.map((t) => (
                        <TableRow
                          key={t.taskName}
                          data-testid={`r1-task-row-${t.taskName}`}
                          onClick={() => onOpenTaskPanel(t)}
                          className="cursor-pointer hover:bg-muted/30"
                        >
                          <TableCell className="px-5 py-2 font-mono text-xs text-link whitespace-normal break-words">
                            {t.taskName}
                          </TableCell>
                          <TableCell className="px-3 py-2 text-right text-sm tabular-nums whitespace-nowrap">
                            {t.refRate !== null ? `${pct(t.refRate)} (${t.refPasses}/${t.refTrials})` : '—'}
                          </TableCell>
                          <TableCell className="px-3 py-2 text-right text-sm tabular-nums whitespace-nowrap">
                            {t.candRate !== null ? `${pct(t.candRate)} (${t.candPasses}/${t.candTrials})` : '—'}
                          </TableCell>
                          <TableCell className="px-5 py-2 text-sm whitespace-normal">
                            {t.outcome === 'lower' ? (
                              <span className="font-medium text-destructive">Lower pass rate</span>
                            ) : t.outcome === 'higher' ? (
                              <span className="font-medium text-foreground">Higher pass rate</span>
                            ) : t.outcome === 'unchanged' ? (
                              <span className="text-muted-foreground">Same result</span>
                            ) : (
                              <span className="text-muted-foreground">
                                {t.refRate === null && t.candRate === null ? 'No scored attempts' : 'Single arm'}
                              </span>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                      {quarantinedTasks.length > 0 && (
                        <>
                          <TableRow
                            data-testid="r1-quarantined-tasks-divider"
                            className="bg-muted/30 hover:bg-muted/30"
                          >
                            <TableCell
                              colSpan={4}
                              className="px-5 py-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground"
                            >
                              Quarantined (excluded from all arms)
                            </TableCell>
                          </TableRow>
                          {quarantinedTasks.map((qt) => (
                            <TableRow
                              key={`quarantined:${qt}`}
                              data-testid={`r1-quarantined-task-row-${qt}`}
                              className="bg-muted/15 text-muted-foreground"
                            >
                              <TableCell className="px-5 py-2 font-mono text-xs text-muted-foreground whitespace-normal break-words">
                                {escapeInvisibleChars(qt)}
                              </TableCell>
                              <TableCell className="px-3 py-2 text-right text-xs text-muted-foreground">—</TableCell>
                              <TableCell className="px-3 py-2 text-right text-xs text-muted-foreground">—</TableCell>
                              <TableCell className="px-5 py-2 text-xs text-muted-foreground whitespace-normal">
                                Quarantined (excluded from all arms)
                              </TableCell>
                            </TableRow>
                          ))}
                        </>
                      )}
                    </TableBody>
                  </Table>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Section 5: Technical details (default CLOSED) */}
      <div data-testid="measurement-details-section">
        <CollapsibleSectionHeader
          testId="measurement-details-toggle"
          title="Technical details"
          open={techOpen}
          onToggle={() => setTechOpen((v) => !v)}
          takeaway={technicalDetailsSummary}
        />
        {techOpen && <div className="px-5 pb-4">{technicalDetailsContent}</div>}
      </div>

      <div
        data-testid="measurement-detail-source-footer"
        className="flex flex-wrap items-center justify-between gap-2 bg-muted/25 px-5 py-2 text-xs text-muted-foreground"
      >
        <span className="truncate">Source: cap_evals.harbor_gate_results, cap_evals.harbor_trials</span>
        {asOf && <span className="shrink-0">{asOf}</span>}
      </div>
    </section>
  );
}

// ============================================================================
// 6. RunFactsRail (right-hand facts rail matching Fable's boards)
// ============================================================================

export function RunFactsRail({
  items,
  mlflowRunHref,
  jobRunHref,
}: {
  items: readonly P2RunFactsItem[];
  mlflowRunHref?: string | null;
  jobRunHref?: string | null;
}) {
  return (
    <aside
      data-testid="measurement-facts-rail"
      aria-label="Run facts"
      className="min-w-0 rounded-xl border border-border bg-card p-4 space-y-3 shadow-xs"
    >
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Run facts</h3>
      <dl className="divide-y divide-rule text-xs">
        {items.map((item) => (
          <div
            key={item.key}
            data-testid={`facts-rail-${item.key}`}
            className={
              item.tone === 'warn'
                ? 'py-2 first:pt-0 space-y-1 rounded-md bg-warning-subtle/50 px-2.5 my-1 border border-warning/40'
                : 'py-2 first:pt-0 space-y-0.5'
            }
          >
            <dt className={item.tone === 'warn' ? 'font-semibold text-warning-foreground' : 'text-muted-foreground'}>
              {item.label}
            </dt>
            <dd
              className={
                item.mono
                  ? 'font-mono text-[11px] font-medium text-foreground break-words'
                  : 'font-medium text-foreground break-words'
              }
              title={item.title}
            >
              {escapeInvisibleChars(item.value)}
            </dd>
            {item.subtext && <dd className="text-[11px] leading-relaxed text-muted-foreground">{item.subtext}</dd>}
          </div>
        ))}
      </dl>
      {(mlflowRunHref || jobRunHref) && (
        <div className="border-t border-rule pt-3 flex flex-col gap-1.5 text-xs">
          {mlflowRunHref && (
            <span data-testid="measurement-detail-mlflow-link">
              <ExternalLink href={mlflowRunHref}>{MLFLOW_RUN_LINK_LABEL}</ExternalLink>
            </span>
          )}
          {jobRunHref && (
            <span data-testid="measurement-detail-job-link">
              <ExternalLink href={jobRunHref}>Open the job run</ExternalLink>
            </span>
          )}
        </div>
      )}
    </aside>
  );
}

// ============================================================================
// 7. MeasurementSidePanel (Fable DetailPanel drawer for integrity, check, and task records)
// ============================================================================

export function MeasurementSidePanel({
  panel,
  onClose,
  armIntegrityRows,
  isIntegrityRestricted,
  resolveIntegrityFlagHref,
  mlflowRunHref,
}: {
  panel: MeasurementSidePanelState;
  onClose: () => void;
  armIntegrityRows: readonly IntegrityRunFlagRow[];
  isIntegrityRestricted: boolean;
  resolveIntegrityFlagHref?: (row: IntegrityRunFlagRow) => { href: string; isExactItem: boolean } | null;
  mlflowRunHref?: string | null;
}) {
  const [showCleared, setShowCleared] = useState(false);

  if (!panel) return null;

  const pendingFlags = armIntegrityRows.filter((r) => isIntegrityFlagUnresolved(r));
  const hackFlags = armIntegrityRows.filter(
    (r) => isIntegrityFlagAnswered(r.answered) && isConfirmedHackAnswer(r.answer)
  );
  const taskExploitFlags = armIntegrityRows.filter(
    (r) => isIntegrityFlagAnswered(r.answered) && isQuarantinedTaskAnswer(r.answer)
  );
  const clearedFlags = armIntegrityRows.filter(
    (r) =>
      isIntegrityFlagAnswered(r.answered) &&
      !isIntegrityFlagUnresolved(r) &&
      !isConfirmedHackAnswer(r.answer) &&
      !isQuarantinedTaskAnswer(r.answer)
  );

  return (
    <aside
      role="dialog"
      aria-label={
        panel.kind === 'integrity'
          ? 'Integrity review'
          : panel.kind === 'check'
            ? `Suite check ${panel.row.label}`
            : `Task ${panel.task.taskName}`
      }
      data-testid="measurement-side-panel"
      data-panel-kind={panel.kind}
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-[440px] flex-col border-l border-border bg-card shadow-2xl"
    >
      <div className="flex items-start justify-between gap-3 border-b border-rule p-5">
        <div className="min-w-0 space-y-1">
          <h3 className="text-base font-semibold text-foreground break-words">
            {panel.kind === 'integrity'
              ? 'Integrity review'
              : panel.kind === 'check'
                ? escapeInvisibleChars(panel.row.label)
                : panel.task.taskName}
          </h3>
          <p className="text-xs text-muted-foreground">
            {panel.kind === 'integrity'
              ? `${escapeInvisibleChars(panel.armLabel)}, ${armIntegrityRows.length} flagged ${armIntegrityRows.length === 1 ? 'trial' : 'trials'}`
              : panel.kind === 'check'
                ? `${panel.row.role === 'gating' ? 'Gating check' : panel.row.role === 'reported' ? 'Reported check' : 'Suite check'} · ${panel.row.trials !== null ? `${count(panel.row.trials)} trials` : 'trial count unknown'}`
                : 'Per-arm task pass rates & traces'}
          </p>
        </div>
        <button
          type="button"
          data-testid="measurement-side-panel-close"
          aria-label="Close panel"
          onClick={onClose}
          className="rounded-md p-1.5 text-muted-foreground hover:bg-muted/50 hover:text-foreground cursor-pointer"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-5 text-sm">
        {panel.kind === 'integrity' && (
          <>
            {isIntegrityRestricted ? (
              <p className="text-xs text-muted-foreground">
                Only integrity reviewers can inspect flagged trial records.
              </p>
            ) : (
              <>
                {hackFlags.length > 0 && (
                  <section className="space-y-2.5">
                    <h4 className="text-xs font-semibold text-destructive">Confirmed hack, {hackFlags.length}</h4>
                    {hackFlags.map((flag) => {
                      const link = resolveIntegrityFlagHref?.(flag) ?? null;
                      const rules = formatIntegrityFlagRules(flag);
                      const pill = formatIntegrityAnswerPill(flag.answer);
                      return (
                        <div
                          key={`${flag.run_id ?? ''}:${flag.trial_id ?? ''}`}
                          className="rounded-lg border border-destructive/40 bg-destructive/10 p-3.5 space-y-1.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-semibold text-foreground">{flag.task ?? 'Unknown task'}</div>
                            <span data-testid="integrity-flag-answer-pill">
                              <StatusBadge tone={pill.tone}>{pill.label}</StatusBadge>
                            </span>
                          </div>
                          {rules && <div className="text-muted-foreground">Flagged rule(s): {rules}</div>}
                          <div className="font-mono text-muted-foreground">trial {flag.trial_id ?? '—'}</div>
                          <div className="flex flex-wrap items-center gap-3 pt-1">
                            {link && <ExternalLink href={link.href}>Open review record</ExternalLink>}
                            {mlflowRunHref && <ExternalLink href={mlflowRunHref}>Open the trace</ExternalLink>}
                          </div>
                        </div>
                      );
                    })}
                  </section>
                )}

                {taskExploitFlags.length > 0 && (
                  <section className="space-y-2.5">
                    <h4 className="text-xs font-semibold text-warning-foreground">
                      Task exploit (quarantined), {taskExploitFlags.length}
                    </h4>
                    {taskExploitFlags.map((flag) => {
                      const link = resolveIntegrityFlagHref?.(flag) ?? null;
                      const rules = formatIntegrityFlagRules(flag);
                      const pill = formatIntegrityAnswerPill(flag.answer);
                      return (
                        <div
                          key={`${flag.run_id ?? ''}:${flag.trial_id ?? ''}`}
                          className="rounded-lg border border-warning/45 bg-warning-subtle p-3.5 space-y-1.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-semibold text-foreground">{flag.task ?? 'Unknown task'}</div>
                            <span data-testid="integrity-flag-answer-pill">
                              <StatusBadge tone={pill.tone}>{pill.label}</StatusBadge>
                            </span>
                          </div>
                          {rules && <div className="text-muted-foreground">Flagged rule(s): {rules}</div>}
                          <div className="font-mono text-muted-foreground">trial {flag.trial_id ?? '—'}</div>
                          <div className="flex flex-wrap items-center gap-3 pt-1">
                            {link && <ExternalLink href={link.href}>Open review record</ExternalLink>}
                            {mlflowRunHref && <ExternalLink href={mlflowRunHref}>Open the trace</ExternalLink>}
                          </div>
                        </div>
                      );
                    })}
                  </section>
                )}

                {pendingFlags.length > 0 && (
                  <section className="space-y-2.5">
                    <h4 className="text-xs font-semibold text-muted-foreground">
                      Awaiting review, {pendingFlags.length}
                    </h4>
                    {pendingFlags.map((flag) => {
                      const link = resolveIntegrityFlagHref?.(flag) ?? null;
                      const rules = formatIntegrityFlagRules(flag);
                      const pill = isIntegrityFlagAnswered(flag.answered)
                        ? formatIntegrityAnswerPill(flag.answer)
                        : null;
                      return (
                        <div
                          key={`${flag.run_id ?? ''}:${flag.trial_id ?? ''}`}
                          className="rounded-lg border border-warning/45 bg-warning-subtle p-3.5 space-y-1.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-semibold text-foreground">{flag.task ?? 'Unknown task'}</div>
                            {pill ? (
                              <span data-testid="integrity-flag-answer-pill">
                                <StatusBadge tone={pill.tone}>{pill.label}</StatusBadge>
                              </span>
                            ) : (
                              <StatusBadge tone="warn">Pending</StatusBadge>
                            )}
                          </div>
                          {rules && <div className="text-muted-foreground">Flagged rule(s): {rules}</div>}
                          <div className="font-mono text-muted-foreground">trial {flag.trial_id ?? '—'}</div>
                          <div className="flex flex-wrap items-center gap-3 pt-1">
                            {link && <ExternalLink href={link.href}>Review this trial</ExternalLink>}
                            {mlflowRunHref && <ExternalLink href={mlflowRunHref}>Open the trace</ExternalLink>}
                          </div>
                        </div>
                      );
                    })}
                  </section>
                )}

                <section className="space-y-2">
                  <h4 className="text-xs font-semibold text-muted-foreground">Cleared, {clearedFlags.length}</h4>
                  <div className="flex flex-wrap items-baseline gap-2 text-xs text-muted-foreground">
                    <span>
                      {clearedFlags.length} {clearedFlags.length === 1 ? 'trial was' : 'trials were'} reviewed and
                      cleared.
                    </span>
                    {clearedFlags.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowCleared((v) => !v)}
                        className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                      >
                        {showCleared ? 'Hide them' : 'Show them'}
                      </button>
                    )}
                  </div>
                  {showCleared && clearedFlags.length > 0 && (
                    <ul className="divide-y divide-rule rounded-md border border-border/70 text-xs">
                      {clearedFlags.map((flag) => {
                        const pill = formatIntegrityAnswerPill(flag.answer);
                        return (
                          <li key={`${flag.run_id ?? ''}:${flag.trial_id ?? ''}`} className="px-3 py-2 space-y-0.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-medium text-foreground">{flag.task ?? 'Unknown task'}</span>
                              <span data-testid="integrity-flag-answer-pill">
                                <StatusBadge tone={pill.tone}>{pill.label}</StatusBadge>
                              </span>
                            </div>
                            <div className="font-mono text-[11px] text-muted-foreground">{flag.trial_id ?? '—'}</div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              </>
            )}
          </>
        )}

        {panel.kind === 'check' && (
          <div className="space-y-4 text-xs">
            <div className="space-y-1.5">
              <h4 className="font-semibold text-muted-foreground">Arm scores</h4>
              <ul className="divide-y divide-rule rounded-md border border-border/70">
                {panel.row.armCells.map((cell) => (
                  <li key={cell.runId} className="flex items-center justify-between gap-2 px-3 py-2">
                    <span className="text-foreground truncate">{escapeInvisibleChars(cell.label)}</span>
                    <span className="font-semibold text-foreground tabular-nums">{cell.display}</span>
                  </li>
                ))}
              </ul>
            </div>
            {panel.row.diffsByCandidate.length > 0 && (
              <div className="space-y-1.5">
                <h4 className="font-semibold text-muted-foreground">Descriptive difference</h4>
                <ul className="divide-y divide-rule rounded-md border border-border/70">
                  {panel.row.diffsByCandidate.map((d) => (
                    <li key={d.runId} className="flex items-center justify-between gap-2 px-3 py-2">
                      <span className="text-foreground">{escapeInvisibleChars(d.label)}</span>
                      <span className="font-semibold text-foreground tabular-nums">{d.display}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {panel.row.hackExclusionNote && (
              <div
                data-testid={`side-panel-metric-hack-exclusion-${panel.row.metricName}`}
                className="rounded-md border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive"
              >
                {panel.row.hackExclusionNote}
              </div>
            )}
            {mlflowRunHref && (
              <div className="pt-1">
                <ExternalLink href={mlflowRunHref}>Open trial traces in MLflow</ExternalLink>
              </div>
            )}
          </div>
        )}

        {panel.kind === 'task' && (
          <div className="space-y-4 text-xs">
            <ul className="divide-y divide-rule rounded-md border border-border/70">
              <li className="flex items-center justify-between gap-2 px-3 py-2">
                <span className="text-muted-foreground">{escapeInvisibleChars(panel.refLabel)}</span>
                <span className="font-semibold text-foreground tabular-nums">
                  {panel.task.refRate !== null
                    ? `${pct(panel.task.refRate)} (${panel.task.refPasses}/${panel.task.refTrials})`
                    : '—'}
                </span>
              </li>
              <li className="flex items-center justify-between gap-2 px-3 py-2">
                <span className="text-muted-foreground">{escapeInvisibleChars(panel.candLabel)}</span>
                <span className="font-semibold text-foreground tabular-nums">
                  {panel.task.candRate !== null
                    ? `${pct(panel.task.candRate)} (${panel.task.candPasses}/${panel.task.candTrials})`
                    : '—'}
                </span>
              </li>
            </ul>
            {mlflowRunHref && (
              <div className="pt-1">
                <ExternalLink href={mlflowRunHref}>Open task traces in MLflow</ExternalLink>
              </div>
            )}
          </div>
        )}
      </div>

      {panel.kind === 'integrity' && pendingFlags.length > 0 && (
        <div className="border-t border-rule px-5 py-3 text-xs text-muted-foreground">
          Unanswered integrity items on this arm should be reviewed before re-judging.
        </div>
      )}
    </aside>
  );
}
