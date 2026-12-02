import {
  Alert,
  AlertDescription,
  Badge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import { Activity, AlertTriangle, Info, Users } from 'lucide-react';
import { DataState, KpiCard, PageHeader, Panel } from '@/components/ui';
import { useCatalogParams } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import { ago, count, escapeInvisibleChars, utc } from '@/lib/format';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';

const who = (requesterType: string) => (requesterType === 'USER' ? 'developers' : 'kit service principals');

export function FleetPage() {
  const params = useCatalogParams();
  const versions = useSwrAnalyticsQuery('harness_versions', params);
  const fastSessions = useSwrAnalyticsQuery('fleet_sessions_fast', params);
  const sessions = useSwrAnalyticsQuery('sessions_7d', params);
  const sessionReporting = useSwrAnalyticsQuery('harness_session_reporting_7d', params);

  const silentHarnesses = (sessionReporting.data ?? [])
    .filter((r) => (r.requests_7d ?? 0) > 0 && (r.null_session_requests_7d ?? 0) === (r.requests_7d ?? 0))
    .map((r) => ({ harness: r.coding_agent, requests: r.requests_7d }));

  const traceRows = sessions.data;
  const fastRows = fastSessions.data;
  const hasTraceData = traceRows !== null;
  const hasFastData = fastRows !== null;
  const traceFailedWithFast = Boolean(sessions.error) && hasFastData;

  const devPrincipals = versions.data
    ? versions.data.filter((r) => r.requester_type === 'USER').reduce((sum, r) => sum + Number(r.principals ?? 0), 0)
    : null;
  const totalSessions = fastRows ? fastRows.reduce((sum, r) => sum + Number(r.sessions ?? 0), 0) : null;
  const traceByKey = new Map((traceRows ?? []).map((r) => [`${r.session_date}::${r.requester_type}`, r]));
  const flaggedSessions =
    hasTraceData && fastRows
      ? fastRows.reduce((sum, r) => {
          const traceRow = traceByKey.get(`${r.session_date}::${r.requester_type}`);
          return (
            sum +
            Number(traceRow?.looped ?? 0) +
            Number(traceRow?.touched_credentials ?? 0) +
            Number(traceRow?.tool_errors ?? 0) +
            Number(r.model_errors ?? 0)
          );
        }, 0)
      : null;

  const sessionsKpiLoading = !hasFastData && fastSessions.loading;
  const sessionsKpiWarming = !hasFastData && fastSessions.warming;
  const sessionsKpiSub = sessionsKpiWarming
    ? 'Warming the SQL warehouse…'
    : 'All developers and kit service principals';

  const flagsKpiSub =
    !hasTraceData && sessions.warming
      ? 'Warming the SQL warehouse…'
      : !hasTraceData && sessions.loading
        ? 'Loading trace flags…'
        : sessions.error
          ? 'Trace flags unavailable'
          : 'Looped, credential-touch, tool or model error flags';

  return (
    <div className="space-y-5">
      <div data-tour="fleet">
        <PageHeader title={PAGE_PLAIN_COPY.fleet.title} description={PAGE_PLAIN_COPY.fleet.subtitle} />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <KpiCard
          label="Developer principal-versions (7d)"
          value={versions.loading ? '…' : count(devPrincipals)}
          sub={versions.warming ? 'Warming the SQL warehouse…' : 'Summed across observed developer harness versions'}
          icon={<Users />}
          iconTone="primary"
          source="cap_obs.gateway_requests"
          asOf={versions.asOf}
          refreshing={versions.refreshing}
        />
        <KpiCard
          label="Agent sessions (7d)"
          value={sessionsKpiLoading ? '…' : count(totalSessions)}
          sub={sessionsKpiSub}
          icon={<Activity />}
          iconTone="good"
          source="cap_obs.gateway_requests"
          asOf={fastSessions.asOf}
          refreshing={fastSessions.refreshing}
        />
        <KpiCard
          label="Session flags (7d)"
          value={
            (!hasTraceData && sessions.loading) || (!hasFastData && fastSessions.loading) ? '…' : count(flaggedSessions)
          }
          badge={
            !hasTraceData && hasFastData && sessions.loading ? (
              <Badge variant="outline" className="text-[10px] font-normal text-muted-foreground">
                Loading trace flags…
              </Badge>
            ) : undefined
          }
          sub={flagsKpiSub}
          icon={<AlertTriangle />}
          iconTone={flaggedSessions && flaggedSessions > 0 ? 'warn' : 'good'}
          source="cap_obs.agent_sessions"
          asOf={sessions.asOf}
          refreshing={sessions.refreshing}
        />
      </div>

      {silentHarnesses.length > 0 && (
        <div className="space-y-1">
          {silentHarnesses.map((h) => (
            <p key={h.harness} className="text-xs text-muted-foreground">
              Sessions not reported by {escapeInvisibleChars(h.harness)} ({count(h.requests)} requests carry no session
              id). Requests and active developers still count.
            </p>
          ))}
        </div>
      )}

      <Panel
        title="Harness versions at the gateway, last 7 days"
        description="Developers are user rows; the probes and eval trials are the kit's service principals"
        source="cap_obs.gateway_requests (the harness's own user agent, about 25 minutes behind)"
        asOf={versions.asOf}
        refreshing={versions.refreshing}
        flush
      >
        <DataState
          data={versions.data}
          loading={versions.loading}
          warming={versions.warming}
          error={versions.error}
          empty={PAGE_PLAIN_COPY.fleet.versionsEmptyState}
        >
          {(rows) => (
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/35 hover:bg-muted/35">
                  <TableHead className="pl-4">Harness</TableHead>
                  <TableHead>Version</TableHead>
                  <TableHead>Who</TableHead>
                  <TableHead className="text-right">Principals</TableHead>
                  <TableHead className="text-right">Requests</TableHead>
                  <TableHead className="pr-4">Last seen</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={`${r.coding_agent}-${r.agent_version}-${r.requester_type}`}>
                    <TableCell className="pl-4 font-medium">{r.coding_agent}</TableCell>
                    <TableCell className="font-mono text-xs">{r.agent_version || '—'}</TableCell>
                    <TableCell className="text-muted-foreground">{who(r.requester_type)}</TableCell>
                    <TableCell className="text-right tabular-nums">{count(r.principals)}</TableCell>
                    <TableCell className="text-right tabular-nums">{count(r.requests)}</TableCell>
                    <TableCell className="pr-4 text-muted-foreground" title={utc(r.last_seen_at)}>
                      {ago(r.last_seen_at)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </DataState>
      </Panel>

      <Panel
        title="Agent sessions per day, last 7 days"
        description="Flags only, never message text: looping, touching credentials, tool and model errors"
        source="cap_obs.gateway_requests (sessions & model errors) + cap_obs.agent_sessions (trace flags)"
        asOf={fastSessions.asOf ?? sessions.asOf}
        refreshing={
          fastSessions.refreshing || sessions.refreshing || (!hasTraceData && !sessions.error && sessions.loading)
        }
        flush
      >
        <DataState
          data={fastSessions.data}
          loading={fastSessions.loading}
          warming={fastSessions.warming}
          loadingMessage="Loading 7-day gateway sessions…"
          error={fastSessions.error}
          empty={PAGE_PLAIN_COPY.fleet.sessionsEmptyState}
        >
          {(rows) => (
            <>
              {traceFailedWithFast && (
                <Alert className="mx-4 mt-3 bg-muted/35 border-border/70">
                  <AlertTriangle className="size-4 text-warning-foreground" />
                  <AlertDescription className="text-xs text-muted-foreground">
                    Trace flags couldn&apos;t load ({sessions.error}). Showing gateway session counts and model errors.
                  </AlertDescription>
                </Alert>
              )}
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/35 hover:bg-muted/35">
                    <TableHead className="pl-4">Day</TableHead>
                    <TableHead>Who</TableHead>
                    <TableHead className="text-right">Sessions</TableHead>
                    <TableHead className="text-right">Looped</TableHead>
                    <TableHead className="text-right">Touched credentials</TableHead>
                    <TableHead className="text-right">Tool errors</TableHead>
                    <TableHead className="pr-4 text-right">Model errors</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => {
                    const traceRow = traceByKey.get(`${r.session_date}::${r.requester_type}`);
                    const renderFlag = (value: number | undefined) => {
                      if (hasTraceData) return count(value ?? 0);
                      if (sessions.error) {
                        return (
                          <span className="text-destructive" title={sessions.error}>
                            Unavailable
                          </span>
                        );
                      }
                      return <span className="text-muted-foreground">loading…</span>;
                    };
                    return (
                      <TableRow key={`${r.session_date}-${r.requester_type}`}>
                        <TableCell className="pl-4 font-mono text-xs">{r.session_date}</TableCell>
                        <TableCell className="text-muted-foreground">{who(r.requester_type)}</TableCell>
                        <TableCell className="text-right font-medium tabular-nums">{count(r.sessions)}</TableCell>
                        <TableCell className="text-right tabular-nums">{renderFlag(traceRow?.looped)}</TableCell>
                        <TableCell className="text-right tabular-nums">
                          {renderFlag(traceRow?.touched_credentials)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{renderFlag(traceRow?.tool_errors)}</TableCell>
                        <TableCell className="pr-4 text-right tabular-nums">{count(r.model_errors)}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </>
          )}
        </DataState>
      </Panel>

      <Alert className="bg-muted/35 border-border/70">
        <Info className="size-4 text-muted-foreground" />
        <AlertDescription className="text-xs text-muted-foreground">
          {PAGE_PLAIN_COPY.fleet.configRefreshNote}
        </AlertDescription>
      </Alert>
    </div>
  );
}
