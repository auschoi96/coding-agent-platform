import { useState } from 'react';
import { Badge, Button } from '@databricks/appkit-ui/react';
import { Check, Copy, Download, FileText, Printer, X } from 'lucide-react';
import { StatusBadge } from '@/components/ui';
import { escapeInvisibleChars } from '@/lib/format';
import {
  formatValueStatementMarkdown,
  type ValueStatementD6Check,
  type ValueStatementDocument,
} from '@/lib/value-statement';

/**
 * One-page printable / exportable Value Statement document (WP5.2).
 * Renders every required section strictly from existing gate rows and labels.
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
            <StatusBadge tone={verdictTone}>{statement.verdict.label}</StatusBadge>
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
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">1. Measure</h3>
          <dl className="space-y-1">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Measure</dt>
              <dd className="font-medium text-right">{escapeInvisibleChars(statement.measure.name)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Owner</dt>
              <dd className="font-medium text-right">{escapeInvisibleChars(statement.measure.owner)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Definition source</dt>
              <dd className="font-mono text-right break-all">
                {escapeInvisibleChars(statement.measure.definitionSource)}
              </dd>
            </div>
          </dl>
        </section>

        <section
          data-testid="value-statement-sample"
          className="rounded-lg border border-rule bg-background/70 p-3.5 space-y-1.5"
        >
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">2. Sample</h3>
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
          </dl>
        </section>

        <section
          data-testid="value-statement-verdict"
          className="rounded-lg border border-rule bg-background/70 p-3.5 space-y-1.5"
        >
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">3. Verdict</h3>
          <dl className="space-y-1">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Verdict</dt>
              <dd className="font-semibold text-right">
                {escapeInvisibleChars(statement.verdict.label)} (claim: {statement.verdict.preRegisteredClaim})
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Change &amp; 95% interval</dt>
              <dd className="font-mono font-medium text-right">
                {escapeInvisibleChars(statement.verdict.deltaAndInterval)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Pass rate</dt>
              <dd className="font-medium text-right">{escapeInvisibleChars(statement.verdict.passRateComparison)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Achieved detection chance</dt>
              <dd className="font-medium text-right">
                {escapeInvisibleChars(statement.verdict.achievedDetectionChance)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Cost per solved task</dt>
              <dd className="font-medium text-right">{escapeInvisibleChars(statement.verdict.costPerSolvedTask)}</dd>
            </div>
          </dl>
        </section>

        <section
          data-testid="value-statement-evidence-checks"
          className="rounded-lg border border-rule bg-background/70 p-3.5 space-y-1.5"
        >
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            4. Agreement, judge &amp; rollout
          </h3>
          <dl className="space-y-1">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Grader-reviewer agreement</dt>
              <dd data-testid="value-statement-faithfulness" className="font-medium text-right">
                {escapeInvisibleChars(statement.graderReviewerAgreement)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Judge version &amp; error</dt>
              <dd data-testid="value-statement-judge" className="font-medium text-right">
                {escapeInvisibleChars(statement.judge.summary)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Rollout result</dt>
              <dd data-testid="value-statement-rollout" className="font-medium text-right">
                {statement.rollout.statusLabel} — {escapeInvisibleChars(statement.rollout.detail)}
              </dd>
            </div>
          </dl>
        </section>
      </div>

      <section
        data-testid="value-statement-not-covered"
        className="rounded-lg border border-warning-line bg-warning-subtle/50 p-3.5 space-y-1.5"
      >
        <h3 className="text-xs font-semibold text-foreground">What this claim does not cover</h3>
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
        <div className="font-semibold">Sign-off</div>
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
 * - When enabled, opens a modal preview of the one-page statement with Print, Download Markdown, and Copy.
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

  const canOpen = d6.eligible && statement !== null;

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
        type="button"
        variant="outline"
        size="sm"
        disabled={!canOpen}
        title={
          !d6.rows.row2Faithful.ok && d6.rows.row1Defined.ok
            ? 'Grader-reviewer agreement (card.faithfulness) is not measured yet.'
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

      {open && statement && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Value statement export"
          data-testid="value-statement-dialog"
          className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-xl border border-border bg-card shadow-lg">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule px-5 py-3">
              <div className="text-sm font-semibold text-foreground">One-page value statement</div>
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
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Close value statement"
                  data-testid="value-statement-close-button"
                  onClick={() => setOpen(false)}
                >
                  <X className="size-4" aria-hidden="true" />
                </Button>
              </div>
            </div>
            <div className="p-5">
              <ValueStatementSheet statement={statement} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
