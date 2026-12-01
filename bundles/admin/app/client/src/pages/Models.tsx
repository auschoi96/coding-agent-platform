import { useState } from 'react';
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
import { Code2, Cpu, Pencil, Plus, Power, Settings2, ShieldAlert, Terminal, Users } from 'lucide-react';
import { QuickEditDraftDialog, type QuickEditInitialState } from '@/components/QuickEditDraftDialog';
import { SkillsUploadCard } from '@/components/SkillsUploadCard';
import { DataState, Failed, Loading, Nothing, PageHeader, Panel } from '@/components/ui';
import { useCatalogParams, useJson } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import type { ConfigView, ServicesResponse, ServiceView } from '@/lib/types';
import { agentLabel, count, money, ratio, shortModel, utc } from '@/lib/format';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';

// Which harness can call a service, from the API routes it serves (Claude Code: Anthropic Messages; Codex: the Codex Responses route).
const harnesses = (s: ServiceView) =>
  [
    s.apiTypes.includes('anthropic/v1/messages') && 'Claude Code',
    s.apiTypes.includes('codex/v1/responses') && 'Codex',
  ].filter((x): x is string => Boolean(x));

function PublishedLists({ onOpenQuickEdit }: { onOpenQuickEdit: (init: QuickEditInitialState) => void }) {
  const { data, loading, error } = useJson<ConfigView | null>('/api/cc/config');
  return (
    <Panel
      title="What each harness offers developers"
      description="The published coding-agent config. A static list fills the client's model picker; the gateway's EXECUTE grants are what actually allow a call."
      source={`coding-agent config API, as you${data?.updateTime ? ` (published ${utc(data.updateTime)})` : ''}`}
      icon={<Cpu />}
      iconTone="primary"
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenQuickEdit({ kind: 'set_harnesses' })}>
            <Cpu className="size-3.5 mr-1.5" />
            Edit harnesses
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenQuickEdit({ kind: 'set_harness_settings' })}
          >
            <Settings2 className="size-3.5 mr-1.5" />
            Edit harness settings
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenQuickEdit({ kind: 'add_mcp_server' })}>
            <Plus className="size-3.5 mr-1.5" />
            Add MCP server
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onClick={() => onOpenQuickEdit({ kind: 'offer_system_ai_model' })}
          >
            <ShieldAlert className="size-3.5 mr-1.5" />
            Offer system.ai model
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onClick={() => onOpenQuickEdit({ kind: 'remove_mcp_server' })}
          >
            <ShieldAlert className="size-3.5 mr-1.5" />
            Kill MCP server
          </Button>
        </div>
      }
    >
      {error ? (
        <Failed error={error} />
      ) : loading ? (
        <Loading />
      ) : !data ? (
        <Nothing title={PAGE_PLAIN_COPY.models.emptyState} />
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {data.agents.map((a) => {
              const isCodex = a.agent.toLowerCase().includes('codex');
              return (
                <div key={a.agent} className="rounded-lg border border-border/70 bg-muted/25 p-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="inline-flex size-7 items-center justify-center rounded-md bg-primary/10 text-primary">
                        {isCodex ? <Code2 className="size-4" /> : <Terminal className="size-4" />}
                      </span>
                      <span className="font-semibold capitalize">{agentLabel(a.agent)}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {data.defaultAgent === a.agent && <Badge variant="secondary">default agent</Badge>}
                      <Badge variant="outline">
                        {a.source === 'model_services' ? 'static list' : a.source.replace(/_/g, ' ')}
                      </Badge>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        onClick={() =>
                          onOpenQuickEdit({
                            kind: 'set_harness_models',
                            agent: a.agent,
                            modelServices: a.models,
                            defaultModels: a.defaults,
                          })
                        }
                      >
                        <Pencil className="size-3 mr-1" />
                        Edit models
                      </Button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {a.models.map((m) => (
                      <Badge key={m} variant="outline" className="font-mono text-[11px] bg-card">
                        {shortModel(m)}
                      </Badge>
                    ))}
                    {a.location && (
                      <span className="text-xs text-muted-foreground">
                        every service in {a.location} the developer can use
                      </span>
                    )}
                  </div>
                  {Object.keys(a.defaults).length > 0 && (
                    <div className="text-xs text-muted-foreground">
                      {Object.entries(a.defaults)
                        .map(
                          ([k, v]) =>
                            `${
                              k
                                .replace(/^default_/, '')
                                .replace(/_model$/, '')
                                .replace(/_/g, ' ') || 'default'
                            }: ${shortModel(v)}`
                        )
                        .join(' · ')}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            <div>
              MCP servers: <span className="font-mono">{data.mcpServers.join(', ') || 'none'}</span> · Skills:{' '}
              <span className="font-mono">{data.skills.join(', ') || 'none'}</span>
              {data.otherFields.length > 0 && ` · Also set: ${data.otherFields.join(', ')}`}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() =>
                onOpenQuickEdit({
                  kind: 'set_enabled_skills',
                  enabledSkills: data.skills,
                })
              }
            >
              <Pencil className="size-3 mr-1" />
              Edit skills
            </Button>
          </div>
        </div>
      )}
    </Panel>
  );
}

function Services({ onOpenQuickEdit }: { onOpenQuickEdit: (init: QuickEditInitialState) => void }) {
  const { data, loading, error } = useJson<ServicesResponse>('/api/cc/model-services');
  const config = useJson<ConfigView | null>('/api/cc/config');
  const listedBy = (name: string) =>
    (config.data?.agents ?? []).filter((a) => a.models.includes(name)).map((a) => agentLabel(a.agent));
  const who = (p: string) => data?.principals[p] ?? p;
  return (
    <Panel
      title="The kit's model services and who may call them"
      description={PAGE_PLAIN_COPY.models.servicesSubtitle}
      source="Unity Catalog model-services and effective-permissions APIs, as the app's service principal (read-only grants)"
      action={
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onOpenQuickEdit({ kind: 'set_model_service_users' })}
        >
          <Users className="size-3.5 mr-1.5" />
          Edit model access
        </Button>
      }
      flush
    >
      <DataState
        data={data?.services}
        loading={loading}
        error={error}
        empty={PAGE_PLAIN_COPY.models.servicesEmptyState}
        hint={PAGE_PLAIN_COPY.models.servicesErrorHint}
      >
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/35 hover:bg-muted/35">
                <TableHead className="pl-4">Service</TableHead>
                <TableHead>Routes to</TableHead>
                <TableHead>Harnesses</TableHead>
                <TableHead>Rate limits</TableHead>
                <TableHead>Can call it</TableHead>
                <TableHead className="pr-4 text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((s) => (
                <TableRow key={s.name} className="align-top">
                  <TableCell className="pl-4">
                    <div className="font-mono text-xs font-semibold">{shortModel(s.name)}</div>
                    <div className="text-xs text-muted-foreground mt-0.5">owner {who(s.owner ?? '—')}</div>
                    {listedBy(s.name).length > 0 && (
                      <div className="text-xs text-muted-foreground">listed for {listedBy(s.name).join(', ')}</div>
                    )}
                    {s.error && <div className="text-xs text-destructive">{s.error}</div>}
                  </TableCell>
                  <TableCell className="text-sm">
                    <div className="font-mono text-xs">{s.destinations.join(', ') || '—'}</div>
                    <div className="text-xs text-muted-foreground mt-0.5">
                      {s.fallbacks.length ? `fallback ${s.fallbacks.join(', ')}` : 'no fallback'}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {harnesses(s).map((h) => (
                        <Badge key={h} variant="secondary">
                          {h}
                        </Badge>
                      ))}
                    </div>
                  </TableCell>
                  <TableCell className="text-xs tabular-nums">
                    {s.rateLimits.map((r) => (
                      <div key={`${r.key}-${r.principal ?? ''}`}>
                        {r.requests}/{(r.period ?? '').toLowerCase()} {r.key.toLowerCase().replace(/_/g, ' ')}
                        {r.principal && ` (${who(r.principal)})`}
                      </div>
                    ))}
                  </TableCell>
                  <TableCell className="text-xs">
                    {s.callers.map((c) => (
                      <div key={`${c.principal}-${c.privilege}-${c.inheritedFrom ?? ''}`}>
                        {who(c.principal)}
                        {c.privilege !== 'EXECUTE' && ` (${c.privilege.toLowerCase().replace(/_/g, ' ')})`}
                        {c.inheritedFrom && <span className="text-muted-foreground"> from {c.inheritedFrom}</span>}
                      </div>
                    ))}
                    {s.owner && <div className="text-muted-foreground">+ owner {who(s.owner)}</div>}
                  </TableCell>
                  <TableCell className="pr-4 text-right">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      onClick={() =>
                        onOpenQuickEdit({
                          kind: 'kill_model_service',
                          service: shortModel(s.name),
                        })
                      }
                    >
                      <Power className="size-3 mr-1" />
                      Kill / Restore
                    </Button>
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

function Usage() {
  const params = useCatalogParams();
  const { data, loading, error, asOf, refreshing, warming } = useSwrAnalyticsQuery('service_usage_7d', params);
  return (
    <Panel
      title="Model service use and cost, last 7 days"
      description="Every model service called in this workspace, the kit's and any others"
      source="cap_obs.gateway_daily and cap_obs.gateway_cost_daily (list prices; billing rows lag hours)"
      asOf={asOf}
      refreshing={refreshing}
      flush
    >
      <DataState
        data={data}
        loading={loading}
        warming={warming}
        error={error}
        empty={PAGE_PLAIN_COPY.models.usageEmptyState}
      >
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/35 hover:bg-muted/35">
                <TableHead className="pl-4">Service</TableHead>
                <TableHead className="text-right">Requests</TableHead>
                <TableHead className="text-right">2xx</TableHead>
                <TableHead className="text-right">429</TableHead>
                <TableHead className="text-right">5xx</TableHead>
                <TableHead className="text-right">Worst daily p95</TableHead>
                <TableHead className="text-right">Callers</TableHead>
                <TableHead className="pr-4 text-right">List cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.service_name}>
                  <TableCell className="pl-4 font-mono text-xs font-medium">{shortModel(r.service_name)}</TableCell>
                  <TableCell className="text-right tabular-nums">{count(r.requests)}</TableCell>
                  <TableCell className="text-right tabular-nums">{ratio(r.succeeded, r.requests)}</TableCell>
                  <TableCell
                    className={
                      Number(r.throttled) > 0
                        ? 'text-right tabular-nums font-medium text-warning-foreground'
                        : 'text-right tabular-nums text-muted-foreground'
                    }
                  >
                    {count(r.throttled)}
                  </TableCell>
                  <TableCell
                    className={
                      Number(r.server_errors) > 0
                        ? 'text-right tabular-nums font-medium text-destructive'
                        : 'text-right tabular-nums text-muted-foreground'
                    }
                  >
                    {count(r.server_errors)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {r.worst_daily_p95_ms === null ? '—' : `${(Number(r.worst_daily_p95_ms) / 1000).toFixed(1)} s`}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{count(r.requesters)}</TableCell>
                  <TableCell className="pr-4 text-right font-medium tabular-nums">
                    {money(r.list_cost, r.currency_code)}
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

export function ModelsPage() {
  const [quickEdit, setQuickEdit] = useState<QuickEditInitialState | null>(null);
  return (
    <div className="space-y-5">
      <div data-tour="models">
        <PageHeader title={PAGE_PLAIN_COPY.models.title} description={PAGE_PLAIN_COPY.models.subtitle} />
      </div>
      <PublishedLists onOpenQuickEdit={setQuickEdit} />
      <SkillsUploadCard onOpenManageSkills={() => setQuickEdit({ kind: 'set_enabled_skills' })} />
      <Services onOpenQuickEdit={setQuickEdit} />
      <Usage />
      <QuickEditDraftDialog
        open={quickEdit !== null}
        onOpenChange={(open) => {
          if (!open) setQuickEdit(null);
        }}
        initial={quickEdit}
      />
    </div>
  );
}
