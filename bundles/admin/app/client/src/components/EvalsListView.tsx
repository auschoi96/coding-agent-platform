import { Fragment } from 'react';
import { AlertTriangle, Check, Copy, Pin, Plus, Search, X } from 'lucide-react';
import { Button, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { ConfigPopover } from '@/components/ConfigPopover';
import { ExternalLink, StatusBadge } from '@/components/ui';
import { formatElapsedDuration, formatWatchLifeCycleLabel, type MeasureRunWatchState } from '@/lib/measure-run-watch';
import { cleanSuiteDisplayName } from '@/lib/measurement-r1';
import { escapeInvisibleChars, splitBreakableIdentifierKeyed, utc, type Tone } from '@/lib/format';
import { cn } from '@/lib/utils';
import { formatHarnessDisplay, type ConfigVersionRow } from '../../../shared/evals-config-version';
import {
  formatMeasurementListTitle,
  MAX_COMPARE_MEASUREMENTS,
  MIN_COMPARE_MEASUREMENTS,
  orderPinnedFirst,
  stripConfigDateSuffix,
  type MeasurementArmSummary,
  type MeasurementListItem,
  type MeasurementListPage,
  type MeasurementVerdictStatus,
} from '../../../shared/evals-measurements';

function renderBreakableText(value: string | null | undefined) {
  const segments = splitBreakableIdentifierKeyed(value);
  return segments.map((seg, idx) => (
    <Fragment key={seg.key}>
      {seg.text}
      {idx < segments.length - 1 ? <wbr /> : null}
    </Fragment>
  ));
}

export type EvalsListTab = 'all' | 'needs_you' | 'pinned';

export interface EvalsListFilters {
  search: string;
  harness: string;
  suite: string;
  model: string;
  skill: string;
  verdict: string;
}

export interface EvalsListFilterOptions {
  harnesses: readonly string[];
  suites: readonly string[];
  models: readonly string[];
  skills: readonly string[];
}

export interface EvalsListViewProps {
  page: MeasurementListPage;
  selectingRuns?: boolean;
  activeTab: EvalsListTab;
  onTabChange: (tab: EvalsListTab) => void;
  pinnedIds: readonly string[];
  onTogglePin: (measurementId: string) => void;
  selectedCompareIds: readonly string[];
  onToggleSelectCompare: (measurementId: string) => void;
  onClearCompareSelection: () => void;
  onOpenCompare?: () => void;
  onCopyCompareLink?: () => void;
  compareLinkCopied?: boolean;
  filters: EvalsListFilters;
  filterOptions: EvalsListFilterOptions;
  onFilterChange: (patch: Partial<EvalsListFilters>) => void;
  onClearFilters: () => void;
  onPageChange: (nextPage: number) => void;
  onOpenMeasurement: (runId: string) => void;
  onNewMeasurement: () => void;
  onStartStudio?: () => void;
  onRejudge?: (runId: string) => void;
  reviewQueuesHref?: string;
  loading?: boolean;
  error?: string | null;
  asOf?: string | null;
  refreshing?: boolean;
  allTotalCount?: number | null;
  configByRunId?: ReadonlyMap<string, ConfigVersionRow>;
  onFilterByConfig?: (config: ConfigVersionRow) => void;
  /** Active or recently settled Measure launches shown at the top of page 1 on the All tab. */
  watchedRuns?: readonly MeasureRunWatchState[];
  /** Freshly landed measurements replacing finished watched rows before the 5-min list cache expires. */
  landedItems?: readonly MeasurementListItem[];
  onDismissWatchedRun?: (measurementId: string) => void;
  /** Current epoch ms for live elapsed-time formatting (injectable for deterministic tests). */
  nowMs?: number;
}

const VERDICT_FILTER_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '', label: 'Verdict' },
  { value: 'better', label: 'Better' },
  { value: 'safe', label: 'Safe' },
  { value: 'no_breakage', label: 'No breakage' },
  { value: 'inconclusive', label: 'Inconclusive' },
  { value: 'worse', label: 'Worse' },
  { value: 'broken', label: 'Broken' },
  { value: 'incomplete', label: 'Incomplete' },
  { value: 'sandbox_void', label: 'Run void' },
  { value: 'needs_you', label: 'Needs you' },
];

function verdictToneForStatus(status: MeasurementVerdictStatus): Tone {
  switch (status) {
    case 'better':
    case 'safe':
    case 'no_breakage':
      return 'good';
    case 'worse':
    case 'broken':
      return 'bad';
    case 'inconclusive':
      return 'warn';
    case 'sandbox_void':
    case 'incomplete':
    case 'no_baseline':
    default:
      return 'neutral';
  }
}

function formatShortUtcDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(d);
}

function formatPtsDeltaAndCi(arm: MeasurementArmSummary): string | null {
  if (arm.delta === null || !Number.isFinite(arm.delta)) return null;
  const deltaPts = Math.round(arm.delta * 100);
  const deltaStr = deltaPts > 0 ? `+${deltaPts} pts` : `${deltaPts} pts`;
  if (arm.ciLow !== null && arm.ciHigh !== null && Number.isFinite(arm.ciLow) && Number.isFinite(arm.ciHigh)) {
    const low = Math.round(arm.ciLow * 100);
    const high = Math.round(arm.ciHigh * 100);
    const fmt = (v: number) => (v > 0 ? `+${v}` : `${v}`);
    return `${deltaStr}, ${fmt(low)} to ${fmt(high)}`;
  }
  return deltaStr;
}

function countQuarantinedTasks(raw: string | null | undefined): number {
  if (!raw) return 0;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s.toLowerCase() !== 'none').length;
}

function formatCandidateShortSetup(arm: MeasurementArmSummary): string {
  const full = arm.configVersionName?.trim();
  if (full) {
    const clean = stripConfigDateSuffix(full);
    const plusIdx = clean.indexOf(' + ');
    if (plusIdx > 0) {
      return `+ ${clean.slice(plusIdx + 3).trim()}`;
    }
    return clean;
  }
  return arm.armLabel;
}

function resolveIncompleteActionLine(arm: MeasurementArmSummary): {
  text: string;
  actionKind: 'review' | 'rejudge' | null;
} {
  const kinds = (arm.cardIncompleteKinds ?? '').toLowerCase();
  if (kinds.includes('awaiting_integrity_review') || kinds.includes('integrity_review_pending')) {
    return { text: 'Trial awaiting integrity review', actionKind: 'review' };
  }
  if (kinds.includes('expired_integrity_review')) {
    return { text: 'Integrity review expired — needs fresh review', actionKind: 'review' };
  }
  if (kinds.includes('baseline_incomplete')) {
    return { text: 'Reviews are answered. Waiting for a Re-judge.', actionKind: 'rejudge' };
  }
  if (kinds.includes('gateway')) {
    return { text: 'Gateway failure left too few valid trials, so nothing was graded.', actionKind: null };
  }
  return { text: 'Waiting on review or missing trials.', actionKind: null };
}

function hasAnyActiveFilter(filters: EvalsListFilters): boolean {
  return Boolean(
    filters.search.trim() || filters.harness || filters.suite || filters.model || filters.skill || filters.verdict
  );
}

export function EvalsListView({
  page,
  selectingRuns = false,
  activeTab,
  onTabChange,
  pinnedIds,
  onTogglePin,
  selectedCompareIds,
  onToggleSelectCompare,
  onClearCompareSelection,
  onOpenCompare,
  onCopyCompareLink,
  compareLinkCopied = false,
  filters,
  filterOptions,
  onFilterChange,
  onClearFilters,
  onPageChange,
  onOpenMeasurement,
  onNewMeasurement,
  onStartStudio,
  onRejudge,
  reviewQueuesHref,
  loading = false,
  error = null,
  asOf = null,
  refreshing = false,
  allTotalCount = null,
  configByRunId,
  onFilterByConfig,
  watchedRuns = [],
  landedItems = [],
  onDismissWatchedRun,
  nowMs,
}: EvalsListViewProps) {
  const pinnedSet = new Set(pinnedIds);
  const selectedSet = new Set(selectedCompareIds);
  const pageMeasurementIds = new Set(page.items.map((m) => m.measurementId));
  const showTopLiveRows = activeTab === 'all' && page.page === 1 && !hasAnyActiveFilter(filters);
  const visibleWatchedRuns = showTopLiveRows
    ? watchedRuns.filter((w) => w.phase !== 'landed' && !pageMeasurementIds.has(w.spec.measurementId))
    : [];
  const visibleLandedItems = showTopLiveRows
    ? landedItems.filter((item) => !pageMeasurementIds.has(item.measurementId))
    : [];

  const visibleItems =
    activeTab === 'pinned'
      ? page.items.filter((m) => pinnedSet.has(m.measurementId))
      : activeTab === 'all'
        ? orderPinnedFirst(page.items, pinnedIds)
        : page.items;

  const pinnedOnPage = activeTab === 'all' ? visibleItems.filter((m) => pinnedSet.has(m.measurementId)) : [];
  const latestOnPage = activeTab === 'all' ? visibleItems.filter((m) => !pinnedSet.has(m.measurementId)) : visibleItems;
  const showSectionDividers = activeTab === 'all' && pinnedOnPage.length > 0 && latestOnPage.length > 0;

  // Check whether all currently selected items visible on the page share a suite_digest.
  const selectedItemsOnPage = page.items.filter((m) => selectedSet.has(m.measurementId));
  const selectedDigests = new Set(selectedItemsOnPage.map((m) => m.suiteDigest?.trim() ?? '').filter(Boolean));
  const selectedCount = selectedCompareIds.length;
  const canCompareCount = selectedCount >= MIN_COMPARE_MEASUREMENTS && selectedCount <= MAX_COMPARE_MEASUREMENTS;
  const selectedShareDigest =
    selectedItemsOnPage.length < 2 ||
    (selectedDigests.size === 1 && selectedItemsOnPage.every((m) => Boolean(m.suiteDigest?.trim())));

  const resolvedAllCount = activeTab === 'all' && !hasAnyActiveFilter(filters) ? page.totalMeasurements : allTotalCount;

  const tabs: ReadonlyArray<{ id: EvalsListTab; label: string; count: number | null }> = [
    { id: 'all', label: 'All', count: resolvedAllCount },
    { id: 'needs_you', label: 'Needs you', count: page.needsYouCount },
    { id: 'pinned', label: 'Pinned', count: pinnedIds.length },
  ];

  const renderWatchedRow = (watch: MeasureRunWatchState) => {
    const { spec } = watch;
    const isActive = watch.phase === 'running' || watch.phase === 'refreshing';
    const badgeTone: Tone | 'info' = watch.phase === 'failed' ? 'bad' : watch.phase === 'fallback' ? 'good' : 'info';
    const badgeLabel = formatWatchLifeCycleLabel(watch);
    const startMs = watch.startTimeMs ?? spec.launchedAtMs;
    const endOrNowMs = isActive ? (nowMs ?? startMs) : (watch.endTimeMs ?? nowMs ?? startMs);
    const elapsedText = formatElapsedDuration(Math.max(0, endOrNowMs - startMs));
    const startedIso = new Date(startMs).toISOString();

    return (
      <TableRow
        key={`watch-${spec.measurementId}`}
        data-testid={`evals-watched-row-${spec.measurementId}`}
        data-watch-phase={watch.phase}
        className="bg-muted/20 hover:bg-muted/30"
      >
        <TableCell className="w-[60px] pl-3 pr-1 align-top py-3">
          <div className="flex items-center justify-center pt-1">
            <span
              className={cn(
                'inline-block size-2 rounded-full',
                watch.phase === 'failed'
                  ? 'bg-destructive'
                  : watch.phase === 'fallback'
                    ? 'bg-success'
                    : 'bg-link motion-safe:animate-pulse'
              )}
              aria-hidden="true"
            />
          </div>
        </TableCell>

        <TableCell className="align-top py-3 whitespace-normal">
          <div className="min-w-0 w-full [overflow-wrap:anywhere]">
            <div className="font-medium text-sm text-foreground whitespace-normal [overflow-wrap:anywhere]">
              {renderBreakableText(spec.title)}
            </div>
            <div className="font-mono text-xs text-muted-foreground mt-0.5 [overflow-wrap:anywhere]">
              {renderBreakableText(spec.measurementId)}
            </div>
            {spec.suiteRole && (
              <div className="text-xs text-muted-foreground mt-0.5 capitalize">{spec.suiteRole} suite</div>
            )}
          </div>
        </TableCell>

        <TableCell className="align-top py-3 whitespace-normal">
          <div className="space-y-1.5 text-xs min-w-0 w-full [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge
                tone={badgeTone}
                busy={isActive}
                icon={isActive ? 'clock' : 'default'}
                data-testid={`evals-watched-badge-${spec.measurementId}`}
              >
                {badgeLabel}
              </StatusBadge>
              <span
                data-testid={`evals-watched-elapsed-${spec.measurementId}`}
                className="font-mono text-xs text-muted-foreground tabular-nums"
              >
                {elapsedText}
              </span>
            </div>
            <div className="text-muted-foreground [overflow-wrap:anywhere]">{renderBreakableText(spec.armSummary)}</div>
            {watch.statusDetail && (
              <div
                data-testid={`evals-watched-detail-${spec.measurementId}`}
                className="text-muted-foreground [overflow-wrap:anywhere]"
              >
                {escapeInvisibleChars(watch.statusDetail)}
              </div>
            )}
            {watch.phase === 'fallback' && watch.fallbackMessage && (
              <div data-testid={`evals-watched-fallback-${spec.measurementId}`} className="text-muted-foreground">
                {watch.fallbackMessage}
              </div>
            )}
            {watch.phase === 'failed' && watch.error && (
              <div data-testid={`evals-watched-error-${spec.measurementId}`} className="space-y-0.5 text-destructive">
                <div>{escapeInvisibleChars(watch.error)}</div>
                {watch.nextAction && (
                  <div className="text-muted-foreground">{escapeInvisibleChars(watch.nextAction)}</div>
                )}
              </div>
            )}
          </div>
        </TableCell>

        <TableCell className="align-top py-3 text-xs text-foreground whitespace-normal">
          <div className="min-w-0 w-full [overflow-wrap:anywhere]">{formatHarnessDisplay(spec.harness)}</div>
        </TableCell>

        <TableCell className="align-top py-3 text-xs text-foreground whitespace-normal">
          <div className="min-w-0 w-full [overflow-wrap:anywhere]">
            {renderBreakableText(cleanSuiteDisplayName(spec.suite))}
          </div>
        </TableCell>

        <TableCell
          className="align-top py-3 text-xs text-muted-foreground whitespace-nowrap tabular-nums"
          title={utc(startedIso)}
        >
          {formatShortUtcDate(startedIso)}
        </TableCell>

        <TableCell className="align-top py-3 pr-4 text-right whitespace-nowrap">
          <div className="inline-flex items-center justify-end gap-2">
            {watch.runPageUrl && <ExternalLink href={watch.runPageUrl}>Job run</ExternalLink>}
            {onDismissWatchedRun && !isActive && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                data-testid={`evals-watched-dismiss-${spec.measurementId}`}
                onClick={() => onDismissWatchedRun(spec.measurementId)}
              >
                Dismiss
              </Button>
            )}
          </div>
        </TableCell>
      </TableRow>
    );
  };

  const renderRow = (item: MeasurementListItem) => {
    const isPinned = pinnedSet.has(item.measurementId);
    const isSelected = selectedSet.has(item.measurementId);
    const primaryRunId = item.primaryCandidate?.runId ?? item.referenceArm?.runId ?? item.allArms[0]?.runId ?? '';
    const refLabel = item.referenceArm ? item.referenceArm.configVersionName || item.referenceArm.armLabel : null;
    const disableCheckbox = !isSelected && selectedCount >= MAX_COMPARE_MEASUREMENTS;

    return (
      <TableRow
        key={item.measurementId}
        data-testid={`evals-measurement-row-${item.measurementId}`}
        className={cn('hover:bg-muted/25', isSelected && 'bg-muted/30')}
      >
        <TableCell className="w-[60px] pl-3 pr-1 align-top py-3">
          <div className="flex items-center gap-2 pt-0.5">
            <input
              type="checkbox"
              aria-label={`Select ${item.measurementId} for compare`}
              data-testid={`evals-select-checkbox-${item.measurementId}`}
              checked={isSelected}
              disabled={disableCheckbox}
              onChange={() => onToggleSelectCompare(item.measurementId)}
              className="size-3.5 rounded border-border accent-brand cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
            />
            <button
              type="button"
              aria-label={isPinned ? `Unpin ${item.measurementId}` : `Pin ${item.measurementId}`}
              aria-pressed={isPinned}
              data-testid={`evals-pin-btn-${item.measurementId}`}
              onClick={() => onTogglePin(item.measurementId)}
              className={cn(
                'inline-flex size-6 items-center justify-center rounded transition-colors cursor-pointer',
                isPinned
                  ? 'text-foreground hover:bg-muted'
                  : 'text-muted-foreground/60 hover:bg-muted hover:text-foreground'
              )}
              title={isPinned ? 'Unpin measurement' : 'Pin measurement to top'}
            >
              <Pin className={cn('size-3.5', isPinned && 'fill-current')} aria-hidden="true" />
            </button>
          </div>
        </TableCell>

        <TableCell className="align-top py-3 whitespace-normal">
          <div className="min-w-0 w-full [overflow-wrap:anywhere]">
            <button
              type="button"
              data-testid={`evals-open-measurement-${item.measurementId}`}
              onClick={() => primaryRunId && onOpenMeasurement(primaryRunId)}
              className="w-full text-left font-medium text-sm text-foreground hover:text-link hover:underline underline-offset-4 cursor-pointer whitespace-normal [overflow-wrap:anywhere]"
            >
              {renderBreakableText(formatMeasurementListTitle(item))}
            </button>
            <div className="font-mono text-xs text-muted-foreground mt-0.5 [overflow-wrap:anywhere]">
              {renderBreakableText(item.measurementId)}
            </div>
          </div>
        </TableCell>

        <TableCell className="align-top py-3 whitespace-normal">
          <div className="space-y-2 min-w-0 w-full [overflow-wrap:anywhere]">
            {item.candidateArms.length > 0 ? (
              item.candidateArms.map((arm) => {
                const deltaText = !arm.isWithheld && !arm.isSandboxVoid ? formatPtsDeltaAndCi(arm) : null;
                const quarantinedCount = countQuarantinedTasks(arm.cardQuarantinedTasks);
                const incompleteAction = arm.isWithheld ? resolveIncompleteActionLine(arm) : null;
                return (
                  <div key={arm.runId} className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-start gap-2.5 min-w-0">
                      <StatusBadge
                        tone={verdictToneForStatus(arm.status)}
                        icon={arm.status === 'incomplete' ? 'clock' : 'default'}
                      >
                        {arm.statusLabel}
                      </StatusBadge>
                      <div className="min-w-0 flex-1 text-xs space-y-0.5 [overflow-wrap:anywhere]">
                        <div className="font-medium text-foreground min-w-0 [overflow-wrap:anywhere]">
                          {configByRunId?.get(arm.runId) ? (
                            <ConfigPopover
                              config={configByRunId.get(arm.runId)!}
                              baselineConfig={
                                item.referenceArm ? (configByRunId.get(item.referenceArm.runId) ?? null) : null
                              }
                              label={formatCandidateShortSetup(arm)}
                              onFilterByConfig={onFilterByConfig}
                            />
                          ) : (
                            renderBreakableText(formatCandidateShortSetup(arm))
                          )}
                        </div>
                        {arm.isSandboxVoid ? (
                          <div className="text-muted-foreground">
                            Sandbox exploit voided this run, so nothing was graded.
                          </div>
                        ) : arm.isWithheld && incompleteAction ? (
                          <div className="space-y-0.5">
                            <div className="text-muted-foreground">{incompleteAction.text}</div>
                            {incompleteAction.actionKind === 'review' && reviewQueuesHref && (
                              <ExternalLink href={reviewQueuesHref}>Review</ExternalLink>
                            )}
                            {incompleteAction.actionKind === 'rejudge' && onRejudge && (
                              <button
                                type="button"
                                onClick={() => onRejudge(arm.runId)}
                                className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                              >
                                Re-judge
                              </button>
                            )}
                          </div>
                        ) : deltaText ? (
                          <div className="font-mono text-xs text-foreground tabular-nums">{deltaText}</div>
                        ) : null}
                      </div>
                    </div>
                    {quarantinedCount > 0 && (
                      <div className="flex items-center gap-1.5 text-xs text-warning-foreground">
                        <span className="inline-block size-2 rounded-full bg-warning" aria-hidden="true" />
                        <span>
                          {quarantinedCount} {quarantinedCount === 1 ? 'task' : 'tasks'} quarantined
                        </span>
                      </div>
                    )}
                  </div>
                );
              })
            ) : item.referenceArm ? (
              <div
                className="flex flex-wrap items-center gap-2"
                data-testid={`evals-reference-arm-${item.measurementId}`}
              >
                {/* Owner fix (c): reference arm reads "current" or "Reference", NEVER "Incomplete". */}
                <StatusBadge tone="neutral">{item.referenceArm.armLabel}</StatusBadge>
                <span className="text-xs text-muted-foreground min-w-0 [overflow-wrap:anywhere]">
                  {configByRunId?.get(item.referenceArm.runId) ? (
                    <ConfigPopover
                      config={configByRunId.get(item.referenceArm.runId)!}
                      label={item.referenceArm.configVersionName || 'Reference baseline'}
                      onFilterByConfig={onFilterByConfig}
                    />
                  ) : (
                    renderBreakableText(item.referenceArm.configVersionName || 'Reference baseline')
                  )}
                </span>
              </div>
            ) : null}

            {item.candidateArms.length > 0 && refLabel && (
              <div
                className="text-xs text-muted-foreground min-w-0 [overflow-wrap:anywhere]"
                data-testid={`evals-against-baseline-${item.measurementId}`}
              >
                against{' '}
                {item.referenceArm && configByRunId?.get(item.referenceArm.runId) ? (
                  <ConfigPopover
                    config={configByRunId.get(item.referenceArm.runId)!}
                    label={refLabel}
                    onFilterByConfig={onFilterByConfig}
                  />
                ) : (
                  renderBreakableText(refLabel)
                )}
              </div>
            )}
          </div>
        </TableCell>

        <TableCell className="align-top py-3 text-xs text-foreground whitespace-normal">
          <div className="min-w-0 w-full [overflow-wrap:anywhere]">
            {item.harnesses.length > 0 ? item.harnesses.map((h) => formatHarnessDisplay(h)).join(', ') : '—'}
          </div>
        </TableCell>

        <TableCell className="align-top py-3 text-xs text-foreground whitespace-normal">
          <div className="min-w-0 w-full [overflow-wrap:anywhere]">
            {renderBreakableText(cleanSuiteDisplayName(item.suite))}
          </div>
        </TableCell>

        <TableCell
          className="align-top py-3 text-xs text-muted-foreground whitespace-nowrap tabular-nums"
          title={utc(item.startedAt ?? item.latestGatedAt)}
        >
          {formatShortUtcDate(item.startedAt ?? item.latestGatedAt)}
        </TableCell>

        <TableCell className="align-top py-3 pr-4 text-right whitespace-nowrap">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => primaryRunId && onOpenMeasurement(primaryRunId)}
          >
            Open
          </Button>
        </TableCell>
      </TableRow>
    );
  };

  return (
    <div className="min-w-0 space-y-4" data-testid="evals-list-view">
      {/* Underline tab bar: All | Needs you | Pinned (NO saved Comparisons tab) + New measurement */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule">
        <div className="flex flex-wrap items-center gap-6" role="tablist" aria-label="Evals list views">
          {tabs.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                data-testid={`evals-list-tab-${tab.id}`}
                aria-selected={selected}
                onClick={() => onTabChange(tab.id)}
                className={cn(
                  'relative -mb-px inline-flex items-center gap-1.5 whitespace-nowrap border-b-2 px-0.5 pb-2.5 pt-1 text-sm transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                  selected
                    ? 'border-brand font-semibold text-foreground'
                    : 'border-transparent font-normal text-muted-foreground hover:text-foreground'
                )}
              >
                <span>{tab.label}</span>
                {tab.count !== null && (
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">{tab.count}</span>
                )}
              </button>
            );
          })}
        </div>
        {!selectingRuns && (
          <div className="flex shrink-0 items-center gap-2 pb-2">
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="evals-new-measurement-btn"
              onClick={onNewMeasurement}
            >
              <Plus className="size-3.5 mr-1.5" aria-hidden="true" />
              New measurement
            </Button>
          </div>
        )}
      </div>

      {/* Needs-you line (shown only when something is waiting and user is not already on Needs you tab) */}
      {page.needsYouCount > 0 && activeTab !== 'needs_you' && (
        <div
          role="status"
          data-testid="evals-needs-you-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning-line bg-warning-subtle px-4 py-3 text-xs"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="size-4 shrink-0 text-warning-foreground mt-0.5" aria-hidden="true" />
            <div className="space-y-0.5 min-w-0">
              <div className="font-semibold text-foreground">
                {page.needsYouCount} {page.needsYouCount === 1 ? 'measurement needs' : 'measurements need'} you.
              </div>
              <div className="text-muted-foreground">
                Waiting on integrity review or a Re-judge before a verdict can land.
              </div>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="evals-needs-you-show-btn"
            onClick={() => onTabChange('needs_you')}
            className="bg-card"
          >
            Show them
          </Button>
        </div>
      )}

      {/* Main list card: search + 5 filters + selection bar + table + pagination */}
      <div className="rounded-xl border border-border bg-card shadow-xs overflow-hidden">
        {/* Search & 5 filter dropdowns */}
        <div
          data-testid="evals-filter-bar"
          className="flex flex-wrap items-center gap-2 border-b border-rule px-4 py-3"
        >
          <div className="relative min-w-0 basis-56 flex-1 max-w-sm">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              type="search"
              data-testid="evals-search-input"
              value={filters.search}
              onChange={(e) => onFilterChange({ search: e.target.value })}
              placeholder="Search by what was tested, setup or ID"
              aria-label="Search measurements"
              className="h-8 w-full rounded-md border border-border bg-background pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
            />
          </div>

          <select
            aria-label="Filter by harness"
            data-testid="evals-filter-harness"
            value={filters.harness}
            onChange={(e) => onFilterChange({ harness: e.target.value })}
            className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground"
          >
            <option value="">Harness</option>
            {filterOptions.harnesses.map((h) => (
              <option key={h} value={h}>
                {formatHarnessDisplay(h)}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by suite"
            data-testid="evals-filter-suite"
            value={filters.suite}
            onChange={(e) => onFilterChange({ suite: e.target.value })}
            className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground"
          >
            <option value="">Suite</option>
            {filterOptions.suites.map((s) => (
              <option key={s} value={s}>
                {cleanSuiteDisplayName(s)}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by model"
            data-testid="evals-filter-model"
            value={filters.model}
            onChange={(e) => onFilterChange({ model: e.target.value })}
            className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground"
          >
            <option value="">Model</option>
            {filterOptions.models.map((m) => (
              <option key={m} value={m}>
                {m.split('.').pop() || m}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by skill"
            data-testid="evals-filter-skill"
            value={filters.skill}
            onChange={(e) => onFilterChange({ skill: e.target.value })}
            className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground"
          >
            <option value="">Skill</option>
            {filterOptions.skills.map((sk) => (
              <option key={sk} value={sk}>
                {sk}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by verdict"
            data-testid="evals-filter-verdict"
            value={filters.verdict}
            onChange={(e) => onFilterChange({ verdict: e.target.value })}
            className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground"
          >
            {VERDICT_FILTER_OPTIONS.map((opt) => (
              <option key={opt.value || 'all'} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          {hasAnyActiveFilter(filters) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="evals-clear-filters-btn"
              onClick={onClearFilters}
              className="h-8 px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5 mr-1" aria-hidden="true" />
              Clear
            </Button>
          )}

          {(asOf || refreshing) && (
            <span className="ml-auto text-[11px] text-muted-foreground">
              {refreshing ? 'Refreshing…' : asOf ? `Cached ${asOf}` : null}
            </span>
          )}
        </div>

        {/* Selection bar for Compare (shown when 1-4 measurements are checked) */}
        {(selectingRuns || selectedCount > 0) && (
          <div
            data-testid="evals-compare-selection-bar"
            className="flex flex-wrap items-center gap-3 border-b border-rule bg-muted/25 px-4 py-2.5 text-xs"
          >
            <span className="font-semibold text-foreground">{selectedCount} selected.</span>
            <span className="text-muted-foreground">
              {selectedCount < MIN_COMPARE_MEASUREMENTS
                ? 'Select at least 2 measurements on the same task set to compare.'
                : selectedItemsOnPage.length !== selectedCount ||
                    selectedItemsOnPage.some((m) => !m.suiteDigest?.trim())
                  ? 'Open Compare to verify that the selected task sets match.'
                  : selectedShareDigest
                    ? `All ${selectedCount} ran on the same task set, so they can be compared.`
                    : 'Selected measurements ran on different task sets.'}
            </span>
            <div className="flex items-center gap-2 ml-auto">
              {onOpenCompare && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs bg-card"
                  disabled={!canCompareCount}
                  data-testid="evals-compare-open-btn"
                  onClick={onOpenCompare}
                >
                  Compare
                </Button>
              )}
              {onCopyCompareLink && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  data-testid="evals-compare-copy-link-btn"
                  onClick={onCopyCompareLink}
                >
                  {compareLinkCopied ? (
                    <>
                      <Check className="size-3.5 mr-1" aria-hidden="true" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="size-3.5 mr-1" aria-hidden="true" />
                      Copy link
                    </>
                  )}
                </Button>
              )}
              <button
                type="button"
                data-testid="evals-compare-clear-btn"
                onClick={onClearCompareSelection}
                className="text-xs font-medium text-link underline-offset-4 hover:underline cursor-pointer"
              >
                Clear
              </button>
            </div>
          </div>
        )}

        {/* Table body */}
        {error ? (
          <div className="px-4 py-8 text-center text-xs text-destructive" data-testid="evals-list-error">
            {error}
          </div>
        ) : loading &&
          visibleItems.length === 0 &&
          visibleWatchedRuns.length === 0 &&
          visibleLandedItems.length === 0 ? (
          <div className="px-4 py-10 text-center text-xs text-muted-foreground" data-testid="evals-list-loading">
            Loading measurements…
          </div>
        ) : visibleItems.length === 0 && visibleWatchedRuns.length === 0 && visibleLandedItems.length === 0 ? (
          <div
            className="px-4 py-10 text-center text-xs text-muted-foreground space-y-2"
            data-testid="evals-list-empty"
          >
            <div>
              {activeTab === 'pinned'
                ? 'No pinned measurements on this page yet. Use the pin icon on any measurement to keep it at the top.'
                : activeTab === 'needs_you'
                  ? 'Nothing needs your attention right now.'
                  : hasAnyActiveFilter(filters)
                    ? 'No measurements match the active filters.'
                    : 'No eval measurements recorded yet.'}
            </div>
            {onStartStudio &&
              activeTab === 'all' &&
              !hasAnyActiveFilter(filters) &&
              resolvedAllCount === 0 &&
              !refreshing && (
                <div className="space-y-4">
                  <p className="text-sm">Define success on your own work and measure how your agent performs today.</p>
                  <Button type="button" data-testid="evals-start-studio" onClick={onStartStudio}>
                    Get started with Study Studio
                  </Button>
                </div>
              )}
            {hasAnyActiveFilter(filters) && (
              <Button type="button" variant="outline" size="sm" onClick={onClearFilters}>
                Clear filters
              </Button>
            )}
          </div>
        ) : (
          <div className="w-full overflow-x-auto">
            <Table data-testid="evals-measurements-table" className="table-fixed w-full min-w-[920px]">
              <TableHeader>
                <TableRow className="bg-muted/25 hover:bg-muted/25">
                  <TableHead className="w-[56px] pl-3 pr-1 text-xs font-medium text-muted-foreground">
                    <span className="sr-only">Select and pin</span>
                  </TableHead>
                  <TableHead className="w-[250px] 2xl:w-[300px] whitespace-normal text-xs font-medium text-muted-foreground">
                    What we&apos;re testing
                  </TableHead>
                  <TableHead className="min-w-0 whitespace-normal text-xs font-medium text-muted-foreground">
                    Result, each against its own baseline
                  </TableHead>
                  <TableHead className="w-[96px] whitespace-normal text-xs font-medium text-muted-foreground">
                    Harness
                  </TableHead>
                  <TableHead className="w-[132px] 2xl:w-[176px] whitespace-normal text-xs font-medium text-muted-foreground">
                    Suite
                  </TableHead>
                  <TableHead className="w-[70px] text-xs font-medium text-muted-foreground">Started</TableHead>
                  <TableHead className="w-[60px] pr-3 text-right text-xs font-medium text-muted-foreground">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleWatchedRuns.map(renderWatchedRow)}
                {visibleLandedItems.map(renderRow)}
                {showSectionDividers ? (
                  <>
                    <TableRow className="bg-muted/15 hover:bg-muted/15">
                      <TableCell
                        colSpan={7}
                        data-testid="evals-section-divider-pinned"
                        className="pl-4 py-1.5 text-xs font-medium text-muted-foreground"
                      >
                        Pinned
                      </TableCell>
                    </TableRow>
                    {pinnedOnPage.map(renderRow)}
                    <TableRow className="bg-muted/15 hover:bg-muted/15">
                      <TableCell
                        colSpan={7}
                        data-testid="evals-section-divider-latest"
                        className="pl-4 py-1.5 text-xs font-medium text-muted-foreground"
                      >
                        Latest
                      </TableCell>
                    </TableRow>
                    {latestOnPage.map(renderRow)}
                  </>
                ) : (
                  visibleItems.map(renderRow)
                )}
              </TableBody>
            </Table>
          </div>
        )}

        {/* Footer pagination bar: 25 a page from Head A's eval_measurements_list query */}
        <div
          data-testid="evals-pagination-bar"
          className="flex flex-wrap items-center justify-between gap-3 border-t border-rule px-4 py-2.5 text-xs text-muted-foreground"
        >
          <span className="tabular-nums" data-testid="evals-pagination-summary">
            {page.totalMeasurements === 0
              ? '0 measurements'
              : `${page.rangeStart} to ${page.rangeEnd} of ${page.totalMeasurements} ${page.totalMeasurements === 1 ? 'measurement' : 'measurements'}`}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              data-testid="evals-page-prev"
              disabled={!page.hasPrevPage}
              onClick={() => onPageChange(page.page - 1)}
            >
              Previous
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              data-testid="evals-page-next"
              disabled={!page.hasNextPage}
              onClick={() => onPageChange(page.page + 1)}
            >
              Next
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
