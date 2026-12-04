import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import {
  AlertTriangle,
  BookOpen,
  Code2,
  Cpu,
  FlaskConical,
  History,
  Info,
  Pencil,
  Plus,
  Power,
  Settings2,
  Shield,
  ShieldAlert,
  Sparkles,
  Terminal,
  Users,
  Wrench,
} from 'lucide-react';
import { AddModelServiceForm } from '@/components/AddModelServiceForm';
import { EvalLaunchOffPointer } from '@/components/EvalLaunchOffPointer';
import { MeasureCandidateModal, type MeasureCandidateTarget } from '@/components/MeasureCandidateModal';
import { resolveInstalledHarnessDefaultModel, type InstalledHarnessDefaults } from '@/lib/measure-candidate';
import { QuickEditDraftDialog, type QuickEditInitialState } from '@/components/QuickEditDraftDialog';
import { RollbackPartDialog, type RollbackTarget } from '@/components/RollbackPartDialog';
import { SkillsUploadCard } from '@/components/SkillsUploadCard';
import { DataState, Failed, Loading, Nothing, PageHeader, Panel } from '@/components/ui';
import { agentLabel, count, money, ratio, shortModel, utc } from '@/lib/format';
import { useCatalogParams, useJson } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import type { ConfigView, ServicesResponse, ServiceView } from '@/lib/types';
import type { PendingDraftProposal } from '../../../shared/assistant-types';
import {
  CONFIG_ACCESS_SOURCE_LABEL,
  DRIFT_BADGE_LABEL,
  UPGRADE_NOT_FINISHED_NOTE,
  type PartCoverageItem,
  type PartModelServiceRow,
  type PartTabId,
  type PartsCoverageResponse,
  type PartsOverviewResponse,
} from '../../../shared/parts-types';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';

const TAB_ITEMS: ReadonlyArray<{ id: PartTabId; label: string }> = [
  { id: 'models', label: 'Models' },
  { id: 'mcp', label: 'Tools (MCP)' },
  { id: 'skills', label: 'Skills' },
  { id: 'harnesses', label: 'Harnesses & policy' },
];

const harnessesFromLive = (s: ServiceView | null): string[] => {
  if (!s) return [];
  return [
    s.apiTypes.includes('anthropic/v1/messages') && 'Claude Code',
    s.apiTypes.includes('codex/v1/responses') && 'Codex',
  ].filter((x): x is string => Boolean(x));
};

function formatCoverageBadge(cov: PartCoverageItem | undefined, totalTrials30d: number): string {
  const tasks = cov?.declaredTasks.length ?? 0;
  const invoked = cov?.invokedTrials ?? 0;
  return `${tasks} task${tasks === 1 ? '' : 's'} · ${invoked}/${totalTrials30d} trials (30d)`;
}

function synthesizeFallbackModelRows(
  legacyServices: ServicesResponse | null,
  legacyConfig: ConfigView | null,
  catalog: string
): PartModelServiceRow[] {
  if (!legacyServices?.services) return [];
  return legacyServices.services.map((svc) => {
    const shortName = shortModel(svc.name);
    const listedInHarnesses = (legacyConfig?.agents ?? [])
      .filter((a) => a.models.includes(svc.name))
      .map((a) => a.agent);
    return {
      shortName,
      fqn: svc.name.includes('.') ? svc.name : `${catalog}.cap_gateway.${shortName}`,
      isBaseService: ['coding_default', 'coding_fast', 'coding_codex'].includes(shortName),
      isAdminOnly: shortName === 'cap_assistant',
      killed: false,
      listedInHarnesses,
      live: svc,
      pricingDestinationModel: svc.destinations[0] ?? null,
      repo: {
        present: true,
        destinations: [...svc.destinations],
        fallbacks: [...svc.fallbacks],
        sourceFile: 'bundles/core/resources/model_services.yml',
      },
      hasDrift: false,
      driftSummary: null,
      healthStatus: 'live',
    };
  });
}

function ModelUsagePanel() {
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
          <div className="w-full overflow-x-auto">
            <Table data-testid="model-usage-table">
              <TableHeader>
                <TableRow className="bg-muted/35 hover:bg-muted/35">
                  <TableHead className="pl-4 text-xs">Service</TableHead>
                  <TableHead className="px-2 text-right text-xs">Requests</TableHead>
                  <TableHead className="px-2 text-right text-xs">2xx</TableHead>
                  <TableHead className="px-2 text-right text-xs">429</TableHead>
                  <TableHead className="px-2 text-right text-xs">5xx</TableHead>
                  <TableHead className="px-2 text-right text-xs">Worst p95</TableHead>
                  <TableHead className="px-2 text-right text-xs">Callers</TableHead>
                  <TableHead className="pl-2 pr-4 text-right text-xs">List cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.service_name}>
                    <TableCell
                      className="pl-4 pr-2 font-mono text-xs font-medium max-w-[200px] truncate"
                      title={r.service_name}
                    >
                      {shortModel(r.service_name)}
                    </TableCell>
                    <TableCell className="px-2 text-right text-xs tabular-nums">{count(r.requests)}</TableCell>
                    <TableCell className="px-2 text-right text-xs tabular-nums">
                      {ratio(r.succeeded, r.requests)}
                    </TableCell>
                    <TableCell
                      className={
                        (r.throttled ?? 0) > 0
                          ? 'px-2 text-right text-xs tabular-nums font-medium text-warning-foreground'
                          : 'px-2 text-right text-xs tabular-nums text-muted-foreground'
                      }
                    >
                      {count(r.throttled)}
                    </TableCell>
                    <TableCell
                      className={
                        (r.server_errors ?? 0) > 0
                          ? 'px-2 text-right text-xs tabular-nums font-medium text-destructive'
                          : 'px-2 text-right text-xs tabular-nums text-muted-foreground'
                      }
                    >
                      {count(r.server_errors)}
                    </TableCell>
                    <TableCell className="px-2 text-right text-xs tabular-nums">
                      {r.worst_daily_p95_ms === null || r.worst_daily_p95_ms === undefined
                        ? '—'
                        : `${(r.worst_daily_p95_ms / 1000).toFixed(1)} s`}
                    </TableCell>
                    <TableCell className="px-2 text-right text-xs tabular-nums">{count(r.requesters)}</TableCell>
                    <TableCell className="pl-2 pr-4 text-right text-xs font-medium tabular-nums">
                      {money(r.list_cost, r.currency_code)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </DataState>
    </Panel>
  );
}

function GuidedMcpDrawer({
  open,
  onOpenChange,
  catalog,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  catalog: string;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Wrench className="size-4 text-primary" />
            <span>Register a Unity Catalog MCP service (admin-owned)</span>
          </DialogTitle>
          <DialogDescription>
            The Command Center service principal never holds <code>CREATE_SERVICE</code>. Register the MCP service as
            yourself in Unity Catalog, then attach its FQN via a governed change set.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-xs leading-relaxed">
          <div className="rounded-md border border-border/70 bg-muted/25 p-3 space-y-1.5">
            <div className="font-semibold text-foreground">1. Create or reuse a Unity Catalog HTTP connection</div>
            <p className="text-muted-foreground">
              In Catalog Explorer (<strong>External Data → Connections</strong>), create an HTTP/OAuth connection owned
              by an admin group so credentials stay inside Unity Catalog.
            </p>
          </div>
          <div className="rounded-md border border-border/70 bg-muted/25 p-3 space-y-1.5">
            <div className="font-semibold text-foreground">2. Create the MCP service in your kit catalog</div>
            <p className="text-muted-foreground">
              Register <code>{catalog || '<catalog>'}.cap_gateway.&lt;mcp_name&gt;</code> pointing at that connection,
              choose an explicit <code>include_tools</code> allowlist, and grant <code>EXECUTE</code> to your developer
              and evaluation trial groups.
            </p>
          </div>
          <div className="rounded-md border border-border/70 bg-muted/25 p-3 space-y-1.5">
            <div className="font-semibold text-foreground">3. Measure &amp; publish via Change sets</div>
            <p className="text-muted-foreground">
              Reload this tab to see the service marked <code>Unlisted</code>, click <strong>Measure it first</strong>{' '}
              to run a 2-arm comparison, and draft a change set listing it for developers.
            </p>
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PartsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');
  const activeTab: PartTabId =
    tabParam === 'mcp' || tabParam === 'skills' || tabParam === 'harnesses' ? tabParam : 'models';

  const partsRes = useJson<PartsOverviewResponse>('/api/cc/parts');
  const coverageRes = useJson<PartsCoverageResponse>('/api/cc/parts/coverage');
  // Fallback reads so existing SSR / unit tests mocking `/api/cc/config` & `/api/cc/model-services` keep working cleanly.
  const legacyConfig = useJson<ConfigView | null>('/api/cc/config');
  const legacyServices = useJson<ServicesResponse>('/api/cc/model-services');

  const [quickEdit, setQuickEdit] = useState<QuickEditInitialState | null>(null);
  const [signedProposal, setSignedProposal] = useState<PendingDraftProposal | null>(null);
  const [rollbackTarget, setRollbackTarget] = useState<RollbackTarget | null>(null);
  const [measureTarget, setMeasureTarget] = useState<MeasureCandidateTarget | null>(null);
  const [mcpGuideOpen, setMcpGuideOpen] = useState(false);

  const parts = partsRes.data;
  const coverage = coverageRes.data;
  const catalog = parts?.catalog || 'cap';
  const target = parts?.target || 'prod';
  const workspaceUrl = parts?.workspaceUrl || '';

  const modelRows: PartModelServiceRow[] = useMemo(() => {
    if (parts) return parts.models.rows;
    return synthesizeFallbackModelRows(legacyServices.data ?? null, legacyConfig.data ?? null, catalog);
  }, [parts, legacyServices.data, legacyConfig.data, catalog]);

  const principals = parts?.models.principals ?? legacyServices.data?.principals ?? {};
  const who = (p: string) => principals[p] ?? p;

  const publishedAgents = useMemo(() => {
    if (parts && parts.harnesses.enabledAgents.length > 0) {
      return parts.harnesses.enabledAgents.map((a) => ({
        agent: a.agent,
        isDefault: a.isDefault,
        source: 'model_services',
        models: a.modelServices,
        defaults: a.defaultModels,
        location: null as string | null,
        smartRoutingEnabled: a.smartRoutingEnabled,
        tracingEnabled: a.tracingEnabled,
        httpHeaderKeys: a.httpHeaderKeys,
      }));
    }
    if (legacyConfig.data) {
      return legacyConfig.data.agents.map((a) => ({
        agent: a.agent,
        isDefault: legacyConfig.data?.defaultAgent === a.agent,
        source: a.source,
        models: a.models,
        defaults: a.defaults,
        location: a.location,
        smartRoutingEnabled: null as boolean | null,
        tracingEnabled: null as boolean | null,
        httpHeaderKeys: [] as string[],
      }));
    }
    return [];
  }, [parts, legacyConfig.data]);

  const installedHarnessDefaults: InstalledHarnessDefaults = useMemo(
    () => ({
      cap_harbor_regression: resolveInstalledHarnessDefaultModel({
        jobKey: 'cap_harbor_regression',
        enabledAgents: publishedAgents,
        modelRows,
        catalog,
      }).fqn,
      cap_harbor_codex: resolveInstalledHarnessDefaultModel({
        jobKey: 'cap_harbor_codex',
        enabledAgents: publishedAgents,
        modelRows,
        catalog,
      }).fqn,
    }),
    [publishedAgents, modelRows, catalog]
  );

  const currentDefaultLiveModel = useMemo(() => {
    const resolved = resolveInstalledHarnessDefaultModel({
      jobKey: 'cap_harbor_regression',
      enabledAgents: publishedAgents,
      modelRows,
      catalog,
    });
    if (resolved.pricingDestinationModel) return resolved.pricingDestinationModel;
    const def = modelRows.find((r) => r.shortName === 'coding_default');
    return def?.pricingDestinationModel ?? modelRows[0]?.pricingDestinationModel ?? null;
  }, [publishedAgents, modelRows, catalog]);

  const switchTab = (next: PartTabId) => {
    const nextParams = new URLSearchParams(searchParams);
    if (next === 'models') nextParams.delete('tab');
    else nextParams.set('tab', next);
    setSearchParams(nextParams, { replace: true });
  };

  const openQuickEdit = (init: QuickEditInitialState) => {
    setSignedProposal(null);
    setQuickEdit(init);
  };

  const openSignedConfirmCard = (proposal: PendingDraftProposal) => {
    setQuickEdit({ kind: 'add_model_service' });
    setSignedProposal(proposal);
  };

  const defaultSuite = parts?.harnesses.evalSuite ?? `envs/${target}/suites/own-work.yaml`;
  const allowEvalLaunch = parts?.harnesses.allowEvalLaunch ?? false;
  const totalTrials30d = coverage?.totalTrials30d ?? 0;

  return (
    <div className="space-y-5">
      <div data-tour="models">
        <PageHeader
          title={PAGE_PLAIN_COPY.models.title}
          description={PAGE_PLAIN_COPY.models.subtitle}
          actions={
            <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Parts and access tabs">
              {TAB_ITEMS.map((tab) => (
                <Button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.id}
                  size="sm"
                  variant={activeTab === tab.id ? 'default' : 'outline'}
                  onClick={() => switchTab(tab.id)}
                >
                  {tab.label}
                </Button>
              ))}
            </div>
          }
        />
      </div>

      {parts?.upgradeNote && (
        <Alert>
          <AlertTriangle className="size-4" />
          <AlertTitle className="text-xs font-semibold">{parts.upgradeNote}</AlertTitle>
          <AlertDescription className="text-xs">
            Finish applying the workspace upgrade so catalog, warehouse, and Unity Catalog read grants are active.
          </AlertDescription>
        </Alert>
      )}

      {/* ---- TAB 1: MODELS ---- */}
      {activeTab === 'models' && (
        <div className="space-y-5" data-testid="parts-tab-models">
          {parts?.models.upgradeNote && !parts.upgradeNote && (
            <Alert>
              <AlertTriangle className="size-4" />
              <AlertTitle className="text-xs font-semibold">{parts.models.upgradeNote}</AlertTitle>
              <AlertDescription className="text-xs">
                {parts.models.upgradeNote === UPGRADE_NOT_FINISHED_NOTE
                  ? 'Live Unity Catalog model service routing will populate once the upgrade finishes.'
                  : 'Live Unity Catalog model service status is Unknown until Unity Catalog responds.'}
              </AlertDescription>
            </Alert>
          )}

          <AddModelServiceForm
            existingServiceNames={modelRows.map((r) => r.shortName)}
            foundationModels={parts?.models.foundationModels ?? []}
            foundationModelsFallbackReason={parts?.models.foundationModelsFallbackReason ?? null}
            onSignedProposal={openSignedConfirmCard}
          />

          <Panel
            title="The kit's model services"
            description="Governed model services, live vs applied routing, and per-service actions. Manage harness model lists, access grants, and rate limits under Harnesses & policy."
            source="LIVE Unity Catalog model-services vs repo/applied model_services*.yml (pricing uses LIVE destination)"
            action={
              <Button type="button" variant="outline" size="sm" onClick={() => switchTab('harnesses')}>
                <Shield className="size-3.5 mr-1.5" />
                Policies &amp; rate limits
              </Button>
            }
            flush
          >
            <DataState
              data={modelRows}
              loading={partsRes.loading && legacyServices.loading}
              error={partsRes.error && legacyServices.error ? partsRes.error : null}
              empty={PAGE_PLAIN_COPY.models.servicesEmptyState}
              hint={PAGE_PLAIN_COPY.models.servicesErrorHint}
            >
              {(rows) => {
                const hasAnyRoutingDiff = rows.some((r) => r.hasDrift || !r.live || !r.repo.present);
                return (
                  <Table data-testid="models-services-table">
                    <TableHeader>
                      <TableRow className="bg-muted/35 hover:bg-muted/35">
                        <TableHead className="pl-4">Service &amp; status</TableHead>
                        <TableHead>{hasAnyRoutingDiff ? 'Live UC routing' : 'Routing'}</TableHead>
                        {hasAnyRoutingDiff && <TableHead>Repo / applied routing</TableHead>}
                        <TableHead
                          data-testid="models-actions-header"
                          className="sticky right-0 z-10 bg-muted/95 backdrop-blur-xs pr-4 text-right whitespace-nowrap shadow-[-6px_0_8px_-6px_rgba(0,0,0,0.12)]"
                        >
                          Actions
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((row) => {
                        const listedLabels = row.listedInHarnesses.map(agentLabel);
                        const rowMatchesLive = !row.hasDrift && Boolean(row.live) && row.repo.present;
                        return (
                          <TableRow key={row.shortName} className="align-top">
                            <TableCell className="pl-4 space-y-1 max-w-[200px] whitespace-normal">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-xs font-semibold">{row.shortName}</span>
                                {row.killed ? (
                                  <Badge variant="destructive">Killed</Badge>
                                ) : row.healthStatus === 'live' ? (
                                  <Badge variant="secondary">Live</Badge>
                                ) : row.healthStatus === 'uc_only' ? (
                                  <Badge
                                    variant="outline"
                                    title="Live in Unity Catalog, not yet listed in developer pickers. Click Measure it first before listing."
                                  >
                                    Unlisted (ready to eval)
                                  </Badge>
                                ) : row.healthStatus === 'unknown' ? (
                                  <Badge variant="outline">Unknown</Badge>
                                ) : (
                                  <Badge variant="outline">Config-only</Badge>
                                )}
                                {row.isAdminOnly && <Badge variant="outline">Admin-only</Badge>}
                                {row.hasDrift && (
                                  <Badge variant="destructive" data-testid={`drift-badge-${row.shortName}`}>
                                    {DRIFT_BADGE_LABEL}
                                  </Badge>
                                )}
                              </div>
                              {row.live?.owner && (
                                <div className="text-xs text-muted-foreground">owner {who(row.live.owner)}</div>
                              )}
                              {listedLabels.length > 0 && (
                                <div className="text-xs text-muted-foreground">
                                  listed for {listedLabels.join(', ')}
                                </div>
                              )}
                              {row.driftSummary && (
                                <div className="text-[11px] font-mono text-destructive break-all">
                                  {row.driftSummary}
                                </div>
                              )}
                              {row.live?.error && <div className="text-xs text-destructive">{row.live.error}</div>}
                            </TableCell>

                            <TableCell
                              className={
                                hasAnyRoutingDiff
                                  ? 'text-xs space-y-0.5 max-w-[230px] whitespace-normal break-words'
                                  : 'text-xs space-y-0.5 max-w-[340px] whitespace-normal break-words'
                              }
                            >
                              <div className="font-mono font-medium">
                                {row.live?.destinations.join(', ') || 'not in live UC'}
                              </div>
                              <div className="text-muted-foreground">
                                {row.live?.fallbacks.length
                                  ? `fallback ${row.live.fallbacks.join(', ')}`
                                  : 'no live fallback'}
                              </div>
                              {row.pricingDestinationModel &&
                                row.pricingDestinationModel !== row.live?.destinations[0] && (
                                  <div className="text-[10.5px] text-muted-foreground">
                                    pricing destination:{' '}
                                    <code className="font-mono">{row.pricingDestinationModel}</code>
                                  </div>
                                )}
                              {!hasAnyRoutingDiff && row.repo.sourceFile && (
                                <div className="text-[10.5px] text-muted-foreground font-mono">
                                  {row.repo.sourceFile}
                                </div>
                              )}
                            </TableCell>

                            {hasAnyRoutingDiff && (
                              <TableCell className="text-xs space-y-0.5 max-w-[230px] whitespace-normal break-words">
                                {rowMatchesLive ? (
                                  <div className="text-muted-foreground">Matches live</div>
                                ) : (
                                  <>
                                    <div className="font-mono">
                                      {row.repo.present
                                        ? row.repo.destinations.join(', ') || '—'
                                        : 'not in repo overlay'}
                                    </div>
                                    <div className="text-muted-foreground">
                                      {row.repo.fallbacks.length
                                        ? `fallback ${row.repo.fallbacks.join(', ')}`
                                        : 'no repo fallback'}
                                    </div>
                                  </>
                                )}
                                {row.repo.sourceFile && (
                                  <div className="text-[10.5px] text-muted-foreground font-mono">
                                    {row.repo.sourceFile}
                                  </div>
                                )}
                              </TableCell>
                            )}

                            <TableCell
                              data-testid={`models-actions-cell-${row.shortName}`}
                              className="sticky right-0 z-10 bg-card pr-4 text-right min-w-[220px] max-w-[310px] whitespace-normal shadow-[-6px_0_8px_-6px_rgba(0,0,0,0.12)]"
                            >
                              <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  className="h-7 px-2 text-xs"
                                  onClick={() =>
                                    openQuickEdit({
                                      kind: row.killed ? 'restore_model_service' : 'kill_model_service',
                                      service: row.shortName,
                                    })
                                  }
                                >
                                  <Power className="size-3 mr-1" />
                                  {row.killed ? 'Restore' : 'Kill / Restore'}
                                </Button>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  className="h-7 px-2 text-xs"
                                  onClick={() =>
                                    setRollbackTarget({
                                      partKind: 'model_service',
                                      partName: row.shortName,
                                      label: row.shortName,
                                    })
                                  }
                                >
                                  <History className="size-3 mr-1" />
                                  Roll back to earlier version
                                </Button>
                                {!row.isAdminOnly && (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="h-7 px-2 text-xs"
                                    onClick={() =>
                                      setMeasureTarget({
                                        kind: 'model',
                                        name: row.shortName,
                                        candidateValue: row.fqn,
                                        livePricingModel: row.pricingDestinationModel,
                                        currentLivePricingModel: currentDefaultLiveModel,
                                        declaredTaskCount: 0,
                                        declaredTasks: [],
                                      })
                                    }
                                  >
                                    <FlaskConical className="size-3 mr-1" />
                                    Measure it first
                                  </Button>
                                )}
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                );
              }}
            </DataState>
          </Panel>

          <ModelUsagePanel />
        </div>
      )}

      {/* ---- TAB 2: TOOLS (MCP) ---- */}
      {activeTab === 'mcp' && (
        <div className="space-y-5" data-testid="parts-tab-mcp">
          {parts?.mcp.upgradeNote && (
            <Alert>
              <AlertTriangle className="size-4" />
              <AlertTitle className="text-xs font-semibold">{parts.mcp.upgradeNote}</AlertTitle>
              <AlertDescription className="text-xs">
                {parts.mcp.upgradeNote === UPGRADE_NOT_FINISHED_NOTE
                  ? 'Unity Catalog MCP discovery becomes available once the upgrade finishes.'
                  : 'Live Unity Catalog MCP service status is Unknown until Unity Catalog responds.'}
              </AlertDescription>
            </Alert>
          )}
          {parts?.mcp.systemAiFallbackReason && (
            <Alert>
              <AlertTitle className="text-xs font-semibold">Add a built-in system.ai MCP service by name</AlertTitle>
              <AlertDescription className="text-xs">{parts.mcp.systemAiFallbackReason}</AlertDescription>
            </Alert>
          )}
          {parts?.mcp.whoCanUse && (
            <div
              data-testid="mcp-who-can-use"
              className="rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5 text-xs space-y-1"
            >
              <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                <Users className="size-3.5 text-primary" />
                <span>Who can use Tools (MCP)</span>
                <Badge variant="outline" className="text-[10px]">
                  {CONFIG_ACCESS_SOURCE_LABEL}
                </Badge>
              </div>
              <div className="text-muted-foreground">
                Configured client users (<code>terraform.model_service_users</code>):{' '}
                {parts.mcp.whoCanUse.modelServiceUsers.length > 0 ? (
                  <code className="font-mono text-foreground">
                    {parts.mcp.whoCanUse.modelServiceUsers.map(who).join(', ')}
                  </code>
                ) : (
                  <span>none configured in kit.yaml</span>
                )}
                {parts.mcp.whoCanUse.mcpGrantPolicies.length > 0 && (
                  <>
                    {' · '}MCP grant policies:{' '}
                    <code className="font-mono text-foreground">
                      {parts.mcp.whoCanUse.mcpGrantPolicies
                        .map((p) => `${p.name} (${p.schema}: ${p.principals.map(who).join(', ') || 'none'})`)
                        .join('; ')}
                    </code>
                  </>
                )}
              </div>
            </div>
          )}

          <Panel
            title="Unity Catalog MCP tools"
            description="Governed MCP services discovered in Unity Catalog and published in coding-agent-config.json, with 30-day benchmark coverage."
            source="GET /api/2.1/unity-catalog/mcp-services (app service principal after caller verification) + coding-agent-config.json"
            icon={<Wrench />}
            iconTone="primary"
            action={
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => openQuickEdit({ kind: 'add_mcp_server' })}
                >
                  <Plus className="size-3.5 mr-1.5" />
                  Add MCP server
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => openQuickEdit({ kind: 'remove_mcp_server' })}
                >
                  <ShieldAlert className="size-3.5 mr-1.5" />
                  Kill MCP server
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setMcpGuideOpen(true)}>
                  Register UC MCP service
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setRollbackTarget({
                      partKind: 'mcp_servers',
                      label: 'MCP servers list',
                    })
                  }
                >
                  <History className="size-3.5 mr-1" />
                  Roll back
                </Button>
              </div>
            }
            flush={(parts?.mcp.rows.length ?? 0) > 0}
          >
            {partsRes.loading ? (
              <Loading />
            ) : (parts?.mcp.rows.length ?? 0) === 0 ? (
              <div className="space-y-3">
                <Nothing title="No MCP services configured yet on this install. Register an admin-owned Unity Catalog MCP service to expose governed tools to coding agents." />
                <div>
                  <Button type="button" variant="outline" size="sm" onClick={() => setMcpGuideOpen(true)}>
                    Open guided UC MCP setup
                  </Button>
                </div>
              </div>
            ) : (
              <Table data-testid="mcp-services-table">
                <TableHeader>
                  <TableRow className="bg-muted/35 hover:bg-muted/35">
                    <TableHead className="pl-4">MCP service</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Who can use ({CONFIG_ACCESS_SOURCE_LABEL})</TableHead>
                    <TableHead>Connection &amp; tool selectors</TableHead>
                    <TableHead>30d benchmark coverage</TableHead>
                    <TableHead
                      data-testid="mcp-actions-header"
                      className="sticky right-0 z-10 bg-muted/95 backdrop-blur-xs pr-4 text-right whitespace-nowrap shadow-[-6px_0_8px_-6px_rgba(0,0,0,0.12)]"
                    >
                      Actions
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {parts!.mcp.rows.map((mcp) => {
                    const cov = coverage?.mcpServers[mcp.fqn] ?? coverage?.mcpServers[mcp.shortName];
                    const declaredCount = cov?.declaredTasks.length ?? 0;
                    const deepLink = `/benchmarks?part=${encodeURIComponent(`mcp:${mcp.shortName}`)}`;
                    const mcpSchema = mcp.fqn.split('.').slice(0, 2).join('.');
                    const matchingPolicies = (parts!.mcp.whoCanUse?.mcpGrantPolicies ?? []).filter(
                      (p) => p.schema === mcpSchema
                    );
                    const cfgUsers = parts!.mcp.whoCanUse?.modelServiceUsers ?? [];
                    return (
                      <TableRow key={mcp.fqn} className="align-top">
                        <TableCell className="pl-4 space-y-1 max-w-[175px] whitespace-normal break-words">
                          <div className="font-mono text-xs font-semibold">{mcp.fqn}</div>
                          {mcp.owner && <div className="text-xs text-muted-foreground">owner {mcp.owner}</div>}
                          {mcp.mdmNote && <div className="text-[11px] text-warning-foreground">{mcp.mdmNote}</div>}
                        </TableCell>
                        <TableCell className="max-w-[95px] whitespace-normal">
                          <Badge
                            variant={
                              mcp.status === 'live'
                                ? 'secondary'
                                : mcp.status === 'config_only'
                                  ? 'destructive'
                                  : 'outline'
                            }
                          >
                            {mcp.status === 'live'
                              ? 'Live'
                              : mcp.status === 'config_only'
                                ? 'Config-only'
                                : mcp.status === 'unknown'
                                  ? 'Unknown'
                                  : 'Unlisted'}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs space-y-0.5 max-w-[170px] whitespace-normal break-words">
                          <div className="font-mono">{cfgUsers.length > 0 ? cfgUsers.map(who).join(', ') : '—'}</div>
                          {matchingPolicies.map((pol) => (
                            <div key={pol.name} className="text-[11px] text-muted-foreground">
                              policy <code>{pol.name}</code>: {pol.principals.map(who).join(', ')}
                            </div>
                          ))}
                          <div className="text-[10.5px] text-muted-foreground">{CONFIG_ACCESS_SOURCE_LABEL}</div>
                        </TableCell>
                        <TableCell className="text-xs space-y-0.5 max-w-[175px] whitespace-normal break-words">
                          <div>{mcp.sourceConnection ? `connection: ${mcp.sourceConnection}` : 'managed service'}</div>
                          {mcp.includeToolSelectors.length > 0 && (
                            <div className="font-mono text-[11px] text-muted-foreground">
                              tools: {mcp.includeToolSelectors.join(', ')}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-xs space-y-1 max-w-[150px] whitespace-normal break-words">
                          <Badge variant="outline" className="font-mono text-[11px]">
                            {formatCoverageBadge(cov, totalTrials30d)}
                          </Badge>
                          <div>
                            <Link to={deepLink} className="text-[11px] text-primary underline">
                              Build test from sessions using this part
                            </Link>
                          </div>
                        </TableCell>
                        <TableCell
                          data-testid={`mcp-actions-cell-${mcp.shortName}`}
                          className="sticky right-0 z-10 bg-card pr-4 text-right min-w-[165px] max-w-[205px] whitespace-normal shadow-[-6px_0_8px_-6px_rgba(0,0,0,0.12)]"
                        >
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              onClick={() =>
                                setMeasureTarget({
                                  kind: 'mcp',
                                  name: mcp.shortName,
                                  candidateValue: mcp.fqn,
                                  livePricingModel: currentDefaultLiveModel,
                                  currentLivePricingModel: currentDefaultLiveModel,
                                  declaredTaskCount: declaredCount,
                                  declaredTasks: cov?.declaredTasks ?? [],
                                })
                              }
                            >
                              <FlaskConical className="size-3 mr-1" />
                              Measure it first
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              onClick={() =>
                                setRollbackTarget({
                                  partKind: 'mcp_servers',
                                  label: `MCP (${mcp.shortName})`,
                                })
                              }
                            >
                              <History className="size-3 mr-1" />
                              Roll back
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </Panel>
        </div>
      )}

      {/* ---- TAB 3: SKILLS ---- */}
      {activeTab === 'skills' && (
        <div className="space-y-5" data-testid="parts-tab-skills">
          {parts?.skills.upgradeNote && (
            <Alert data-testid="skills-upgrade-note">
              <AlertTriangle className="size-4" />
              <AlertTitle className="text-xs font-semibold">{parts.skills.upgradeNote}</AlertTitle>
              <AlertDescription className="text-xs">
                {parts.skills.upgradeNote === UPGRADE_NOT_FINISHED_NOTE
                  ? 'Live Unity Catalog skill inspection requires read grants on the beta and stable skill schemas added in this upgrade.'
                  : 'Live Unity Catalog skill status is Unknown until Unity Catalog responds.'}
              </AlertDescription>
            </Alert>
          )}
          {parts?.skills.whoCanUse && (
            <div
              data-testid="skills-who-can-use"
              className="rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5 text-xs space-y-1"
            >
              <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                <Users className="size-3.5 text-primary" />
                <span>Who can use Skills</span>
                <Badge variant="outline" className="text-[10px]">
                  {CONFIG_ACCESS_SOURCE_LABEL}
                </Badge>
              </div>
              <div className="text-muted-foreground">
                Stable readers:{' '}
                <code className="font-mono text-foreground">
                  {parts.skills.whoCanUse.stableReaders.length > 0
                    ? parts.skills.whoCanUse.stableReaders.map(who).join(', ')
                    : 'none'}
                </code>
                {' · '}Beta readers:{' '}
                <code className="font-mono text-foreground">
                  {parts.skills.whoCanUse.betaReaders.length > 0
                    ? parts.skills.whoCanUse.betaReaders.map(who).join(', ')
                    : 'none'}
                </code>
              </div>
            </div>
          )}

          <Panel
            title="Versioned Unity Catalog skills"
            description="Skills published in beta and stable schemas compared against applied skills/<name>/v<N>/ files and 30-day evaluation coverage."
            source="GET /api/2.1/unity-catalog/skills (beta & stable schemas) + applied skills/<name>/v<N>/"
            icon={<BookOpen />}
            iconTone="primary"
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setRollbackTarget({
                    partKind: 'skills',
                    label: 'All skills',
                  })
                }
              >
                <History className="size-3.5 mr-1" />
                Roll back
              </Button>
            }
            flush={(parts?.skills.rows.length ?? 0) > 0}
          >
            {partsRes.loading ? (
              <Loading />
            ) : (parts?.skills.rows.length ?? 0) === 0 ? (
              <Nothing title="No skills published yet. Drop a skill folder (SKILL.md + files) into the upload card below to stage and draft skills/<name>/v1/<name>/SKILL.md." />
            ) : (
              <Table data-testid="skills-table">
                <TableHeader>
                  <TableRow className="bg-muted/35 hover:bg-muted/35">
                    <TableHead className="pl-4">Skill &amp; version</TableHead>
                    <TableHead>Channel &amp; UC state</TableHead>
                    <TableHead>Who can use ({CONFIG_ACCESS_SOURCE_LABEL})</TableHead>
                    <TableHead>Finalized</TableHead>
                    <TableHead>30d benchmark coverage</TableHead>
                    <TableHead
                      data-testid="skills-actions-header"
                      className="sticky right-0 z-10 bg-muted/95 backdrop-blur-xs pr-4 text-right whitespace-nowrap shadow-[-6px_0_8px_-6px_rgba(0,0,0,0.12)]"
                    >
                      Actions
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {parts!.skills.rows.map((sk) => {
                    const cov = coverage?.skills[sk.skillName];
                    const declaredCount = cov?.declaredTasks.length ?? 0;
                    const deepLink = `/benchmarks?part=${encodeURIComponent(`skill:${sk.skillName}`)}`;
                    const readersForChannel =
                      sk.channel === 'beta'
                        ? (parts!.skills.whoCanUse?.betaReaders ?? [])
                        : (parts!.skills.whoCanUse?.stableReaders ?? []);
                    return (
                      <TableRow key={sk.fqn} className="align-top">
                        <TableCell className="pl-4 space-y-0.5 max-w-[195px] whitespace-normal break-words">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-xs font-semibold">{sk.skillName}</span>
                            {sk.version && <Badge variant="outline">{sk.version}</Badge>}
                          </div>
                          <div className="font-mono text-[11px] text-muted-foreground">{sk.fqn}</div>
                          {sk.description && <div className="text-xs text-muted-foreground">{sk.description}</div>}
                        </TableCell>
                        <TableCell className="space-y-1 max-w-[125px] whitespace-normal">
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant={sk.channel === 'stable' ? 'secondary' : 'outline'}>{sk.channel}</Badge>
                            {sk.driftStatus === 'in_sync' ? (
                              <Badge variant="secondary">In sync</Badge>
                            ) : sk.driftStatus === 'unpublished_in_uc' ? (
                              <Badge variant="destructive">Unpublished in UC</Badge>
                            ) : sk.driftStatus === 'unfinalized_in_uc' ? (
                              <Badge variant="destructive">Unfinalized in UC</Badge>
                            ) : sk.driftStatus === 'uc_only' ? (
                              <Badge
                                variant="outline"
                                title="Published in Unity Catalog, not yet listed in coding-agent settings."
                              >
                                Unlisted
                              </Badge>
                            ) : sk.driftStatus === 'unknown' ? (
                              <Badge variant="outline">Unknown</Badge>
                            ) : (
                              <Badge variant="outline">Upgrade pending</Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-xs space-y-0.5 max-w-[155px] whitespace-normal break-words">
                          <div className="font-mono">
                            {readersForChannel.length > 0 ? readersForChannel.map(who).join(', ') : '—'}
                          </div>
                          <div className="text-[10.5px] text-muted-foreground">{CONFIG_ACCESS_SOURCE_LABEL}</div>
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground max-w-[130px] whitespace-normal break-words">
                          {sk.finalizeTime ? utc(sk.finalizeTime) : '—'}
                        </TableCell>
                        <TableCell className="text-xs space-y-1 max-w-[160px] whitespace-normal break-words">
                          <Badge variant="outline" className="font-mono text-[11px]">
                            {formatCoverageBadge(cov, totalTrials30d)}
                          </Badge>
                          {declaredCount === 0 && (
                            <div>
                              <Link to={deepLink} className="text-[11px] font-medium text-primary underline">
                                Build test from sessions using this skill
                              </Link>
                            </div>
                          )}
                        </TableCell>
                        <TableCell
                          data-testid={`skills-actions-cell-${sk.skillName}`}
                          className="sticky right-0 z-10 bg-card pr-4 text-right min-w-[165px] max-w-[205px] whitespace-normal shadow-[-6px_0_8px_-6px_rgba(0,0,0,0.12)]"
                        >
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              disabled={!sk.inRepoOverlay}
                              title={
                                sk.inRepoOverlay
                                  ? 'Run a controlled comparison with this skill folder from the eval wheel'
                                  : 'Not in the eval wheel yet — stage and apply this skill folder below (with coding-agent config unchecked) before measuring.'
                              }
                              onClick={() =>
                                setMeasureTarget({
                                  kind: 'skill',
                                  name: sk.skillName,
                                  candidateValue: sk.fqn,
                                  livePricingModel: currentDefaultLiveModel,
                                  currentLivePricingModel: currentDefaultLiveModel,
                                  declaredTaskCount: declaredCount,
                                  declaredTasks: cov?.declaredTasks ?? [],
                                })
                              }
                            >
                              <FlaskConical className="size-3 mr-1" />
                              Measure it first
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              onClick={() =>
                                setRollbackTarget({
                                  partKind: 'skills',
                                  partName: sk.skillName,
                                  label: `skill ${sk.skillName}`,
                                })
                              }
                            >
                              <History className="size-3 mr-1" />
                              Roll back
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </Panel>
          <SkillsUploadCard onOpenManageSkills={() => openQuickEdit({ kind: 'set_enabled_skills' })} />
        </div>
      )}

      {/* ---- TAB 4: HARNESSES & POLICY ---- */}
      {activeTab === 'harnesses' && (
        <div className="space-y-5" data-testid="parts-tab-harnesses">
          <Panel
            title="Enabled harnesses &amp; default models"
            description="The published coding-agent config: per-harness model lists, default models, smart routing, and trace header keys. A static list fills the client's model picker; the gateway's EXECUTE grants below are what actually allow a call."
            source={`coding-agent-config.json and AI Gateway coding-agent-configs API${parts?.harnesses.updateTime ? ` (published ${utc(parts.harnesses.updateTime)})` : ''}`}
            icon={<Sparkles />}
            iconTone="primary"
            action={
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => openQuickEdit({ kind: 'set_harnesses' })}
                >
                  <Cpu className="size-3.5 mr-1.5" />
                  Edit harnesses
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => openQuickEdit({ kind: 'set_harness_settings' })}
                >
                  <Settings2 className="size-3.5 mr-1.5" />
                  Edit harness settings
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => openQuickEdit({ kind: 'offer_system_ai_model' })}
                >
                  <ShieldAlert className="size-3.5 mr-1.5" />
                  Offer system.ai model
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setRollbackTarget({
                      partKind: 'coding_agent_config',
                      label: 'Harnesses & coding-agent-config',
                    })
                  }
                >
                  <History className="size-3.5 mr-1" />
                  Roll back
                </Button>
              </div>
            }
          >
            {partsRes.error && legacyConfig.error ? (
              <Failed error={partsRes.error} />
            ) : partsRes.loading && legacyConfig.loading ? (
              <Loading />
            ) : publishedAgents.length === 0 ? (
              <Nothing title="No enabled harness entries published yet on this install." />
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                {publishedAgents.map((h) => {
                  const isCodex = h.agent.toLowerCase().includes('codex');
                  return (
                    <div key={h.agent} className="rounded-lg border border-border/70 bg-muted/25 p-3.5 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="inline-flex size-7 items-center justify-center rounded-md bg-primary/10 text-primary">
                            {isCodex ? <Code2 className="size-4" /> : <Terminal className="size-4" />}
                          </span>
                          <span className="font-semibold capitalize">{agentLabel(h.agent)}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {h.isDefault && <Badge variant="secondary">default agent</Badge>}
                          <Badge variant="outline">
                            {h.source === 'model_services' ? 'static list' : h.source.replace(/_/g, ' ')}
                          </Badge>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-6 px-2 text-[11px]"
                            onClick={() =>
                              openQuickEdit({
                                kind: 'set_harness_models',
                                agent: h.agent,
                                modelServices: h.models,
                                defaultModels: h.defaults,
                              })
                            }
                          >
                            <Pencil className="size-3 mr-1" />
                            Edit models
                          </Button>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {h.models.map((m) => (
                          <Badge key={m} variant="outline" className="font-mono text-[11px] bg-card">
                            {shortModel(m)}
                          </Badge>
                        ))}
                        {h.location && (
                          <span className="text-xs text-muted-foreground">
                            every service in {h.location} the developer can use
                          </span>
                        )}
                      </div>
                      {Object.keys(h.defaults).length > 0 && (
                        <div className="text-muted-foreground">
                          {Object.entries(h.defaults)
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
                      <div className="text-muted-foreground">
                        Smart routing:{' '}
                        <code>{h.smartRoutingEnabled === null ? 'default' : h.smartRoutingEnabled ? 'on' : 'off'}</code>{' '}
                        · Tracing:{' '}
                        <code>
                          {h.tracingEnabled === true ? 'On' : h.tracingEnabled === false ? 'Off' : 'Off (not set)'}
                        </code>
                      </div>
                      {h.httpHeaderKeys.length > 0 && (
                        <div className="text-muted-foreground">
                          Header keys: <code className="font-mono">{h.httpHeaderKeys.join(', ')}</code>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>

          <Panel
            title="Model service policies &amp; rate limits"
            description="Per-model-service access grants (EXECUTE) and gateway rate limits. Update per-user rate limits (bundles.core.user_requests_per_minute) through a change set or the Assistant."
            source="LIVE Unity Catalog model-services & effective-permissions"
            icon={<Users />}
            iconTone="primary"
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => openQuickEdit({ kind: 'set_model_service_users' })}
              >
                <Users className="size-3.5 mr-1.5" />
                Edit model access
              </Button>
            }
            flush
          >
            <div data-testid="model-service-policies-panel">
              <DataState
                data={modelRows}
                loading={partsRes.loading && legacyServices.loading}
                error={partsRes.error && legacyServices.error ? partsRes.error : null}
                empty={PAGE_PLAIN_COPY.models.servicesEmptyState}
                hint={PAGE_PLAIN_COPY.models.servicesErrorHint}
              >
                {(rows) => (
                  <Table>
                    <TableHeader>
                      <TableRow className="bg-muted/35 hover:bg-muted/35">
                        <TableHead className="pl-4">Service &amp; status</TableHead>
                        <TableHead>Compatible harnesses</TableHead>
                        <TableHead>Rate limits</TableHead>
                        <TableHead className="pr-4">Who can call it</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((row) => {
                        const liveHarnesses = harnessesFromLive(row.live);
                        return (
                          <TableRow key={row.shortName} className="align-top">
                            <TableCell className="pl-4 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-xs font-semibold">{row.shortName}</span>
                                {row.killed ? (
                                  <Badge variant="destructive">Killed</Badge>
                                ) : row.healthStatus === 'live' ? (
                                  <Badge variant="secondary">Live</Badge>
                                ) : row.healthStatus === 'uc_only' ? (
                                  <Badge variant="outline">Unlisted</Badge>
                                ) : row.healthStatus === 'unknown' ? (
                                  <Badge variant="outline">Unknown</Badge>
                                ) : (
                                  <Badge variant="outline">Config-only</Badge>
                                )}
                                {row.isAdminOnly && <Badge variant="outline">Admin-only</Badge>}
                              </div>
                            </TableCell>
                            <TableCell className="text-xs">
                              {liveHarnesses.length > 0 ? (
                                <div className="flex flex-wrap gap-1">
                                  {liveHarnesses.map((h) => (
                                    <Badge key={h} variant="secondary">
                                      {h}
                                    </Badge>
                                  ))}
                                </div>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </TableCell>
                            <TableCell className="text-xs tabular-nums text-muted-foreground">
                              {(row.live?.rateLimits ?? []).length > 0 ? (
                                (row.live?.rateLimits ?? []).map((r) => (
                                  <div key={`${r.key}-${r.principal ?? ''}`}>
                                    {r.requests}/{(r.period ?? '').toLowerCase()}{' '}
                                    {r.key.toLowerCase().replace(/_/g, ' ')}
                                    {r.principal && ` (${who(r.principal)})`}
                                  </div>
                                ))
                              ) : (
                                <span>—</span>
                              )}
                            </TableCell>
                            <TableCell className="pr-4 text-xs">
                              {(row.live?.callers ?? []).map((c) => (
                                <div key={`${c.principal}-${c.privilege}-${c.inheritedFrom ?? ''}`}>
                                  {who(c.principal)}
                                  {c.privilege !== 'EXECUTE' && ` (${c.privilege.toLowerCase().replace(/_/g, ' ')})`}
                                  {c.inheritedFrom && (
                                    <span className="text-muted-foreground"> from {c.inheritedFrom}</span>
                                  )}
                                </div>
                              ))}
                              {row.live?.owner && (
                                <div className="text-muted-foreground">+ owner {who(row.live.owner)}</div>
                              )}
                              {!row.live?.callers?.length && !row.live?.owner && (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                )}
              </DataState>
            </div>
          </Panel>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Panel
              title="Client version pins"
              description="Pinned CLI and launcher versions distributed from config/<env>/client.json."
              source="Applied config/<env>/client.json"
              icon={<Terminal />}
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setRollbackTarget({
                      partKind: 'client_pins',
                      label: 'Client version pins (client.json)',
                    })
                  }
                >
                  <History className="size-3.5 mr-1" />
                  Roll back
                </Button>
              }
            >
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div>
                  <span className="text-muted-foreground">Claude Code:</span>{' '}
                  <code className="font-mono">{parts?.harnesses.clientPins.claudeCode ?? 'default'}</code>
                </div>
                <div>
                  <span className="text-muted-foreground">Codex:</span>{' '}
                  <code className="font-mono">{parts?.harnesses.clientPins.codex ?? 'default'}</code>
                </div>
                <div>
                  <span className="text-muted-foreground">Databricks CLI:</span>{' '}
                  <code className="font-mono">{parts?.harnesses.clientPins.databricksCli ?? 'default'}</code>
                </div>
                <div>
                  <span className="text-muted-foreground">ug tag:</span>{' '}
                  <code className="font-mono">{parts?.harnesses.clientPins.ugTag ?? 'default'}</code>
                </div>
              </div>
            </Panel>

            <Panel
              title="Policy tier, tracing &amp; kill-switch"
              description="Active safety tier, telemetry retention, in-app evaluation guardrail, and emergency kill-switch rollback."
              source="Applied config/<env>/kit.yaml and kill-switch.json"
              icon={<Shield />}
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setRollbackTarget({
                      partKind: 'kill_switch',
                      label: 'Kill-switch configuration',
                    })
                  }
                >
                  <History className="size-3.5 mr-1" />
                  Roll back
                </Button>
              }
            >
              <div className="space-y-1.5 text-xs">
                <div>
                  <span className="text-muted-foreground">Policy tier / grant policies:</span>{' '}
                  <code className="font-mono">
                    {parts && parts.harnesses.policyTiers.length > 0
                      ? parts.harnesses.policyTiers.join(', ')
                      : 'standard (default)'}
                  </code>
                </div>
                <div>
                  <span className="text-muted-foreground">Trace table:</span>{' '}
                  <Badge variant={parts?.harnesses.tracing.traceTableConfigured ? 'secondary' : 'outline'}>
                    {parts?.harnesses.tracing.traceTableConfigured ? 'Configured' : 'Not configured'}
                  </Badge>{' '}
                  · <span className="text-muted-foreground">Row filter:</span>{' '}
                  <Badge variant={parts?.harnesses.tracing.rowFilterConfigured ? 'secondary' : 'outline'}>
                    {parts?.harnesses.tracing.rowFilterConfigured ? 'Active' : 'None'}
                  </Badge>{' '}
                  {parts?.harnesses.tracing.traceViewDays !== null &&
                    parts?.harnesses.tracing.traceViewDays !== undefined && (
                      <span className="text-muted-foreground">({parts.harnesses.tracing.traceViewDays}d window)</span>
                    )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5" data-testid="mlflow-plugin-tier-status">
                  <span className="text-muted-foreground">MLflow plugin tier:</span>
                  <Badge
                    variant={
                      parts?.harnesses.tracing.mlflowPluginTierEnabled ||
                      (parts?.harnesses.tracing.traceWritersCount ?? 0) > 0
                        ? 'secondary'
                        : 'outline'
                    }
                  >
                    {parts?.harnesses.tracing.mlflowPluginTierEnabled ||
                    (parts?.harnesses.tracing.traceWritersCount ?? 0) > 0
                      ? 'On'
                      : 'Off'}
                  </Badge>
                  <Popover>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        aria-label="About MLflow plugin tier"
                        title="Separate-storage only; off by default."
                        className="inline-flex size-4 items-center justify-center rounded-full text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        <Info className="size-3.5" aria-hidden="true" />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent className="w-64 text-xs">Separate-storage only; off by default.</PopoverContent>
                  </Popover>
                </div>
                {publishedAgents.some((a) => a.agent === 'CODING_AGENT_CLAUDE_CODE' && a.tracingEnabled === true) &&
                  (parts?.harnesses.tracing.mlflowPluginTierEnabled ||
                    (parts?.harnesses.tracing.traceWritersCount ?? 0) > 0) && (
                    <div
                      className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-foreground"
                      role="alert"
                      data-testid="tracing-double-storage-warning"
                    >
                      <AlertTriangle className="size-4 shrink-0 text-warning-foreground mt-0.5" aria-hidden="true" />
                      <span>
                        Unity Gateway tracing and the MLflow plugin tier are both on — Claude Code sessions are stored
                        twice. Turn off the MLflow plugin tier unless traces need a separate table.
                      </span>
                    </div>
                  )}
                <div>
                  <span className="text-muted-foreground">Evaluation suite:</span>{' '}
                  <code className="font-mono">{defaultSuite}</code> ·{' '}
                  <span className="text-muted-foreground">In-app eval launch:</span>{' '}
                  <Badge variant={allowEvalLaunch ? 'secondary' : 'outline'}>
                    {allowEvalLaunch ? 'Enabled' : 'Disabled (allow_eval_launch=false)'}
                  </Badge>
                  {parts && !allowEvalLaunch && <EvalLaunchOffPointer />}
                </div>
              </div>
            </Panel>
          </div>
        </div>
      )}

      <QuickEditDraftDialog
        open={quickEdit !== null}
        onOpenChange={(open) => {
          if (!open) {
            setQuickEdit(null);
            setSignedProposal(null);
          }
        }}
        initial={quickEdit}
        initialProposal={signedProposal}
      />

      <RollbackPartDialog
        open={rollbackTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRollbackTarget(null);
        }}
        target={rollbackTarget}
      />

      <MeasureCandidateModal
        open={measureTarget !== null}
        onOpenChange={(open) => {
          if (!open) setMeasureTarget(null);
        }}
        target={measureTarget}
        defaultSuite={defaultSuite}
        allowEvalLaunch={allowEvalLaunch}
        workspaceUrl={workspaceUrl}
        regressionJobId={parts?.harnesses.regressionJobId ?? null}
        codexJobId={parts?.harnesses.codexJobId ?? null}
        modelOptions={modelRows}
        enabledAgents={publishedAgents}
        installedHarnessDefaults={installedHarnessDefaults}
      />

      <GuidedMcpDrawer open={mcpGuideOpen} onOpenChange={setMcpGuideOpen} catalog={catalog} />
    </div>
  );
}
