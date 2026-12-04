import { useState } from 'react';
import { Link } from 'react-router';
import {
  Badge,
  Button,
  Card,
  CardContent,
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
import { Failed, Loading, Nothing, PageHeader, Panel, PlainInlineCode, StatusBadge } from '@/components/ui';
import { useAssistantAvailability } from '@/lib/assistant-availability';
import { useSwrJson } from '@/lib/swr-query';
import { STATUS, short } from '@/lib/changes';
import type { ChangeList } from '@/lib/types';
import { cn } from '@/lib/utils';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';

const EXPLAIN_CHANGE_SETS_PROMPT = 'Explain how a change set works, in plain words';

export function ChangeSetsPage() {
  const { data, loading, error, nextAction, asOf, refreshing } = useSwrJson<ChangeList>(
    '/api/cc/change-sets',
    'cc_change_sets'
  );
  const assistant = useAssistantAvailability();
  const assistantAvailable = assistant.available;
  const [guideToggle, setGuideToggle] = useState<boolean | null>(null);
  const [startDialogOpen, setStartDialogOpen] = useState(false);
  const changes = data?.changes;
  const guideOpen = guideToggle ?? (changes !== undefined && changes.length === 0);
  const how = PAGE_PLAIN_COPY.changeSets.howItWorks;
  const startCopy = PAGE_PLAIN_COPY.changeSets.startChangeSet;

  return (
    <div className="space-y-5">
      <div data-tour="changes">
        <PageHeader
          title={PAGE_PLAIN_COPY.changeSets.title}
          description={PAGE_PLAIN_COPY.changeSets.subtitle}
          actions={
            <Button
              type="button"
              size="sm"
              data-testid="start-change-set-header-btn"
              onClick={() => setStartDialogOpen(true)}
            >
              <Plus className="size-3.5 mr-1.5" aria-hidden="true" />
              {startCopy.buttonLabel}
            </Button>
          }
        />
      </div>
      {data?.problem && <Failed error={data.problem} nextAction={data.problemNextAction} />}

      <Card data-testid="how-change-sets-work" className="py-0 shadow-xs overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-border/60 bg-muted/20">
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
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/50"
              >
                <Sparkles className="size-3.5 text-primary" aria-hidden="true" />
                <span>Ask the assistant to explain this</span>
              </button>
            ) : assistant.loading ? (
              <span
                aria-hidden="true"
                data-testid="ask-assistant-explain-placeholder"
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-transparent px-2.5 py-1 text-xs font-medium invisible pointer-events-none select-none"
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
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/50"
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
          <CardContent className="px-4 py-3.5">
            <ol data-testid="how-change-sets-work-steps" className="grid grid-cols-1 md:grid-cols-5 gap-3">
              {how.steps.map((step, idx) => (
                <li
                  key={step.id}
                  className="rounded-lg border border-border/70 bg-muted/20 p-3 space-y-1.5 text-xs leading-relaxed"
                >
                  <div className="flex items-center gap-1.5 font-semibold text-foreground">
                    <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/12 text-[11px] font-semibold text-primary">
                      {idx + 1}
                    </span>
                    <span>{step.title}</span>
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    <span className="font-medium text-foreground">Who:</span> <PlainInlineCode text={step.who} />
                  </div>
                  <p className="text-muted-foreground">
                    <PlainInlineCode text={step.summary} />
                  </p>
                </li>
              ))}
            </ol>
          </CardContent>
        )}
      </Card>
      <Panel
        title="Change sets drafted for this environment"
        description={PAGE_PLAIN_COPY.changeSets.panelSubtitle}
        source="cap_ops/changes and the approvals table, read as you; cap-deploy's runs, read as the command center"
        asOf={asOf}
        refreshing={refreshing}
        flush
      >
        {error ? (
          <div className="p-4">
            <Failed error={error} nextAction={nextAction} />
          </div>
        ) : loading || !changes ? (
          <div className="p-4">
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
                  data-testid="start-change-set-empty-btn"
                  onClick={() => setStartDialogOpen(true)}
                >
                  <Plus className="size-3.5 mr-1.5" aria-hidden="true" />
                  {startCopy.buttonLabel}
                </Button>
              </div>
            </div>
          </Nothing>
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/35 hover:bg-muted/35">
                <TableHead className="pl-4">Change</TableHead>
                <TableHead>Note</TableHead>
                <TableHead>From → to</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="pr-4">Detail</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {changes.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="pl-4 font-mono text-xs font-semibold">
                    <Link
                      to={`/change-sets/${encodeURIComponent(c.id)}`}
                      className="text-primary underline underline-offset-4 hover:text-primary/80"
                    >
                      {c.id}
                    </Link>
                  </TableCell>
                  <TableCell className="max-w-xs whitespace-normal break-words">{c.note || '—'}</TableCell>
                  <TableCell className="font-mono text-xs whitespace-nowrap">
                    {short(c.base.inputs)} → {short(c.tree.inputs)}
                    {c.upgrade && (
                      <Badge variant="outline" className="ml-2">
                        release {short(c.tree.release)}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <StatusBadge tone={STATUS[c.status].tone}>{STATUS[c.status].label}</StatusBadge>
                  </TableCell>
                  <TableCell className="pr-4 max-w-md whitespace-normal break-words text-sm text-muted-foreground">
                    <div>{c.detail}</div>
                    {c.nextAction && (
                      <div className="mt-1 text-xs text-foreground">
                        <span className="font-medium">Next step:</span> {c.nextAction}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>

      <ChangeEffectSection />

      <StartChangeSetDialog
        open={startDialogOpen}
        onOpenChange={setStartDialogOpen}
        assistantAvailable={assistantAvailable}
        hasAccessProblem={Boolean(data?.problem)}
      />
    </div>
  );
}
