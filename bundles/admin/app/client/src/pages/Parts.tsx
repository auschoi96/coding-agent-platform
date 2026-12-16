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
  CheckCircle2,
  Code2,
  Cpu,
  FlaskConical,
  History,
  Info,
  Pencil,
  Plus,
  Settings2,
  Shield,
  ShieldAlert,
  Sparkles,
  Terminal,
  Users,
  Wrench,
} from 'lucide-react';
import { AddModelServiceForm } from '@/components/AddModelServiceForm';
import {
  KitBanner,
  KitTableRow,
  TableCardShell,
  TableNameCell,
  TableNumericCell,
  TableRowOverflowMenu,
  type FocusableElement,
  type TableOverflowAction,
} from '@/components/kit';
import { EvalLaunchOffPointer } from '@/components/EvalLaunchOffPointer';
import { MeasureCandidateModal, type MeasureCandidateTarget } from '@/components/MeasureCandidateModal';
import { ModelDetailSheet, type ModelServiceUsageMetrics } from '@/components/ModelDetailSheet';
import { QuickEditDraftDialog, type QuickEditInitialState } from '@/components/QuickEditDraftDialog';
import { RollbackPartDialog, type RollbackTarget } from '@/components/RollbackPartDialog';
import { SkillsUploadCard } from '@/components/SkillsUploadCard';
import {
  DataState,
  Failed,
  Loading,
  Nothing,
  PageHeader,
  Panel,
  SourceInfoPopover,
  StatusBadge,
} from '@/components/ui';
import { UsageRollupStamp } from '@/components/UsageRollupStamp';
import { count, formatHarnessDisplayName, formatRoutingSummary, money, ratio, shortModel, utc } from '@/lib/format';
import { HOME_RATE_LIMIT_THRESHOLD } from '@/lib/home-attention';
import { useCatalogParams, useJson, useKit } from '@/lib/kit';
import {
  resolveInstalledHarnessDefaultModel,
  ucSkillFqnToFolder,
  type InstalledHarnessDefaults,
  type PartMcpOption,
  type PartSkillOption,
} from '@/lib/measure-candidate';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import { computeUsageRollupFreshness } from '@/lib/usage-rollup-freshness';
import type { ConfigView, ServicesResponse, ServiceView } from '@/lib/types';
import { cn } from '@/lib/utils';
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
  { id: 'mcp', label: 'Tools' },
  { id: 'skills', label: 'Skills' },
  { id: 'harnesses', label: 'Policy' },
];

function resolvePartTab(raw: string | null): PartTabId {
  if (raw === 'mcp' || raw === 'tools') return 'mcp';
  if (raw === 'skills') return 'skills';
  if (raw === 'harnesses' || raw === 'policy') return 'harnesses';
  return 'models';
}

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
  return `${tasks} task${tasks === 1 ? '' : 's'}, ${invoked}/${totalTrials30d} trials (30d)`;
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
      fqn: svc.name.includes('.') ? svc.name : catalog ? `${catalog}.cap_gateway.${shortName}` : shortName,
      isBaseService: ['coding_default', 'coding_fast', 'coding_codex'].includes(shortName),
      isAdminOnly: shortName === 'cap_assistant' || shortName === 'cap_judge',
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

function formatP95Seconds(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  return `${(ms / 1000).toFixed(1)} s`;
}

function isModelRowHealthy(row: PartModelServiceRow): boolean {
  return !row.killed && !row.hasDrift && row.healthStatus === 'live' && Boolean(row.live) && row.repo.present;
}

function isModelRowUnknown(row: PartModelServiceRow): boolean {
  return !row.killed && !row.hasDrift && row.healthStatus === 'unknown';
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
              Register <code className="break-all">{catalog || '<catalog>'}.cap_gateway.&lt;mcp_name&gt;</code> pointing
              at that connection, choose an explicit <code>include_tools</code> allowlist, and grant{' '}
              <code>EXECUTE</code> to your developer and evaluation trial groups.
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
  const activeTab: PartTabId = resolvePartTab(searchParams.get('tab'));

  const partsRes = useJson<PartsOverviewResponse>('/api/cc/parts');
  const coverageRes = useJson<PartsCoverageResponse>('/api/cc/parts/coverage');
  // Fallback reads so existing SSR / unit tests mocking `/api/cc/config` & `/api/cc/model-services` keep working cleanly.
  const legacyConfig = useJson<ConfigView | null>('/api/cc/config');
  const legacyServices = useJson<ServicesResponse>('/api/cc/model-services');

  const baseCatalogParams = useCatalogParams();
  const [usageRetryNonce, setUsageRetryNonce] = useState(0);
  const usageParams = useMemo(
    () => (usageRetryNonce === 0 ? baseCatalogParams : { ...baseCatalogParams }),
    [baseCatalogParams, usageRetryNonce]
  );
  const usageQuery = useSwrAnalyticsQuery('service_usage_7d', usageParams);

  const [quickEdit, setQuickEdit] = useState<QuickEditInitialState | null>(null);
  const [signedProposal, setSignedProposal] = useState<PendingDraftProposal | null>(null);
  const [rollbackTarget, setRollbackTarget] = useState<RollbackTarget | null>(null);
  const [rollbackReturnFocus, setRollbackReturnFocus] = useState<FocusableElement | null>(null);
  const [measureTarget, setMeasureTarget] = useState<MeasureCandidateTarget | null>(null);
  const [mcpGuideOpen, setMcpGuideOpen] = useState(false);
  const [addModelOpen, setAddModelOpen] = useState(false);
  const [selectedModelName, setSelectedModelName] = useState<string | null>(null);
  const [detailReturnFocus, setDetailReturnFocus] = useState<FocusableElement | null>(null);
  const [showOutsideEndpoints, setShowOutsideEndpoints] = useState(false);

  const parts = partsRes.data;
  const tracing = parts?.harnesses.tracing;
  const transcriptsUnavailable =
    tracing && 'traceTableUnavailable' in tracing && tracing.traceTableUnavailable === true;
  const coverage = coverageRes.data;
  const catalog = parts?.catalog?.trim() || '';
  const target = parts?.target?.trim() || '';
  const kit = useKit();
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
        tracingKnown: true,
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
        tracingKnown: false,
        httpHeaderKeys: [] as string[],
      }));
    }
    return [];
  }, [parts, legacyConfig.data]);

  const defaultServiceShortNames = useMemo(() => {
    const out = new Set<string>();
    for (const agent of publishedAgents) {
      for (const value of Object.values(agent.defaults)) {
        if (value) out.add(shortModel(value));
      }
    }
    return out;
  }, [publishedAgents]);

  const usageRows = useMemo(() => usageQuery.data ?? [], [usageQuery.data]);
  const usageFreshness = useMemo(() => computeUsageRollupFreshness(usageQuery.data), [usageQuery.data]);

  const { usageByFqn, outsideKitUsageRows } = useMemo(() => {
    const kitByFqn = new Map(modelRows.map((r) => [r.fqn, r.fqn]));
    const kitByShort = new Map(modelRows.map((r) => [r.shortName, r.fqn]));
    const byFqn = new Map<string, ModelServiceUsageMetrics & { service_name: string }>();
    const outside: typeof usageRows = [];

    for (const u of usageRows) {
      const matchedFqn =
        kitByFqn.get(u.service_name) ?? (!u.service_name.includes('.') ? kitByShort.get(u.service_name) : undefined);
      if (matchedFqn) {
        const existing = byFqn.get(matchedFqn);
        if (!existing || u.service_name === matchedFqn) {
          byFqn.set(matchedFqn, u);
        }
      } else {
        outside.push(u);
      }
    }
    return { usageByFqn: byFqn, outsideKitUsageRows: outside };
  }, [modelRows, usageRows]);

  const outsideSummary = useMemo(() => {
    if (outsideKitUsageRows.length === 0) return null;
    let totalRequests = 0;
    let pricedCost = 0;
    let pricedCount = 0;
    let unpricedCount = 0;
    let currency: string | null = null;

    for (const r of outsideKitUsageRows) {
      totalRequests += r.requests ?? 0;
      if (r.list_cost !== null && r.list_cost !== undefined && Number.isFinite(r.list_cost)) {
        pricedCost += r.list_cost;
        pricedCount += 1;
        if (!currency && r.currency_code) currency = r.currency_code;
      } else if ((r.requests ?? 0) > 0) {
        unpricedCount += 1;
      }
    }

    const costLabel =
      pricedCount > 0 && unpricedCount === 0
        ? `${money(pricedCost, currency)} at list price`
        : pricedCount > 0 && unpricedCount > 0
          ? `${money(pricedCost, currency)} partial list price (some unpriced)`
          : 'unknown cost (unpriced)';

    return {
      endpointCount: outsideKitUsageRows.length,
      totalRequests,
      costLabel,
    };
  }, [outsideKitUsageRows]);

  const selectedModelRow = useMemo(
    () => (selectedModelName ? (modelRows.find((r) => r.shortName === selectedModelName) ?? null) : null),
    [modelRows, selectedModelName]
  );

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
    setAddModelOpen(false);
    setQuickEdit({ kind: 'add_model_service' });
    setSignedProposal(proposal);
  };

  const openModelDetail = (row: PartModelServiceRow, triggerEl?: FocusableElement | null) => {
    setDetailReturnFocus(triggerEl ?? null);
    setSelectedModelName(row.shortName);
  };

  const openMeasureForModel = (row: PartModelServiceRow) => {
    setSelectedModelName(null);
    setMeasureTarget({
      kind: 'model',
      name: row.shortName,
      candidateValue: row.fqn,
      livePricingModel: row.pricingDestinationModel,
      currentLivePricingModel: currentDefaultLiveModel,
      declaredTaskCount: 0,
      declaredTasks: [],
    });
  };

  const openRollbackForModel = (row: PartModelServiceRow, triggerEl?: FocusableElement | null) => {
    setSelectedModelName(null);
    setRollbackReturnFocus(triggerEl ?? null);
    setRollbackTarget({
      partKind: 'model_service',
      partName: row.shortName,
      label: row.shortName,
    });
  };

  const openKillOrRestoreForModel = (row: PartModelServiceRow) => {
    setSelectedModelName(null);
    openQuickEdit({
      kind: row.killed ? 'restore_model_service' : 'kill_model_service',
      service: row.shortName,
    });
  };

  const defaultSuite = parts?.harnesses.evalSuite ?? (target ? `envs/${target}/suites/own-work.yaml` : '');
  const allowEvalLaunch = parts?.harnesses.allowEvalLaunch ?? false;
  const totalTrials30d = coverage?.totalTrials30d ?? 0;

  const measureSkillOptions = useMemo<PartSkillOption[]>(
    () =>
      (parts?.skills.rows ?? []).map((s) => ({
        fqn: s.fqn,
        skillName: s.skillName,
        version: s.version,
        folder: ucSkillFqnToFolder(s.fqn),
        inConfig: s.inConfig,
        inRepoOverlay: s.inRepoOverlay,
        declaredTasks: coverage?.skills[s.skillName]?.declaredTasks ?? coverage?.skills[s.fqn]?.declaredTasks,
      })),
    [parts, coverage]
  );
  const measureMcpOptions = useMemo<PartMcpOption[]>(
    () =>
      (parts?.mcp.rows ?? []).map((m) => ({
        fqn: m.fqn,
        shortName: m.shortName,
        inConfig: m.status === 'live' || m.status === 'config_only',
        declaredTasks: coverage?.mcpServers[m.fqn]?.declaredTasks ?? coverage?.mcpServers[m.shortName]?.declaredTasks,
      })),
    [parts, coverage]
  );

  const healthyCount = modelRows.filter(isModelRowHealthy).length;
  const unknownCount = modelRows.filter(isModelRowUnknown).length;
  const issueCount = modelRows.length - healthyCount - unknownCount;

  const modelStatusSummary =
    modelRows.length === 0 ? null : issueCount === 0 && unknownCount === 0 ? (
      <span
        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
        data-testid="models-health-summary"
      >
        <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />
        <span>
          {modelRows.length === 1
            ? '1 service is live and matches the repo'
            : `All ${modelRows.length} are live and match the repo`}
        </span>
      </span>
    ) : issueCount === 0 ? (
      <span
        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
        data-testid="models-health-summary"
      >
        <AlertTriangle className="size-3.5 shrink-0 text-warning-foreground" aria-hidden="true" />
        <span>Status unknown for {unknownCount}: Unity Catalog couldn&apos;t be read</span>
      </span>
    ) : unknownCount === 0 ? (
      <span className="inline-flex items-center gap-1.5 text-xs text-destructive" data-testid="models-health-summary">
        <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
        <span>
          {issueCount} of {modelRows.length} need attention
        </span>
      </span>
    ) : (
      <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 text-xs" data-testid="models-health-summary">
        <span className="inline-flex items-center gap-1.5 text-destructive">
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {issueCount} of {modelRows.length} need attention
          </span>
        </span>
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <span>Status unknown for {unknownCount}: Unity Catalog couldn&apos;t be read</span>
        </span>
      </span>
    );

  return (
    <div className="min-w-0 max-w-full space-y-5">
      <div data-tour="models">
        <PageHeader title={PAGE_PLAIN_COPY.models.title} />
      </div>

      {/* Kit §9.3 Underline tab bar (Lava active underline) + single navy primary button top-right */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule">
        <div className="flex flex-wrap items-center gap-5" role="tablist" aria-label="Catalog sections">
          {TAB_ITEMS.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => switchTab(tab.id)}
                className={cn(
                  'relative -mb-px whitespace-nowrap border-b-2 px-0.5 pb-2.5 pt-1 text-sm transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                  selected
                    ? 'border-brand font-semibold text-foreground'
                    : 'border-transparent font-normal text-muted-foreground hover:text-foreground'
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-2 pb-2">
          {activeTab === 'models' && (
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="catalog-add-model-btn"
              onClick={() => setAddModelOpen(true)}
            >
              <Plus className="size-3.5 mr-1.5" aria-hidden="true" />
              Add model
            </Button>
          )}
          {activeTab === 'mcp' && (
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="catalog-add-tool-btn"
              onClick={() => openQuickEdit({ kind: 'add_mcp_server' })}
            >
              <Plus className="size-3.5 mr-1.5" aria-hidden="true" />
              Add tool
            </Button>
          )}
          {activeTab === 'skills' && (
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="catalog-add-skill-btn"
              onClick={() => openQuickEdit({ kind: 'set_enabled_skills' })}
            >
              <Plus className="size-3.5 mr-1.5" aria-hidden="true" />
              Add skill
            </Button>
          )}
        </div>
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

      {/* ---- TAB 1: MODELS (Kit §9.3 merged table + detail side panel + non-kit footer) ---- */}
      {activeTab === 'models' && (
        <div className="min-w-0 space-y-5" data-testid="parts-tab-models">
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

          <TableCardShell
            title="Model services"
            statusSummary={modelStatusSummary}
            rightMeta={
              <span className="inline-flex flex-wrap items-center gap-2" data-testid="models-usage-window">
                <span>Last 7 days</span>
                {!usageQuery.error && !(usageQuery.loading && usageQuery.data === null) && (
                  <UsageRollupStamp freshness={usageFreshness} testId="parts-models-rollup-stamp" />
                )}
                <SourceInfoPopover
                  source="LIVE Unity Catalog model-services vs repo/applied model_services*.yml; usage from cap_obs.service_usage_7d_rollup (list prices)"
                  compact
                />
              </span>
            }
            loading={partsRes.loading && legacyServices.loading}
            error={partsRes.error && legacyServices.error ? partsRes.error : null}
            empty={modelRows.length === 0}
            emptyMessage={PAGE_PLAIN_COPY.models.servicesEmptyState}
            footer={
              outsideSummary || usageQuery.error ? (
                <div className="space-y-3">
                  {usageQuery.error && (
                    <div
                      data-testid="models-usage-error-footer"
                      className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"
                    >
                      <span>Couldn&apos;t load 7-day usage metrics from the SQL warehouse.</span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        onClick={() => setUsageRetryNonce((n) => n + 1)}
                      >
                        Retry
                      </Button>
                    </div>
                  )}
                  {outsideSummary && (
                    <div
                      data-testid="outside-kit-endpoints-summary"
                      className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"
                    >
                      <span>
                        {outsideSummary.endpointCount === 1
                          ? `1 other endpoint was called outside the kit: ${count(outsideSummary.totalRequests)} requests and ${outsideSummary.costLabel}.`
                          : `${outsideSummary.endpointCount} other endpoints were called outside the kit: ${count(outsideSummary.totalRequests)} requests and ${outsideSummary.costLabel}.`}
                      </span>
                      <button
                        type="button"
                        data-testid="toggle-outside-endpoints"
                        aria-expanded={showOutsideEndpoints}
                        onClick={() => setShowOutsideEndpoints((prev) => !prev)}
                        className="shrink-0 font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                      >
                        {showOutsideEndpoints ? 'Hide them' : 'Show them'}
                      </button>
                    </div>
                  )}
                  {outsideSummary && showOutsideEndpoints && (
                    <div className="w-full overflow-x-auto rounded-lg border border-border bg-background">
                      <Table data-testid="outside-kit-endpoints-table">
                        <TableHeader>
                          <TableRow className="bg-muted/35 hover:bg-muted/35">
                            <TableHead className="pl-4 text-xs">Endpoint</TableHead>
                            <TableHead className="px-3 text-right text-xs">Requests</TableHead>
                            <TableHead className="px-3 text-right text-xs">Success</TableHead>
                            <TableHead className="px-3 text-right text-xs">p95, worst day</TableHead>
                            <TableHead className="pl-3 pr-4 text-right text-xs">Cost</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {outsideKitUsageRows.map((u) => {
                            const hasUnpricedTraffic =
                              (u.list_cost === null || u.list_cost === undefined) && (u.requests ?? 0) > 0;
                            return (
                              <TableRow key={u.service_name}>
                                <TableCell
                                  className="pl-4 pr-3 font-mono text-xs font-medium text-foreground break-all"
                                  title={u.service_name}
                                >
                                  {shortModel(u.service_name)}
                                </TableCell>
                                <TableCell className="px-3 text-right font-mono text-xs tabular-nums">
                                  {count(u.requests)}
                                </TableCell>
                                <TableCell className="px-3 text-right font-mono text-xs tabular-nums">
                                  {ratio(u.succeeded, u.requests)}
                                </TableCell>
                                <TableCell className="px-3 text-right font-mono text-xs tabular-nums">
                                  {formatP95Seconds(u.worst_daily_p95_ms)}
                                </TableCell>
                                <TableCell className="pl-3 pr-4 text-right font-mono text-xs tabular-nums">
                                  {u.list_cost !== null && u.list_cost !== undefined ? (
                                    money(u.list_cost, u.currency_code)
                                  ) : hasUnpricedTraffic ? (
                                    <span className="font-sans text-muted-foreground">Unknown</span>
                                  ) : (
                                    '—'
                                  )}
                                </TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </div>
              ) : undefined
            }
          >
            <Table data-testid="models-services-table">
              <TableHeader>
                <TableRow className="bg-muted/35 hover:bg-muted/35">
                  <TableHead className="pl-5 text-xs">Model service</TableHead>
                  <TableHead className="px-4 text-xs">Used by</TableHead>
                  <TableHead className="px-4 text-right text-xs">Requests</TableHead>
                  <TableHead className="px-4 text-right text-xs">Success</TableHead>
                  <TableHead className="px-4 text-right text-xs whitespace-nowrap">p95, worst day</TableHead>
                  <TableHead className="px-4 text-right text-xs">Cost</TableHead>
                  <TableHead className="w-12 pr-4 text-right text-xs">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {modelRows.map((row) => {
                  const usage = usageByFqn.get(row.fqn) ?? null;
                  const listedNames = row.listedInHarnesses.map(formatHarnessDisplayName);
                  const isDefaultModel = defaultServiceShortNames.has(row.shortName);
                  const reqs7d = usage?.requests ?? 0;
                  const throttled7d = usage?.throttled ?? 0;
                  const isRateLimited =
                    reqs7d > 0 && throttled7d > 0 && throttled7d / reqs7d >= HOME_RATE_LIMIT_THRESHOLD;
                  const routingLine = formatRoutingSummary(row.live?.destinations ?? [], row.live?.fallbacks ?? [], {
                    healthStatus: row.healthStatus,
                  });

                  const overflowActions: TableOverflowAction[] = [
                    {
                      id: 'details',
                      label: 'View details',
                      onSelect: (triggerEl) => openModelDetail(row, triggerEl),
                    },
                    ...(!row.isAdminOnly
                      ? [
                          {
                            id: 'measure',
                            label: 'Measure a change to this model',
                            onSelect: () => openMeasureForModel(row),
                          },
                        ]
                      : []),
                    {
                      id: 'rollback',
                      label: 'Roll back to an earlier version',
                      onSelect: (triggerEl) => openRollbackForModel(row, triggerEl),
                    },
                    {
                      id: 'kill',
                      label: row.killed ? 'Turn on' : 'Turn off',
                      destructive: !row.killed,
                      onSelect: () => openKillOrRestoreForModel(row),
                    },
                  ];

                  const costLoading = usageQuery.loading && !usageQuery.data;
                  const costError = Boolean(usageQuery.error);
                  const usageLoaded = !costLoading && !costError && usageQuery.data !== null;
                  const costUnpriced =
                    !costLoading &&
                    !costError &&
                    usage !== null &&
                    (usage.list_cost === null || usage.list_cost === undefined) &&
                    (usage.requests ?? 0) > 0;
                  const costValue =
                    usage && usage.list_cost !== null && usage.list_cost !== undefined
                      ? money(usage.list_cost, usage.currency_code)
                      : '—';

                  return (
                    <KitTableRow
                      key={row.shortName}
                      selected={selectedModelName === row.shortName}
                      onOpenDetail={(rowEl) => openModelDetail(row, rowEl)}
                    >
                      <TableNameCell
                        mono
                        className="max-w-[26rem] whitespace-normal"
                        name={
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="break-all">{row.shortName}</span>
                            {row.killed && (
                              <StatusBadge tone="bad" data-testid={`off-badge-${row.shortName}`}>
                                Off
                              </StatusBadge>
                            )}
                            {row.hasDrift && (
                              <StatusBadge tone="bad" data-testid={`drift-badge-${row.shortName}`}>
                                {DRIFT_BADGE_LABEL}
                              </StatusBadge>
                            )}
                            {!row.killed && row.healthStatus === 'uc_only' && (
                              <StatusBadge
                                tone="warn"
                                title="Live in Unity Catalog, not yet listed in developer pickers."
                              >
                                Unlisted
                              </StatusBadge>
                            )}
                            {!row.killed && row.healthStatus === 'unknown' && (
                              <StatusBadge tone="neutral">Unknown</StatusBadge>
                            )}
                            {!row.killed && row.healthStatus === 'config_only' && (
                              <StatusBadge tone="warn">Config-only</StatusBadge>
                            )}
                            {isRateLimited && <StatusBadge tone="warn">Rate limited</StatusBadge>}
                          </div>
                        }
                        secondary={
                          <div className="space-y-0.5 whitespace-normal">
                            <div className="break-words">{routingLine}</div>
                            {row.driftSummary && (
                              <div className="font-mono text-xs text-destructive break-words whitespace-normal">
                                {row.driftSummary}
                              </div>
                            )}
                            {row.live?.error && (
                              <div className="text-xs text-destructive break-words">{row.live.error}</div>
                            )}
                          </div>
                        }
                      />

                      <TableCell className="px-4 py-3 align-middle whitespace-normal">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {row.isAdminOnly ? (
                            <Badge variant="outline" className="text-xs">
                              Admin only
                            </Badge>
                          ) : listedNames.length > 0 ? (
                            <>
                              {listedNames.map((name) => (
                                <Badge key={name} variant="secondary" className="text-xs">
                                  {name}
                                </Badge>
                              ))}
                              {isDefaultModel && (
                                <Badge variant="outline" className="text-xs">
                                  Default
                                </Badge>
                              )}
                            </>
                          ) : (
                            <span className="text-xs text-muted-foreground">Unlisted</span>
                          )}
                        </div>
                      </TableCell>

                      <TableNumericCell
                        loading={costLoading}
                        unknown={costError}
                        value={
                          usage
                            ? count(usage.requests)
                            : usageLoaded && usageFreshness.status !== 'awaiting'
                              ? '0'
                              : '—'
                        }
                      />
                      <TableNumericCell
                        loading={costLoading}
                        unknown={costError}
                        value={usage ? ratio(usage.succeeded, usage.requests) : '—'}
                      />
                      <TableNumericCell
                        loading={costLoading}
                        unknown={costError}
                        value={usage ? formatP95Seconds(usage.worst_daily_p95_ms) : '—'}
                      />
                      <TableNumericCell loading={costLoading} unknown={costError || costUnpriced} value={costValue} />

                      <TableCell className="w-12 py-3 pl-2 pr-4 text-right align-middle">
                        <TableRowOverflowMenu rowLabel={row.shortName} actions={overflowActions} />
                      </TableCell>
                    </KitTableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableCardShell>
        </div>
      )}

      {/* ---- TAB 2: TOOLS (MCP) ---- */}
      {activeTab === 'mcp' && (
        <div className="min-w-0 space-y-5" data-testid="parts-tab-mcp">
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
              className="rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5 text-xs space-y-1.5"
            >
              <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                <Users className="size-3.5 text-primary" />
                <span>Who can use Tools (MCP)</span>
                <Badge variant="outline" className="text-xs">
                  {CONFIG_ACCESS_SOURCE_LABEL}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
                <span className="break-words">
                  Configured client users (<code>terraform.model_service_users</code>):{' '}
                  {parts.mcp.whoCanUse.modelServiceUsers.length > 0 ? (
                    <code className="font-mono text-foreground break-all">
                      {parts.mcp.whoCanUse.modelServiceUsers.map(who).join(', ')}
                    </code>
                  ) : (
                    <span>none configured in kit.yaml</span>
                  )}
                </span>
                {parts.mcp.whoCanUse.mcpGrantPolicies.length > 0 && (
                  <span className="break-words">
                    MCP grant policies:{' '}
                    <code className="font-mono text-foreground break-all">
                      {parts.mcp.whoCanUse.mcpGrantPolicies
                        .map((p) => `${p.name} (${p.schema}: ${p.principals.map(who).join(', ') || 'none'})`)
                        .join('; ')}
                    </code>
                  </span>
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
                  onClick={() => openQuickEdit({ kind: 'remove_mcp_server' })}
                  className="border-destructive-line text-destructive hover:bg-destructive-subtle hover:text-destructive"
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
              <div className="w-full overflow-x-auto">
                <Table data-testid="mcp-services-table">
                  <TableHeader>
                    <TableRow className="bg-muted/35 hover:bg-muted/35">
                      <TableHead className="pl-4 text-xs">MCP service</TableHead>
                      <TableHead className="text-xs">Status</TableHead>
                      <TableHead className="text-xs">Who can use ({CONFIG_ACCESS_SOURCE_LABEL})</TableHead>
                      <TableHead className="text-xs">Connection &amp; tool selectors</TableHead>
                      <TableHead className="text-xs">30d benchmark coverage</TableHead>
                      <TableHead data-testid="mcp-actions-header" className="pr-4 text-right text-xs whitespace-nowrap">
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
                          <TableCell className="pl-4 space-y-1 whitespace-normal break-words">
                            <div className="font-mono text-xs font-semibold break-all">{mcp.fqn}</div>
                            {mcp.owner && <div className="text-xs text-muted-foreground">owner {mcp.owner}</div>}
                            {mcp.mdmNote && <div className="text-xs text-warning-foreground">{mcp.mdmNote}</div>}
                          </TableCell>
                          <TableCell className="whitespace-normal">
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
                          <TableCell className="text-xs space-y-0.5 whitespace-normal break-words">
                            <div className="font-mono break-all">
                              {cfgUsers.length > 0 ? cfgUsers.map(who).join(', ') : '—'}
                            </div>
                            {matchingPolicies.map((pol) => (
                              <div key={pol.name} className="text-xs text-muted-foreground break-words">
                                policy <code>{pol.name}</code>: {pol.principals.map(who).join(', ')}
                              </div>
                            ))}
                            <div className="text-xs text-muted-foreground">{CONFIG_ACCESS_SOURCE_LABEL}</div>
                          </TableCell>
                          <TableCell className="text-xs space-y-0.5 whitespace-normal break-words">
                            <div>
                              {mcp.sourceConnection ? `connection: ${mcp.sourceConnection}` : 'managed service'}
                            </div>
                            {mcp.includeToolSelectors.length > 0 && (
                              <div className="font-mono text-xs text-muted-foreground break-words">
                                tools: {mcp.includeToolSelectors.join(', ')}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="text-xs space-y-1 whitespace-normal break-words">
                            <Badge variant="outline" className="font-mono text-xs">
                              {formatCoverageBadge(cov, totalTrials30d)}
                            </Badge>
                            <div>
                              <Link
                                to={transcriptsUnavailable ? '/evals?view=studio' : deepLink}
                                className="text-xs text-link underline-offset-4 hover:underline"
                              >
                                {transcriptsUnavailable
                                  ? 'Draft a test in Study Studio'
                                  : 'Build test from sessions using this part'}
                              </Link>
                            </div>
                          </TableCell>
                          <TableCell
                            data-testid={`mcp-actions-cell-${mcp.shortName}`}
                            className="pr-4 text-right whitespace-normal"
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
              </div>
            )}
          </Panel>
        </div>
      )}

      {/* ---- TAB 3: SKILLS ---- */}
      {activeTab === 'skills' && (
        <div className="min-w-0 space-y-5" data-testid="parts-tab-skills">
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
              className="rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5 text-xs space-y-1.5"
            >
              <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                <Users className="size-3.5 text-primary" />
                <span>Who can use Skills</span>
                <Badge variant="outline" className="text-xs">
                  {CONFIG_ACCESS_SOURCE_LABEL}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
                <span>
                  Stable readers:{' '}
                  <code className="font-mono text-foreground break-all">
                    {parts.skills.whoCanUse.stableReaders.length > 0
                      ? parts.skills.whoCanUse.stableReaders.map(who).join(', ')
                      : 'none'}
                  </code>
                </span>
                <span>
                  Beta readers:{' '}
                  <code className="font-mono text-foreground break-all">
                    {parts.skills.whoCanUse.betaReaders.length > 0
                      ? parts.skills.whoCanUse.betaReaders.map(who).join(', ')
                      : 'none'}
                  </code>
                </span>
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
              <div className="w-full overflow-x-auto">
                <Table data-testid="skills-table">
                  <TableHeader>
                    <TableRow className="bg-muted/35 hover:bg-muted/35">
                      <TableHead className="pl-4 text-xs">Skill &amp; version</TableHead>
                      <TableHead className="text-xs">Channel &amp; UC state</TableHead>
                      <TableHead className="text-xs">Who can use ({CONFIG_ACCESS_SOURCE_LABEL})</TableHead>
                      <TableHead className="text-xs">Finalized</TableHead>
                      <TableHead className="text-xs">30d benchmark coverage</TableHead>
                      <TableHead
                        data-testid="skills-actions-header"
                        className="pr-4 text-right text-xs whitespace-nowrap"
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
                          <TableCell className="pl-4 space-y-0.5 whitespace-normal break-words">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-xs font-semibold">{sk.skillName}</span>
                              {sk.version && <Badge variant="outline">{sk.version}</Badge>}
                            </div>
                            <div className="font-mono text-xs text-muted-foreground break-all">{sk.fqn}</div>
                            {sk.description && <div className="text-xs text-muted-foreground">{sk.description}</div>}
                          </TableCell>
                          <TableCell className="space-y-1 whitespace-normal">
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
                          <TableCell className="text-xs space-y-0.5 whitespace-normal break-words">
                            <div className="font-mono break-all">
                              {readersForChannel.length > 0 ? readersForChannel.map(who).join(', ') : '—'}
                            </div>
                            <div className="text-xs text-muted-foreground">{CONFIG_ACCESS_SOURCE_LABEL}</div>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground whitespace-normal break-words">
                            {sk.finalizeTime ? utc(sk.finalizeTime) : '—'}
                          </TableCell>
                          <TableCell className="text-xs space-y-1 whitespace-normal break-words">
                            <Badge variant="outline" className="font-mono text-xs">
                              {formatCoverageBadge(cov, totalTrials30d)}
                            </Badge>
                            {declaredCount === 0 && (
                              <div>
                                <Link
                                  to={transcriptsUnavailable ? '/evals?view=studio' : deepLink}
                                  className="text-xs font-medium text-link underline-offset-4 hover:underline"
                                >
                                  {transcriptsUnavailable
                                    ? 'Draft a test in Study Studio'
                                    : 'Build test from sessions using this skill'}
                                </Link>
                              </div>
                            )}
                          </TableCell>
                          <TableCell
                            data-testid={`skills-actions-cell-${sk.skillName}`}
                            className="pr-4 text-right whitespace-normal"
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
              </div>
            )}
          </Panel>
          <SkillsUploadCard onOpenManageSkills={() => openQuickEdit({ kind: 'set_enabled_skills' })} />
        </div>
      )}

      {/* ---- TAB 4: POLICY (Harnesses & policy) ---- */}
      {activeTab === 'harnesses' && (
        <div className="min-w-0 space-y-5" data-testid="parts-tab-harnesses">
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
                  onClick={() => openQuickEdit({ kind: 'offer_system_ai_model' })}
                  className="border-destructive-line text-destructive hover:bg-destructive-subtle hover:text-destructive"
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
                  const displayName = formatHarnessDisplayName(h.agent);
                  const defaultEntries = Object.entries(h.defaults);
                  return (
                    <div
                      key={h.agent}
                      data-testid={`harness-card-${h.agent}`}
                      className="min-w-0 rounded-lg border border-border/70 bg-muted/25 p-3.5 space-y-2.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                            {isCodex ? <Code2 className="size-4" /> : <Terminal className="size-4" />}
                          </span>
                          <span className="font-semibold text-foreground">{displayName}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {h.isDefault && <Badge variant="secondary">Default agent</Badge>}
                          <Badge variant="outline">
                            {h.source === 'model_services' ? 'Static list' : h.source.replace(/_/g, ' ')}
                          </Badge>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-label={`Edit ${displayName} models`}
                            data-testid={`edit-harness-models-${h.agent}`}
                            className="h-7 px-2 text-xs"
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
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-label={`Edit ${displayName} settings`}
                            data-testid={`edit-harness-settings-${h.agent}`}
                            className="h-7 px-2 text-xs"
                            onClick={() =>
                              openQuickEdit({
                                kind: 'set_harness_settings',
                                agent: h.agent,
                                settingKey: 'tracing',
                                tracingEnabled: h.tracingEnabled,
                                tracingKnown: h.tracingKnown,
                                smartRoutingEnabled: h.smartRoutingEnabled,
                                httpHeaderKeys: h.httpHeaderKeys,
                                lockAgent: true,
                              })
                            }
                          >
                            <Settings2 className="size-3 mr-1" />
                            Edit settings
                          </Button>
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-1.5">
                        {h.models.map((m) => (
                          <Badge key={m} variant="outline" className="font-mono text-xs bg-card">
                            {shortModel(m)}
                          </Badge>
                        ))}
                        {h.location && (
                          <span className="text-xs text-muted-foreground break-words">
                            every service in {h.location} the developer can use
                          </span>
                        )}
                      </div>

                      {defaultEntries.length > 0 && (
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
                          {defaultEntries.map(([k, v]) => (
                            <span key={k} className="break-words">
                              {k
                                .replace(/^default_/, '')
                                .replace(/_model$/, '')
                                .replace(/_/g, ' ') || 'default'}
                              : <code className="font-mono text-foreground">{shortModel(v)}</code>
                            </span>
                          ))}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
                        <span>
                          Smart routing:{' '}
                          <code className="text-foreground">
                            {h.smartRoutingEnabled === null ? 'default' : h.smartRoutingEnabled ? 'on' : 'off'}
                          </code>
                        </span>
                        <span>
                          Tracing:{' '}
                          <code className="text-foreground">
                            {h.tracingEnabled === true
                              ? 'On'
                              : h.tracingEnabled === false
                                ? 'Off'
                                : h.tracingKnown
                                  ? 'Off (not set)'
                                  : 'Unknown'}
                          </code>
                        </span>
                      </div>

                      {h.httpHeaderKeys.length > 0 && (
                        <div className="text-muted-foreground break-words">
                          Header keys: <code className="font-mono text-foreground">{h.httpHeaderKeys.join(', ')}</code>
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
                  <div className="w-full overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow className="bg-muted/35 hover:bg-muted/35">
                          <TableHead className="pl-4 text-xs">Service &amp; status</TableHead>
                          <TableHead className="text-xs">Compatible harnesses</TableHead>
                          <TableHead className="text-xs">Rate limits</TableHead>
                          <TableHead className="pr-4 text-xs">Who can call it</TableHead>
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
                                    <Badge variant="destructive">Off</Badge>
                                  ) : row.healthStatus === 'live' ? (
                                    <Badge variant="secondary">Live</Badge>
                                  ) : row.healthStatus === 'uc_only' ? (
                                    <Badge variant="outline">Unlisted</Badge>
                                  ) : row.healthStatus === 'unknown' ? (
                                    <Badge variant="outline">Unknown</Badge>
                                  ) : (
                                    <Badge variant="outline">Config-only</Badge>
                                  )}
                                  {row.isAdminOnly && <Badge variant="outline">Admin only</Badge>}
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
                              <TableCell className="pr-4 text-xs break-words">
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
                  </div>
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
              <div className="space-y-2 text-xs">
                <div className="break-words">
                  <span className="text-muted-foreground">Policy tier / grant policies:</span>{' '}
                  <code className="font-mono">
                    {parts && parts.harnesses.policyTiers.length > 0
                      ? parts.harnesses.policyTiers.join(', ')
                      : 'standard (default)'}
                  </code>
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="text-muted-foreground">Trace table:</span>
                    <Badge variant={tracing?.traceTableConfigured ? 'secondary' : 'outline'}>
                      {transcriptsUnavailable
                        ? 'Unavailable'
                        : tracing?.traceTableConfigured
                          ? 'Configured'
                          : 'Not configured'}
                    </Badge>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="text-muted-foreground">Row filter:</span>
                    <Badge variant={parts?.harnesses.tracing.rowFilterConfigured ? 'secondary' : 'outline'}>
                      {parts?.harnesses.tracing.rowFilterConfigured ? 'Active' : 'None'}
                    </Badge>
                  </span>
                  {parts?.harnesses.tracing.traceViewDays !== null &&
                    parts?.harnesses.tracing.traceViewDays !== undefined && (
                      <span className="text-muted-foreground">({parts.harnesses.tracing.traceViewDays}d window)</span>
                    )}
                </div>
                {transcriptsUnavailable && (
                  <KitBanner variant="info" title="The kit cannot read Unity Gateway transcripts.">
                    Workspace sessions won’t appear in the benchmark picker. You can still review usage and cost, upload
                    examples or draft benchmarks manually in Study Studio.
                  </KitBanner>
                )}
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
                    <KitBanner
                      variant="caution"
                      testId="tracing-double-storage-warning"
                      title="Unity Gateway tracing and the MLflow plugin tier are both on. Claude Code sessions may be stored twice."
                    >
                      Turn off the MLflow plugin tier unless traces need a separate table.
                    </KitBanner>
                  )}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <span className="break-all">
                      <span className="text-muted-foreground">Evaluation suite:</span>{' '}
                      <code className="font-mono" data-testid="policy-eval-suite">
                        {defaultSuite || '—'}
                      </code>
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="text-muted-foreground">In-app eval launch:</span>
                      <Badge variant={allowEvalLaunch ? 'secondary' : 'outline'}>
                        {allowEvalLaunch ? 'Enabled' : 'Disabled (allow_eval_launch=false)'}
                      </Badge>
                    </span>
                  </div>
                  {parts && !allowEvalLaunch && <EvalLaunchOffPointer />}
                </div>
              </div>
            </Panel>
          </div>
        </div>
      )}

      {/* Kit §9.3 Add model dialog (replaces inline explainer card) */}
      <Dialog open={addModelOpen} onOpenChange={setAddModelOpen}>
        <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add a model service</DialogTitle>
            <DialogDescription>
              Pick a primary and optional fallback model from Unity Catalog to draft a governed change set.
            </DialogDescription>
          </DialogHeader>
          <AddModelServiceForm
            embedded
            existingServiceNames={modelRows.map((r) => r.shortName)}
            foundationModels={parts?.models.foundationModels ?? []}
            foundationModelsSource={parts?.models.foundationModelsSource}
            foundationModelsFallbackReason={parts?.models.foundationModelsFallbackReason ?? null}
            onSignedProposal={openSignedConfirmCard}
            onCancel={() => setAddModelOpen(false)}
          />
        </DialogContent>
      </Dialog>

      {/* Kit §9.3 Model detail side panel (`board-model-detail-panel.png`) */}
      <ModelDetailSheet
        row={selectedModelRow}
        usage={selectedModelRow ? (usageByFqn.get(selectedModelRow.fqn) ?? null) : null}
        usageLoading={usageQuery.loading && !usageQuery.data}
        usageError={usageQuery.error}
        usageFreshness={!usageQuery.error && !(usageQuery.loading && usageQuery.data === null) ? usageFreshness : null}
        returnFocusTo={detailReturnFocus}
        onClose={() => setSelectedModelName(null)}
        onMeasure={openMeasureForModel}
        onRollback={(row) => openRollbackForModel(row, detailReturnFocus)}
        onKillOrRestore={openKillOrRestoreForModel}
      />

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
        returnFocusTo={rollbackReturnFocus}
      />

      <MeasureCandidateModal
        open={measureTarget !== null}
        onOpenChange={(open) => {
          if (!open) setMeasureTarget(null);
        }}
        target={measureTarget}
        defaultSuite={defaultSuite}
        allowEvalLaunch={allowEvalLaunch}
        workspaceUrl={workspaceUrl || kit.workspaceUrl || ''}
        regressionJobId={parts?.harnesses.regressionJobId ?? null}
        codexJobId={parts?.harnesses.codexJobId ?? null}
        modelOptions={modelRows}
        enabledAgents={publishedAgents}
        installedHarnessDefaults={installedHarnessDefaults}
        skillOptions={measureSkillOptions}
        mcpOptions={measureMcpOptions}
        partCoverage={coverage}
        watchCatalog={kit.catalog}
        currentUser={kit.user ?? ''}
      />

      <GuidedMcpDrawer open={mcpGuideOpen} onOpenChange={setMcpGuideOpen} catalog={catalog} />
    </div>
  );
}
