import { useEffect, useRef, useState } from 'react';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@databricks/appkit-ui/react';
import { Check, Copy, Download, FileText, Printer } from 'lucide-react';
import { StatusBadge } from '@/components/ui';
import { escapeInvisibleChars, isNonVerdictRung } from '@/lib/format';
import {
  formatValueStatementMarkdown,
  type ValueStatementD6Check,
  type ValueStatementDocument,
} from '@/lib/value-statement';

/**
 * One-page printable / exportable Value Statement document (WP5.2).
 * Renders the exact same 8 sentence-case numbered sections as the downloaded Markdown export.
 */
export function ValueStatementSheet({ statement }: { statement: ValueStatementDocument }) {
  const verdictTone =
    statement.verdict.rung === 'better' || statement.verdict.rung === 'safe'
      ? 'good'
      : statement.verdict.rung === 'worse' || statement.verdict.rung === 'broken'
        ? 'bad'
        : statement.verdict.rung === 'inconclusive' || statement.verdict.rung === 'no_breakage'
          ? 'warn'
          : 'neutral';

  return (
    <article
      data-testid="value-statement-sheet"
      className="rounded-xl border border-border bg-card p-6 space-y-5 text-xs text-foreground"
    >
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-rule pb-4">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold tracking-tight text-foreground">{statement.title}</h2>
            <StatusBadge tone={verdictTone} icon={isNonVerdictRung(statement.verdict.rung) ? 'clock' : 'default'}>
              {statement.verdict.label}
            </StatusBadge>
            <Badge variant="outline" className="text-xs">
              Rollout: {statement.rollout.statusLabel}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
            <span>
              Run <span className="font-mono text-foreground">{escapeInvisibleChars(statement.generatedForRunId)}</span>
            </span>
            <span>{escapeInvisibleChars(statement.gatedAtUtc)}</span>
            <span>{escapeInvisibleChars(statement.targetSummary)}</span>
          </div>
        </div>
        <div className="text-right space-y-0.5 text-xs text-muted-foreground">
          <div className="font-mono">Suite: {escapeInvisibleChars(statement.suiteLabel)}</div>
          {statement.otherSuitesNote && (
            <div data-testid="value-statement-other-suites">{escapeInvisibleChars(statement.otherSuitesNote)}</div>
          )}
        </div>
      </header>

      <div className="grid gap-4 md:grid-cols-2">
        <section
          data-testid="value-statement-measure"
          className="rounded-lg border border-rule bg-background/70 p-3.5 space-y-1.5"
        >
          <h3 className="text-xs font-semibold text-foreground">1. Measure</h3>
          <dl className="space-y-1">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Measure</dt>
              <dd className="font-medium text-right">{escapeInvisibleChars(statement.measure.name)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Owner</dt>
              <dd className="font-medium text-right">{escapeInvisibleChars(statement.measure.owner)}</dd>
            </div>
            {statement.measure.definitionFromSuiteFallback ? (
              <div className="pt-0.5 text-muted-foreground break-all" data-testid="value-statement-definition-fallback">
                {escapeInvisibleChars(statement.measure.definitionSource)}
              </div>
            ) : (
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Definition source</dt>
                <dd className="font-mono text-right break-all">
                  {escapeInvisibleChars(statement.measure.definitionSource)}
                </dd>
              </div>
            )}
          </dl>
        </section>

        <section
          data-testid="value-statement-sample"
          className="rounded-lg border border-rule bg-background/70 p-3.5 space-y-1.5"
        >
          <h3 className="text-xs font-semibold text-foreground">2. Sample</h3>
          <dl className="space-y-1">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Frame</dt>
              <dd className="font-medium text-right">{escapeInvisibleChars(statement.sample.frame)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Seed</dt>
              <dd className="font-mono text-right">{escapeInvisibleChars(statement.sample.seed)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Share of sessions covered</dt>
              <dd className="font-medium text-right">{escapeInvisibleChars(statement.sample.shareCovered)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Tasks / trials</dt>
              <dd className="font-medium text-right">{escapeInvisibleChars(statement.sample.sizeSummary)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Informative tasks</dt>
              <dd className="font-medium text-right">{escapeInvisibleChars(statement.sample.informativeTasks)}</dd>
            </div>
          </dl>
        </section>

        <section
          data-testid="value-statement-verdict"
          className="rounded-lg border border-rule bg-background/70 p-3.5 space-y-1.5"
        >
          <h3 className="text-xs font-semibold text-foreground">3. Verdict</h3>
          <dl className="space-y-1">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Verdict</dt>
              <dd className="font-semibold text-right">
                {escapeInvisibleChars(statement.verdict.label)} (claim: {statement.verdict.preRegisteredClaim})
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Change &amp; 95% interval (sampled tasks)</dt>
              <dd className="font-mono font-medium text-right">
                {escapeInvisibleChars(statement.verdict.deltaAndInterval)}
              </dd>
            </div>
            <p className="text-[11px] text-muted-foreground" data-testid="value-statement-interval-scope">
              {escapeInvisibleChars(statement.verdict.intervalScope)}
            </p>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Pass rate</dt>
              <dd className="font-medium text-right">{escapeInvisibleChars(statement.verdict.passRateComparison)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Planned detection chance</dt>
              <dd className="font-medium text-right">
                {escapeInvisibleChars(statement.verdict.plannedDetectionChance)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Cost per solved task</dt>
              <dd className="font-medium text-right">{escapeInvisibleChars(statement.verdict.costPerSolvedTask)}</dd>
            </div>
          </dl>
        </section>

        <section
          data-testid="value-statement-agreement"
          className="rounded-lg border border-rule bg-background/70 p-3.5 space-y-1.5"
        >
          <h3 className="text-xs font-semibold text-foreground">4. Grader-reviewer agreement</h3>
          <dl className="space-y-1.5" data-testid="value-statement-faithfulness">
            {statement.graderReviewerAgreementSetups.length > 0 ? (
              statement.graderReviewerAgreementSetups.map((item) => (
                <div key={item.setup} className="flex flex-col gap-0.5 sm:flex-row sm:justify-between sm:gap-2">
                  <dt className="text-muted-foreground font-mono shrink-0">{escapeInvisibleChars(item.setup)}</dt>
                  <dd className="font-medium sm:text-right">{escapeInvisibleChars(item.line)}</dd>
                </div>
              ))
            ) : (
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Agreement</dt>
                <dd className="font-medium text-right">{escapeInvisibleChars(statement.graderReviewerAgreement)}</dd>
              </div>
            )}
          </dl>
        </section>

        <section
          data-testid="value-statement-judge-section"
          className="rounded-lg border border-rule bg-background/70 p-3.5 space-y-1.5"
        >
          <h3 className="text-xs font-semibold text-foreground">5. Judge</h3>
          <dl className="space-y-1">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Version &amp; error</dt>
              <dd data-testid="value-statement-judge" className="font-medium text-right">
                {escapeInvisibleChars(statement.judge.summary)}
              </dd>
            </div>
          </dl>
        </section>

        <section
          data-testid="value-statement-rollout-section"
          className="rounded-lg border border-rule bg-background/70 p-3.5 space-y-1.5"
        >
          <h3 className="text-xs font-semibold text-foreground">6. Rollout result</h3>
          <dl className="space-y-1">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Status</dt>
              <dd className="font-medium text-right">{statement.rollout.statusLabel}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Detail</dt>
              <dd data-testid="value-statement-rollout" className="font-medium text-right">
                {escapeInvisibleChars(statement.rollout.detail)}
              </dd>
            </div>
          </dl>
        </section>
      </div>

      <section
        data-testid="value-statement-not-covered"
        className="rounded-lg border border-warning-line bg-warning-subtle/50 p-3.5 space-y-1.5"
      >
        <h3 className="text-xs font-semibold text-foreground">7. What this claim does not cover</h3>
        <ul className="list-disc pl-5 space-y-1 text-xs text-foreground">
          {statement.notCovered.map((item) => (
            <li key={item}>{escapeInvisibleChars(item)}</li>
          ))}
        </ul>
      </section>

      <footer
        data-testid="value-statement-signoff"
        className="rounded-lg border border-rule bg-muted/25 p-3.5 space-y-2 text-xs text-foreground"
      >
        <h3 className="text-xs font-semibold text-foreground">8. Sign-off</h3>
        <div>{escapeInvisibleChars(statement.signOff.ownerLine)}</div>
        <div className="font-mono">{statement.signOff.reviewerLine}</div>
        <div className="font-mono">{statement.signOff.signatureLine}</div>
      </footer>
    </article>
  );
}

/**
 * Home control for WP5.2 Value Statement export:
 * - Always uses `variant="outline"` so Home never exceeds 1 navy button.
 * - Disabled with the explicit D6 reason whenever rows 1-3 do not all have evidence.
 * - Uses AppKit's Dialog for accessible focus management, Esc close, focus trapping, and return focus.
 */
export function ValueStatementExportControl({
  d6,
  statement,
  initialOpen = false,
}: {
  d6: ValueStatementD6Check;
  statement: ValueStatementDocument | null;
  initialOpen?: boolean;
}) {
  const [open, setOpen] = useState(initialOpen && d6.eligible && statement !== null);
  const [copied, setCopied] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef(open);

  const canOpen = d6.eligible && statement !== null;

  useEffect(() => {
    if (wasOpenRef.current && !open) {
      const target = triggerRef.current;
      if (target && typeof target.focus === 'function' && target.isConnected !== false) {
        target.focus();
      }
    }
    wasOpenRef.current = open;
  }, [open]);

  const handleCopy = () => {
    if (!statement) return;
    const md = formatValueStatementMarkdown(statement);
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(md).then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      });
    }
  };

  const handleDownload = () => {
    if (!statement || typeof document === 'undefined' || typeof URL === 'undefined') return;
    const md = formatValueStatementMarkdown(statement);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `value-statement-${statement.generatedForRunId.replace(/[^A-Za-z0-9._-]+/g, '-')}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handlePrint = () => {
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  return (
    <div data-testid="value-statement-export-control" className="flex flex-wrap items-center gap-2">
      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        size="sm"
        disabled={!canOpen}
        title={
          !d6.rows.row2Faithful.ok && d6.rows.row1Defined.ok
            ? d6.rows.row2Faithful.detail.startsWith('Grader agreement unavailable')
              ? d6.rows.row2Faithful.detail
              : 'Grader-reviewer agreement (card.faithfulness) is not measured yet.'
            : (d6.disabledReason ?? 'Open one-page value statement for export')
        }
        data-testid="value-statement-export-button"
        onClick={() => {
          if (canOpen) setOpen(true);
        }}
      >
        <FileText className="size-3.5 mr-1.5" aria-hidden="true" />
        Export value statement
      </Button>
      {!canOpen && d6.disabledReason && (
        <span data-testid="value-statement-disabled-reason" className="text-xs text-muted-foreground">
          {d6.disabledReason}
        </span>
      )}

      {statement && (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent
            data-testid="value-statement-dialog"
            onCloseAutoFocus={(event) => {
              const target = triggerRef.current;
              if (target && typeof target.focus === 'function' && target.isConnected !== false) {
                event.preventDefault();
                target.focus();
              }
            }}
            className="sm:max-w-3xl max-h-[90vh] overflow-y-auto space-y-4"
          >
            <DialogHeader className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
                <DialogTitle className="text-sm font-semibold text-foreground">One-page value statement</DialogTitle>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="value-statement-copy-button"
                    onClick={handleCopy}
                  >
                    {copied ? <Check className="size-3.5 mr-1" /> : <Copy className="size-3.5 mr-1" />}
                    {copied ? 'Copied' : 'Copy Markdown'}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="value-statement-download-button"
                    onClick={handleDownload}
                  >
                    <Download className="size-3.5 mr-1" aria-hidden="true" />
                    Download .md
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="value-statement-print-button"
                    onClick={handlePrint}
                  >
                    <Printer className="size-3.5 mr-1" aria-hidden="true" />
                    Print
                  </Button>
                </div>
              </div>
              <DialogDescription className="text-xs text-muted-foreground">
                Sourced from recorded gate runs and labels. Unknown fields stay marked as not recorded or not measured
                yet.
              </DialogDescription>
            </DialogHeader>
            <ValueStatementSheet statement={statement} />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
