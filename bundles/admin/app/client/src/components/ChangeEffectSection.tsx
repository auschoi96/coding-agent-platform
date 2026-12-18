import { useMemo, useState, type RefObject } from 'react';
import type { BenchmarkSuitesResponse } from '../../../shared/benchmark-types';
import { Link } from 'react-router';
import { Badge, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { ChevronDown, GitCommitHorizontal } from 'lucide-react';
import { EvidenceChip } from '@/components/kit/EvidenceChip';
import { DataState, SourceInfoPopover, StatusBadge, SwrBadge } from '@/components/ui';
import { useCatalogAndEnvParams, useCatalogParams } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import {
  observedWindow,
  formatSampleSizeLabel,
  formatSignedPtsOneDecimal,
  isLegacyWeightedBasis,
  isValueSuiteRole,
  LEGACY_WEIGHTED_BASIS_LABEL,
  VALUE_SUITES_ONLY,
} from '@/lib/value-headline';
import { ON_CHANGE_CROSS_TIME_CAVEAT, rowHasCrossTimeCaveat } from '../../../shared/measurement-group';
import { shouldSuppressReplayEffectFigure } from '../../../shared/mcp-replay';
import { ago, costPerPass, count, escapeInvisibleChars, gateVerdict, pct, signed, utc } from '@/lib/format';

function SampleCoverage() {
  const [report, setReport] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  async function load() {
    setLoading(true);
    try {
      const response = await fetch('/api/cc/benchmarks/suites?sampleCoverage=1', { cache: 'no-store' });
      if (!response.ok) throw new Error();
      const result = (await response.json()) as BenchmarkSuitesResponse;
      const lines = result.suites
        .filter((s) => s.profile?.suite_role === 'value')
        .map((s) => {
          const c = s.sampleCoverage;
          return (
            escapeInvisibleChars(s.suiteName) +
            ' · ' +
            (c
              ? `${c.matched} of ${c.sampled} sampled sessions in the adopted manifest, ${c.unmatched} outside it. ${c.adopted} adopted in total.`
              : 'Membership unavailable.')
          );
        });
      setReport(lines.length ? lines : ['No readable installed value manifest.']);
    } catch {
      setReport(['Sample coverage unavailable. Check access and try again.']);
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="px-5 py-3 text-xs text-muted-foreground">
      <button type="button" disabled={loading} className="text-link underline" onClick={() => void load()}>
        {loading ? 'Checking coverage…' : 'Check benchmark coverage'}
      </button>
      <p>
        All reviewed sessions from the ordinary sample across available history. The seven-day comparisons below keep
        the full sample.
      </p>
      <div role="status">
        {report.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
    </div>
  );
}

const EMPTY_MESSAGE =
  'No applied changes with before/after sessions yet. Apply a change set, let developers run sessions, and review 10 sampled sessions in MLflow (session-review) to see observed Done share and Cost per done session.';

/**
 * Kit Step 5 restyled "Change, then effect" panel on Changes:
 * - Collapsed to its one-line summary by default.
 * - Keeps all approved causal vs observed strings verbatim with >= 12px kit typography.
 */
export function ChangeEffectSection({ sectionRef }: { sectionRef?: RefObject<HTMLElement | null> } = {}) {
  const params = useCatalogParams();
  const catalogAndEnvParams = useCatalogAndEnvParams();

  const tablePresence = useSwrAnalyticsQuery('value_table_presence', params);
  const presenceReady = tablePresence.data !== null && !tablePresence.error;
  const presentTables = useMemo(
    () => new Set((tablePresence.data ?? []).map((r) => r.table_name)),
    [tablePresence.data]
  );
  const hasSessionReview = presenceReady && presentTables.has('session_review');
  const hasCiRunsChangeId = presenceReady && presentTables.has('ci_runs_change_id');

  const changeEffects = useSwrAnalyticsQuery('value_change_effects', catalogAndEnvParams, {
    autoStart: hasCiRunsChangeId,
  });
  const changeEffectsUnlinked = useSwrAnalyticsQuery('value_change_effects_unlinked', params, {
    autoStart: presenceReady && !hasCiRunsChangeId,
  });
  const activeChangeEffects = hasCiRunsChangeId ? changeEffects : changeEffectsUnlinked;
  const sessionOutcomes = useSwrAnalyticsQuery('value_session_outcomes', params, { autoStart: hasSessionReview });

  const outcomeRows = useMemo(() => {
    if (!hasSessionReview) return [];
    return sessionOutcomes.data ?? [];
  }, [hasSessionReview, sessionOutcomes.data]);

  const changeRowsWithOutcomes = useMemo(() => {
    const rows = activeChangeEffects.data ?? [];
    return rows.map((r) => {
      const deployMs = Date.parse(r.recorded_at);
      const windowMs = 7 * 24 * 60 * 60 * 1000;
      const pre = observedWindow(outcomeRows, deployMs - windowMs, deployMs);
      const post = observedWindow(outcomeRows, deployMs, deployMs + windowMs);
      const isLinkedGateRow = Boolean(r.verdict_id && r.gate_run_id && r.verdict_id === r.gate_run_id && r.verdict);
      const isCausallyLinked = isLinkedGateRow && isValueSuiteRole(r.suite_role, VALUE_SUITES_ONLY);
      const isNonValueLinked = isLinkedGateRow && !isCausallyLinked;
      return {
        ...r,
        isCausallyLinked,
        isNonValueLinked,
        preJudged: pre.judged,
        postJudged: post.judged,
        preDoneShare: pre.share,
        postDoneShare: post.share,
        preCostPerDone: pre.cost,
        postCostPerDone: post.cost,
        pre,
        post,
      };
    });
  }, [activeChangeEffects.data, outcomeRows]);

  const changeEffectsLoading =
    tablePresence.loading || activeChangeEffects.loading || (hasSessionReview && sessionOutcomes.loading);
  const panelAError =
    tablePresence.error || activeChangeEffects.error || (hasSessionReview ? sessionOutcomes.error : null);

  const evaluatedOrLive = useMemo(
    () =>
      changeRowsWithOutcomes.filter(
        (r) =>
          r.isCausallyLinked ||
          r.isNonValueLinked ||
          r.preJudged > 0 ||
          r.postJudged > 0 ||
          (r.pre_sessions ?? 0) > 0 ||
          (r.post_sessions ?? 0) > 0 ||
          (r.pre_active_devs ?? 0) > 0 ||
          (r.post_active_devs ?? 0) > 0
      ),
    [changeRowsWithOutcomes]
  );

  const summaryStatus = panelAError
    ? 'Could not load change effects'
    : changeEffectsLoading
      ? 'Loading applied change effects…'
      : changeRowsWithOutcomes.length === 0
        ? 'No applied changes with before/after sessions yet'
        : `${count(changeRowsWithOutcomes.length)} applied ${changeRowsWithOutcomes.length === 1 ? 'change' : 'changes'} (${count(evaluatedOrLive.length)} with linked eval or live session data)`;

  const renderChangeEffectTable = (rows: typeof changeRowsWithOutcomes) => (
    <div className="w-full overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow className="bg-muted/35 hover:bg-muted/35 border-rule">
            <TableHead className="pl-5 text-xs font-medium text-muted-foreground">Change</TableHead>
            <TableHead className="text-xs font-medium text-muted-foreground">
              <div className="flex flex-wrap items-center gap-1.5">
                <span>Sandbox eval</span>
                <Badge variant="outline" className="text-xs font-normal">
                  Causal · Sandbox eval
                </Badge>
              </div>
            </TableHead>
            <TableHead className="pr-5 text-xs font-medium text-muted-foreground">
              <div className="flex flex-wrap items-center gap-1.5">
                <span>Live sessions (7d before → 7d after)</span>
                <Badge variant="secondary" className="text-xs font-normal">
                  Observed · may be confounded
                </Badge>
              </div>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => {
            const v = r.isCausallyLinked
              ? gateVerdict({
                  verdict: r.verdict,
                  card_verdict: r.card_verdict,
                  card_better: r.card_better,
                  card_costs_more: r.card_costs_more,
                })
              : null;
            const planSummary = [
              r.plan_add !== null ? `+${r.plan_add}` : null,
              r.plan_change !== null ? `~${r.plan_change}` : null,
              r.plan_delete !== null ? `-${r.plan_delete}` : null,
            ]
              .filter(Boolean)
              .join(' ');
            const displayLabel = escapeInvisibleChars(r.change_id || r.target || r.workflow);
            return (
              <TableRow key={`${r.recorded_at}-${r.target}-${r.commit_sha ?? ''}`} className="border-rule">
                <TableCell className="pl-5 py-3 align-top whitespace-normal break-words max-w-[260px]">
                  <div className="font-medium text-xs text-foreground">
                    {r.change_id ? (
                      <Link
                        to={`/change-sets/${encodeURIComponent(r.change_id)}`}
                        className="text-link underline-offset-4 hover:underline"
                      >
                        {displayLabel}
                      </Link>
                    ) : (
                      displayLabel
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground mt-0.5 flex flex-wrap items-center gap-1.5">
                    <span title={utc(r.recorded_at)}>{ago(r.recorded_at)}</span>
                    {r.commit_sha && <code className="font-mono">{r.commit_sha.slice(0, 7)}</code>}
                    {planSummary && <span>({planSummary})</span>}
                  </div>
                  {r.note && <div className="text-xs text-muted-foreground mt-0.5">{escapeInvisibleChars(r.note)}</div>}
                </TableCell>
                <TableCell className="py-3 align-top whitespace-normal">
                  {r.isCausallyLinked && v ? (
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <StatusBadge tone={v.tone}>{v.label}</StatusBadge>
                        <Badge variant="outline" className="text-xs">
                          Causal · Sandbox eval (linked at approval)
                        </Badge>
                      </div>
                      <div className="text-xs text-muted-foreground flex flex-wrap gap-x-2.5 tabular-nums">
                        {!shouldSuppressReplayEffectFigure(null, null, v.rung) &&
                          (isLegacyWeightedBasis(r.pass_at_1_basis) ? (
                            <span>
                              pass@1 {pct(r.pass_at_1)} ({LEGACY_WEIGHTED_BASIS_LABEL})
                              {r.delta !== null
                                ? ` · ${formatSignedPtsOneDecimal(r.delta)} vs baseline (per-task mean)`
                                : ''}
                            </span>
                          ) : (
                            <span>
                              pass@1 {pct(r.pass_at_1)}
                              {r.delta !== null ? ` (${signed(r.delta)})` : ''}
                            </span>
                          ))}
                        <span>{formatSampleSizeLabel(r.tasks, r.valid_trials)}</span>
                        {!shouldSuppressReplayEffectFigure(null, null, v.rung) && (
                          <span>$/pass {costPerPass(r.est_list_cost_per_success)}</span>
                        )}
                      </div>
                      {rowHasCrossTimeCaveat(r) && (
                        <div
                          className="text-xs text-muted-foreground"
                          data-testid={`change-effect-cross-time-${r.gate_run_id}`}
                        >
                          {ON_CHANGE_CROSS_TIME_CAVEAT}
                        </div>
                      )}
                    </div>
                  ) : r.isNonValueLinked ? (
                    <div className="space-y-1" data-testid={`change-effect-non-value-${r.gate_run_id}`}>
                      <StatusBadge tone="neutral">
                        Non-value suite ({escapeInvisibleChars((r.suite_role ?? 'unlabelled').trim() || 'unlabelled')})
                      </StatusBadge>
                      <div className="text-xs text-muted-foreground">
                        Excluded from Value page —{' '}
                        <Link
                          to="/evals?view=evals"
                          className="text-link underline underline-offset-4 hover:opacity-80"
                        >
                          view in Evaluations
                        </Link>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <StatusBadge tone="neutral">Not evaluated</StatusBadge>
                      <div className="text-xs text-muted-foreground">
                        {hasCiRunsChangeId ? (
                          <>
                            No linked <code>verdict_id</code>
                          </>
                        ) : (
                          "Links appear after this release's Terraform stage"
                        )}
                      </div>
                    </div>
                  )}
                </TableCell>
                <TableCell className="pr-5 py-3 align-top whitespace-normal">
                  <div className="grid grid-cols-2 xl:grid-cols-4 gap-x-3 gap-y-1.5 text-xs">
                    <div>
                      <div className="text-xs text-muted-foreground">Done share</div>
                      <div className="font-medium tabular-nums text-foreground">
                        {r.preDoneShare !== null ? pct(r.preDoneShare) : '—'} →{' '}
                        {r.postDoneShare !== null ? pct(r.postDoneShare) : '—'}
                      </div>
                      <div className="text-xs text-muted-foreground tabular-nums">
                        n={r.preJudged} → {r.postJudged}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">Cost / done</div>
                      <div className="font-medium tabular-nums text-foreground">
                        {r.preCostPerDone !== null ? costPerPass(r.preCostPerDone) : 'unknown'} →{' '}
                        {r.postCostPerDone !== null ? costPerPass(r.postCostPerDone) : 'unknown'}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        Completed sessions with pricing
                        <br />
                        {r.pre.pricedDone} of {r.pre.done} priced → {r.post.pricedDone} of {r.post.done} priced. Billing
                        can lag by a day.
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">Sessions</div>
                      <div className="font-medium tabular-nums text-foreground">
                        {count(r.pre_sessions)} → {count(r.post_sessions)}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">Active devs</div>
                      <div className="font-medium tabular-nums text-foreground">
                        {count(r.pre_active_devs)} → {count(r.post_active_devs)}
                      </div>
                    </div>
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );

  return (
    <section id="change-then-effect" ref={sectionRef} data-testid="change-effect-section" className="scroll-mt-20">
      <details data-testid="change-effect-collapse" className="rounded-xl border border-border bg-card overflow-hidden">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5 text-xs text-muted-foreground hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <GitCommitHorizontal className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="text-sm font-semibold text-foreground">Change, then effect</span>
            <span className="text-xs text-muted-foreground">{summaryStatus}</span>
          </div>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </summary>
        <div className="border-t border-rule">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule px-5 py-3 bg-muted/20">
            <div className="flex flex-wrap items-center gap-2">
              <EvidenceChip level="Observed" />
              <SourceInfoPopover
                source="cap_obs.ci_runs, cap_obs.change_approvals_v1, cap_evals.harbor_gate_results, cap_obs.agent_sessions, cap_evals.session_review"
                compact
              />
            </div>
            <SwrBadge asOf={activeChangeEffects.asOf} refreshing={activeChangeEffects.refreshing} />
          </div>
          {hasSessionReview && <SampleCoverage />}
          <DataState
            data={changeRowsWithOutcomes}
            loading={changeEffectsLoading}
            warming={activeChangeEffects.warming}
            error={panelAError}
            empty={EMPTY_MESSAGE}
          >
            {(rows) => {
              const unevaluatedNoLive = rows.filter((r) => !evaluatedOrLive.includes(r));
              return (
                <div>
                  {evaluatedOrLive.length > 0 && renderChangeEffectTable(evaluatedOrLive)}
                  {unevaluatedNoLive.length > 0 && (
                    <details
                      data-testid="unevaluated-changes-collapse"
                      className={evaluatedOrLive.length > 0 ? 'border-t border-rule' : undefined}
                    >
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-5 py-3 text-xs text-muted-foreground hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
                        <span>
                          <span className="font-medium text-foreground">
                            {unevaluatedNoLive.length} {unevaluatedNoLive.length === 1 ? 'change' : 'changes'} not yet
                            evaluated
                          </span>{' '}
                          · no linked verdict and no live session data yet
                        </span>
                        <ChevronDown className="size-4 shrink-0" aria-hidden="true" />
                      </summary>
                      <div className="border-t border-rule">{renderChangeEffectTable(unevaluatedNoLive)}</div>
                    </details>
                  )}
                </div>
              );
            }}
          </DataState>
        </div>
      </details>
    </section>
  );
}
