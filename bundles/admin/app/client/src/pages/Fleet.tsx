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
import { CompactEmptySection, DataState, KpiCard, PageHeader, Panel } from '@/components/ui';
import { useCatalogParams } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import { ago, count, escapeInvisibleChars, utc } from '@/lib/format';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';

const who = (requesterType: string) => (requesterType === 'USER' ? 'developers' : 'kit service principals');

interface ActiveHarnessEntry {
  codingAgent: string;
  agents: number;
  requests: number;
  nullSessionRequests: number;
}

interface ActiveRequesterRow {
  requester: string;
  requesterType: string;
  totalAgents: number;
  totalRequests: number;
  hasUnreportedSessions: boolean;
  lastSeenAt: string;
  harnesses: ActiveHarnessEntry[];
}

function aggregateActiveRequesters(
  rows: ReadonlyArray<{
    requester: string;
    requester_type: string;
    coding_agent: string;
    agents: number;
    requests: number;
    null_session_requests: number;
    last_seen_at: string;
  }>
): ActiveRequesterRow[] {
  const byKey = new Map<string, ActiveRequesterRow>();
  for (const r of rows) {
    const key = `${r.requester}::${r.requester_type}`;
    const agents = r.agents ?? 0;
    const requests = r.requests ?? 0;
    const nullReqs = r.null_session_requests ?? 0;
    const unreported = agents === 0 && nullReqs > 0;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        requester: r.requester,
        requesterType: r.requester_type,
        totalAgents: agents,
        totalRequests: requests,
        hasUnreportedSessions: unreported,
        lastSeenAt: r.last_seen_at,
        harnesses: [
          {
            codingAgent: r.coding_agent,
            agents,
            requests,
            nullSessionRequests: nullReqs,
          },
        ],
      });
    } else {
      existing.totalAgents += agents;
      existing.totalRequests += requests;
      if (unreported) existing.hasUnreportedSessions = true;
      if (r.last_seen_at && (!existing.lastSeenAt || r.last_seen_at > existing.lastSeenAt)) {
        existing.lastSeenAt = r.last_seen_at;
      }
      existing.harnesses.push({
        codingAgent: r.coding_agent,
        agents,
        requests,
        nullSessionRequests: nullReqs,
      });
    }
  }
  const out = Array.from(byKey.values());
  for (const row of out) {
    row.harnesses.sort(
      (a, b) => b.agents - a.agents || b.requests - a.requests || a.codingAgent.localeCompare(b.codingAgent)
    );
  }
  out.sort((a, b) => {
    const aRank = a.requesterType === 'USER' ? 0 : 1;
    const bRank = b.requesterType === 'USER' ? 0 : 1;
    return (
      aRank - bRank ||
      b.totalAgents - a.totalAgents ||
      b.totalRequests - a.totalRequests ||
      a.requester.localeCompare(b.requester)
    );
  });
  return out;
}

function formatByHarness(harnesses: readonly ActiveHarnessEntry[]): string {
  return harnesses
    .map((h) => {
      const name = escapeInvisibleChars(h.codingAgent);
      if (h.agents === 0 && h.nullSessionRequests > 0) {
        return `${name} (sessions not reported)`;
      }
      if (h.nullSessionRequests > 0) {
        return `${name} ${count(h.agents)} (+ untagged)`;
      }
      return `${name} ${count(h.agents)}`;
    })
    .join(', ');
}

export function FleetPage() {
  const params = useCatalogParams();
  const active1h = useSwrAnalyticsQuery('fleet_active_1h', params);
  const versions = useSwrAnalyticsQuery('harness_versions', params);
  const fastSessions = useSwrAnalyticsQuery('fleet_sessions_fast', params);
  const sessions = useSwrAnalyticsQuery('sessions_7d', params);
  const sessionReporting = useSwrAnalyticsQuery('harness_session_reporting_7d', params);

  const activeRequesters = active1h.data ? aggregateActiveRequesters(active1h.data) : null;
  const activeUsersCount = activeRequesters ? activeRequesters.filter((r) => r.requesterType === 'USER').length : 0;
  const activeSpsCount = activeRequesters ? activeRequesters.filter((r) => r.requesterType !== 'USER').length : 0;
  const activeReportedAgents = activeRequesters ? activeRequesters.reduce((sum, r) => sum + r.totalAgents, 0) : 0;

  const silentHarnesses = (sessionReporting.data ?? [])
    .filter((r) => (r.requests_7d ?? 0) > 0 && (r.null_session_requests_7d ?? 0) === (r.requests_7d ?? 0))
    .map((r) => ({ harness: r.coding_agent, requests: r.requests_7d }));

  const traceRows = sessions.data;
  const fastRows = fastSessions.data;
  const hasTraceData = traceRows !== null;
  const hasFastData = fastRows !== null;
  const traceFailedWithFast = Boolean(sessions.error) && hasFastData;

  const devPrincipals = versions.data
    ? versions.data.filter((r) => r.requester_type === 'USER').reduce((sum, r) => sum + (r.principals ?? 0), 0)
    : null;
  const totalSessions = fastRows ? fastRows.reduce((sum, r) => sum + (r.sessions ?? 0), 0) : null;
  const traceByKey = new Map((traceRows ?? []).map((r) => [`${r.session_date}::${r.requester_type}`, r]));
  const flaggedSessions =
    hasTraceData && fastRows
      ? fastRows.reduce((sum, r) => {
          const traceRow = traceByKey.get(`${r.session_date}::${r.requester_type}`);
          return (
            sum +
            (traceRow?.looped ?? 0) +
            (traceRow?.touched_credentials ?? 0) +
            (traceRow?.tool_errors ?? 0) +
            (r.model_errors ?? 0)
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

      {!active1h.loading &&
      !active1h.warming &&
      !active1h.error &&
      activeRequesters !== null &&
      activeRequesters.length === 0 ? (
        <CompactEmptySection
          testId="fleet-empty-active-1h"
          title="Active in the last hour (as of ~25 min ago)"
          message="No gateway requests recorded in the last hour (usage rows arrive ~20–25 minutes behind)."
        />
      ) : (
        <Panel
          title="Active in the last hour (as of ~25 min ago)"
          description="Distinct agent sessions per user and service principal across a 60-minute window ending ~25 minutes ago. Gateway usage rows arrive 20 to 25 minutes behind; names are as reported by the gateway (no prompts)."
          source="cap_obs.gateway_requests (gateway lag ~20–25 min; cached 5 min)"
          icon={<Activity />}
          iconTone="primary"
          action={
            activeRequesters && activeRequesters.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <Badge variant="secondary" className="tabular-nums">
                  {count(activeUsersCount)} {activeUsersCount === 1 ? 'user' : 'users'}
                </Badge>
                {activeSpsCount > 0 && (
                  <Badge variant="outline" className="tabular-nums">
                    {count(activeSpsCount)} {activeSpsCount === 1 ? 'service principal' : 'service principals'}
                  </Badge>
                )}
                <Badge variant="outline" className="tabular-nums">
                  {count(activeReportedAgents)} {activeReportedAgents === 1 ? 'reported agent' : 'reported agents'}
                </Badge>
              </div>
            ) : undefined
          }
          asOf={active1h.asOf}
          refreshing={active1h.refreshing}
          flush
        >
          <DataState
            data={activeRequesters}
            loading={active1h.loading}
            warming={active1h.warming}
            loadingMessage="Loading active users from the last hour…"
            error={active1h.error}
            empty="No gateway requests recorded in the last hour (usage rows arrive ~20–25 minutes behind)."
          >
            {(rows) => (
              <Table data-testid="fleet-active-1h-table">
                <TableHeader>
                  <TableRow className="bg-muted/35 hover:bg-muted/35">
                    <TableHead className="pl-4">Who</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead className="text-right">Agents</TableHead>
                    <TableHead>By harness</TableHead>
                    <TableHead className="text-right">Requests</TableHead>
                    <TableHead className="pr-4">Last seen</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={`${r.requester}-${r.requesterType}`}>
                      <TableCell className="pl-4 font-mono text-xs font-medium">
                        {escapeInvisibleChars(r.requester)}
                      </TableCell>
                      <TableCell>
                        <Badge variant={r.requesterType === 'USER' ? 'secondary' : 'outline'}>
                          {r.requesterType === 'USER' ? 'Developer' : 'Service principal'}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right tabular-nums font-medium">
                        {r.totalAgents === 0 && r.hasUnreportedSessions ? (
                          <span className="font-normal text-muted-foreground">sessions not reported</span>
                        ) : r.hasUnreportedSessions ? (
                          <span title="Excludes harnesses that do not report session ids">{count(r.totalAgents)}+</span>
                        ) : (
                          count(r.totalAgents)
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">{formatByHarness(r.harnesses)}</TableCell>
                      <TableCell className="text-right tabular-nums">{count(r.totalRequests)}</TableCell>
                      <TableCell className="pr-4 text-muted-foreground" title={utc(r.lastSeenAt)}>
                        {ago(r.lastSeenAt)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </DataState>
        </Panel>
      )}

      {!versions.loading &&
      !versions.warming &&
      !versions.error &&
      versions.data !== null &&
      versions.data.length === 0 ? (
        <CompactEmptySection
          testId="fleet-empty-versions"
          title="Harness versions at the gateway, last 7 days"
          message={PAGE_PLAIN_COPY.fleet.versionsEmptyState}
        />
      ) : (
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
      )}

      {!fastSessions.loading &&
      !fastSessions.warming &&
      !fastSessions.error &&
      fastSessions.data !== null &&
      fastSessions.data.length === 0 ? (
        <CompactEmptySection
          testId="fleet-empty-sessions"
          title="Agent sessions per day, last 7 days"
          message={PAGE_PLAIN_COPY.fleet.sessionsEmptyState}
        />
      ) : (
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
                      Trace flags couldn&apos;t load ({sessions.error}). Showing gateway session counts and model
                      errors.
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
      )}

      <Alert className="bg-muted/35 border-border/70">
        <Info className="size-4 text-muted-foreground" />
        <AlertDescription className="text-xs text-muted-foreground">
          {PAGE_PLAIN_COPY.fleet.configRefreshNote}
        </AlertDescription>
      </Alert>
    </div>
  );
}
