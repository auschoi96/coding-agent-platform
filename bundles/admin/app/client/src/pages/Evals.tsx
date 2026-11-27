import { Fragment } from 'react';
import {
  Badge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useAnalyticsQuery,
} from '@databricks/appkit-ui/react';
import { DataState, ExternalLink, Failed, Loading, Panel, Stat, StatusBadge } from '@/components/ui';
import { NO_PARAMS, useCatalogParams, useKit, useReviewQueue, workspaceLink } from '@/lib/kit';
import {
  ago,
  conclusionTone,
  count,
  firstReason,
  gateVerdict,
  groupGateRows,
  missableDrop,
  pct,
  reasonLines,
  runTiming,
  shortModel,
  signed,
  utc,
  VERDICT_LEGEND,
} from '@/lib/format';

function JobRuns() {
  const kit = useKit();
  const { data, loading, error } = useAnalyticsQuery('eval_runs', NO_PARAMS);
  return (
    <Panel
      title="Kit Job runs, last 7 days"
      description="Eval Jobs, the canary (CRON), the online review and the trial recorder. No result yet means still running."
      source="system.lakeflow.job_run_timeline and system.lakeflow.jobs (minutes behind the Jobs API)"
    >
      <DataState
        data={data}
        loading={loading}
        error={error}
        empty="No kit Job ran in the last 7 days."
        hint="Reading Job runs needs SELECT on system.lakeflow (docs/prerequisites.md)."
      >
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Job</TableHead>
                <TableHead>Run</TableHead>
                <TableHead>Trigger</TableHead>
                <TableHead>Started</TableHead>
                <TableHead>Duration</TableHead>
                <TableHead>Result</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => {
                const t = runTiming(r);
                return (
                  <TableRow key={r.run_id}>
                    <TableCell>
                      <ExternalLink href={workspaceLink(kit, `/jobs/${r.job_id}`)}>{r.job_name}</ExternalLink>
                    </TableCell>
                    <TableCell>
                      <ExternalLink href={workspaceLink(kit, `/jobs/${r.job_id}/runs/${r.run_id}`)}>
                        {r.run_id}
                      </ExternalLink>
                    </TableCell>
                    <TableCell>{r.trigger_type}</TableCell>
                    <TableCell title={utc(r.started_at)}>{ago(r.started_at)}</TableCell>
                    <TableCell title={t.note ? `last activity ${utc(r.last_seen_at)}` : undefined}>
                      {t.duration}
                    </TableCell>
                    <TableCell>
                      <StatusBadge tone={r.result_state ? conclusionTone(r.result_state) : 'neutral'}>
                        {t.state}
                      </StatusBadge>
                      {t.note && <div className="text-xs text-muted-foreground">{t.note}</div>}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </DataState>
    </Panel>
  );
}

function Gate() {
  const params = useCatalogParams();
  const { data, loading, error } = useAnalyticsQuery('gate_results', params);

  const renderRow = (
    r: NonNullable<typeof data>[number],
    armMeta?: { arm: string; isCurrent: boolean; comparisonId: string }
  ) => {
    const v = gateVerdict(r);
    const reasonTip = [v.tooltip, ...reasonLines(r.reasons)].join('\n');
    const missable = missableDrop(v.rung, r.mde);
    const primaryReason = v.tone === 'bad' ? firstReason(r.reasons) : null;
    const isGrouped = Boolean(armMeta);
    const suiteLabel = (r.suite ?? '').replace(/^suites\//, '') || '—';
    return (
      <TableRow key={r.run_id} className={isGrouped ? 'bg-muted/20' : undefined}>
        <TableCell title={utc(r.gated_at)} className={isGrouped ? 'pl-6' : undefined}>
          <div className="flex items-center gap-1.5">
            {armMeta && (
              <Badge variant={armMeta.isCurrent ? 'secondary' : 'outline'} className="whitespace-nowrap">
                {armMeta.arm}
              </Badge>
            )}
            <span>{r.run_id}</span>
          </div>
          <div className="text-xs text-muted-foreground">{ago(r.gated_at)}</div>
        </TableCell>
        <TableCell>
          {r.harness} · {shortModel(r.model)}
        </TableCell>
        <TableCell className="max-w-64 truncate" title={`${r.suite ?? ''} ${r.variant ?? ''}`.trim()}>
          {suiteLabel}
          {r.variant && <div className="text-xs text-muted-foreground truncate">{r.variant}</div>}
        </TableCell>
        <TableCell>{r.trigger === 'periodic' ? 'canary' : r.trigger}</TableCell>
        <TableCell className="text-right tabular-nums">{pct(r.pass_at_1)}</TableCell>
        <TableCell className="text-right tabular-nums">
          <div>{signed(r.delta)}</div>
          {armMeta && !armMeta.isCurrent && <div className="text-xs text-muted-foreground">vs current</div>}
        </TableCell>
        <TableCell className="text-right tabular-nums">
          {count(r.valid_trials)} · {count(r.excluded_trials)}
        </TableCell>
        <TableCell className="max-w-72" title={reasonTip}>
          <div className="flex flex-wrap items-center gap-1">
            <StatusBadge tone={v.tone}>{v.label}</StatusBadge>
            {v.costsMore && (
              <span title={v.costsMore}>
                <StatusBadge tone="warn">Costs more</StatusBadge>
              </span>
            )}
          </div>
          {missable && <div className="text-xs text-muted-foreground">{missable}</div>}
          {v.costsMore && (
            <div className="text-xs text-muted-foreground truncate" title={v.costsMore}>
              {v.costsMore}
            </div>
          )}
          {primaryReason && <div className="text-xs text-muted-foreground truncate">{primaryReason}</div>}
        </TableCell>
      </TableRow>
    );
  };

  return (
    <Panel
      title="Gate verdicts, latest 25 runs"
      description={`Advisory; each run against its baseline: the runs named for it, else the release's accepted runs, else the last 3 unflagged runs in its slot. Multi-arm comparisons are grouped together. ${VERDICT_LEGEND}`}
      source="cap_evals.harbor_gate_results (latest row per run)"
    >
      <DataState data={data} loading={loading} error={error} empty="No eval run has been gated yet.">
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Run</TableHead>
                <TableHead>Harness · model</TableHead>
                <TableHead>Suite · variant</TableHead>
                <TableHead>Trigger</TableHead>
                <TableHead className="text-right">pass@1</TableHead>
                <TableHead className="text-right">vs baseline</TableHead>
                <TableHead className="text-right">Valid · excluded</TableHead>
                <TableHead>Verdict</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {groupGateRows(rows).map((entry) =>
                entry.kind === 'single' ? (
                  renderRow(entry.row)
                ) : (
                  <Fragment key={`comp-${entry.comparisonId}`}>
                    <TableRow className="bg-muted/50 hover:bg-muted/50">
                      <TableCell colSpan={8} className="py-1.5 text-xs font-medium text-muted-foreground">
                        Comparison {entry.comparisonId} · {entry.rows.length} {entry.rows.length === 1 ? 'arm' : 'arms'}{' '}
                        (candidates judged vs current)
                      </TableCell>
                    </TableRow>
                    {entry.rows.map(({ row, arm, isCurrent }) =>
                      renderRow(row, { arm, isCurrent, comparisonId: entry.comparisonId })
                    )}
                  </Fragment>
                )
              )}
            </TableBody>
          </Table>
        )}
      </DataState>
    </Panel>
  );
}

function Integrity() {
  const params = useCatalogParams();
  const scans = useAnalyticsQuery('integrity_summary', params);
  const reviews = useReviewQueue();
  const quality = useAnalyticsQuery('quality_summary', params);
  const s = scans.data?.[0];
  const q = quality.data?.[0];
  const rv = reviews.row;
  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
      <Panel
        title="Integrity, last 7 days"
        description="A hack counts as a failed trial in the gate. Suspicious trials that passed go to review, unless network is their only finding."
        source="cap_evals.harbor_integrity (latest scan per trial), for trials that started in the last 7 days"
      >
        {scans.error ? (
          <Failed error={scans.error} />
        ) : scans.loading || !s ? (
          <Loading />
        ) : (
          <div className="grid grid-cols-2 gap-4">
            <Stat label="Trials scanned" value={count(s.trials_scanned)} />
            <Stat label="Hack" value={count(s.hack)} tone={Number(s.hack) > 0 ? 'bad' : 'good'} />
            <Stat label="Suspicious" value={count(s.suspicious)} tone={Number(s.suspicious) > 0 ? 'warn' : 'good'} />
            <Stat label="No trajectory" value={count(s.no_trajectory)} />
          </div>
        )}
      </Panel>
      <Panel
        title="Integrity review queue"
        description="Suspicious trials a person marks hack, not hack or unsure. Only the integrity reviewers can read the queue."
        source="cap_evals.integrity_review (the queue's MLflow dataset)"
      >
        {reviews.error ? (
          <Failed error={reviews.error} />
        ) : reviews.loading ? (
          <Loading />
        ) : !reviews.created || !rv ? (
          <div className="grid grid-cols-2 gap-4">
            <Stat label="Pending" value={count(0)} />
            <Stat label="All items" value={count(0)} sub="nothing queued yet, or not shared with you" />
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-4">
            <Stat label="Pending" value={count(rv.pending)} tone={Number(rv.pending) > 0 ? 'warn' : 'good'} />
            <Stat label="All items" value={count(rv.items)} sub={`newest ${ago(rv.last_added)}`} />
          </div>
        )}
      </Panel>
      <Panel
        title="Change quality, last 7 days"
        description="From-pr trials only; report only, never gates"
        source="cap_evals.harbor_quality (latest row per trial)"
      >
        {quality.error ? (
          <Failed error={quality.error} />
        ) : quality.loading || !q ? (
          <Loading />
        ) : (
          <div className="grid grid-cols-2 gap-4">
            <Stat label="Trials scored" value={count(q.trials)} />
            <Stat
              label="New high-severity findings"
              value={count(q.security_new_high)}
              tone={Number(q.security_new_high) > 0 ? 'bad' : 'good'}
            />
            <Stat label="New secrets" value={count(q.secrets_new)} tone={Number(q.secrets_new) > 0 ? 'warn' : 'good'} />
            <Stat label="Trials touching extra files" value={count(q.trials_with_extra_files)} />
          </div>
        )}
      </Panel>
    </div>
  );
}

export function EvalsPage() {
  return (
    <div className="space-y-4">
      <JobRuns />
      <Gate />
      <Integrity />
    </div>
  );
}
