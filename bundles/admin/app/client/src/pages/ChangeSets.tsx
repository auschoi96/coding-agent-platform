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
import { useSwrJson } from '@/lib/swr-query';
import { STATUS, isDuplicateStatusDetail, short } from '@/lib/changes';
import type { ChangeList, ChangeSummary } from '@/lib/types';
import { cn } from '@/lib/utils';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';

const EXPLAIN_CHANGE_SETS_PROMPT = 'Explain how a change set works, in plain words';

type ChangeFilterTab = 'all' | 'needs_review' | 'in_progress' | 'shipped';

function matchesFilterTab(c: ChangeSummary, tab: ChangeFilterTab): boolean {
  if (tab === 'all') return true;
  if (tab === 'shipped') return c.status === 'applied';
  if (tab === 'needs_review') {
    return (
      c.status === 'planned' ||
      c.status === 'approved_older' ||
      c.status === 'not_approvable' ||
      c.status === 'approval_expired' ||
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
  const assistant = useAssistantAvailability();
  const assistantAvailable = assistant.available;
  const [guideToggle, setGuideToggle] = useState<boolean | null>(null);
  const [startDialogOpen, setStartDialogOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<ChangeFilterTab>('all');
  const scrolledHashRef = useRef<string | null>(null);
  const changeEffectRef = useRef<HTMLElement | null>(null);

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
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule px-5 py-3">
          <div role="tablist" aria-label="Filter change sets" className="flex flex-wrap items-center gap-1">
            {filterTabs.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`change-sets-tab-${tab.id}`}
                  onClick={() => setActiveTab(tab.id)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs transition-colors cursor-pointer',
                    active
                      ? 'bg-muted font-semibold text-foreground'
                      : 'font-normal text-muted-foreground hover:text-foreground hover:bg-muted/50'
                  )}
                >
                  <span>{tab.label}</span>
                  {changes !== undefined && (
                    <span className="rounded-full bg-background/80 px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                      {tab.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <SwrBadge asOf={asOf} refreshing={refreshing} />
            <SourceInfoPopover
              source="cap_ops/changes and the approvals table, read as you; cap-deploy's runs, read as the command center"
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
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/35 hover:bg-muted/35 border-rule">
                  <TableHead className="pl-5 text-xs font-medium text-muted-foreground">Change</TableHead>
                  <TableHead className="text-xs font-medium text-muted-foreground">Type</TableHead>
                  <TableHead className="text-xs font-medium text-muted-foreground">Status</TableHead>
                  <TableHead className="text-xs font-medium text-muted-foreground">Detail</TableHead>
                  <TableHead className="pr-5 text-right text-xs font-medium text-muted-foreground">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredChanges.map((c) => {
                  const detailHref = `/change-sets/${encodeURIComponent(c.id)}`;
                  const hasNote = Boolean(c.note?.trim());
                  return (
                    <TableRow key={c.id} className="border-rule">
                      <TableCell className="pl-5 py-3 max-w-sm whitespace-normal break-words">
                        <Link
                          to={detailHref}
                          className={cn(
                            'text-sm font-medium text-link underline-offset-4 hover:underline',
                            !hasNote && 'font-mono'
                          )}
                        >
                          {hasNote ? c.note : c.id}
                        </Link>
                        {hasNote && <div className="font-mono text-xs text-muted-foreground mt-0.5">{c.id}</div>}
                      </TableCell>
                      <TableCell className="py-3 whitespace-nowrap">
                        <div className="text-xs font-medium text-foreground">
                          {c.upgrade ? (
                            <Badge variant="outline" className="font-mono text-xs">
                              release {short(c.tree.release)}
                            </Badge>
                          ) : (
                            'Config'
                          )}
                        </div>
                        <div className="font-mono text-xs text-muted-foreground mt-0.5">
                          {short(c.base.inputs)} → {short(c.tree.inputs)}
                        </div>
                      </TableCell>
                      <TableCell className="py-3 whitespace-nowrap">
                        <StatusBadge tone={STATUS[c.status].tone}>{STATUS[c.status].label}</StatusBadge>
                      </TableCell>
                      <TableCell className="py-3 max-w-md whitespace-normal break-words text-xs text-muted-foreground">
                        {!isDuplicateStatusDetail(c.status, c.detail) ? (
                          <div className="text-foreground">{c.detail}</div>
                        ) : !c.nextAction ? (
                          <span className="text-muted-foreground">—</span>
                        ) : null}
                        {c.nextAction && (
                          <div
                            className={cn(
                              'text-xs text-muted-foreground',
                              !isDuplicateStatusDetail(c.status, c.detail) && 'mt-0.5'
                            )}
                          >
                            <span className="font-medium text-foreground">Next step:</span> {c.nextAction}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="pr-5 py-3 text-right whitespace-nowrap">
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
