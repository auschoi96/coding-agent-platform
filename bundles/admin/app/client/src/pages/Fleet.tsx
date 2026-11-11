import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useAnalyticsQuery,
} from '@databricks/appkit-ui/react';
import { DataState, Panel } from '@/components/ui';
import { useCatalogParams } from '@/lib/kit';
import { ago, count, utc } from '@/lib/format';

const who = (requesterType: string) => (requesterType === 'USER' ? 'developers' : 'kit service principals');

function Versions() {
  const params = useCatalogParams();
  const { data, loading, error } = useAnalyticsQuery('harness_versions', params);
  return (
    <Panel
      title="Harness versions at the gateway, last 7 days"
      description="Developers are user rows; the probes and eval trials are the kit's service principals"
      source="cap_obs.gateway_requests (the harness's own user agent, about 25 minutes behind)"
    >
      <DataState data={data} loading={loading} error={error} empty="No gateway traffic in the last 7 days.">
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Harness</TableHead>
                <TableHead>Version</TableHead>
                <TableHead>Who</TableHead>
                <TableHead className="text-right">Principals</TableHead>
                <TableHead className="text-right">Requests</TableHead>
                <TableHead>Last seen</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={`${r.coding_agent}-${r.agent_version}-${r.requester_type}`}>
                  <TableCell className="font-medium">{r.coding_agent}</TableCell>
                  <TableCell>{r.agent_version || '—'}</TableCell>
                  <TableCell>{who(r.requester_type)}</TableCell>
                  <TableCell className="text-right tabular-nums">{count(r.principals)}</TableCell>
                  <TableCell className="text-right tabular-nums">{count(r.requests)}</TableCell>
                  <TableCell title={utc(r.last_seen_at)}>{ago(r.last_seen_at)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </DataState>
    </Panel>
  );
}

function Sessions() {
  const params = useCatalogParams();
  const { data, loading, error } = useAnalyticsQuery('sessions_7d', params);
  return (
    <Panel
      title="Agent sessions per day, last 7 days"
      description="Flags only, never message text: looping, touching credentials, tool and model errors"
      source="cap_obs.agent_sessions (from the unified trace table joined to gateway usage)"
    >
      <DataState data={data} loading={loading} error={error} empty="No agent session in the last 7 days.">
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Day</TableHead>
                <TableHead>Who</TableHead>
                <TableHead className="text-right">Sessions</TableHead>
                <TableHead className="text-right">Looped</TableHead>
                <TableHead className="text-right">Touched credentials</TableHead>
                <TableHead className="text-right">Tool errors</TableHead>
                <TableHead className="text-right">Model errors</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={`${r.session_date}-${r.requester_type}`}>
                  <TableCell>{r.session_date}</TableCell>
                  <TableCell>{who(r.requester_type)}</TableCell>
                  <TableCell className="text-right tabular-nums">{count(r.sessions)}</TableCell>
                  <TableCell className="text-right tabular-nums">{count(r.looped)}</TableCell>
                  <TableCell className="text-right tabular-nums">{count(r.touched_credentials)}</TableCell>
                  <TableCell className="text-right tabular-nums">{count(r.tool_errors)}</TableCell>
                  <TableCell className="text-right tabular-nums">{count(r.model_errors)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </DataState>
    </Panel>
  );
}

export function FleetPage() {
  return (
    <div className="space-y-4">
      <Versions />
      <Sessions />
      <p className="text-xs text-muted-foreground">
        Not visible from Databricks: which config revision or policy tier each machine has. A published config reaches a
        machine only at its next ug configure (gap 65).
      </p>
    </div>
  );
}
