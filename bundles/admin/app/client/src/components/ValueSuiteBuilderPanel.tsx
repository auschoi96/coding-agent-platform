import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Alert, AlertDescription, Badge, Button } from '@databricks/appkit-ui/react';
import { AlertTriangle, Check, Compass, Copy, ExternalLink as ExternalLinkIcon } from 'lucide-react';
import { ExternalLink, Panel } from '@/components/ui';
import { ago, count, escapeInvisibleChars, utc } from '@/lib/format';
import { useCatalogParams, useJson, useKit } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import type { BundleRow } from '@/lib/types';
import {
  buildAdoptCommandHint,
  buildDrawRunNowCommand,
  buildExportRunNowCommand,
  buildPlanSuiteRunNowCommand,
  extractAdoptedValueSuites,
  resolveValueSuiteBuilderLinks,
} from '@/lib/value-suite-builder';

function CopyableCommand({ label, command, testId }: { label: string; command: string; testId: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(command).then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      });
    }
  };

  return (
    <div className="rounded-md border border-border/70 bg-muted/40 p-2 space-y-1">
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span>{label}</span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-[11px]"
          onClick={handleCopy}
          data-testid={`${testId}-copy`}
        >
          {copied ? <Check className="size-3 mr-1" /> : <Copy className="size-3 mr-1" />}
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <pre
        data-testid={testId}
        className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-foreground"
      >
        {command}
      </pre>
    </div>
  );
}

/**
 * E7-app: Guided 6-step "Build a value suite" panel on Evals (target of Value page's CTA).
 * Links and copyable commands only — zero new broker actions.
 * Surfaces read-only status from `cap_evals.value_sample_draws`, `cap_evals.session_review`
 * (only when readable OBO; link-only otherwise), and adopted `card.suite_role = 'value'` suites.
 */
export function ValueSuiteBuilderPanel() {
  const kit = useKit();
  const params = useCatalogParams();
  const bundles = useJson<BundleRow[]>('/api/cc/bundles');

  const presence = useSwrAnalyticsQuery('value_suite_builder_presence', params);
  const presenceReady = presence.data !== null && !presence.error;
  const presentTables = useMemo(() => new Set((presence.data ?? []).map((r) => r.table_name)), [presence.data]);
  const hasDrawsTable = presenceReady && presentTables.has('value_sample_draws');
  const hasSessionReview = presenceReady && presentTables.has('session_review');
  const hasGateResults = presenceReady && presentTables.has('harbor_gate_results');

  const latestDrawQuery = useSwrAnalyticsQuery('value_sample_draws_latest', params, { autoStart: hasDrawsTable });
  const reviewStatusQuery = useSwrAnalyticsQuery('value_sample_review_status', params, {
    autoStart: hasSessionReview && hasDrawsTable,
  });
  const valueSuitesQuery = useSwrAnalyticsQuery('value_work_types', params, { autoStart: hasGateResults });

  const links = resolveValueSuiteBuilderLinks(kit, bundles.data);
  const planCommand = buildPlanSuiteRunNowCommand(links.planSuiteJobId);
  const drawCommand = buildDrawRunNowCommand(links.sessionReviewJobId);
  const exportCommand = buildExportRunNowCommand(links.sessionReviewJobId);
  const adoptCommand = buildAdoptCommandHint(links.draftChangeJobId);

  const latestDraw = hasDrawsTable ? (latestDrawQuery.data?.[0] ?? null) : null;
  const drawCount = latestDraw ? Number(latestDraw.draw_count ?? 0) : 0;
  const reviewStatus =
    hasSessionReview && hasDrawsTable && !reviewStatusQuery.error ? (reviewStatusQuery.data?.[0] ?? null) : null;
  const adoptedValueSuites = useMemo(
    () => (hasGateResults ? extractAdoptedValueSuites(valueSuitesQuery.data) : []),
    [hasGateResults, valueSuitesQuery.data]
  );

  return (
    <section id="build-value-suite" data-testid="value-suite-builder-panel">
      <Panel
        title="Build a value suite"
        description="Six-step workflow to build a pre-registered value suite from a seeded random sample of your developer sessions, then filtered to offline-testable sessions with a proved task. Links and copyable commands only."
        source="cap_evals.value_sample_draws, cap_evals.session_review (when readable OBO), cap_evals.harbor_gate_results (card.suite_role = value)"
        icon={<Compass />}
        iconTone="primary"
        asOf={latestDrawQuery.asOf ?? valueSuitesQuery.asOf}
        refreshing={latestDrawQuery.refreshing || reviewStatusQuery.refreshing || valueSuitesQuery.refreshing}
      >
        <ol className="space-y-3 text-xs">
          {/* Step 1: Plan N */}
          <li data-testid="e7-step-1-plan" className="rounded-lg border border-border/75 bg-muted/20 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-foreground">1. Plan N</div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline" className="text-[10.5px]">
                  Workspace admin · cap-plan-suite
                </Badge>
                <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                  <ExternalLink href={links.planSuiteJobUrl}>
                    Open cap-plan-suite Job
                    <ExternalLinkIcon className="size-3 ml-1 inline" aria-hidden="true" />
                  </ExternalLink>
                </Button>
              </div>
            </div>
            <p className="text-muted-foreground leading-relaxed">
              Run <code className="font-mono text-foreground">cap-plan-suite</code> (or ask the{' '}
              <code className="font-mono text-foreground">kit-admin</code> skill) with{' '}
              <code className="font-mono text-foreground">target_gain</code>,{' '}
              <code className="font-mono text-foreground">margin</code>,{' '}
              <code className="font-mono text-foreground">sample_seed</code>, and explicit UTC{' '}
              <code className="font-mono text-foreground">frame_start</code>/
              <code className="font-mono text-foreground">frame_end</code> to choose target task count{' '}
              <code className="font-mono text-foreground">N</code> and your{' '}
              <code className="font-mono text-foreground">pre_registration_digest</code> before drawing sessions.
            </p>
            <CopyableCommand
              label="Copyable run-now JSON (cap-plan-suite)"
              command={planCommand}
              testId="e7-step-1-command"
            />
          </li>

          {/* Step 2: Draw */}
          <li data-testid="e7-step-2-draw" className="rounded-lg border border-border/75 bg-muted/20 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-foreground">2. Draw</div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline" className="text-[10.5px]">
                  Admin (CAN_MANAGE_RUN) · cap-session-review (mode=value_sample)
                </Badge>
                <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                  <ExternalLink href={links.sessionReviewJobUrl}>
                    Open cap-session-review Job
                    <ExternalLinkIcon className="size-3 ml-1 inline" aria-hidden="true" />
                  </ExternalLink>
                </Button>
              </div>
            </div>
            <p className="text-muted-foreground leading-relaxed">
              Run <code className="font-mono text-foreground">cap-session-review</code> with{' '}
              <code className="font-mono text-foreground">mode=value_sample</code> and explicit UTC{' '}
              <code className="font-mono text-foreground">start</code>/
              <code className="font-mono text-foreground">end</code> bounds matching Step 1&apos;s{' '}
              <code className="font-mono text-foreground">frame_start</code>/
              <code className="font-mono text-foreground">frame_end</code> (rolling{' '}
              <code className="font-mono text-foreground">hours</code> is refused in value-sample mode) to append an
              immutable draw row to <code className="font-mono text-foreground">cap_evals.value_sample_draws</code> and
              queue <code className="font-mono text-foreground">N</code> rank-ordered sessions.
            </p>
            <CopyableCommand
              label="Copyable run-now JSON (cap-session-review, mode=value_sample)"
              command={drawCommand}
              testId="e7-step-2-command"
            />
            <div
              data-testid="e7-step-2-status"
              className="rounded-md border border-border/60 bg-background/80 px-2.5 py-2 text-[11px] text-muted-foreground space-y-1.5"
            >
              {latestDraw ? (
                <>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-medium text-foreground">Latest draw:</span>
                    <span className="font-mono text-foreground">{escapeInvisibleChars(latestDraw.suite_name)}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      seed <code className="font-mono text-foreground">{escapeInvisibleChars(latestDraw.seed)}</code>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {count(latestDraw.sampled_n)}/{count(latestDraw.requested_n)} sampled (
                      {count(latestDraw.eligible_n)} eligible)
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {count(drawCount)} {drawCount === 1 ? 'draw' : 'draws'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span title={utc(latestDraw.drawn_at)}>{ago(latestDraw.drawn_at)}</span>
                  </div>
                  {drawCount > 1 && (
                    <Alert
                      data-testid="e7-step-2-redraw-warning"
                      className="border-warning/50 bg-warning/10 py-1.5 px-2.5"
                    >
                      <AlertTriangle className="size-3.5 text-warning-foreground" aria-hidden="true" />
                      <AlertDescription className="text-[11px] text-warning-foreground">
                        {count(drawCount)} draws recorded for {escapeInvisibleChars(latestDraw.suite_name)} — multiple
                        draws inflate false-positive risk and trigger a warning on the gate card.
                      </AlertDescription>
                    </Alert>
                  )}
                </>
              ) : (
                <span>
                  No value-sample draw recorded yet in <code className="font-mono">value_sample_draws</code> (or not
                  shared with you).
                </span>
              )}
            </div>
          </li>

          {/* Step 3: Label */}
          <li data-testid="e7-step-3-label" className="rounded-lg border border-border/75 bg-muted/20 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-foreground">3. Label</div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline" className="text-[10.5px]">
                  Reviewer (session_reviewers) · MLflow Review Queue
                </Badge>
                <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                  <ExternalLink href={links.evalExperimentUrl}>
                    Open session-review queue (cap-evals)
                    <ExternalLinkIcon className="size-3 ml-1 inline" aria-hidden="true" />
                  </ExternalLink>
                </Button>
              </div>
            </div>
            <p className="text-muted-foreground leading-relaxed">
              Open experiment <code className="font-mono text-foreground">cap-evals</code> → Review Queues →{' '}
              <code className="font-mono text-foreground">session-review</code> and label each drawn session&apos;s{' '}
              <code className="font-mono text-foreground">offline_testable</code> (yes / no / unsure) and outcome. Plan
              for about 1–2 min per session.
            </p>
            <div
              data-testid="e7-step-3-status"
              className="rounded-md border border-border/60 bg-background/80 px-2.5 py-1.5 text-[11px] text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1"
            >
              {reviewStatus ? (
                <>
                  <span className="font-medium text-foreground">Review queue status:</span>
                  <span>{count(reviewStatus.labelled)} labelled</span>
                  <span aria-hidden="true">·</span>
                  <span>{count(reviewStatus.unlabelled)} unlabelled</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {count(reviewStatus.offline_testable_yes)} offline-testable (of {count(reviewStatus.total_drawn)}{' '}
                    drawn)
                  </span>
                </>
              ) : (
                <>
                  <span className="font-medium text-foreground">Review queue status:</span>
                  <span>
                    {!hasSessionReview || !hasDrawsTable || reviewStatusQuery.error
                      ? 'not readable by you'
                      : 'no drawn sessions recorded yet'}
                  </span>
                </>
              )}
            </div>
          </li>

          {/* Step 4: Export + generate + prove + scan */}
          <li data-testid="e7-step-4-generate" className="rounded-lg border border-border/75 bg-muted/20 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-foreground">4. Export + generate + prove + scan</div>
              <Badge variant="outline" className="text-[10.5px]">
                Admin · cap-session-review (mode=value_export) + cap-benchmark-generate
              </Badge>
            </div>
            <div
              data-testid="e7-step-4a-export"
              className="rounded-md border border-border/60 bg-background/80 px-2.5 py-2 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  4a. Export ranked manifest (cap-session-review, mode=value_export)
                </span>
                <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                  <ExternalLink href={links.sessionReviewJobUrl}>
                    Open cap-session-review Job
                    <ExternalLinkIcon className="size-3 ml-1 inline" aria-hidden="true" />
                  </ExternalLink>
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground">
                Run <code className="font-mono text-foreground">cap-session-review</code> with{' '}
                <code className="font-mono text-foreground">mode=value_export</code> once every drawn session is
                labelled (refuses while unlabelled drawn sessions remain) to write{' '}
                <code className="font-mono">benchmark_sessions/value_exports/&lt;name&gt;/ranked_manifest.json</code> in
                strict seeded <code className="font-mono">sample_rank</code> order.
              </p>
              <CopyableCommand
                label="Copyable run-now JSON (cap-session-review, mode=value_export)"
                command={exportCommand}
                testId="e7-step-4a-command"
              />
            </div>
            <div
              data-testid="e7-step-4b-generate"
              className="rounded-md border border-border/60 bg-background/80 px-2.5 py-2 flex flex-wrap items-center justify-between gap-2"
            >
              <div className="space-y-0.5">
                <div className="font-medium text-foreground">4b. Generate, 3-point prove &amp; E2 secret/PII scan</div>
                <p className="text-[11px] text-muted-foreground">
                  Run <code className="font-mono text-foreground">cap-benchmark-generate</code> per ranked example (also
                  available in the Benchmarks wizard) to write proved tasks (oracle=1, nop=0, E2 scan clean).
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                  <ExternalLink href={links.benchmarkGenerateJobUrl}>
                    Open cap-benchmark-generate Job
                    <ExternalLinkIcon className="size-3 ml-1 inline" aria-hidden="true" />
                  </ExternalLink>
                </Button>
                <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                  <Link to="/evals?view=benchmarks&tab=create" data-testid="e7-step-4b-benchmarks-link">
                    Open Benchmarks (Create from sessions)
                  </Link>
                </Button>
              </div>
            </div>
          </li>

          {/* Step 5: Adopt */}
          <li data-testid="e7-step-5-adopt" className="rounded-lg border border-border/75 bg-muted/20 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-foreground">5. Adopt</div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline" className="text-[10.5px]">
                  Admin → Approver · cap-draft-change (adopt)
                </Badge>
                <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                  <ExternalLink href={links.draftChangeJobUrl}>
                    Open cap-draft-change Job
                    <ExternalLinkIcon className="size-3 ml-1 inline" aria-hidden="true" />
                  </ExternalLink>
                </Button>
                <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                  <Link to="/changes" data-testid="e7-step-5-changes-link">
                    Review approvals (/changes)
                  </Link>
                </Button>
                <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                  <Link to="/change-sets" data-testid="e7-step-5-change-sets-link">
                    Approve on Change sets (/change-sets)
                  </Link>
                </Button>
              </div>
            </div>
            <p className="text-muted-foreground leading-relaxed">
              Create a change set to register this value suite and its sampling profile (passing{' '}
              <code className="font-mono text-foreground">value_export_path</code>,{' '}
              <code className="font-mono text-foreground">value_plan_path</code>, and{' '}
              <code className="font-mono text-foreground">overwrite_task=true</code> when re-adopting after calibration
              so the suite carries <code className="font-mono text-foreground">suite_role: value</code>), then review,
              approve, and apply it in Change sets.
            </p>
            <CopyableCommand
              label="Copyable run-now JSON (cap-draft-change, action=adopt)"
              command={adoptCommand}
              testId="e7-step-5-command"
            />
            <div
              data-testid="e7-step-5-status"
              className="rounded-md border border-border/60 bg-background/80 px-2.5 py-2 text-[11px] text-muted-foreground"
            >
              {adoptedValueSuites.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground">
                    Adopted suites with <code className="font-mono">card.suite_role = value</code> (
                    {adoptedValueSuites.length}):
                  </span>
                  {adoptedValueSuites.map((s) => (
                    <Badge key={s.suite} variant="secondary" className="font-mono text-[10.5px]">
                      {escapeInvisibleChars(s.suite.replace(/^suites\//, ''))}
                      {s.sampleSeed ? ` · seed ${escapeInvisibleChars(s.sampleSeed)}` : ''}
                    </Badge>
                  ))}
                </div>
              ) : (
                <span>
                  No gated suite with <code className="font-mono">card.suite_role = value</code> recorded yet.
                </span>
              )}
            </div>
          </li>

          {/* Step 6: First run */}
          <li
            data-testid="e7-step-6-first-run"
            className="rounded-lg border border-border/75 bg-muted/20 p-3 space-y-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-foreground">6. First run</div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline" className="text-[10.5px]">
                  Admin / cap-benchmark-runners · Measure it first or cap-harbor-regression
                </Badge>
                <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                  <Link to="/parts" data-testid="e7-step-6-measure-link">
                    Measure it first (/parts)
                  </Link>
                </Button>
                <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                  <ExternalLink href={links.harborRegressionJobUrl}>
                    Open cap-harbor-regression Job
                    <ExternalLinkIcon className="size-3 ml-1 inline" aria-hidden="true" />
                  </ExternalLink>
                </Button>
              </div>
            </div>
            <p className="text-muted-foreground leading-relaxed">
              Launch <strong className="text-foreground">Measure it first</strong> (or{' '}
              <code className="font-mono text-foreground">cap-harbor-regression</code> with{' '}
              <code className="font-mono text-foreground">suite_role=value</code> and{' '}
              <code className="font-mono text-foreground">launch_mode=measure_first</code>). Once gated, the Value page
              populates automatically.
            </p>
          </li>
        </ol>
      </Panel>
    </section>
  );
}
