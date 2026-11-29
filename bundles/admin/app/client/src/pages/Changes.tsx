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
import { DataState, ExternalLink, PageHeader, Panel, StatusBadge } from '@/components/ui';
import { useCatalogParams, useJson } from '@/lib/kit';
import type { ConfigView } from '@/lib/types';
import { ago, count, expiryTone, utc } from '@/lib/format';
import { cn } from '@/lib/utils';

interface Change {
  at: string;
  kind: string;
  what: string;
  detail: string;
  url: string | null;
}

const kindBadgeClass = (kind: string) => {
  if (kind === 'deploy' || kind === 'apply') return 'bg-primary/10 text-primary border-primary/25';
  if (kind === 'secret') return 'bg-warning/15 text-warning-foreground border-warning/35';
  return 'bg-secondary text-secondary-foreground border-border';
};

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
      flush
    >
      <DataState data={rows} loading={loading} error={error} empty="Nothing recorded yet.">
        {(items) => (
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/35 hover:bg-muted/35">
                <TableHead className="pl-4">When</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>What</TableHead>
                <TableHead className="pr-4">Detail</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((c) => (
                <TableRow key={`${c.at}-${c.kind}-${c.what}`}>
                  <TableCell className="pl-4 text-muted-foreground whitespace-nowrap" title={utc(c.at)}>
                    {ago(c.at)}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className={cn('rounded-full', kindBadgeClass(c.kind))}>
                      {c.kind}
                    </Badge>
                  </TableCell>
                  <TableCell className="font-medium">{c.what}</TableCell>
                  <TableCell className="pr-4 whitespace-normal break-words">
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
      flush
    >
      <DataState data={data} loading={loading} error={error} empty="No secret recorded yet (quickstart section 9).">
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/35 hover:bg-muted/35">
                <TableHead className="pl-4">Principal</TableHead>
                <TableHead>Secret ID</TableHead>
                <TableHead>Expires</TableHead>
                <TableHead className="pr-4">Recorded</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => {
                const isNewest = String(r.newest) === 'true';
                return (
                  <TableRow key={r.secret_id} className={isNewest ? undefined : 'text-muted-foreground'}>
                    <TableCell className={cn('pl-4', isNewest ? 'font-medium text-foreground' : 'font-normal')}>
                      {r.principal_name}
                      {isNewest && (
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
                    <TableCell className="pr-4 text-muted-foreground" title={utc(r.checked_at)}>
                      {ago(r.checked_at)}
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

export function ChangesPage() {
  return (
    <div className="space-y-5">
      <PageHeader
        title="Changes"
        description="Audit timeline of deploys, config publishes, and every recorded service-principal secret."
      />
      <Timeline />
      <Secrets />
    </div>
  );
}
