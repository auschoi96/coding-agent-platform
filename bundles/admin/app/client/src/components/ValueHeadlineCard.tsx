import { Link } from 'react-router';
import { Badge, Button, Card, CardContent } from '@databricks/appkit-ui/react';
import { AlertTriangle, CheckCircle2, Sparkles, TrendingUp } from 'lucide-react';
import { StatusBadge } from '@/components/ui';
import type { ValueHeadlineModel } from '@/lib/value-headline';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';

export function ValueHeadlineCard({ model, loading }: { model: ValueHeadlineModel; loading: boolean }) {
  const copy = PAGE_PLAIN_COPY.value.headline;

  if (loading && model.state === 'empty') {
    return (
      <Card data-testid="value-headline-card" className="border-border/80 shadow-xs">
        <CardContent className="px-4 py-3.5 space-y-1.5">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{copy.label}</div>
          <div className="text-xs text-muted-foreground">Loading measured outcomes…</div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card data-testid="value-headline-card" data-headline-state={model.state} className="border-border/80 shadow-xs">
      <CardContent className="px-4 py-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <TrendingUp className="size-4 text-primary shrink-0" aria-hidden="true" />
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {copy.label}
            </span>
          </div>
          {model.state === 'ready' && model.overflowCount > 0 && (
            <span className="text-[11px] text-muted-foreground">
              and {model.overflowCount} more in By work type below
            </span>
          )}
        </div>

        {model.state === 'empty' ? (
          <div data-testid="value-headline-empty" className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="text-sm font-semibold text-foreground">{copy.emptyTitle}</div>
              <p className="text-xs leading-relaxed text-muted-foreground" data-testid="value-non-value-empty-copy">
                {model.nonValueEmptyCopy}
              </p>
              <p className="text-[11px] text-muted-foreground" data-testid="value-suites-only-note">
                Only suites labelled value appear on this page.
              </p>
            </div>
            <Button asChild size="sm" className="shrink-0">
              <Link to="/evals#build-value-suite" data-testid="value-headline-build-value-suite">
                Build a value suite from your sessions
              </Link>
            </Button>
          </div>
        ) : model.state === 'starter_only' ? (
          <div data-testid="value-headline-starter" className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <p className="text-sm font-medium leading-snug text-foreground">{model.sentence}</p>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                  <span>{model.estListCostLabel}</span>
                  {model.medianTimeLabel && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{model.medianTimeLabel}</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <Link to="/evals" className="text-primary underline underline-offset-4 hover:text-primary/80">
                    {model.evalMetaLabel}
                  </Link>
                </div>
              </div>
              <Button asChild size="sm" className="shrink-0">
                <Link to="/evals#build-value-suite" data-testid="value-headline-build-value-suite">
                  Build a value suite from your sessions
                </Link>
              </Button>
            </div>
            <p className="text-[11px] text-muted-foreground" data-testid="value-non-value-counts-line">
              {model.nonValueCountsLine}
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {model.items.map((item) => {
              const isAlert = item.kind === 'broken' || item.kind === 'worse';
              const isWin = item.kind === 'better';
              return (
                <div
                  key={item.suite}
                  data-testid={`value-headline-row-${item.suiteSlug}`}
                  data-headline-kind={item.kind}
                  className={
                    isAlert
                      ? 'rounded-lg border border-destructive/35 bg-destructive/5 px-3.5 py-2.5 space-y-1.5'
                      : isWin
                        ? 'rounded-lg border border-success/30 bg-success/5 px-3.5 py-2.5 space-y-1.5'
                        : 'rounded-lg border border-border/70 bg-muted/20 px-3.5 py-2.5 space-y-1.5'
                  }
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex items-start gap-2 min-w-0">
                      {isAlert ? (
                        <AlertTriangle className="size-4 shrink-0 text-destructive mt-0.5" aria-hidden="true" />
                      ) : isWin ? (
                        <Sparkles className="size-4 shrink-0 text-success mt-0.5" aria-hidden="true" />
                      ) : (
                        <CheckCircle2 className="size-4 shrink-0 text-muted-foreground mt-0.5" aria-hidden="true" />
                      )}
                      <p className="text-sm font-medium leading-snug text-foreground">
                        {item.sentence}
                        {item.nextActionLabel && item.nextActionTo && (
                          <>
                            {' '}
                            <Link
                              to={item.nextActionTo}
                              className="text-primary underline underline-offset-4 hover:text-primary/80"
                            >
                              {item.nextActionLabel}
                            </Link>
                            .
                          </>
                        )}
                      </p>
                    </div>
                    <StatusBadge tone={item.tone}>{item.verdictLabel}</StatusBadge>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-6 text-[11px] text-muted-foreground">
                    <span data-testid={`value-headline-n-${item.suiteSlug}`}>{item.sampleSizeLabel}</span>
                    {item.sampleBasisLabel && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span data-testid={`value-headline-sample-basis-${item.suiteSlug}`}>
                          {item.sampleBasisLabel}
                        </span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span>{item.estListCostLabel}</span>
                    {item.medianTimeLabel && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{item.medianTimeLabel}</span>
                      </>
                    )}
                    {item.showVerdictInMeta && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Verdict: {item.verdictLabel}</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <Link to="/evals" className="text-primary underline underline-offset-4 hover:text-primary/80">
                      {item.evalMetaLabel}
                    </Link>
                    {item.linkedChangeId && (
                      <>
                        <span aria-hidden="true">·</span>
                        <Link
                          to={`/change-sets/${encodeURIComponent(item.linkedChangeId)}`}
                          data-testid={`value-headline-change-${item.linkedChangeId}`}
                          className="inline-flex items-center rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[10.5px] text-primary hover:underline"
                        >
                          Linked to change {item.linkedChangeId}
                        </Link>
                      </>
                    )}
                    {item.costsMoreReason && (
                      <Badge
                        variant="outline"
                        title={item.costsMoreReason}
                        className="bg-warning/15 text-warning-foreground border-warning/35 text-[10px]"
                      >
                        Costs more
                      </Badge>
                    )}
                  </div>
                  {item.crossTimeCaveat && (
                    <p
                      data-testid={`value-headline-cross-time-${item.suiteSlug}`}
                      className="pl-6 text-[11px] text-muted-foreground"
                    >
                      {item.crossTimeCaveat}
                    </p>
                  )}
                </div>
              );
            })}
            <p className="text-[11px] text-muted-foreground" data-testid="value-non-value-counts-line">
              {model.nonValueCountsLine}
            </p>
          </div>
        )}

        {model.observedLine && (
          <div
            data-testid="value-headline-observed"
            className="border-t border-border/60 pt-2 text-[11px] text-muted-foreground"
          >
            {model.observedLine}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
