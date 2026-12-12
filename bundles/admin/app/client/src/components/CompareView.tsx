import { useMemo, useState } from 'react';
import { Button, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { AlertTriangle, ArrowLeft, Check, Copy, Plus } from 'lucide-react';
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
} from '../../../shared/evals-compare';
import {
  diffConfigSnapshots,
  formatConfigDiffLabel,
  type ConfigVersionRow,
} from '../../../shared/evals-config-version';
import {
  formatMeasurementListTitle,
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

function PassDots({
  passCount,
  trialCount,
  isReference,
}: {
  passCount: number;
  trialCount: number;
  isReference: boolean;
}) {
  if (trialCount <= 0) return <span className="text-xs text-muted-foreground">—</span>;
  const dotCount = Math.min(trialCount, 10);
  const filled = Math.min(dotCount, Math.max(0, Math.round((passCount / trialCount) * dotCount)));
  const dots = Array.from({ length: dotCount }, (_, i) => ({ id: `${trialCount}-${i}`, isPass: i < filled }));
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className="inline-flex items-center gap-0.5" aria-hidden="true">
        {dots.map((dot) => (
          <span
            key={dot.id}
            className={cn(
              'inline-block size-2 rounded-[2px]',
              dot.isPass ? (isReference ? 'bg-foreground/80' : 'bg-link') : 'border border-border bg-transparent'
            )}
          />
        ))}
      </span>
      <span className="font-mono text-xs tabular-nums text-foreground">
        {passCount}/{trialCount}
      </span>
    </span>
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
    () => (readyModel ? readyModel.armResults.filter((a) => !a.isWithheld && !a.isSandboxVoid) : []),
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
      let whatDiffers = 'Configuration differs';
      if (isDrift) {
        whatDiffers = 'Nothing';
      } else if (leftCfg && rightCfg) {
        const diffs = diffConfigSnapshots(rightCfg, leftCfg);
        whatDiffers = diffs.length === 0 ? 'Nothing' : diffs.map((f) => formatConfigDiffLabel(f)).join(', ');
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
        <div className="rounded-xl border border-destructive/40 bg-card p-6 text-xs text-destructive">{error}</div>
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
  const orderedArms = model.selectedMeasurementIds.flatMap((mid) => armsByMeasurement.get(mid) ?? []);

  const withheldMeasurements = model.selectedMeasurementIds.filter((mid) =>
    (armsByMeasurement.get(mid) ?? []).some((a) => a.isWithheld)
  );

  // Every-attempt-passes count for each scoreable arm across shared tasks.
  const everyAttemptPasses = (runId: string): number => {
    let count = 0;
    for (const row of model.taskMatrix) {
      const cell = row.cells[runId];
      if (
        cell &&
        !cell.isWithheld &&
        !cell.isSandboxVoid &&
        cell.trialCount > 0 &&
        cell.passCount === cell.trialCount
      ) {
        count += 1;
      }
    }
    return count;
  };

  const renderConfigName = (arm: CompareArmResult, baselineRunId?: string | null) => {
    const cfg = configByRunId.get(arm.runId);
    const baselineCfg = baselineRunId ? (configByRunId.get(baselineRunId) ?? null) : null;
    const label = arm.configVersionName || arm.armLabel;
    if (cfg) {
      return (
        <ConfigPopover
          config={cfg}
          baselineConfig={arm.isReference ? null : baselineCfg}
          label={label}
          onFilterByConfig={onFilterByConfig}
          triggerTestId={`compare-config-trigger-${arm.runId}`}
        />
      );
    }
    return <span className="font-medium text-foreground">{escapeInvisibleChars(label)}</span>;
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
              <span>
                Each arm&apos;s lift is against its own baseline, inside its own run. Arms from different runs can be
                set side by side with a wider interval. Verdicts come only from a single measurement.
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-3">
            <span className="text-xs text-muted-foreground tabular-nums">
              {selectedCount} of {selectedCount} measurements
            </span>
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
            All {selectedCount} ran on <span className="font-medium text-foreground">{suiteName}</span>, task set{' '}
            <span className="font-mono text-foreground">{shortTaskSetDigest(model.suiteDigest)}</span>. Numbers here use
            the {sharedCount} {sharedCount === 1 ? 'task' : 'tasks'} they share.
            {model.excludedTasks.length > 0 &&
              ` ${model.excludedTasks.length} ${model.excludedTasks.length === 1 ? 'task is' : 'tasks are'} left out.`}
          </span>
        </div>
      </div>

      {/* Amber banner if any measurement is withheld pending integrity review */}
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
                  ? `${withheldMeasurements[0]} is awaiting an integrity review.`
                  : `${withheldMeasurements.length} selected measurements are awaiting an integrity review.`}
              </div>
              <div className="text-muted-foreground">
                Its graded results are withheld here until the review is answered.
              </div>
            </div>
          </div>
          {reviewQueuesHref && <ExternalLink href={reviewQueuesHref}>Review the trial</ExternalLink>}
        </div>
      )}

      {/* Card 1: Each arm, against its own baseline */}
      <div
        className="rounded-xl border border-border bg-card shadow-xs overflow-hidden"
        data-testid="compare-within-run-card"
      >
        <div className="border-b border-rule px-5 py-3.5">
          <h2 className="text-sm font-semibold text-foreground">Each arm, against its own baseline</h2>
        </div>

        <div className="w-full overflow-x-auto">
          <Table data-testid="compare-within-run-table">
            <TableHeader>
              <TableRow className="bg-muted/20 hover:bg-muted/20">
                <TableHead className="pl-5 text-xs font-medium text-muted-foreground">Arm, by configuration</TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground">Pass rate</TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground">
                  Lift over its own baseline, with its 95% interval
                </TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground">Result in its own run</TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground">Every attempt passes</TableHead>
                <TableHead className="text-xs font-medium text-muted-foreground">Cost per pass</TableHead>
                <TableHead className="pr-5 text-xs font-medium text-muted-foreground text-right">
                  Agent time median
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
                              <div className="text-muted-foreground">Waiting on integrity review.</div>
                              {reviewQueuesHref && (
                                <ExternalLink href={reviewQueuesHref}>Review the trial</ExternalLink>
                              )}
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
                            `${everyAttemptPasses(arm.runId)} of ${sharedCount}`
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

      {/* Card 2: Arm against arm, across runs ("Different runs", NO verdict, NO Approve) */}
      <div
        className="rounded-xl border border-border bg-card shadow-xs overflow-hidden"
        data-testid="compare-across-runs-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule px-5 py-3.5">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-foreground">Arm against arm, across runs</h2>
              <span
                data-testid="compare-different-runs-badge"
                className="inline-flex items-center rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-foreground"
              >
                Different runs
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              These intervals are unpaired, so they are wider than the ones inside a run. There is no verdict here.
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
              aria-label="Select Arm A"
              value={draftLeftRun}
              onChange={(e) => setDraftLeftRun(e.target.value)}
              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
            >
              <option value="">Arm A…</option>
              {scoreableArms.map((a) => (
                <option key={a.runId} value={a.runId}>
                  {a.configVersionName || a.armLabel} ({a.measurementId})
                </option>
              ))}
            </select>
            <span className="text-muted-foreground">vs</span>
            <select
              aria-label="Select Arm B"
              value={draftRightRun}
              onChange={(e) => setDraftRightRun(e.target.value)}
              className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
            >
              <option value="">Arm B…</option>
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
            No across-run pairs available yet (need at least two scoreable measurements on shared tasks).
          </div>
        ) : (
          <div className="w-full overflow-x-auto">
            <Table data-testid="compare-across-runs-table">
              <TableHeader>
                <TableRow className="bg-muted/20 hover:bg-muted/20">
                  <TableHead className="pl-5 text-xs font-medium text-muted-foreground">Arm A</TableHead>
                  <TableHead className="text-xs font-medium text-muted-foreground">Arm B</TableHead>
                  <TableHead className="text-xs font-medium text-muted-foreground">A passes</TableHead>
                  <TableHead className="text-xs font-medium text-muted-foreground">B passes</TableHead>
                  <TableHead className="text-xs font-medium text-muted-foreground">
                    A minus B, with its unpaired 95% interval
                  </TableHead>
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

      {/* Card 3: The K shared tasks matrix */}
      <div
        className="rounded-xl border border-border bg-card shadow-xs overflow-hidden"
        data-testid="compare-shared-tasks-card"
      >
        <div className="border-b border-rule px-5 py-3.5 space-y-0.5">
          <h2 className="text-sm font-semibold text-foreground">
            The {sharedCount} shared {sharedCount === 1 ? 'task' : 'tasks'}
          </h2>
          <p className="text-xs text-muted-foreground">Passes out of recorded attempts per arm.</p>
        </div>

        {model.taskMatrix.length === 0 ? (
          <div className="px-5 py-6 text-xs text-muted-foreground">No shared tasks across these measurements.</div>
        ) : (
          <div className="w-full overflow-x-auto">
            <Table data-testid="compare-shared-tasks-table">
              <TableHeader>
                <TableRow className="bg-muted/20 hover:bg-muted/20">
                  <TableHead className="pl-5 text-xs font-medium text-muted-foreground">Task</TableHead>
                  {orderedArms.map((arm) => (
                    <TableHead
                      key={arm.runId}
                      className="text-xs font-medium text-muted-foreground whitespace-normal max-w-[160px]"
                    >
                      <div className="text-foreground font-medium leading-tight">
                        {escapeInvisibleChars(arm.configVersionName || arm.armLabel)}
                      </div>
                      <div className="text-[11px] text-muted-foreground font-normal mt-0.5">
                        {arm.isWithheld
                          ? 'withheld until review is answered'
                          : arm.isSandboxVoid
                            ? 'run void'
                            : `${arm.isReference ? 'current' : 'candidate'}`}
                      </div>
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {model.taskMatrix.map((row) => (
                  <TableRow key={row.taskName} data-testid={`compare-task-row-${row.taskName}`}>
                    <TableCell className="pl-5 py-2.5 text-xs font-medium text-foreground whitespace-nowrap">
                      {escapeInvisibleChars(row.taskName)}
                    </TableCell>
                    {orderedArms.map((arm) => {
                      const cell = row.cells[arm.runId];
                      if (!cell || cell.isWithheld || arm.isWithheld) {
                        return (
                          <TableCell key={arm.runId} className="py-2.5 text-xs text-muted-foreground">
                            —
                          </TableCell>
                        );
                      }
                      if (cell.isSandboxVoid || arm.isSandboxVoid) {
                        return (
                          <TableCell key={arm.runId} className="py-2.5 text-xs text-muted-foreground">
                            Void
                          </TableCell>
                        );
                      }
                      return (
                        <TableCell key={arm.runId} className="py-2.5">
                          <PassDots
                            passCount={cell.passCount}
                            trialCount={cell.trialCount}
                            isReference={arm.isReference}
                          />
                        </TableCell>
                      );
                    })}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}

        {model.excludedTasks.length > 0 && (
          <div
            data-testid="compare-excluded-tasks"
            className="border-t border-rule bg-muted/15 px-5 py-3 space-y-1 text-xs text-muted-foreground"
          >
            {model.excludedTasks.map((ex) => (
              <div key={`${ex.kind}-${ex.taskName}`} className="flex items-center gap-2">
                <span className="inline-block size-2 rounded-full bg-warning shrink-0" aria-hidden="true" />
                <span>
                  <span className="font-medium text-foreground">{escapeInvisibleChars(ex.taskName)}</span> is left out:{' '}
                  {escapeInvisibleChars(ex.message)}.
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
