import { useMemo } from 'react';
import { Link } from 'react-router';
import { Badge, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { DataState, ExternalLink, Failed, PageHeader, Panel, StatusBadge } from '@/components/ui';
import { useCatalogParams, useJson } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import type { ConfigView, WorkspaceStatusResponse } from '@/lib/types';
import { ago, count, expiryTone, sha, utc } from '@/lib/format';
import { cn } from '@/lib/utils';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';

interface Change {
  at: string;
  kind: string;
  what: string;
  detail: string;
  url: string | null;
  internalTo?: string | null;
}

const kindBadgeClass = (kind: string) => {
  if (kind === 'deploy' || kind === 'apply') return 'bg-primary/10 text-primary border-primary/25';
  if (kind === 'approval') return 'bg-success/12 text-success border-success/30';
  if (kind === 'secret') return 'bg-warning/15 text-warning-foreground border-warning/35';
  return 'bg-secondary text-secondary-foreground border-border';
};

function Timeline() {
  const params = useCatalogParams();
  const { data, loading, error, asOf, refreshing, warming } = useSwrAnalyticsQuery('changes', params);
  const config = useJson<ConfigView | null>('/api/cc/config');
  const ws = useJson<WorkspaceStatusResponse>('/api/cc/workspace-status');
  const rows = useMemo<Change[] | null>(() => {
    if (!data && ws.loading) return null;
    const all: Change[] = (data ?? []).map((r) => ({
      at: r.at,
      kind: r.kind,
      what: r.what,
      detail: r.detail,
      url: r.url,
    }));
    if (config.data?.updateTime) {
      all.push({
        at: config.data.updateTime,
        kind: 'config',
        what: 'coding-agent config',
        detail: `published (spec version ${config.data.specVersion ?? '—'}, by user ID ${config.data.updatedUserId ?? '—'})`,
        url: null,
      });
    }
    const rec = ws.data?.record;
    if (rec?.appliedAt) {
      all.push({
        at: rec.appliedAt,
        kind: 'apply',
        what: rec.appliedChange ? `change ${rec.appliedChange}` : 'workspace install',
        detail: `release ${sha(rec.release)}, inputs ${rec.inputsDigest ? sha(rec.inputsDigest) : 'as installed'} (${rec.status}${rec.adminCodeAt === null ? ', admin_code owed' : ''})`,
        url: null,
        internalTo: rec.appliedChange ? `/change-sets/${encodeURIComponent(rec.appliedChange)}` : '/change-sets',
      });
    }
    for (const a of ws.data?.approvals ?? []) {
      if (!a.approvedAt) continue;
      all.push({
        at: a.approvedAt,
        kind: 'approval',
        what: `change ${a.changeId}`,
        detail: `approved by ${a.approver ?? 'an approver'} (envelope ${sha(a.envelopeSha)})${a.note ? ` — ${a.note}` : ''}`,
        url: null,
        internalTo: `/change-sets/${encodeURIComponent(a.changeId)}`,
      });
    }
    return all.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
  }, [data, config.data, ws.data, ws.loading]);

  return (
    <Panel
      title="What changed, newest first"
      description={`${PAGE_PLAIN_COPY.changes.timelineSubtitle} ${PAGE_PLAIN_COPY.changes.timelineNote}`}
      source="cap_obs.ci_runs, cap_obs.change_approvals_v1, install.json, cap_obs.secret_expiry, and the coding-agent config API"
      asOf={asOf}
      refreshing={refreshing}
      flush
    >
      {(ws.error || ws.data?.recordError || ws.data?.approvalsError) && (
        <div className="p-4 pb-0 space-y-2">
          {ws.error && <Failed error={ws.error} nextAction={ws.nextAction} />}
          {ws.data?.recordError && <Failed error={ws.data.recordError} nextAction={ws.data.recordNextAction} />}
          {ws.data?.approvalsError && (
            <Failed error={ws.data.approvalsError} nextAction={ws.data.approvalsNextAction} />
          )}
        </div>
      )}
      <DataState
        data={rows}
        loading={loading && ws.loading}
        warming={warming}
        error={error}
        empty={PAGE_PLAIN_COPY.changes.emptyState}
      >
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
                <TableRow key={`${c.at}-${c.kind}-${c.what}-${c.detail}`}>
                  <TableCell className="pl-4 text-muted-foreground whitespace-nowrap" title={utc(c.at)}>
                    {ago(c.at)}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className={cn('rounded-full', kindBadgeClass(c.kind))}>
                      {c.kind}
                    </Badge>
                  </TableCell>
                  <TableCell className="font-medium">
                    {c.internalTo ? (
                      <Link
                        to={c.internalTo}
                        className="text-primary underline underline-offset-4 hover:text-primary/80"
                      >
                        {c.what}
                      </Link>
                    ) : (
                      c.what
                    )}
                  </TableCell>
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
  const { data, loading, error, asOf, refreshing, warming } = useSwrAnalyticsQuery('secret_expiry', params);
  return (
    <Panel
      title="Every recorded service-principal secret"
      description={PAGE_PLAIN_COPY.changes.secretsSubtitle}
      source="cap_obs.secret_expiry (IDs and expiry only, never a secret value)"
      asOf={asOf}
      refreshing={refreshing}
      flush
    >
      <DataState
        data={data}
        loading={loading}
        warming={warming}
        error={error}
        empty={PAGE_PLAIN_COPY.changes.secretsEmptyState}
      >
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
              {rows.map((r, idx) => {
                const isNewest = String(r.newest) === 'true';
                const secretId = typeof r.secret_id === 'string' && r.secret_id ? r.secret_id : null;
                return (
                  <TableRow
                    key={secretId ?? `secret-${idx}`}
                    className={isNewest ? undefined : 'text-muted-foreground'}
                  >
                    <TableCell className={cn('pl-4', isNewest ? 'font-medium text-foreground' : 'font-normal')}>
                      {r.principal_name || '—'}
                      {isNewest && (
                        <Badge variant="secondary" className="ml-2">
                          newest
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="font-mono text-xs">{secretId ? `${secretId.slice(0, 12)}…` : '—'}</TableCell>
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

export function ChangesPage({ embedded = false }: { embedded?: boolean } = {}) {
  return (
    <div className="space-y-5">
      {!embedded && <PageHeader title={PAGE_PLAIN_COPY.changes.title} description={PAGE_PLAIN_COPY.changes.subtitle} />}
      <Timeline />
      <Secrets />
    </div>
  );
}
