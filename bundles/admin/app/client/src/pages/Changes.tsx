import { useMemo } from 'react';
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
import { DataState, ExternalLink, Panel, StatusBadge } from '@/components/ui';
import { useCatalogParams, useJson } from '@/lib/kit';
import type { ConfigView } from '@/lib/types';
import { ago, count, expiryTone, utc } from '@/lib/format';

interface Change {
  at: string;
  kind: string;
  what: string;
  detail: string;
  url: string | null;
}

function Timeline() {
  const params = useCatalogParams();
  const { data, loading, error } = useAnalyticsQuery('changes', params);
  const config = useJson<ConfigView | null>('/api/cc/config');
  const rows = useMemo<Change[] | null>(() => {
    if (!data) return null;
    const all: Change[] = data.map((r) => ({ at: r.at, kind: r.kind, what: r.what, detail: r.detail, url: r.url }));
    if (config.data?.updateTime) {
      all.push({
        at: config.data.updateTime,
        kind: 'config',
        what: 'coding-agent config',
        detail: `published (spec version ${config.data.specVersion ?? '—'}, by user ID ${config.data.updatedUserId ?? '—'})`,
        url: null,
      });
    }
    return all.sort((a, b) => b.at.localeCompare(a.at));
  }, [data, config.data]);
  return (
    <Panel
      title="What changed, newest first"
      description="Deploys and applies (merges to main and manual runs), secrets recorded at mint, and the last config publish"
      source="cap_obs.ci_runs, cap_obs.secret_expiry, the coding-agent config API. Config and grant edits aren't in the audit log (gap 29)."
    >
      <DataState data={rows} loading={loading} error={error} empty="Nothing recorded yet.">
        {(items) => (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>What</TableHead>
                <TableHead>Detail</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((c) => (
                <TableRow key={`${c.at}-${c.kind}-${c.what}`}>
                  <TableCell title={utc(c.at)}>{ago(c.at)}</TableCell>
                  <TableCell>
                    <Badge variant="outline">{c.kind}</Badge>
                  </TableCell>
                  <TableCell className="font-medium">{c.what}</TableCell>
                  <TableCell>
                    <ExternalLink href={c.url}>{c.detail}</ExternalLink>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </DataState>
    </Panel>
  );
}

function Secrets() {
  const params = useCatalogParams();
  const { data, loading, error } = useAnalyticsQuery('secret_expiry', params);
  return (
    <Panel
      title="Every recorded service-principal secret"
      description="The table can't tell whether an older secret was deleted; the newest per principal is the one to watch"
      source="cap_obs.secret_expiry (IDs and expiry only, never a secret value)"
    >
      <DataState data={data} loading={loading} error={error} empty="No secret recorded yet (quickstart section 9).">
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Principal</TableHead>
                <TableHead>Secret ID</TableHead>
                <TableHead>Expires</TableHead>
                <TableHead>Recorded</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.secret_id}>
                  <TableCell className="font-medium">
                    {r.principal_name}
                    {String(r.newest) === 'true' && (
                      <Badge variant="secondary" className="ml-2">
                        newest
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="font-mono text-xs">{r.secret_id.slice(0, 12)}…</TableCell>
                  <TableCell>
                    <StatusBadge tone={expiryTone(r.days_left)}>
                      {utc(r.expire_time).slice(0, 10)} ({count(r.days_left)} days)
                    </StatusBadge>
                  </TableCell>
                  <TableCell title={utc(r.checked_at)}>{ago(r.checked_at)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </DataState>
    </Panel>
  );
}

export function ChangesPage() {
  return (
    <div className="space-y-4">
      <Timeline />
      <Secrets />
    </div>
  );
}
