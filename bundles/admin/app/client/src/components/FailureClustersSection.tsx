import { useMemo } from 'react';
import { Link } from 'react-router';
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
import { AlertTriangle } from 'lucide-react';
import { CompactEmptySection, DataState, Panel } from '@/components/ui';
import { SessionReviewAuditTable } from '@/components/Wp38AuditPanels';
import { useCatalogParams } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import { ago, count, escapeInvisibleChars, sanitizeClusterParam } from '@/lib/format';
import type { SessionReviewAuditInput } from '@/lib/wp38-display';

const EMPTY_MESSAGE =
  'No flagged failure clusters yet. Enable cap-session-review once pilot sessions are running to surface loops, tool errors, and credential touches with one-click benchmark creation.';

/**
 * Existing "Where agents struggle" panel relocated from Home to Evals (R2),
 * keeping its approved copy and states until Step 7 restyles Evals.
 */
export function FailureClustersSection({
  reviewAudit,
}: {
  reviewAudit?: SessionReviewAuditInput | null;
} = {}) {
  const params = useCatalogParams();

  const tablePresence = useSwrAnalyticsQuery('value_table_presence', params);
  const presenceReady = tablePresence.data !== null && !tablePresence.error;
  const presentTables = useMemo(
    () => new Set((tablePresence.data ?? []).map((r) => r.table_name)),
    [tablePresence.data]
  );
  const hasSessionReview = presenceReady && presentTables.has('session_review');

  const failureClusters = useSwrAnalyticsQuery('session_failure_clusters', params, { autoStart: hasSessionReview });
  const failureClustersLoading = tablePresence.loading || (hasSessionReview && failureClusters.loading);
  const failureClustersEffectiveError = tablePresence.error || (hasSessionReview ? failureClusters.error : null);
  const failureClustersEffectiveData = presenceReady && !hasSessionReview ? [] : failureClusters.data;
  const struggleIsEmpty =
    !failureClustersLoading &&
    !failureClusters.warming &&
    !failureClustersEffectiveError &&
    (failureClustersEffectiveData?.length ?? 0) === 0;

  return (
    <section id="where-agents-struggle" data-testid="failure-clusters-section">
      {struggleIsEmpty ? (
        <CompactEmptySection testId="value-empty-struggle" title="Where agents struggle" message={EMPTY_MESSAGE} />
      ) : (
        <Panel
          title="Where agents struggle"
          description="Deterministic failure clusters from reviewed sessions — convert any cluster into a regression benchmark."
          source="cap_evals.session_review"
          icon={<AlertTriangle />}
          iconTone="warn"
          asOf={failureClusters.asOf}
          refreshing={failureClusters.refreshing}
          flush
        >
          <DataState
            data={failureClustersEffectiveData?.slice(0, 8) ?? null}
            loading={failureClustersLoading}
            warming={failureClusters.warming}
            error={failureClustersEffectiveError}
            empty={EMPTY_MESSAGE}
          >
            {(rows) => (
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/35 hover:bg-muted/35">
                    <TableHead className="pl-4">Signal</TableHead>
                    <TableHead>Harness</TableHead>
                    <TableHead>Tools</TableHead>
                    <TableHead className="text-right">Sessions</TableHead>
                    <TableHead className="pr-4 text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((c) => {
                    const safeRule = escapeInvisibleChars(c.rule);
                    const safeHarness = escapeInvisibleChars(c.harness);
                    const safeSig = escapeInvisibleChars(c.tool_signature);
                    const safeRuleParam = sanitizeClusterParam(c.rule);
                    const safeHarnessParam = sanitizeClusterParam(c.harness);
                    const wizardUrl = safeRuleParam
                      ? `/benchmarks?rule=${encodeURIComponent(safeRuleParam)}${
                          safeHarnessParam ? `&harness=${encodeURIComponent(safeHarnessParam)}` : ''
                        }`
                      : '/benchmarks';
                    return (
                      <TableRow key={`${c.rule}::${c.harness}::${c.tool_signature}`}>
                        <TableCell className="pl-4">
                          <Badge variant="outline" className="font-mono text-[11px]">
                            {safeRule}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs">
                          <Badge variant="secondary" className="text-[11px]">
                            {safeHarness}
                          </Badge>
                        </TableCell>
                        <TableCell className="font-mono text-[11px] text-muted-foreground max-w-44 truncate">
                          {safeSig}
                        </TableCell>
                        <TableCell className="text-right text-xs tabular-nums">
                          <div className="font-medium">{count(c.session_count)}</div>
                          <div className="text-[10px] text-muted-foreground">{ago(c.latest_at)}</div>
                        </TableCell>
                        <TableCell className="pr-4 text-right">
                          <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                            <Link to={wizardUrl}>Turn into a benchmark</Link>
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </DataState>
        </Panel>
      )}
      {reviewAudit && (
        <div className="mt-3">
          <SessionReviewAuditTable audit={reviewAudit} />
        </div>
      )}
    </section>
  );
}
