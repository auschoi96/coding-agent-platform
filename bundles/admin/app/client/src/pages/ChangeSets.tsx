import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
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
import { ChevronDown, Info, Plus, Sparkles } from 'lucide-react';
import { ChangeEffectSection } from '@/components/ChangeEffectSection';
import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { StartChangeSetDialog } from '@/components/StartChangeSetDialog';
import { TableRowOverflowMenu } from '@/components/kit/TableConventions';
import { Failed, Loading, Nothing, PlainInlineCode, SourceInfoPopover, StatusBadge, SwrBadge } from '@/components/ui';
import { useAssistantAvailability } from '@/lib/assistant-availability';
import { ago, gateVerdict, isNonVerdictRung, utc, type Tone } from '@/lib/format';
import { useCatalogParams } from '@/lib/kit';
import { useSwrAnalyticsQuery, useSwrJson } from '@/lib/swr-query';
import { STATUS, extractEvalRunIdFromNote, isDuplicateStatusDetail, short, statusDetailFallback } from '@/lib/changes';
import type { ChangeList, ChangeSummary } from '@/lib/types';
import { cn } from '@/lib/utils';
import { extractMeasurementGroups, type MeasurementGroupSummary } from '../../../shared/measurement-group';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';

const EXPLAIN_CHANGE_SETS_PROMPT = 'Explain how a change set works, in plain words';

function groupChipMeta(status: MeasurementGroupSummary['status']): {
  label: string;
  tone: Tone;
  isNonVerdict: boolean;
} {
  switch (status) {
    case 'approve':
      return { label: 'Approve-eligible', tone: 'good', isNonVerdict: false };
    case 'blocked':
      return { label: 'Blocked', tone: 'bad', isNonVerdict: false };
    case 'incomplete':
      return { label: 'Incomplete', tone: 'neutral', isNonVerdict: true };
    case 'running':
      return { label: 'Waiting', tone: 'neutral', isNonVerdict: true };
    case 'no_decision':
      return { label: 'No decision', tone: 'warn', isNonVerdict: false };
  }
}

type ChangeFilterTab = 'all' | 'needs_review' | 'in_progress' | 'shipped';

function parseFilterTab(raw: string | null): ChangeFilterTab {
  if (raw === 'needs_review' || raw === 'in_progress' || raw === 'shipped' || raw === 'all') {
    return raw;
  }
  return 'all';
}

function matchesFilterTab(c: ChangeSummary, tab: ChangeFilterTab): boolean {
  if (tab === 'all') return true;
  if (tab === 'shipped') return c.status === 'applied';
  if (tab === 'needs_review') {
    return (
      c.status === 'planned' ||
      c.status === 'approved_older' ||
      c.status === 'not_approvable' ||
      c.status === 'approval_expired' ||
      c.status === 'failed' ||
      c.status === 'unreadable'
    );
  }
  return !matchesFilterTab(c, 'shipped') && !matchesFilterTab(c, 'needs_review');
}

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
  const [guideToggle, setGuideToggle] = useState<boolean | null>(null);
  const [startDialogOpen, setStartDialogOpen] = useState(false);
  const tabFromUrl = useMemo(() => parseFilterTab(new URLSearchParams(location.search).get('tab')), [location.search]);
  const [activeTab, setActiveTab] = useState<ChangeFilterTab>(tabFromUrl);
  useEffect(() => {
    setActiveTab(tabFromUrl);
  }, [tabFromUrl]);
  const scrolledHashRef = useRef<string | null>(null);
  const changeEffectRef = useRef<HTMLElement | null>(null);

  const selectTab = (next: ChangeFilterTab) => {
    setActiveTab(next);
    const params = new URLSearchParams(location.search);
    if (next === 'all') params.delete('tab');
    else params.set('tab', next);
    const nextSearch = params.toString();
    void navigate(
      {
        pathname: location.pathname,
        search: nextSearch ? `?${nextSearch}` : '',
        hash: location.hash,
      },
      { replace: true }
    );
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
  const listSettled = !loading && (changes !== undefined || error !== null);

  useEffect(() => {
    if (location.hash !== '#change-then-effect') {
      scrolledHashRef.current = null;
      return;
    }
    if (!listSettled) return;
    const scrollKey = `${location.pathname}${location.search}${location.hash}`;
    if (scrolledHashRef.current === scrollKey) return;
    const target = changeEffectRef.current ?? document.getElementById?.('change-then-effect') ?? null;
    if (!target) return;
    scrolledHashRef.current = scrollKey;
    target.scrollIntoView?.({ behavior: 'auto', block: 'start' });
  }, [listSettled, location.hash, location.pathname, location.search]);
  const guideOpen = guideToggle ?? (changes !== undefined && changes.length === 0);
  const how = PAGE_PLAIN_COPY.changeSets.howItWorks;
  const startCopy = PAGE_PLAIN_COPY.changeSets.startChangeSet;

  const counts = useMemo(() => {
    const list = changes ?? [];
    return {
      all: list.length,
      needs_review: list.filter((c) => matchesFilterTab(c, 'needs_review')).length,
      in_progress: list.filter((c) => matchesFilterTab(c, 'in_progress')).length,
      shipped: list.filter((c) => matchesFilterTab(c, 'shipped')).length,
    };
  }, [changes]);

  const filteredChanges = useMemo(
    () => (changes ?? []).filter((c) => matchesFilterTab(c, activeTab)),
    [activeTab, changes]
  );

  const filterTabs: ReadonlyArray<{ id: ChangeFilterTab; label: string; count: number }> = [
    { id: 'all', label: 'All', count: counts.all },
    { id: 'needs_review', label: 'Needs review', count: counts.needs_review },
    { id: 'in_progress', label: 'In progress', count: counts.in_progress },
    { id: 'shipped', label: 'Shipped', count: counts.shipped },
  ];

  return (
    <div className="space-y-6">
      {/* Header: one title, no description paragraph, ONE navy CTA (kit §9.5 & §11) */}
      <div data-tour="changes" className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[22px] font-semibold tracking-tight leading-snug text-foreground">
          {PAGE_PLAIN_COPY.changeSets.title}
        </h1>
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

      {data?.problem && <Failed error={data.problem} nextAction={data.problemNextAction} />}

      {/* Collapsible 5-step guide (open when 0 change sets, collapsed once change sets exist) */}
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
            <button
              type="button"
              data-testid="how-change-sets-work-toggle"
              aria-expanded={guideOpen}
              onClick={() => setGuideToggle(!guideOpen)}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted/50 cursor-pointer"
            >
              <span>{guideOpen ? how.hideLabel : how.showLabel}</span>
              <ChevronDown
                className={cn('size-3.5 transition-transform', guideOpen && 'rotate-180')}
                aria-hidden="true"
              />
            </button>
          </div>
        </div>
        {guideOpen && (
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
        )}
      </section>

      {/* Main Changes list card with Needs review / In progress / Shipped tabs (kit §9.5) */}
      <section
        aria-label="Change sets"
        data-testid="change-sets-list-card"
        className="rounded-xl border border-border bg-card overflow-hidden"
      >
        <div className="flex items-center justify-between gap-2 border-b border-rule px-3 sm:px-5 pt-2">
          <div
            role="tablist"
            aria-label="Filter change sets"
            data-testid="change-sets-filter-tabs"
            className="flex min-w-0 flex-1 flex-nowrap items-center gap-3 sm:gap-4 overflow-x-auto whitespace-nowrap"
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
                    'relative -mb-px shrink-0 inline-flex items-center gap-1.5 whitespace-nowrap border-b-2 px-0.5 pb-2.5 pt-1 text-xs transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                    active
                      ? 'border-brand font-semibold text-foreground'
                      : 'border-transparent font-normal text-muted-foreground hover:text-foreground'
                  )}
                >
                  <span>{tab.label}</span>
                  {changes !== undefined && (
                    <span className="rounded-full bg-muted px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                      {tab.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-2 shrink-0 pb-2">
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
        ) : filteredChanges.length === 0 ? (
          <div className="px-5 py-8 text-center text-sm text-muted-foreground" data-testid="change-sets-tab-empty">
            No change sets in this view.
          </div>
        ) : (
          <div className="w-full overflow-x-auto">
            <Table
              className="w-full table-fixed min-w-[320px] md:min-w-[460px] lg:min-w-[640px] xl:min-w-[860px]"
              data-testid="change-sets-table"
            >
              <TableHeader>
                <TableRow className="bg-muted/35 hover:bg-muted/35 border-rule">
                  <TableHead className="pl-3 sm:pl-5 text-xs font-medium text-muted-foreground">Change</TableHead>
                  <TableHead className="hidden md:table-cell md:w-[88px] text-xs font-medium text-muted-foreground">
                    Type
                  </TableHead>
                  <TableHead className="w-[162px] lg:w-[176px] text-xs font-medium text-muted-foreground">
                    Status
                  </TableHead>
                  <TableHead className="hidden lg:table-cell lg:w-[144px] text-xs font-medium text-muted-foreground">
                    Evaluation
                  </TableHead>
                  <TableHead className="hidden xl:table-cell xl:w-[132px] text-xs font-medium text-muted-foreground">
                    Author
                  </TableHead>
                  <TableHead className="hidden xl:table-cell xl:w-[88px] text-xs font-medium text-muted-foreground">
                    Updated
                  </TableHead>
                  <TableHead className="w-[44px] px-1.5 sm:pr-4 text-right text-xs font-medium text-muted-foreground">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredChanges.map((c) => {
                  const detailHref = `/change-sets/${encodeURIComponent(c.id)}`;
                  const hasNote = Boolean(c.note?.trim());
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
                  const statusDetailText = !isDuplicateStatusDetail(c.status, c.detail)
                    ? c.detail
                    : statusDetailFallback(c.status);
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
                  const evalInlineNode =
                    groupChip && matchedGroup ? (
                      <Link
                        to={evalRunHref}
                        className="inline-flex flex-wrap items-center gap-1 hover:opacity-90"
                        title={evalTooltip}
                      >
                        <StatusBadge tone={groupChip.tone} icon={groupChip.isNonVerdict ? 'clock' : 'default'}>
                          {groupChip.label}
                          {fromNoteSuffix}
                        </StatusBadge>
                      </Link>
                    ) : evalVerdict && linkedVerdictId ? (
                      <Link to={evalRunHref} className="inline-flex items-center hover:opacity-90" title={evalTooltip}>
                        <StatusBadge
                          tone={evalVerdict.tone}
                          icon={isNonVerdictRung(evalVerdict.rung) ? 'clock' : 'default'}
                        >
                          {evalVerdict.label}
                          {fromNoteSuffix}
                        </StatusBadge>
                      </Link>
                    ) : evalLoading ? (
                      <span className="text-xs text-muted-foreground">Loading…</span>
                    ) : evalError ? (
                      <span className="text-xs text-muted-foreground">Unknown</span>
                    ) : linkedVerdictId ? (
                      <Link
                        to="/evals"
                        title={
                          verdictFromNote
                            ? "Named in the change's note"
                            : `Run ${linkedVerdictId} has no gate verdict row`
                        }
                        className="text-xs text-muted-foreground underline-offset-4 hover:underline"
                      >
                        Verdict not found{fromNoteSuffix}
                      </Link>
                    ) : (
                      <span className="inline-flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                        <span>Not measured</span>
                        <Link to="/evals" className="font-medium text-link underline-offset-4 hover:underline">
                          Measure
                        </Link>
                      </span>
                    );
                  return (
                    <TableRow key={c.id} className="h-[60px] max-h-16 border-rule" data-testid={`change-row-${c.id}`}>
                      <TableCell className="pl-3 sm:pl-5 py-1 whitespace-normal align-middle">
                        <Link
                          to={detailHref}
                          title={hasNote ? c.note : c.id}
                          className={cn(
                            'block line-clamp-2 text-xs font-medium leading-[16px] text-link underline-offset-4 hover:underline break-words',
                            !hasNote && 'font-mono'
                          )}
                        >
                          {hasNote ? c.note : c.id}
                        </Link>
                        {hasNote && (
                          <div className="font-mono text-xs leading-[14px] text-muted-foreground truncate mt-0.5">
                            {c.id}
                          </div>
                        )}
                        <div className="lg:hidden mt-1" data-testid={`change-eval-mobile-${c.id}`}>
                          {evalInlineNode}
                        </div>
                      </TableCell>
                      <TableCell className="hidden md:table-cell py-1 min-w-0 whitespace-nowrap align-middle">
                        <div className="text-xs font-medium text-foreground">
                          {c.upgrade ? (
                            <Badge
                              variant="outline"
                              className="font-mono text-xs"
                              title={`release ${short(c.tree.release)}`}
                            >
                              Release
                            </Badge>
                          ) : (
                            'Config'
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="py-1 min-w-0 whitespace-normal align-middle">
                        <StatusBadge tone={STATUS[c.status].tone} busy={c.status === 'running' && !asOf}>
                          {STATUS[c.status].label}
                        </StatusBadge>
                        {statusDetailText && (
                          <div
                            className="text-xs leading-[14px] text-muted-foreground line-clamp-2 mt-0.5 break-words"
                            title={c.nextAction ? `${statusDetailText} — Next step: ${c.nextAction}` : statusDetailText}
                          >
                            {statusDetailText}
                          </div>
                        )}
                      </TableCell>
                      <TableCell
                        className="hidden lg:table-cell py-1 min-w-0 whitespace-normal align-middle"
                        data-testid={`change-eval-${c.id}`}
                      >
                        {evalInlineNode}
                      </TableCell>
                      <TableCell
                        className="hidden xl:table-cell py-1 min-w-0 whitespace-nowrap align-middle"
                        title={c.author ?? undefined}
                      >
                        {c.author ? (
                          <span className="block truncate text-xs text-foreground" title={c.author}>
                            {c.author}
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">Not recorded</span>
                        )}
                      </TableCell>
                      <TableCell className="hidden xl:table-cell py-1 min-w-0 whitespace-nowrap align-middle">
                        {c.updatedAt ? (
                          <span className="text-xs text-muted-foreground tabular-nums" title={utc(c.updatedAt)}>
                            {ago(c.updatedAt)}
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">Not recorded</span>
                        )}
                      </TableCell>
                      <TableCell className="px-1.5 sm:pr-4 py-1 text-right whitespace-nowrap align-middle">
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
      </section>

      <ChangeEffectSection sectionRef={changeEffectRef} />

      <StartChangeSetDialog
        open={startDialogOpen}
        onOpenChange={setStartDialogOpen}
        assistantAvailable={assistantAvailable}
        hasAccessProblem={Boolean(data?.problem)}
      />
    </div>
  );
}
