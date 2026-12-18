import { useMemo, useState, type ReactNode } from 'react';
import { Button, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { AlertTriangle, ArrowLeft, Check, Copy, Plus, Search } from 'lucide-react';
import { ConfigPopover } from '@/components/ConfigPopover';
import { ExternalLink, StatusBadge } from '@/components/ui';
import { cleanSuiteDisplayName } from '@/lib/measurement-r1';
import { escapeInvisibleChars, type Tone } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  computeUnpairedIntervalPoints,
  type CompareAcrossRunRow,
  type CompareArmResult,
  type CompareModel,
  type CompareTaskCell,
} from '../../../shared/evals-compare';
import {
  diffConfigSnapshots,
  formatConfigDiffLabel,
  type ConfigVersionRow,
} from '../../../shared/evals-config-version';
import {
  formatMeasurementListTitle,
  paginateMeasurementList,
  type MeasurementListItem,
  type MeasurementVerdictStatus,
} from '../../../shared/evals-measurements';

export interface CompareViewProps {
  model: CompareModel;
  measurementsById: ReadonlyMap<string, MeasurementListItem>;
  configByRunId: ReadonlyMap<string, ConfigVersionRow>;
  onBackToList: () => void;
  onCompareMatching: (measurementIds: readonly string[]) => void;
  onOpenMeasurement: (runId: string) => void;
  onCopyLink: () => void;
  onRefresh?: () => void;
  linkCopied?: boolean;
  onFilterByConfig?: (config: ConfigVersionRow) => void;
  reviewQueuesHref?: string;
  loading?: boolean;
  error?: string | null;
}

function verdictTone(status: MeasurementVerdictStatus): Tone {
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
    default:
      return 'neutral';
  }
}

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(d);
}

function formatPct(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '—';
  return `${Math.round(rate * 100)}%`;
}

function formatPts(pts: number): string {
  const r = Math.round(pts);
  return r > 0 ? `+${r}` : String(r);
}

function formatMedianSec(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec < 0) return '—';
  const rounded = Math.round(sec);
  const mins = Math.floor(rounded / 60);
  const rem = rounded % 60;
  if (mins === 0) return `${rem}s`;
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

function formatCost(cost: number | null): { primary: string; sub?: string } {
  if (cost === null || !Number.isFinite(cost)) {
    return { primary: 'Unknown', sub: 'no price yet' };
  }
  return { primary: `$${cost.toFixed(2)}` };
}

function shortTaskSetDigest(digest: string | null | undefined): string {
  const clean = digest?.trim() ?? '';
  return clean ? clean.slice(0, 6) : 'missing';
}

function ForestBar({
  deltaPts,
  ciLowPts,
  ciHighPts,
  variant = 'within',
}: {
  deltaPts: number | null;
  ciLowPts: number | null;
  ciHighPts: number | null;
  variant?: 'within' | 'across';
}) {
  if (deltaPts === null || !Number.isFinite(deltaPts)) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }
  const toPct = (v: number) => Math.max(0, Math.min(100, ((v + 100) / 200) * 100));
  const ptPos = toPct(deltaPts);
  const hasCi = ciLowPts !== null && ciHighPts !== null && Number.isFinite(ciLowPts) && Number.isFinite(ciHighPts);
  const lowPos = hasCi ? toPct(Math.min(ciLowPts, ciHighPts)) : ptPos;
  const highPos = hasCi ? toPct(Math.max(ciLowPts, ciHighPts)) : ptPos;
  const barWidth = Math.max(2, highPos - lowPos);

  return (
    <div className="relative h-6 w-[140px] shrink-0 rounded border border-rule bg-muted/20" aria-hidden="true">
      {/* Zero line */}
      <div className="absolute top-0 bottom-0 left-1/2 w-px bg-muted-foreground/40" />
      {variant === 'within' ? (
        <>
          {hasCi && (
            <div
              className="absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-link"
              style={{ left: `${lowPos}%`, width: `${barWidth}%` }}
            />
          )}
          <div
            className="absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground"
            style={{ left: `${ptPos}%` }}
          />
        </>
      ) : (
        <>
          {hasCi && (
            <div
              className="absolute top-1/2 h-3 -translate-y-1/2 rounded border border-link bg-link/15"
              style={{ left: `${lowPos}%`, width: `${barWidth}%` }}
            />
          )}
          <div
            className="absolute top-1/2 h-3.5 w-0.5 -translate-x-1/2 -translate-y-1/2 bg-foreground"
            style={{ left: `${ptPos}%` }}
          />
        </>
      )}
    </div>
  );
}

// Use the same evidence for filtering, the visible score and the drill-down label.
function taskOutcome(arm: CompareArmResult, cell: CompareTaskCell | undefined) {
  if (arm.isWithheld || cell?.isWithheld) return 'Withheld';
  if (arm.isSandboxVoid || cell?.isSandboxVoid) return 'Run void';
  if (cell?.isQuarantined) return 'Quarantined';
  if (!cell) return 'No evidence';
  const { passRate, passCount, trialCount } = cell;
  if (
    passRate === null ||
    !Number.isFinite(passRate) ||
    passRate < 0 ||
    passRate > 1 ||
    !Number.isSafeInteger(trialCount) ||
    trialCount <= 0 ||
    !Number.isSafeInteger(passCount) ||
    passCount < 0 ||
    passCount > trialCount
  ) {
    return 'No evidence';
  }
  return { passRate, passCount, trialCount };
}

const taskPercent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 2 });

function TaskResultCell({
  arm,
  taskName,
  cell,
  showCounts,
  onOpenMeasurement,
}: {
  arm: CompareArmResult;
  taskName: string;
  cell: CompareTaskCell | undefined;
  showCounts: boolean;
  onOpenMeasurement: CompareViewProps['onOpenMeasurement'];
}) {
  const result = taskOutcome(arm, cell);
  if (typeof result === 'string') {
    return (
      <TableCell className="border-r border-rule px-4 text-xs text-muted-foreground last:border-r-0">
        {result}
      </TableCell>
    );
  }
  const { passCount, trialCount, passRate } = result;
  const rate = taskPercent.format(passRate);
  const counts = `${passCount}/${trialCount}`;
  const config = escapeInvisibleChars(arm.configVersionName || arm.armLabel);
  const label = `${escapeInvisibleChars(taskName)} · ${config} · ${rate} · ${counts} passes · Open run ${escapeInvisibleChars(arm.runId)}`;
  return (
    <TableCell className="border-r border-rule px-2 py-1 text-xs last:border-r-0">
      <button
        type="button"
        title={label}
        aria-label={label}
        onClick={() => onOpenMeasurement(arm.runId)}
        className="flex h-8 w-full cursor-pointer items-center gap-3 rounded px-2 font-mono font-medium text-link tabular-nums hover:bg-info-subtle hover:underline focus-visible:bg-info-subtle"
      >
        <span aria-hidden="true" className="h-1.5 w-16 shrink-0 overflow-hidden rounded-sm bg-muted">
          <span
            className={cn('block h-full', arm.isReference ? 'bg-foreground/75' : 'bg-link')}
            style={{ width: `${passRate * 100}%` }}
          />
        </span>
        <span className="min-w-14 text-right">{showCounts ? counts : rate}</span>
      </button>
    </TableCell>
  );
}

function TaskOutcomes({
  model,
  columns,
  onOpenMeasurement,
  loading,
}: {
  model: Extract<CompareModel, { status: 'ready' }>;
  columns: { arm: CompareArmResult; name: ReactNode }[];
  onOpenMeasurement: CompareViewProps['onOpenMeasurement'];
  loading: boolean;
}) {
  const [search, setSearch] = useState('');
  const [differentOnly, setDifferentOnly] = useState(false);
  const [display, setDisplay] = useState<'rate' | 'counts'>('rate');
  const [pageNumber, setPageNumber] = useState(1);
  const query = search.trim().toLowerCase();
  const rows = model.taskMatrix.filter(({ taskName, cells }) => {
    if (query && !escapeInvisibleChars(taskName).toLowerCase().includes(query)) return false;
    if (!differentOnly) return true;
    const rates = new Set<number>();
    for (const { arm } of columns) {
      const result = taskOutcome(arm, cells[arm.runId]);
      if (typeof result !== 'string') rates.add(result.passRate);
    }
    return rates.size > 1;
  });
  const page = paginateMeasurementList(rows, { page: pageNumber, pageSize: 10 });
  const hasTasks = model.taskMatrix.length > 0;

  return (
    <section
      data-testid="compare-shared-tasks-card"
      className="overflow-hidden rounded-xl border border-border bg-card shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-4">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">Task outcomes by configuration</h2>
          <p className="text-xs text-muted-foreground">
            Use your own benchmark and custom business metrics to assess impact. Public examples only show performance
            on those tasks.
          </p>
        </div>
        {hasTasks && (
          <div
            role="group"
            aria-label="Show task outcomes as"
            className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5"
          >
            {(['rate', 'counts'] as const).map((mode) => (
              <Button
                key={mode}
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={display === mode}
                onClick={() => setDisplay(mode)}
                className={cn(
                  'h-7 px-3 text-xs',
                  display === mode ? 'bg-card text-link shadow-xs hover:bg-card' : 'text-muted-foreground'
                )}
              >
                {mode === 'rate' ? 'Pass rate' : 'Passes / attempts'}
              </Button>
            ))}
          </div>
        )}
      </div>

      {!hasTasks ? (
        <p className="px-5 py-5 text-xs text-muted-foreground" role="status">
          {loading
            ? 'Loading shared tasks…'
            : 'No shared tasks across these measurements. Choose measurements with recorded attempts on the same tasks.'}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-rule px-5 py-3 text-xs">
            <div className="relative w-full sm:w-56">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <input
                type="search"
                aria-label="Search tasks"
                placeholder="Search tasks"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPageNumber(1);
                }}
                className="h-8 w-full rounded-md border border-border bg-background pr-2.5 pl-8 text-foreground placeholder:text-muted-foreground"
              />
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-foreground">
              <input
                type="checkbox"
                checked={differentOnly}
                onChange={(e) => {
                  setDifferentOnly(e.target.checked);
                  setPageNumber(1);
                }}
                className="size-3.5 accent-link"
              />
              Different rates only
            </label>
            {(search || differentOnly) && (
              <button
                type="button"
                className="cursor-pointer font-medium text-link hover:underline"
                onClick={() => {
                  setSearch('');
                  setDifferentOnly(false);
                  setPageNumber(1);
                }}
              >
                Clear filters
              </button>
            )}
            <span role="status" className="ml-auto text-muted-foreground tabular-nums">
              {loading && 'Refreshing · '}
              {page.totalItems} of {model.taskMatrix.length} shared {model.taskMatrix.length === 1 ? 'task' : 'tasks'}
            </span>
          </div>
          {page.totalItems === 0 ? (
            <p role="status" className="px-5 py-6 text-center text-sm text-muted-foreground">
              {differentOnly
                ? 'No matching tasks have two different recorded pass rates.'
                : 'No tasks match your search.'}
            </p>
          ) : (
            <Table data-testid="compare-shared-tasks-table" aria-label="Task outcomes by configuration">
              <TableHeader>
                <TableRow className="bg-background hover:bg-background">
                  <TableHead
                    scope="col"
                    className="sticky left-0 z-10 w-24 min-w-24 border-r border-rule bg-background pl-3 text-xs text-muted-foreground sm:w-auto sm:min-w-36 sm:pl-5"
                  >
                    Task
                  </TableHead>
                  {columns.map(({ arm, name }) => (
                    <TableHead
                      key={arm.runId}
                      scope="col"
                      className="w-44 min-w-44 max-w-44 border-r border-rule px-4 sm:w-auto sm:max-w-64 py-3 align-top text-xs whitespace-normal last:border-r-0 [overflow-wrap:anywhere]"
                    >
                      <div className="mb-1 font-normal text-muted-foreground">
                        {arm.isReference ? 'Current' : 'Candidate'} · {escapeInvisibleChars(arm.runId)}
                      </div>
                      {name}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {page.items.map(({ taskName, cells }) => (
                  <TableRow key={taskName} data-testid={`compare-task-row-${taskName}`} className="group">
                    <TableHead
                      scope="row"
                      className="sticky left-0 z-10 w-24 max-w-24 border-r border-rule bg-card py-2 pr-2 pl-3 text-xs whitespace-normal group-hover:bg-background sm:w-auto sm:max-w-64 sm:pr-4 sm:pl-5 [overflow-wrap:anywhere]"
                    >
                      {escapeInvisibleChars(taskName)}
                    </TableHead>
                    {columns.map(({ arm }) => (
                      <TaskResultCell
                        key={arm.runId}
                        arm={arm}
                        taskName={taskName}
                        cell={cells[arm.runId]}
                        showCounts={display === 'counts'}
                        onOpenMeasurement={onOpenMeasurement}
                      />
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {page.totalItems > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-rule px-5 py-2.5 text-xs text-muted-foreground">
              <span>Bars show pass rates. Select a result to open its measurement.</span>
              {page.totalPages > 1 && (
                <div className="flex items-center gap-2">
                  <span className="tabular-nums">
                    {page.rangeStart}–{page.rangeEnd} of {page.totalItems}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={!page.hasPrevPage}
                    onClick={() => setPageNumber(page.page - 1)}
                  >
                    Previous
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={!page.hasNextPage}
                    onClick={() => setPageNumber(page.page + 1)}
                  >
                    Next
                  </Button>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {model.excludedTasks.length > 0 && (
        <div
          data-testid="compare-excluded-tasks"
          className="max-h-40 space-y-1 overflow-y-auto border-t border-rule bg-muted/15 px-5 py-3 text-xs text-muted-foreground"
        >
          {model.excludedTasks.map((ex) => (
            <div key={`${ex.kind}-${ex.taskName}`} className="flex items-center gap-2 [overflow-wrap:anywhere]">
              <span className="size-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />
              <span>
                <span className="font-medium text-foreground">{escapeInvisibleChars(ex.taskName)}</span> is left out.{' '}
                {escapeInvisibleChars(ex.message)}.
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function CompareRefusedView({
  model,
  measurementsById,
  onBackToList,
  onCompareMatching,
}: {
  model: Extract<CompareModel, { status: 'refused' }>;
  measurementsById: ReadonlyMap<string, MeasurementListItem>;
  onBackToList: () => void;
  onCompareMatching: (measurementIds: readonly string[]) => void;
}) {
  const matchingSet = new Set(model.largestMatchingGroup?.measurementIds ?? []);

  const groupSentences = model.distinctDigests.map((g) => {
    const count = g.measurementIds.length;
    const label = g.suiteDigest
      ? cleanSuiteDisplayName(g.suite)
      : `${cleanSuiteDisplayName(g.suite)} (no task set digest)`;
    return `${count} ran on ${label}`;
  });

  const rows: Array<{
    measurementId: string;
    title: string;
    suite: string;
    digest: string | null;
    isMismatch: boolean;
  }> = [];

  for (const group of model.distinctDigests) {
    for (const mid of group.measurementIds) {
      const item = measurementsById.get(mid);
      const title = item ? formatMeasurementListTitle(item) : mid;
      const isMismatch =
        !group.suiteDigest || (matchingSet.size > 0 ? !matchingSet.has(mid) : model.distinctDigests.length > 1);
      rows.push({
        measurementId: mid,
        title,
        suite: cleanSuiteDisplayName(group.suite),
        digest: group.suiteDigest,
        isMismatch,
      });
    }
  }

  return (
    <div className="min-w-0 space-y-5" data-testid="compare-refused-view">
      <div className="space-y-2">
        <button
          type="button"
          data-testid="compare-back-to-list"
          onClick={onBackToList}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-link hover:underline underline-offset-4 cursor-pointer"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          All measurements
        </button>
        <h1 className="text-xl font-semibold tracking-tight text-foreground" data-testid="compare-refused-heading">
          These measurements can&apos;t be compared
        </h1>
      </div>

      <div
        data-testid="compare-refused-card"
        className="rounded-xl border border-border bg-card p-6 space-y-5 shadow-xs"
      >
        <div className="space-y-1.5">
          <p className="text-sm text-foreground leading-relaxed">
            A comparison lines arms up task by task, so every measurement in it has to have run on the same task set.{' '}
            {groupSentences.join('. ')}.
          </p>
          <p className="text-xs text-muted-foreground">
            A suite with the same name but a different task set counts as different too.
          </p>
        </div>

        <div className="w-full overflow-x-auto">
          <Table data-testid="compare-refused-table">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="text-xs font-medium text-muted-foreground">Measurement</TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground">Suite</TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground">Task set</TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground text-right">
                  <span className="sr-only">Match status</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.measurementId} data-testid={`compare-refused-row-${r.measurementId}`}>
                  <TableCell className="whitespace-normal break-words py-3">
                    <div className="font-medium text-sm text-foreground">{escapeInvisibleChars(r.title)}</div>
                    <div className="font-mono text-xs text-muted-foreground mt-0.5">{r.measurementId}</div>
                  </TableCell>
                  <TableCell className="text-xs text-foreground whitespace-nowrap">{r.suite}</TableCell>
                  <TableCell className="font-mono text-xs text-foreground whitespace-nowrap">
                    {shortTaskSetDigest(r.digest)}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    {r.isMismatch && (
                      <span
                        data-testid={`compare-refused-mismatch-${r.measurementId}`}
                        className="inline-flex items-center gap-1 rounded-full border border-warning-line bg-warning-subtle px-2.5 py-0.5 text-xs font-medium text-warning-foreground"
                      >
                        <AlertTriangle className="size-3" aria-hidden="true" />
                        {r.digest ? 'Different task set' : 'Missing task set'}
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 pt-1">
          {model.largestMatchingGroup && (
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="compare-refused-match-btn"
              onClick={() => onCompareMatching(model.largestMatchingGroup!.measurementIds)}
            >
              Compare the {model.largestMatchingGroup.measurementIds.length} that match
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="compare-refused-back-btn"
            onClick={onBackToList}
          >
            Choose another measurement
          </Button>
        </div>
      </div>
    </div>
  );
}

export function CompareView({
  model,
  measurementsById,
  configByRunId,
  onBackToList,
  onCompareMatching,
  onOpenMeasurement,
  onCopyLink,
  onRefresh,
  linkCopied = false,
  onFilterByConfig,
  reviewQueuesHref,
  loading = false,
  error = null,
}: CompareViewProps) {
  const [customPairs, setCustomPairs] = useState<Array<{ leftRunId: string; rightRunId: string }>>([]);
  const [addPairOpen, setAddPairOpen] = useState(false);
  const [draftLeftRun, setDraftLeftRun] = useState('');
  const [draftRightRun, setDraftRightRun] = useState('');

  const readyModel = model.status === 'ready' ? model : null;

  const armByRunId = useMemo(() => {
    const map = new Map<string, CompareArmResult>();
    if (!readyModel) return map;
    for (const arm of readyModel.armResults) {
      map.set(arm.runId, arm);
    }
    return map;
  }, [readyModel]);

  const scoreableArms = useMemo(
    () =>
      readyModel
        ? readyModel.armResults.filter((a) => !a.isWithheld && !a.isSandboxVoid && a.sharedPassRate !== null)
        : [],
    [readyModel]
  );

  // Build custom across-run pairs added via "+ Add a pair".
  const extraAcrossRows = useMemo<CompareAcrossRunRow[]>(() => {
    if (!readyModel || customPairs.length === 0) return [];
    const existingKeys = new Set(readyModel.acrossRuns.map((r) => `${r.leftRunId}::${r.rightRunId}`));
    const out: CompareAcrossRunRow[] = [];
    for (const pair of customPairs) {
      const key = `${pair.leftRunId}::${pair.rightRunId}`;
      if (existingKeys.has(key)) continue;
      const left = armByRunId.get(pair.leftRunId);
      const right = armByRunId.get(pair.rightRunId);
      if (!left || !right || left.measurementId === right.measurementId) continue;
      const leftRates: number[] = [];
      const rightRates: number[] = [];
      for (const row of readyModel.taskMatrix) {
        const l = row.cells[left.runId]?.passRate;
        const r = row.cells[right.runId]?.passRate;
        if (typeof l === 'number' && typeof r === 'number') {
          leftRates.push(l);
          rightRates.push(r);
        }
      }
      if (leftRates.length === 0) continue;
      const stats = computeUnpairedIntervalPoints(leftRates, rightRates);
      const leftCfg = configByRunId.get(left.runId);
      const rightCfg = configByRunId.get(right.runId);
      const isDrift =
        Boolean(left.configFingerprint && right.configFingerprint) &&
        left.configFingerprint === right.configFingerprint;
      let whatDiffers =
        left.configFingerprint && right.configFingerprint
          ? 'Configuration differs'
          : 'Configuration details unavailable';
      if (isDrift) {
        whatDiffers = 'Nothing';
      } else if (leftCfg && rightCfg) {
        const diffs = diffConfigSnapshots(rightCfg, leftCfg);
        whatDiffers =
          diffs.length === 0
            ? 'No differences in recorded fields'
            : diffs.map((f) => formatConfigDiffLabel(f)).join(', ');
      }
      existingKeys.add(key);
      out.push({
        id: `custom:${left.runId}:${right.runId}`,
        leftMeasurementId: left.measurementId,
        leftRunId: left.runId,
        leftLabel: left.configVersionName ?? left.armLabel,
        leftConfigFingerprint: left.configFingerprint,
        rightMeasurementId: right.measurementId,
        rightRunId: right.runId,
        rightLabel: right.configVersionName ?? right.armLabel,
        rightConfigFingerprint: right.configFingerprint,
        intervalLabel: 'Different runs',
        isDriftCheck: isDrift,
        whatDiffers,
        deltaPoints: stats.deltaPoints,
        ciLowPoints: stats.ciLowPoints,
        ciHighPoints: stats.ciHighPoints,
        sharedTasks: readyModel.sharedTaskNames.length,
      });
    }
    return out;
  }, [readyModel, customPairs, armByRunId, configByRunId]);

  if (loading && model.status !== 'ready') {
    return (
      <div
        className="rounded-xl border border-border bg-card p-8 text-center text-xs text-muted-foreground"
        data-testid="compare-loading"
      >
        Loading shared-task comparison…
      </div>
    );
  }

  if (error) {
    return (
      <div className="space-y-3" data-testid="compare-error">
        <button
          type="button"
          onClick={onBackToList}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-link hover:underline cursor-pointer"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          All measurements
        </button>
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-card p-6 text-sm"
        >
          <p>{error}</p>
          {onRefresh && (
            <Button type="button" size="sm" variant="outline" onClick={onRefresh}>
              Refresh comparison
            </Button>
          )}
        </div>
      </div>
    );
  }

  if (model.status === 'insufficient_selection') {
    return (
      <div className="space-y-4" data-testid="compare-insufficient">
        <button
          type="button"
          onClick={onBackToList}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-link hover:underline cursor-pointer"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          All measurements
        </button>
        <div className="rounded-xl border border-border bg-card p-6 space-y-3">
          <h1 className="text-lg font-semibold text-foreground">Select measurements to compare</h1>
          <p className="text-xs text-muted-foreground">{model.message}</p>
          <Button type="button" variant="outline" size="sm" onClick={onBackToList}>
            Back to measurements
          </Button>
        </div>
      </div>
    );
  }

  if (model.status === 'refused') {
    return (
      <CompareRefusedView
        model={model}
        measurementsById={measurementsById}
        onBackToList={onBackToList}
        onCompareMatching={onCompareMatching}
      />
    );
  }

  const suiteName = cleanSuiteDisplayName(model.suite);
  const selectedCount = model.selectedMeasurementIds.length;
  const sharedCount = model.sharedTaskNames.length;
  const allAcrossRows = [...model.acrossRuns, ...extraAcrossRows];

  // Group armResults by measurementId in selected order, placing reference ("current") arm first per Fable's board.
  const armsByMeasurement = new Map<string, CompareArmResult[]>();
  for (const mid of model.selectedMeasurementIds) {
    armsByMeasurement.set(mid, []);
  }
  for (const arm of model.armResults) {
    const arr = armsByMeasurement.get(arm.measurementId);
    if (arr) arr.push(arm);
  }
  for (const arr of armsByMeasurement.values()) {
    arr.sort((a, b) => (a.isReference === b.isReference ? 0 : a.isReference ? -1 : 1));
  }
  const withheldMeasurements = model.selectedMeasurementIds.filter((mid) =>
    (armsByMeasurement.get(mid) ?? []).some((a) => a.isWithheld)
  );

  // Every-attempt-passes count for each scoreable arm across shared tasks.
  const everyAttemptPasses = (arm: CompareArmResult): string => {
    if (!sharedCount || arm.sharedPassRate === null) return '—';
    let count = 0;
    for (const row of model.taskMatrix) {
      const result = taskOutcome(arm, row.cells[arm.runId]);
      if (typeof result === 'string') return '—';
      if (result.passCount === result.trialCount) count += 1;
    }
    return `${count} of ${sharedCount}`;
  };

  const renderConfigName = (
    arm: CompareArmResult,
    baselineRunId?: string | null,
    triggerId = 'compare-config-trigger'
  ) => {
    const cfg = configByRunId.get(arm.runId);
    const baselineCfg = baselineRunId ? (configByRunId.get(baselineRunId) ?? null) : null;
    const label = arm.configVersionName || cfg?.config_version_name || arm.armLabel;
    if (cfg) {
      return (
        <ConfigPopover
          config={cfg}
          baselineConfig={arm.isReference ? null : baselineCfg}
          label={label}
          onFilterByConfig={onFilterByConfig}
          triggerTestId={`${triggerId}-${arm.runId}`}
        />
      );
    }
    return (
      <span className="font-medium text-foreground">
        {escapeInvisibleChars(label)}
        {!arm.configVersionName && arm.configFingerprint && (
          <span className="font-mono text-muted-foreground">
            {' '}
            #{escapeInvisibleChars(arm.configFingerprint.slice(0, 6))}
          </span>
        )}
      </span>
    );
  };

  return (
    <div className="min-w-0 space-y-5" data-testid="compare-ready-view">
      {/* Header */}
      <div className="space-y-2.5">
        <button
          type="button"
          data-testid="compare-back-to-list"
          onClick={onBackToList}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-link hover:underline underline-offset-4 cursor-pointer"
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          All measurements
        </button>

        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5 min-w-0">
            <h1 className="text-xl font-semibold tracking-tight text-foreground" data-testid="compare-heading">
              Comparing {selectedCount} measurements · {suiteName}
            </h1>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="inline-flex items-center rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-foreground">
                Descriptive
              </span>
              <span>Changes use the current setup from the same run. Verdicts apply only within a measurement.</span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="compare-copy-link-btn"
              onClick={onCopyLink}
              className="h-8 text-xs bg-card"
            >
              {linkCopied ? (
                <>
                  <Check className="size-3.5 mr-1.5" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="size-3.5 mr-1.5" aria-hidden="true" />
                  Copy link
                </>
              )}
            </Button>
          </div>
        </div>

        {/* Shared task set summary line */}
        <div
          className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
          data-testid="compare-shared-summary"
        >
          {model.excludedTasks.length > 0 && (
            <span className="inline-block size-2 rounded-full bg-warning shrink-0" aria-hidden="true" />
          )}
          <span>
            Task set <span className="font-mono text-foreground">{shortTaskSetDigest(model.suiteDigest)}</span>
            {loading && !sharedCount
              ? ' · Loading shared tasks…'
              : ` · ${sharedCount} shared ${sharedCount === 1 ? 'task' : 'tasks'}`}
            {model.excludedTasks.length > 0 && ` · ${model.excludedTasks.length} left out`}
          </span>
        </div>
      </div>

      {/* Incomplete runs have several causes. Only the individual run can explain which applies. */}
      {withheldMeasurements.length > 0 && (
        <div
          role="status"
          data-testid="compare-withheld-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning-line bg-warning-subtle px-4 py-3 text-xs"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="size-4 shrink-0 text-warning-foreground mt-0.5" aria-hidden="true" />
            <div className="space-y-0.5 min-w-0">
              <div className="font-semibold text-foreground">
                {withheldMeasurements.length === 1
                  ? `${withheldMeasurements[0]} has incomplete results.`
                  : `${withheldMeasurements.length} selected measurements have incomplete results.`}
              </div>
              <div className="text-muted-foreground">
                Open the affected run to see which checks are pending or missing.
              </div>
            </div>
          </div>
          {reviewQueuesHref && <ExternalLink href={reviewQueuesHref}>Review queue</ExternalLink>}
        </div>
      )}

      <TaskOutcomes
        key={JSON.stringify([model.suiteDigest, model.selectedMeasurementIds])}
        model={model}
        columns={model.selectedMeasurementIds.flatMap((mid) => {
          const arms = armsByMeasurement.get(mid) ?? [];
          const reference = arms.find((arm) => arm.isReference);
          return arms.map((arm) => ({
            arm,
            name: renderConfigName(arm, reference?.runId, 'compare-task-config'),
          }));
        })}
        onOpenMeasurement={onOpenMeasurement}
        loading={loading}
      />

      <div
        className="rounded-xl border border-border bg-card shadow-xs overflow-hidden"
        data-testid="compare-within-run-card"
      >
        <div className="border-b border-rule px-5 py-3.5">
          <h2 className="text-sm font-semibold text-foreground">How each setup performed within a run</h2>
        </div>

        <div className="w-full overflow-x-auto">
          <Table data-testid="compare-within-run-table">
            <TableHeader>
              <TableRow className="bg-muted/20 hover:bg-muted/20">
                <TableHead className="pl-5 text-xs font-medium text-muted-foreground">Setup</TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground">Pass rate</TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground">
                  Change vs. current (95% interval)
                </TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground">Result in its own run</TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground">Tasks passing every attempt</TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground">Cost per pass</TableHead>
                <TableHead className="pr-5 text-xs font-medium text-muted-foreground text-right">
                  Median task time
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {model.selectedMeasurementIds.map((mid) => {
                const arms = armsByMeasurement.get(mid) ?? [];
                const item = measurementsById.get(mid);
                const refArm = arms.find((a) => a.isReference) ?? null;
                const candArm = arms.find((a) => !a.isReference) ?? arms[0] ?? null;
                const primaryRunId = candArm?.runId ?? refArm?.runId ?? '';
                const dateStr = formatShortDate(item?.startedAt ?? item?.latestGatedAt);
                const measHasWithheld = arms.some((a) => a.isWithheld);
                const excludedInThisMeas = model.excludedTasks.filter((e) => e.measurementIds.includes(mid));
                const quarantinedCount = excludedInThisMeas.filter((e) => e.kind === 'quarantined').length;
                const missingTrialsCount = excludedInThisMeas.filter((e) => e.kind === 'missing_trials').length;

                return [
                  <TableRow
                    key={`hdr-${mid}`}
                    className="bg-muted/15 hover:bg-muted/15"
                    data-testid={`compare-meas-header-${mid}`}
                  >
                    <TableCell colSpan={7} className="pl-5 pr-5 py-2 whitespace-normal">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span className="font-semibold text-foreground">
                            {escapeInvisibleChars(item ? formatMeasurementListTitle(item) : mid)}
                          </span>
                          {dateStr && <span className="text-muted-foreground">{dateStr}</span>}
                          {quarantinedCount > 0 && (
                            <span
                              className="inline-flex items-center gap-1 text-warning-foreground"
                              data-testid={`compare-meas-quarantined-${mid}`}
                            >
                              <span className="inline-block size-2 rounded-full bg-warning" aria-hidden="true" />
                              {quarantinedCount} quarantined
                            </span>
                          )}
                          {missingTrialsCount > 0 && (
                            <span
                              className="inline-flex items-center gap-1 text-warning-foreground"
                              data-testid={`compare-meas-missing-trials-${mid}`}
                            >
                              <span className="inline-block size-2 rounded-full bg-warning" aria-hidden="true" />
                              {missingTrialsCount} missing trials
                            </span>
                          )}
                          {measHasWithheld && (
                            <span className="inline-flex items-center gap-1 text-warning-foreground">
                              <span className="inline-block size-2 rounded-full bg-warning" aria-hidden="true" />
                              awaiting review
                            </span>
                          )}
                        </div>
                        {primaryRunId && (
                          <button
                            type="button"
                            onClick={() => onOpenMeasurement(primaryRunId)}
                            className="font-medium text-link hover:underline underline-offset-4 cursor-pointer shrink-0"
                          >
                            Open the measurement
                          </button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>,

                  ...arms.map((arm) => {
                    const listArm = item?.allArms.find((a) => a.runId === arm.runId) ?? null;
                    const cost = formatCost(arm.estListCostPerSuccess);
                    const deltaPts = arm.sharedDeltaFromRef !== null ? arm.sharedDeltaFromRef * 100 : null;
                    const ciLowPts = arm.sharedCiLow !== null ? arm.sharedCiLow * 100 : null;
                    const ciHighPts = arm.sharedCiHigh !== null ? arm.sharedCiHigh * 100 : null;

                    return (
                      <TableRow key={arm.runId} data-testid={`compare-arm-row-${arm.runId}`}>
                        <TableCell className="pl-5 py-3 align-top whitespace-normal break-words max-w-[260px]">
                          <div className="text-xs font-medium text-foreground">
                            {renderConfigName(arm, refArm?.runId)}
                          </div>
                          <div className="text-[11px] text-muted-foreground mt-0.5">
                            {arm.isReference ? 'current' : 'candidate'}
                          </div>
                        </TableCell>

                        <TableCell
                          className="py-3 align-top whitespace-nowrap font-mono text-xs tabular-nums"
                          data-testid={`compare-arm-passrate-${arm.runId}`}
                        >
                          {arm.isWithheld ? (
                            <span className="font-sans text-muted-foreground">Withheld</span>
                          ) : arm.isSandboxVoid ? (
                            <span className="font-sans text-muted-foreground">Run void</span>
                          ) : (
                            <span className="font-semibold text-foreground">{formatPct(arm.sharedPassRate)}</span>
                          )}
                        </TableCell>

                        <TableCell className="py-3 align-top whitespace-normal">
                          {arm.isReference ? (
                            <span className="text-xs text-muted-foreground">The baseline for this run</span>
                          ) : arm.isWithheld ? (
                            <div className="space-y-0.5 text-xs">
                              <div className="font-medium text-foreground">No estimate yet.</div>
                              <div className="text-muted-foreground">Open this run for details.</div>
                            </div>
                          ) : arm.isSandboxVoid ? (
                            <div className="space-y-0.5 text-xs">
                              <div className="font-medium text-foreground">Run void</div>
                              <div className="text-muted-foreground">Sandbox exploit voided this run.</div>
                            </div>
                          ) : (
                            <div className="flex flex-wrap items-center gap-3">
                              <ForestBar
                                deltaPts={deltaPts}
                                ciLowPts={ciLowPts}
                                ciHighPts={ciHighPts}
                                variant="within"
                              />
                              <div className="space-y-0.5 text-xs">
                                {deltaPts !== null && (
                                  <div className="font-mono font-semibold text-foreground tabular-nums">
                                    {formatPts(deltaPts)} pts
                                  </div>
                                )}
                                {ciLowPts !== null && ciHighPts !== null && (
                                  <div className="font-mono text-[11px] text-muted-foreground tabular-nums">
                                    {formatPts(ciLowPts)} to {formatPts(ciHighPts)}
                                  </div>
                                )}
                                {arm.gatedLiftNote && (
                                  <div
                                    data-testid={`compare-gated-lift-note-${arm.runId}`}
                                    className="font-mono text-[11px] text-muted-foreground"
                                  >
                                    {arm.gatedLiftNote}
                                  </div>
                                )}
                              </div>
                            </div>
                          )}
                        </TableCell>

                        <TableCell className="py-3 align-top whitespace-nowrap">
                          {arm.isReference ? (
                            <span className="text-xs text-muted-foreground">—</span>
                          ) : arm.isWithheld ? (
                            <StatusBadge tone="neutral" icon="clock">
                              Incomplete
                            </StatusBadge>
                          ) : arm.isSandboxVoid ? (
                            <StatusBadge tone="neutral">Run void</StatusBadge>
                          ) : listArm ? (
                            <StatusBadge
                              tone={verdictTone(listArm.status)}
                              icon={listArm.status === 'incomplete' ? 'clock' : 'default'}
                            >
                              {listArm.statusLabel}
                            </StatusBadge>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </TableCell>

                        <TableCell className="py-3 align-top whitespace-nowrap font-mono text-xs tabular-nums text-foreground">
                          {arm.isWithheld ? (
                            <span className="font-sans text-muted-foreground">Withheld</span>
                          ) : arm.isSandboxVoid ? (
                            <span className="font-sans text-muted-foreground">Run void</span>
                          ) : (
                            everyAttemptPasses(arm)
                          )}
                        </TableCell>

                        <TableCell className="py-3 align-top whitespace-nowrap text-xs">
                          {arm.isWithheld ? (
                            <span className="text-muted-foreground">Withheld</span>
                          ) : arm.isSandboxVoid ? (
                            <span className="text-muted-foreground">Run void</span>
                          ) : (
                            <div>
                              <div className="font-mono text-foreground tabular-nums">{cost.primary}</div>
                              {cost.sub && <div className="text-[11px] text-muted-foreground">{cost.sub}</div>}
                            </div>
                          )}
                        </TableCell>

                        <TableCell
                          className="pr-5 py-3 align-top whitespace-nowrap text-right font-mono text-xs tabular-nums text-foreground"
                          data-testid={`compare-arm-time-${arm.runId}`}
                        >
                          {formatMedianSec(arm.agentP50Sec)}
                        </TableCell>
                      </TableRow>
                    );
                  }),
                ];
              })}
            </TableBody>
          </Table>
        </div>
      </div>

      {/* Across runs stay descriptive. Only the original measurements carry verdicts. */}
      <div
        className="rounded-xl border border-border bg-card shadow-xs overflow-hidden"
        data-testid="compare-across-runs-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule px-5 py-3.5">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-foreground">Compare setups across runs</h2>
              <span
                data-testid="compare-different-runs-badge"
                className="inline-flex items-center rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-foreground"
              >
                Different runs
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              These estimates use unpaired intervals. There is no verdict here.
            </p>
          </div>
          {scoreableArms.length >= 2 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="compare-add-pair-btn"
              onClick={() => setAddPairOpen((v) => !v)}
              className="h-8 text-xs bg-card"
            >
              <Plus className="size-3.5 mr-1" aria-hidden="true" />
              Add a pair
            </Button>
          )}
        </div>

        {addPairOpen && scoreableArms.length >= 2 && (
          <div className="flex flex-wrap items-center gap-2.5 border-b border-rule bg-muted/20 px-5 py-3 text-xs">
            <select
              aria-label="Select setup A"
              value={draftLeftRun}
              onChange={(e) => setDraftLeftRun(e.target.value)}
              className="h-8 max-w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
            >
              <option value="">Setup A…</option>
              {scoreableArms.map((a) => (
                <option key={a.runId} value={a.runId}>
                  {a.configVersionName || a.armLabel} ({a.measurementId})
                </option>
              ))}
            </select>
            <span className="text-muted-foreground">vs</span>
            <select
              aria-label="Select setup B"
              value={draftRightRun}
              onChange={(e) => setDraftRightRun(e.target.value)}
              className="h-8 max-w-full rounded-md border border-border bg-background px-2 text-xs text-foreground"
            >
              <option value="">Setup B…</option>
              {scoreableArms.map((a) => (
                <option key={a.runId} value={a.runId}>
                  {a.configVersionName || a.armLabel} ({a.measurementId})
                </option>
              ))}
            </select>
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={
                !draftLeftRun ||
                !draftRightRun ||
                draftLeftRun === draftRightRun ||
                armByRunId.get(draftLeftRun)?.measurementId === armByRunId.get(draftRightRun)?.measurementId
              }
              onClick={() => {
                setCustomPairs((prev) => [...prev, { leftRunId: draftLeftRun, rightRunId: draftRightRun }]);
                setDraftLeftRun('');
                setDraftRightRun('');
                setAddPairOpen(false);
              }}
              className="h-8 text-xs"
            >
              Add
            </Button>
          </div>
        )}

        {allAcrossRows.length === 0 ? (
          <div className="px-5 py-6 text-xs text-muted-foreground">
            Select two runs with verified scores on the same tasks to compare setups.
          </div>
        ) : (
          <div className="w-full overflow-x-auto">
            <Table data-testid="compare-across-runs-table">
              <TableHeader>
                <TableRow className="bg-muted/20 hover:bg-muted/20">
                  <TableHead className="pl-5 text-xs font-medium text-muted-foreground">Setup A</TableHead>
                  <TableHead className="text-xs font-medium text-muted-foreground">Setup B</TableHead>
                  <TableHead className="text-xs font-medium text-muted-foreground">A pass rate</TableHead>
                  <TableHead className="text-xs font-medium text-muted-foreground">B pass rate</TableHead>
                  <TableHead className="text-xs font-medium text-muted-foreground">A minus B (95% interval)</TableHead>
                  <TableHead className="pr-5 text-xs font-medium text-muted-foreground">What differs</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {allAcrossRows.map((row) => {
                  const armA = armByRunId.get(row.leftRunId);
                  const armB = armByRunId.get(row.rightRunId);
                  // computeUnpairedIntervalPoints(left, right) computes (right - left); negate for (A minus B) = (left - right).
                  const aMinusB = row.deltaPoints !== null ? -row.deltaPoints : null;
                  const lowPts = row.ciHighPoints !== null ? -row.ciHighPoints : null;
                  const highPts = row.ciLowPoints !== null ? -row.ciLowPoints : null;
                  const leftCfg = configByRunId.get(row.leftRunId);
                  const rightCfg = configByRunId.get(row.rightRunId);

                  return (
                    <TableRow
                      key={row.id}
                      data-testid={row.isDriftCheck ? `compare-drift-row-${row.id}` : `compare-across-row-${row.id}`}
                    >
                      <TableCell className="pl-5 py-3 align-top whitespace-normal break-words max-w-[220px] text-xs">
                        <div className="font-medium text-foreground">
                          {leftCfg ? (
                            <ConfigPopover config={leftCfg} label={row.leftLabel} onFilterByConfig={onFilterByConfig} />
                          ) : (
                            escapeInvisibleChars(row.leftLabel)
                          )}
                        </div>
                        <div className="text-[11px] text-muted-foreground mt-0.5">
                          {armA?.isReference ? 'current' : 'candidate'}, {row.leftMeasurementId}
                        </div>
                      </TableCell>

                      <TableCell className="py-3 align-top whitespace-normal break-words max-w-[220px] text-xs">
                        <div className="font-medium text-foreground">
                          {rightCfg ? (
                            <ConfigPopover
                              config={rightCfg}
                              baselineConfig={leftCfg ?? null}
                              label={row.rightLabel}
                              onFilterByConfig={onFilterByConfig}
                            />
                          ) : (
                            escapeInvisibleChars(row.rightLabel)
                          )}
                        </div>
                        <div className="text-[11px] text-muted-foreground mt-0.5">
                          {armB?.isReference ? 'current' : 'candidate'}, {row.rightMeasurementId}
                        </div>
                      </TableCell>

                      <TableCell className="py-3 align-top whitespace-nowrap font-mono text-xs font-semibold tabular-nums text-foreground">
                        {formatPct(armA?.sharedPassRate ?? null)}
                      </TableCell>

                      <TableCell className="py-3 align-top whitespace-nowrap font-mono text-xs font-semibold tabular-nums text-foreground">
                        {formatPct(armB?.sharedPassRate ?? null)}
                      </TableCell>

                      <TableCell className="py-3 align-top whitespace-normal">
                        <div className="flex flex-wrap items-center gap-3">
                          <ForestBar deltaPts={aMinusB} ciLowPts={lowPts} ciHighPts={highPts} variant="across" />
                          <div className="space-y-0.5 text-xs">
                            {aMinusB !== null && (
                              <div className="font-mono font-semibold text-foreground tabular-nums">
                                {formatPts(aMinusB)} pts
                              </div>
                            )}
                            {lowPts !== null && highPts !== null && (
                              <div className="font-mono text-[11px] text-muted-foreground tabular-nums">
                                {formatPts(lowPts)} to {formatPts(highPts)}
                              </div>
                            )}
                          </div>
                        </div>
                      </TableCell>

                      <TableCell className="pr-5 py-3 align-top whitespace-normal break-words max-w-[220px] text-xs">
                        <div className="font-medium text-foreground">{escapeInvisibleChars(row.whatDiffers)}</div>
                        {row.isDriftCheck && (
                          <div className="text-[11px] text-muted-foreground mt-0.5">
                            Same configuration in two runs: the drift check.
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </div>
  );
}
