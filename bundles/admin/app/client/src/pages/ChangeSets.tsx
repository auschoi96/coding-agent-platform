import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { Button, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { ArrowDown, ArrowUp, ArrowUpDown, Clock, Info, Plus, Search, Sparkles } from 'lucide-react';
import { ChangeEffectSection } from '@/components/ChangeEffectSection';
import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { StartChangeSetDialog } from '@/components/StartChangeSetDialog';
import { TableRowOverflowMenu } from '@/components/kit/TableConventions';
import { Failed, Loading, Nothing, PlainInlineCode, SourceInfoPopover, StatusBadge, SwrBadge } from '@/components/ui';
import { useAssistantAvailability } from '@/lib/assistant-availability';
import {
  CHANGE_TYPES,
  CHANGES_PAGE_SIZE,
  classifyChangeState,
  defaultSortDirection,
  deriveChangeTitle,
  deriveChangeType,
  filterChangeRows,
  formatChangeAuthor,
  formatChangeTimestamp,
  paginateChangeRows,
  parseChangeListLocation,
  shouldShowEvaluationCell,
  sortChangeRows,
  splitOutOfDateRows,
  type ChangeListTab,
  type ChangeSortKey,
  type ChangeType,
  type EnrichedChangeRow,
  type ShippedSubView,
  type SortDirection,
} from '@/lib/changes-list';
import { extractEvalRunIdFromNote } from '@/lib/changes';
import { gateVerdict, isNonVerdictRung, utc, type Tone } from '@/lib/format';
import { useCatalogParams } from '@/lib/kit';
import { useSwrAnalyticsQuery, useSwrJson } from '@/lib/swr-query';
import type { ChangeList } from '@/lib/types';
import { cn } from '@/lib/utils';
import { extractMeasurementGroups, type MeasurementGroupSummary } from '../../../shared/measurement-group';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';
import { ChangesPage } from './Changes';
import { DeploymentsPage } from './Deployments';

const EXPLAIN_CHANGE_SETS_PROMPT = 'Explain how a change set works, in plain words';

function groupChipMeta(status: MeasurementGroupSummary['status']): {
  label: string;
  tone: Tone;
  isNonVerdict: boolean;
  rank: number;
} {
  switch (status) {
    case 'approve':
      return { label: 'Approve-eligible', tone: 'good', isNonVerdict: false, rank: 1 };
    case 'blocked':
      return { label: 'Blocked', tone: 'bad', isNonVerdict: false, rank: 4 };
    case 'incomplete':
      return { label: 'Incomplete', tone: 'neutral', isNonVerdict: true, rank: 5 };
    case 'running':
      return { label: 'Waiting', tone: 'neutral', isNonVerdict: true, rank: 6 };
    case 'no_decision':
      return { label: 'No decision', tone: 'warn', isNonVerdict: false, rank: 3 };
  }
}

function evalSortRankForRung(rung: string): number {
  switch (rung) {
    case 'better':
      return 1;
    case 'safe':
      return 2;
    case 'inconclusive':
    case 'no_breakage':
      return 3;
    case 'worse':
    case 'broken':
      return 4;
    case 'incomplete':
      return 5;
    default:
      return 6;
  }
}

function SortableHeader({
  label,
  sortKey,
  activeKey,
  direction,
  onSort,
  className,
}: {
  label: string;
  sortKey: ChangeSortKey;
  activeKey: ChangeSortKey;
  direction: SortDirection;
  onSort: (key: ChangeSortKey) => void;
  className?: string;
}) {
  const isActive = activeKey === sortKey;
  const ariaSort = isActive ? (direction === 'asc' ? 'ascending' : 'descending') : 'none';
  return (
    <TableHead
      aria-sort={ariaSort}
      className={cn('text-xs font-medium text-muted-foreground whitespace-nowrap', className)}
    >
      <button
        type="button"
        data-testid={`change-sort-${sortKey}`}
        onClick={() => onSort(sortKey)}
        className={cn(
          'inline-flex items-center gap-1 cursor-pointer transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
          isActive && 'font-semibold text-foreground'
        )}
      >
        <span>{label}</span>
        {isActive ? (
          direction === 'asc' ? (
            <ArrowUp className="size-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <ArrowDown className="size-3.5 shrink-0" aria-hidden="true" />
          )
        ) : (
          <ArrowUpDown className="size-3.5 shrink-0 opacity-50" aria-hidden="true" />
        )}
      </button>
    </TableHead>
  );
}

const UNIFORM_TYPE_CHIP_CLASS =
  'inline-flex items-center rounded-md border border-border/80 bg-muted/40 px-2 py-0.5 text-xs font-medium text-foreground whitespace-nowrap';

export function ChangeSetsPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { data, loading, error, nextAction, asOf, refreshing } = useSwrJson<ChangeList>(
    '/api/cc/change-sets',
    'cc_change_sets'
  );
  const catalogParams = useCatalogParams();
  const gateQuery = useSwrAnalyticsQuery('gate_results', catalogParams);
  const assistant = useAssistantAvailability();
  const assistantAvailable = assistant.available;

  const locKey = `${location.search}|${location.hash}`;
  const initialLoc = useMemo(
    () => parseChangeListLocation(location.search, location.hash),
    [location.search, location.hash]
  );
  const [locOverride, setLocOverride] = useState<{
    key: string;
    tab: ChangeListTab;
    shippedSubView: ShippedSubView;
  } | null>(null);
  const activeTab = locOverride?.key === locKey ? locOverride.tab : initialLoc.tab;
  const shippedSubView = locOverride?.key === locKey ? locOverride.shippedSubView : initialLoc.shippedSubView;

  const [guideOpen, setGuideOpen] = useState(false);
  const [startDialogOpen, setStartDialogOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<ChangeType | 'all'>('all');
  const [authorFilter, setAuthorFilter] = useState<string>('all');
  const [sortKey, setSortKey] = useState<ChangeSortKey>('updated');
  const [sortDir, setSortDir] = useState<SortDirection>('desc');
  const [page, setPage] = useState(1);
  const [showSupersededUpgrades, setShowSupersededUpgrades] = useState(false);

  const scrolledHashRef = useRef<string | null>(null);
  const changeEffectRef = useRef<HTMLElement | null>(null);

  const selectTab = (next: ChangeListTab, nextSubView: ShippedSubView = 'changes') => {
    setLocOverride({ key: locKey, tab: next, shippedSubView: nextSubView });
    setPage(1);
    const params = new URLSearchParams(location.search);
    params.delete('view');
    if (next === 'all_active') params.delete('tab');
    else params.set('tab', next);
    if (next === 'shipped' && nextSubView !== 'changes') {
      params.set('view', nextSubView);
    }
    const nextSearch = params.toString();
    void navigate(
      {
        pathname: location.pathname,
        search: nextSearch ? `?${nextSearch}` : '',
        hash: next === 'shipped' && nextSubView === 'changes' ? location.hash : '',
      },
      { replace: true }
    );
  };

  const selectShippedSubView = (sub: ShippedSubView) => {
    selectTab('shipped', sub);
  };

  const handleSort = (key: ChangeSortKey) => {
    setPage(1);
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(defaultSortDirection(key));
    }
  };

  const gateByRunId = useMemo(() => {
    const map = new Map<string, NonNullable<typeof gateQuery.data>[number]>();
    for (const row of gateQuery.data ?? []) {
      const prev = map.get(row.run_id);
      if (!prev || (row.gated_at ?? '').localeCompare(prev.gated_at ?? '') > 0) {
        map.set(row.run_id, row);
      }
    }
    return map;
  }, [gateQuery.data]);

  const groupById = useMemo(() => {
    const groups = extractMeasurementGroups(gateQuery.data ?? [], new Map());
    return new Map(groups.map((g) => [g.groupId, g]));
  }, [gateQuery.data]);

  const changes = data?.changes;
  const installedRelease = data?.installedRelease ?? null;
  const currentUser = data?.user ?? null;
  const listSettled = !loading && (changes !== undefined || error !== null);

  useEffect(() => {
    if (location.hash !== '#change-then-effect') {
      scrolledHashRef.current = null;
      return;
    }
    if (!listSettled || activeTab !== 'shipped' || shippedSubView !== 'changes') return;
    const scrollKey = `${location.pathname}${location.search}${location.hash}`;
    if (scrolledHashRef.current === scrollKey) return;
    const target = changeEffectRef.current ?? document.getElementById?.('change-then-effect') ?? null;
    if (!target) return;
    scrolledHashRef.current = scrollKey;
    target.scrollIntoView?.({ behavior: 'auto', block: 'start' });
  }, [activeTab, listSettled, location.hash, location.pathname, location.search, shippedSubView]);

  const enrichedRows = useMemo<EnrichedChangeRow[]>(() => {
    return (changes ?? []).map((c) => {
      const stateInfo = classifyChangeState(c, installedRelease);
      const type = deriveChangeType(c);
      const showEvaluation = shouldShowEvaluationCell(type, stateInfo.bucket);
      const titleInfo = deriveChangeTitle(c, type);
      const authorDisplay = formatChangeAuthor(c.author, currentUser);
      const authorFilterKey = c.author?.trim() ? authorDisplay : '__none__';

      const updatedMs = c.updatedAt ? Date.parse(c.updatedAt) : Number.NaN;
      const draftedIso = c.draftedAt ?? c.updatedAt ?? null;
      const draftedMs = draftedIso ? Date.parse(draftedIso) : Number.NaN;

      const explicitVerdictId = c.verdictId?.trim() || null;
      const noteVerdictId = !explicitVerdictId ? extractEvalRunIdFromNote(c.note) : null;
      const linkedVerdictId = explicitVerdictId ?? noteVerdictId;
      const matchedGate = linkedVerdictId ? (gateByRunId.get(linkedVerdictId) ?? null) : null;
      const matchedGroup = matchedGate?.measurement_group?.trim()
        ? (groupById.get(matchedGate.measurement_group.trim()) ?? null)
        : null;
      const evalVerdict = matchedGate ? gateVerdict(matchedGate) : null;
      const groupChip = matchedGroup ? groupChipMeta(matchedGroup.status) : null;

      let evalSortRank = 99;
      let evalSortLabel = '';
      if (showEvaluation) {
        if (groupChip) {
          evalSortRank = groupChip.rank;
          evalSortLabel = groupChip.label;
        } else if (evalVerdict) {
          evalSortRank = evalSortRankForRung(evalVerdict.rung);
          evalSortLabel = evalVerdict.label;
        } else if (linkedVerdictId) {
          evalSortRank = 8;
          evalSortLabel = 'Verdict not found';
        } else if (stateInfo.bucket !== 'shipped') {
          evalSortRank = 9;
          evalSortLabel = 'Not measured';
        }
      }

      return {
        change: c,
        bucket: stateInfo.bucket,
        statusLabel: stateInfo.label,
        statusTone: stateInfo.tone,
        statusIcon: stateInfo.icon,
        stageRank: stateInfo.stageRank,
        supersededUpgrade: stateInfo.supersededUpgrade,
        type,
        showEvaluation,
        title: titleInfo.title,
        subtitle: titleInfo.subtitle,
        isDerivedTitle: titleInfo.isDerived,
        authorDisplay,
        authorFilterKey,
        updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0,
        draftedMs: Number.isFinite(draftedMs) ? draftedMs : Number.isFinite(updatedMs) ? updatedMs : 0,
        evalSortRank,
        evalSortLabel,
      };
    });
  }, [changes, currentUser, gateByRunId, groupById, installedRelease]);

  const counts = useMemo(() => {
    let needs_you = 0;
    let in_flight = 0;
    let shipped = 0;
    let out_of_date = 0;
    for (const r of enrichedRows) {
      if (r.bucket === 'needs_you') needs_you += 1;
      else if (r.bucket === 'in_flight') in_flight += 1;
      else if (r.bucket === 'shipped') shipped += 1;
      else out_of_date += 1;
    }
    return {
      all_active: needs_you + in_flight + shipped,
      needs_you,
      in_flight,
      shipped,
      out_of_date,
    };
  }, [enrichedRows]);

  const tabRows = useMemo(() => {
    if (activeTab === 'all_active') return enrichedRows.filter((r) => r.bucket !== 'out_of_date');
    return enrichedRows.filter((r) => r.bucket === activeTab);
  }, [activeTab, enrichedRows]);

  const authorOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const r of tabRows) {
      if (!seen.has(r.authorFilterKey)) {
        seen.set(r.authorFilterKey, r.authorDisplay === '—' ? 'No author recorded' : r.authorDisplay);
      }
    }
    return Array.from(seen.entries()).sort(([ka, la], [kb, lb]) => {
      if (ka === '__none__') return 1;
      if (kb === '__none__') return -1;
      if (la === 'You') return -1;
      if (lb === 'You') return 1;
      return la.localeCompare(lb, undefined, { sensitivity: 'base' });
    });
  }, [tabRows]);

  const filteredAndSortedRows = useMemo(() => {
    const filtered = filterChangeRows(tabRows, {
      search: searchQuery,
      typeFilter,
      authorFilter,
    });
    return sortChangeRows(filtered, sortKey, sortDir, activeTab === 'out_of_date');
  }, [activeTab, authorFilter, searchQuery, sortDir, sortKey, tabRows, typeFilter]);

  const outOfDateSplit = useMemo(() => {
    if (activeTab !== 'out_of_date') {
      return { regularDrafts: [] as EnrichedChangeRow[], supersededUpgrades: [] as EnrichedChangeRow[] };
    }
    return splitOutOfDateRows(filteredAndSortedRows);
  }, [activeTab, filteredAndSortedRows]);

  const pagedActive = useMemo(
    () => paginateChangeRows(filteredAndSortedRows, page, CHANGES_PAGE_SIZE),
    [filteredAndSortedRows, page]
  );
  const pagedOutOfDate = useMemo(
    () => paginateChangeRows(outOfDateSplit.regularDrafts, page, CHANGES_PAGE_SIZE),
    [outOfDateSplit.regularDrafts, page]
  );

  const how = PAGE_PLAIN_COPY.changeSets.howItWorks;
  const startCopy = PAGE_PLAIN_COPY.changeSets.startChangeSet;
  const isEmptyInstall = changes !== undefined && changes.length === 0;
  const showGuideCard = isEmptyInstall || guideOpen;

  const filterTabs: ReadonlyArray<{ id: ChangeListTab; label: string; count: number }> = [
    { id: 'all_active', label: 'All active', count: counts.all_active },
    { id: 'needs_you', label: 'Needs you', count: counts.needs_you },
    { id: 'in_flight', label: 'In flight', count: counts.in_flight },
    { id: 'shipped', label: 'Shipped', count: counts.shipped },
    { id: 'out_of_date', label: 'Out of date', count: counts.out_of_date },
  ];

  const handleRowClick = (e: React.MouseEvent<HTMLTableRowElement>, href: string) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest?.('a, button, input, select, [role="menu"], [role="menuitem"]')) return;
    void navigate(href);
  };

  const renderEvaluationCell = (row: EnrichedChangeRow) => {
    if (!row.showEvaluation) return null;
    const c = row.change;
    const explicitVerdictId = c.verdictId?.trim() || null;
    const noteVerdictId = !explicitVerdictId ? extractEvalRunIdFromNote(c.note) : null;
    const linkedVerdictId = explicitVerdictId ?? noteVerdictId;
    const verdictFromNote = Boolean(!explicitVerdictId && noteVerdictId);
    const matchedGate = linkedVerdictId ? (gateByRunId.get(linkedVerdictId) ?? null) : null;
    const matchedGroup = matchedGate?.measurement_group?.trim()
      ? (groupById.get(matchedGate.measurement_group.trim()) ?? null)
      : null;
    const evalVerdict = matchedGate ? gateVerdict(matchedGate) : null;
    const groupChip = matchedGroup ? groupChipMeta(matchedGroup.status) : null;
    const evalLoading = Boolean(linkedVerdictId && !matchedGate && gateQuery.loading);
    const evalError = Boolean(linkedVerdictId && !matchedGate && gateQuery.error);
    const fromNoteSuffix = verdictFromNote ? ' (from note)' : '';
    const evalRunHref = linkedVerdictId ? `/evals?run=${encodeURIComponent(linkedVerdictId)}` : '/evals';
    const evalTooltip = verdictFromNote
      ? "Named in the change's note"
      : matchedGroup && groupChip && evalVerdict
        ? `Part of ${matchedGroup.groupId}: ${groupChip.label} (child reads ${evalVerdict.label})`
        : linkedVerdictId
          ? `Open Evals for ${linkedVerdictId}`
          : undefined;

    if (groupChip && matchedGroup) {
      return (
        <Link
          to={evalRunHref}
          className="inline-flex items-center hover:opacity-90 whitespace-nowrap"
          title={evalTooltip}
        >
          <StatusBadge tone={groupChip.tone} icon={groupChip.isNonVerdict ? 'clock' : 'default'}>
            {groupChip.label}
            {fromNoteSuffix}
          </StatusBadge>
        </Link>
      );
    }
    if (evalVerdict && linkedVerdictId) {
      return (
        <Link
          to={evalRunHref}
          className="inline-flex items-center hover:opacity-90 whitespace-nowrap"
          title={evalTooltip}
        >
          <StatusBadge tone={evalVerdict.tone} icon={isNonVerdictRung(evalVerdict.rung) ? 'clock' : 'default'}>
            {evalVerdict.label}
            {fromNoteSuffix}
          </StatusBadge>
        </Link>
      );
    }
    if (evalLoading) {
      return <span className="text-xs text-muted-foreground whitespace-nowrap">Loading…</span>;
    }
    if (evalError) {
      const errorDetail =
        typeof gateQuery.error === 'string' && gateQuery.error.trim() ? gateQuery.error.trim() : undefined;
      return (
        <span className="text-xs text-muted-foreground whitespace-nowrap" title={errorDetail}>
          Couldn&apos;t load result
        </span>
      );
    }
    if (linkedVerdictId) {
      return (
        <Link
          to="/evals?view=evals"
          title={verdictFromNote ? "Named in the change's note" : `Run ${linkedVerdictId} has no gate verdict row`}
          className="text-xs text-muted-foreground underline-offset-4 hover:underline whitespace-nowrap"
        >
          Verdict not found{fromNoteSuffix}
        </Link>
      );
    }
    if (row.bucket === 'shipped') {
      return null;
    }
    return (
      <span className="inline-flex items-center gap-x-2 text-xs text-muted-foreground whitespace-nowrap">
        <span>Not measured</span>
        <Link to="/evals?view=evals" className="font-medium text-link underline-offset-4 hover:underline">
          Measure
        </Link>
      </span>
    );
  };

  const sortSummaryText = (() => {
    const n = filteredAndSortedRows.length;
    const noun = activeTab === 'out_of_date' ? (n === 1 ? 'draft' : 'drafts') : n === 1 ? 'change' : 'changes';
    if (sortKey === 'updated' && sortDir === 'desc') return `${n} ${noun}, newest first`;
    if (sortKey === 'updated' && sortDir === 'asc') return `${n} ${noun}, oldest first`;
    if (sortKey === 'status') return `${n} ${noun}, by stage`;
    return `${n} ${noun}`;
  })();

  const renderPagination = (paged: ReturnType<typeof paginateChangeRows<EnrichedChangeRow>>, noun: string) => {
    if (paged.total <= CHANGES_PAGE_SIZE) return null;
    return (
      <div
        data-testid="change-sets-pagination"
        className="flex flex-wrap items-center justify-between gap-2 border-t border-rule px-5 py-3 text-xs text-muted-foreground"
      >
        <span className="tabular-nums">
          Showing {paged.startIndex + 1}–{paged.endIndex} of {paged.total} {noun}
        </span>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={paged.page <= 1}
            data-testid="change-sets-page-prev"
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            Previous
          </Button>
          <span className="tabular-nums">
            Page {paged.page} of {paged.totalPages}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={paged.page >= paged.totalPages}
            data-testid="change-sets-page-next"
            onClick={() => setPage((p) => Math.min(paged.totalPages, p + 1))}
          >
            Next
          </Button>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-5" data-tour="changes">
      {/* Single tab row (Fable ChangesList): All active / Needs you / In flight / Shipped / Out of date + info + Start a change */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule">
        <div
          role="tablist"
          aria-label="Filter changes"
          data-testid="change-sets-filter-tabs"
          className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 sm:gap-2 overflow-x-auto whitespace-nowrap"
        >
          {filterTabs.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`change-sets-tab-${tab.id}`}
                onClick={() => selectTab(tab.id)}
                className={cn(
                  'relative -mb-px shrink-0 inline-flex items-center gap-1.5 whitespace-nowrap border-b-2 px-2.5 pb-2.5 pt-1 text-sm transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                  active
                    ? 'border-brand font-semibold text-foreground'
                    : 'border-transparent font-medium text-muted-foreground hover:text-foreground'
                )}
              >
                <span>{tab.label}</span>
                {changes !== undefined && (
                  <span className="text-xs font-normal tabular-nums text-muted-foreground">{tab.count}</span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-2 pb-2">
          {!isEmptyInstall && (
            <button
              type="button"
              data-testid="how-change-sets-work-toggle"
              aria-expanded={guideOpen}
              aria-label={how.title}
              title={how.title}
              onClick={() => setGuideOpen((prev) => !prev)}
              className={cn(
                'inline-flex size-8 items-center justify-center rounded-md border border-border bg-card text-muted-foreground hover:bg-muted/50 hover:text-foreground cursor-pointer transition-colors',
                guideOpen && 'bg-muted/60 text-foreground'
              )}
            >
              <Info className="size-4" aria-hidden="true" />
            </button>
          )}
          <Button
            type="button"
            size="sm"
            data-testid="start-change-set-header-btn"
            onClick={() => setStartDialogOpen(true)}
          >
            <Plus className="size-3.5 mr-1.5" aria-hidden="true" />
            {startCopy.buttonLabel}
          </Button>
        </div>
      </div>

      {data?.problem && <Failed error={data.problem} nextAction={data.problemNextAction} />}

      {/* "How a change set works" — shown directly when empty, or toggled behind the info button when changes exist */}
      {showGuideCard && (
        <section data-testid="how-change-sets-work" className="rounded-xl border border-border bg-card overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 bg-muted/25">
            <div className="flex items-start gap-2.5 min-w-0">
              <Info className="size-4 shrink-0 text-primary mt-0.5" aria-hidden="true" />
              <div className="min-w-0 space-y-0.5">
                <div className="text-sm font-semibold tracking-tight text-foreground">{how.title}</div>
                <p className="text-xs text-muted-foreground">{how.subtitle}</p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {assistantAvailable ? (
                <button
                  type="button"
                  data-testid="ask-assistant-explain-change-sets"
                  onClick={() =>
                    window.dispatchEvent(
                      new CustomEvent(CAP_OPEN_ASSISTANT_EVENT, { detail: { prompt: EXPLAIN_CHANGE_SETS_PROMPT } })
                    )
                  }
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted/50 cursor-pointer"
                >
                  <Sparkles className="size-3.5 text-primary" aria-hidden="true" />
                  <span>Ask the assistant to explain this</span>
                </button>
              ) : assistant.loading ? (
                <span
                  aria-hidden="true"
                  data-testid="ask-assistant-explain-placeholder"
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-transparent px-2.5 py-1.5 text-xs font-medium invisible pointer-events-none select-none"
                >
                  <Sparkles className="size-3.5" aria-hidden="true" />
                  <span>Ask the assistant to explain this</span>
                </span>
              ) : null}
              {!isEmptyInstall && (
                <button
                  type="button"
                  onClick={() => setGuideOpen(false)}
                  className="inline-flex shrink-0 items-center rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted/50 cursor-pointer"
                >
                  {how.hideLabel}
                </button>
              )}
            </div>
          </div>
          <div className="border-t border-rule px-5 py-4">
            <ol data-testid="how-change-sets-work-steps" className="grid grid-cols-1 md:grid-cols-5 gap-3">
              {how.steps.map((step, idx) => (
                <li
                  key={step.id}
                  className="rounded-lg border border-rule bg-background/80 p-3 space-y-1.5 text-xs leading-relaxed"
                >
                  <div className="flex items-center gap-1.5 font-semibold text-foreground">
                    <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/12 text-xs font-semibold text-primary">
                      {idx + 1}
                    </span>
                    <span>{step.title}</span>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">Who:</span> <PlainInlineCode text={step.who} />
                  </div>
                  <p className="text-muted-foreground">
                    <PlainInlineCode text={step.summary} />
                  </p>
                </li>
              ))}
            </ol>
          </div>
        </section>
      )}

      {/* Shipped sub-views: Shipped changes (with Change, then effect) | Deployments | History */}
      {activeTab === 'shipped' && (
        <div
          data-testid="shipped-subview-bar"
          className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-muted/40 p-1"
          role="group"
          aria-label="Shipped views"
        >
          {(
            [
              { id: 'changes', label: 'Shipped changes' },
              { id: 'deployments', label: 'Deployments' },
              { id: 'history', label: 'History' },
            ] as const
          ).map((sub) => {
            const selected = shippedSubView === sub.id;
            return (
              <button
                key={sub.id}
                type="button"
                aria-pressed={selected}
                data-testid={`shipped-subview-${sub.id}`}
                onClick={() => selectShippedSubView(sub.id)}
                className={cn(
                  'rounded-md px-3 py-1 text-xs font-medium transition-colors cursor-pointer',
                  selected ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {sub.label}
              </button>
            );
          })}
        </div>
      )}

      {activeTab === 'shipped' && shippedSubView === 'deployments' ? (
        <DeploymentsPage embedded />
      ) : activeTab === 'shipped' && shippedSubView === 'history' ? (
        <ChangesPage embedded />
      ) : activeTab === 'out_of_date' ? (
        /* ---- Out of date view (DISPLAY ONLY per Austin 00:22Z: reason once, NO discard, NO Redraft, superseded upgrades folded) ---- */
        <section
          aria-label="Out-of-date drafts"
          data-testid="change-sets-out-of-date-card"
          className="rounded-xl border border-border bg-card overflow-hidden"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule px-5 py-4">
            <div className="min-w-0 space-y-0.5">
              <div className="text-sm font-semibold text-foreground" data-testid="out-of-date-heading">
                {counts.out_of_date} {counts.out_of_date === 1 ? 'draft is' : 'drafts are'} out of date.
              </div>
              <p className="text-xs text-muted-foreground" data-testid="out-of-date-reason">
                The install has moved on since they were drafted, so their plans no longer apply.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <SwrBadge asOf={asOf} refreshing={refreshing} />
              <SourceInfoPopover
                source="cap_ops/changes and install.json, read as you. Out-of-date drafts are display-only; nothing is deleted."
                compact
              />
            </div>
          </div>

          {/* Search + Type + Author filter toolbar */}
          <div className="flex flex-wrap items-center gap-2.5 border-b border-rule px-5 py-3">
            <div className="flex flex-1 min-w-[200px] max-w-[340px] items-center gap-2 h-8 rounded-md border border-border bg-background px-2.5 text-xs text-muted-foreground">
              <Search className="size-3.5 shrink-0" aria-hidden="true" />
              <input
                type="search"
                aria-label="Search changes"
                data-testid="change-sets-search"
                placeholder="Search by title, ID or author"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setPage(1);
                }}
                className="w-full min-w-0 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
            </div>
            <select
              aria-label="Filter by type"
              data-testid="change-sets-type-filter"
              value={typeFilter}
              onChange={(e) => {
                setTypeFilter(e.target.value as ChangeType | 'all');
                setPage(1);
              }}
              className="h-8 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground cursor-pointer"
            >
              <option value="all">Type: all</option>
              {CHANGE_TYPES.map((t) => (
                <option key={t} value={t}>
                  Type: {t}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by author"
              data-testid="change-sets-author-filter"
              value={authorFilter}
              onChange={(e) => {
                setAuthorFilter(e.target.value);
                setPage(1);
              }}
              className="h-8 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground cursor-pointer"
            >
              <option value="all">Author: anyone</option>
              {authorOptions.map(([key, label]) => (
                <option key={key} value={key}>
                  Author: {label}
                </option>
              ))}
            </select>
            <div className="ml-auto text-xs text-muted-foreground tabular-nums">{sortSummaryText}</div>
          </div>

          {error ? (
            <div className="p-5">
              <Failed error={error} nextAction={nextAction} />
            </div>
          ) : loading || !changes ? (
            <div className="p-5">
              <Loading />
            </div>
          ) : filteredAndSortedRows.length === 0 ? (
            <div className="px-5 py-8 text-center text-sm text-muted-foreground" data-testid="change-sets-tab-empty">
              No out-of-date drafts match the current filters.
            </div>
          ) : (
            <>
              {pagedOutOfDate.pageRows.length > 0 && (
                <div className="w-full overflow-x-auto">
                  <Table className="w-full table-fixed min-w-[640px]" data-testid="change-sets-out-of-date-table">
                    <TableHeader>
                      <TableRow className="bg-muted/35 hover:bg-muted/35 border-rule">
                        <SortableHeader
                          label="Change"
                          sortKey="change"
                          activeKey={sortKey}
                          direction={sortDir}
                          onSort={handleSort}
                          className="pl-5 w-[56%]"
                        />
                        <SortableHeader
                          label="Type"
                          sortKey="type"
                          activeKey={sortKey}
                          direction={sortDir}
                          onSort={handleSort}
                          className="w-[14%]"
                        />
                        <SortableHeader
                          label="Author"
                          sortKey="author"
                          activeKey={sortKey}
                          direction={sortDir}
                          onSort={handleSort}
                          className="w-[16%]"
                        />
                        <SortableHeader
                          label="Drafted"
                          sortKey="updated"
                          activeKey={sortKey}
                          direction={sortDir}
                          onSort={handleSort}
                          className="pr-5 w-[14%]"
                        />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {pagedOutOfDate.pageRows.map((row) => {
                        const c = row.change;
                        const detailHref = `/change-sets/${encodeURIComponent(c.id)}`;
                        const draftedIso = c.draftedAt ?? c.updatedAt ?? null;
                        return (
                          <TableRow
                            key={c.id}
                            onClick={(e) => handleRowClick(e, detailHref)}
                            className="h-14 border-rule cursor-pointer hover:bg-muted/30"
                            data-testid={`change-row-${c.id}`}
                          >
                            <TableCell className="pl-5 py-2 align-middle max-w-0">
                              <Link
                                to={detailHref}
                                title={row.title}
                                className="block truncate text-sm font-medium text-foreground hover:text-link"
                              >
                                {row.title}
                              </Link>
                              <div
                                className="font-mono text-xs text-muted-foreground truncate mt-0.5"
                                title={row.subtitle}
                              >
                                {row.subtitle}
                              </div>
                            </TableCell>
                            <TableCell className="py-2 align-middle whitespace-nowrap">
                              <span className={UNIFORM_TYPE_CHIP_CLASS}>{row.type}</span>
                            </TableCell>
                            <TableCell className="py-2 align-middle max-w-0">
                              <span
                                className={cn(
                                  'block truncate text-xs whitespace-nowrap',
                                  row.authorDisplay === '—' ? 'text-muted-foreground' : 'text-foreground'
                                )}
                                title={c.author ?? undefined}
                              >
                                {row.authorDisplay}
                              </span>
                            </TableCell>
                            <TableCell className="pr-5 py-2 align-middle whitespace-nowrap">
                              <span
                                className="text-xs text-muted-foreground tabular-nums"
                                title={draftedIso ? utc(draftedIso) : undefined}
                              >
                                {formatChangeTimestamp(draftedIso)}
                              </span>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}

              {renderPagination(pagedOutOfDate, 'drafts')}

              {/* Superseded upgrade drafts folded into one line (Austin 00:22Z + Fable ChangesStale) */}
              {outOfDateSplit.supersededUpgrades.length > 0 && (
                <div
                  data-testid="out-of-date-superseded-row"
                  className="border-t border-rule bg-muted/25 px-5 py-3 text-xs text-muted-foreground"
                >
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span>
                      {outOfDateSplit.supersededUpgrades.length}{' '}
                      {outOfDateSplit.supersededUpgrades.length === 1
                        ? 'upgrade draft was superseded by a newer upgrade.'
                        : 'upgrade drafts were superseded by a newer upgrade.'}
                    </span>
                    <button
                      type="button"
                      data-testid="toggle-superseded-upgrades"
                      onClick={() => setShowSupersededUpgrades((v) => !v)}
                      className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                    >
                      {showSupersededUpgrades ? 'Hide them' : 'Show them'}
                    </button>
                  </div>
                  {showSupersededUpgrades && (
                    <div className="mt-3 overflow-x-auto rounded-lg border border-border bg-card">
                      <Table className="w-full table-fixed min-w-[560px]" data-testid="superseded-upgrades-table">
                        <TableBody>
                          {outOfDateSplit.supersededUpgrades.map((row) => {
                            const c = row.change;
                            const detailHref = `/change-sets/${encodeURIComponent(c.id)}`;
                            const draftedIso = c.draftedAt ?? c.updatedAt ?? null;
                            return (
                              <TableRow
                                key={c.id}
                                onClick={(e) => handleRowClick(e, detailHref)}
                                className="h-12 border-rule cursor-pointer hover:bg-muted/30"
                                data-testid={`change-row-${c.id}`}
                              >
                                <TableCell className="pl-4 py-1.5 align-middle w-[56%] max-w-0">
                                  <Link
                                    to={detailHref}
                                    className="block truncate text-xs font-medium text-foreground hover:text-link"
                                  >
                                    {row.title}
                                  </Link>
                                  <div className="font-mono text-xs text-muted-foreground truncate">{row.subtitle}</div>
                                </TableCell>
                                <TableCell className="py-1.5 align-middle w-[14%] whitespace-nowrap">
                                  <span className={UNIFORM_TYPE_CHIP_CLASS}>{row.type}</span>
                                </TableCell>
                                <TableCell className="py-1.5 align-middle w-[16%] whitespace-nowrap">
                                  <span className="block truncate text-xs text-muted-foreground">
                                    {row.authorDisplay}
                                  </span>
                                </TableCell>
                                <TableCell className="pr-4 py-1.5 align-middle w-[14%] whitespace-nowrap">
                                  <span
                                    className="text-xs text-muted-foreground tabular-nums"
                                    title={draftedIso ? utc(draftedIso) : undefined}
                                  >
                                    {formatChangeTimestamp(draftedIso)}
                                  </span>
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
            </>
          )}
        </section>
      ) : (
        /* ---- Active Changes list card (All active / Needs you / In flight / Shipped changes) ---- */
        <section
          aria-label="Changes"
          data-testid="change-sets-list-card"
          className="rounded-xl border border-border bg-card overflow-hidden"
        >
          {/* Search + Type + Author filter toolbar */}
          <div className="flex flex-wrap items-center gap-2.5 border-b border-rule px-4 sm:px-5 py-3">
            <div className="flex flex-1 min-w-[200px] max-w-[340px] items-center gap-2 h-8 rounded-md border border-border bg-background px-2.5 text-xs text-muted-foreground">
              <Search className="size-3.5 shrink-0" aria-hidden="true" />
              <input
                type="search"
                aria-label="Search changes"
                data-testid="change-sets-search"
                placeholder="Search by title, ID or author"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setPage(1);
                }}
                className="w-full min-w-0 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
            </div>
            <select
              aria-label="Filter by type"
              data-testid="change-sets-type-filter"
              value={typeFilter}
              onChange={(e) => {
                setTypeFilter(e.target.value as ChangeType | 'all');
                setPage(1);
              }}
              className="h-8 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground cursor-pointer"
            >
              <option value="all">Type: all</option>
              {CHANGE_TYPES.map((t) => (
                <option key={t} value={t}>
                  Type: {t}
                </option>
              ))}
            </select>
            <select
              aria-label="Filter by author"
              data-testid="change-sets-author-filter"
              value={authorFilter}
              onChange={(e) => {
                setAuthorFilter(e.target.value);
                setPage(1);
              }}
              className="h-8 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground cursor-pointer"
            >
              <option value="all">Author: anyone</option>
              {authorOptions.map(([key, label]) => (
                <option key={key} value={key}>
                  Author: {label}
                </option>
              ))}
            </select>
            <div className="ml-auto flex items-center gap-2.5 shrink-0">
              <span className="text-xs text-muted-foreground tabular-nums" data-testid="change-sets-count-summary">
                {sortSummaryText}
              </span>
              <SwrBadge asOf={asOf} refreshing={refreshing} />
              <SourceInfoPopover
                source="cap_ops/changes and the approvals table, read as you; cap-deploy's runs, read as the command center; evaluation verdicts from cap_evals.harbor_gate_results"
                compact
              />
            </div>
          </div>

          {error ? (
            <div className="p-5">
              <Failed error={error} nextAction={nextAction} />
            </div>
          ) : loading || !changes ? (
            <div className="p-5">
              <Loading />
            </div>
          ) : changes.length === 0 ? (
            <Nothing title={startCopy.emptyStateTitle}>
              <div className="mt-2 space-y-3 text-center text-xs text-muted-foreground">
                <p>{startCopy.emptyStateBody}</p>
                <div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="start-change-set-empty-btn"
                    onClick={() => setStartDialogOpen(true)}
                  >
                    <Plus className="size-3.5 mr-1.5" aria-hidden="true" />
                    {startCopy.buttonLabel}
                  </Button>
                </div>
              </div>
            </Nothing>
          ) : pagedActive.pageRows.length === 0 ? (
            <div className="px-5 py-8 text-center text-sm text-muted-foreground" data-testid="change-sets-tab-empty">
              No changes in this view.
            </div>
          ) : (
            <div className="w-full overflow-x-auto">
              <Table className="w-full table-fixed min-w-[720px] xl:min-w-[880px]" data-testid="change-sets-table">
                <TableHeader>
                  <TableRow className="bg-muted/35 hover:bg-muted/35 border-rule">
                    <SortableHeader
                      label="Change"
                      sortKey="change"
                      activeKey={sortKey}
                      direction={sortDir}
                      onSort={handleSort}
                      className="pl-4 sm:pl-5 w-[38%]"
                    />
                    <SortableHeader
                      label="Type"
                      sortKey="type"
                      activeKey={sortKey}
                      direction={sortDir}
                      onSort={handleSort}
                      className="w-[10%]"
                    />
                    <SortableHeader
                      label="Status"
                      sortKey="status"
                      activeKey={sortKey}
                      direction={sortDir}
                      onSort={handleSort}
                      className="w-[18%]"
                    />
                    <SortableHeader
                      label="Evaluation"
                      sortKey="evaluation"
                      activeKey={sortKey}
                      direction={sortDir}
                      onSort={handleSort}
                      className="w-[14%]"
                    />
                    <SortableHeader
                      label="Author"
                      sortKey="author"
                      activeKey={sortKey}
                      direction={sortDir}
                      onSort={handleSort}
                      className="w-[9%]"
                    />
                    <SortableHeader
                      label="Updated"
                      sortKey="updated"
                      activeKey={sortKey}
                      direction={sortDir}
                      onSort={handleSort}
                      className="w-[8%]"
                    />
                    <TableHead className="w-[44px] px-1.5 sm:pr-4 text-right text-xs font-medium text-muted-foreground">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {pagedActive.pageRows.map((row) => {
                    const c = row.change;
                    const detailHref = `/change-sets/${encodeURIComponent(c.id)}`;
                    const statusTitle = c.nextAction
                      ? `${c.detail} — Next step: ${c.nextAction}`
                      : c.detail || undefined;
                    return (
                      <TableRow
                        key={c.id}
                        onClick={(e) => handleRowClick(e, detailHref)}
                        className="h-14 border-rule cursor-pointer hover:bg-muted/30"
                        data-testid={`change-row-${c.id}`}
                      >
                        <TableCell className="pl-4 sm:pl-5 py-2 align-middle max-w-0">
                          <Link
                            to={detailHref}
                            title={row.title}
                            className="block truncate text-sm font-medium text-foreground hover:text-link"
                          >
                            {row.title}
                          </Link>
                          <div className="font-mono text-xs text-muted-foreground truncate mt-0.5" title={row.subtitle}>
                            {row.subtitle}
                          </div>
                        </TableCell>
                        <TableCell className="py-2 align-middle whitespace-nowrap" data-testid={`change-type-${c.id}`}>
                          <span className={UNIFORM_TYPE_CHIP_CLASS}>{row.type}</span>
                        </TableCell>
                        <TableCell
                          className="py-2 align-middle whitespace-nowrap"
                          data-testid={`change-status-${c.id}`}
                        >
                          <StatusBadge
                            tone={row.statusTone}
                            icon={row.statusIcon}
                            busy={c.status === 'running' && !asOf}
                            title={statusTitle}
                          >
                            {row.statusLabel}
                          </StatusBadge>
                        </TableCell>
                        <TableCell className="py-2 align-middle whitespace-nowrap" data-testid={`change-eval-${c.id}`}>
                          {renderEvaluationCell(row)}
                        </TableCell>
                        <TableCell
                          className="py-2 align-middle max-w-0"
                          title={c.author ?? undefined}
                          data-testid={`change-author-${c.id}`}
                        >
                          <span
                            className={cn(
                              'block truncate text-xs whitespace-nowrap',
                              row.authorDisplay === '—' ? 'text-muted-foreground' : 'text-foreground'
                            )}
                          >
                            {row.authorDisplay}
                          </span>
                        </TableCell>
                        <TableCell
                          className="py-2 align-middle whitespace-nowrap"
                          data-testid={`change-updated-${c.id}`}
                        >
                          <span
                            className="text-xs text-muted-foreground tabular-nums"
                            title={c.updatedAt ? utc(c.updatedAt) : undefined}
                          >
                            {formatChangeTimestamp(c.updatedAt)}
                          </span>
                        </TableCell>
                        <TableCell className="px-1.5 sm:pr-4 py-2 text-right whitespace-nowrap align-middle">
                          <TableRowOverflowMenu
                            rowLabel={c.id}
                            actions={[
                              {
                                id: 'open',
                                label: 'Open change',
                                onSelect: () => {
                                  void navigate(detailHref);
                                },
                              },
                              {
                                id: 'evals',
                                label: 'Open Evals',
                                onSelect: () => {
                                  void navigate('/evals');
                                },
                              },
                            ]}
                          />
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}

          {renderPagination(pagedActive, 'changes')}

          {/* Single-line Out of date notice under All active (Fable ChangesList + owner 00:20Z) */}
          {activeTab === 'all_active' && counts.out_of_date > 0 && (
            <div
              data-testid="all-active-out-of-date-banner"
              className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-rule bg-muted/25 px-5 py-3 text-xs text-muted-foreground"
            >
              <Clock className="size-3.5 shrink-0" aria-hidden="true" />
              <span>
                {counts.out_of_date}{' '}
                {counts.out_of_date === 1
                  ? 'draft is out of date because the install has moved on since it was drafted.'
                  : 'drafts are out of date because the install has moved on since they were drafted.'}
              </span>
              <button
                type="button"
                data-testid="review-out-of-date-link"
                onClick={() => selectTab('out_of_date')}
                className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
              >
                Review them
              </button>
            </div>
          )}
        </section>
      )}

      {/* "Change, then effect" lives under Shipped -> Shipped changes (owner 00:20Z) */}
      {activeTab === 'shipped' && shippedSubView === 'changes' && <ChangeEffectSection sectionRef={changeEffectRef} />}

      <StartChangeSetDialog
        open={startDialogOpen}
        onOpenChange={setStartDialogOpen}
        assistantAvailable={assistantAvailable}
        hasAccessProblem={Boolean(data?.problem)}
      />
    </div>
  );
}
