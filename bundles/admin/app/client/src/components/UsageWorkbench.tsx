import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router';
import { Button, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { Download, ExternalLink as ExternalLinkIcon, Radio, RefreshCw } from 'lucide-react';
import { HomeSpendCard, isSpendCardLoading } from '@/components/HomeSpendCard';
import { UsageRollupStamp } from '@/components/UsageRollupStamp';
import { EvidenceChip, KitBanner, KitStat, KitStatStrip, SidePanel, type FocusableElement } from '@/components/kit';
import { DataState, ExternalLink, SourceInfoPopover, StatusBadge } from '@/components/ui';
import { ago, count, escapeInvisibleChars, money, pct, shortModel, utc, type Tone } from '@/lib/format';
import { useCatalogParams, useJson, useKit, workspaceLink } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import { computeUsageRollupFreshness } from '@/lib/usage-rollup-freshness';
import type { BundleRow } from '@/lib/types';
import { cn } from '@/lib/utils';

export type UsageTimeRange = '7d' | '24h';
export type UsageTabId = 'models' | 'harnesses' | 'developers' | 'skills' | 'sessions';

export const USAGE_TABS: ReadonlyArray<{ id: UsageTabId; label: string }> = [
  { id: 'models', label: 'Models' },
  { id: 'harnesses', label: 'Harnesses' },
  { id: 'developers', label: 'Developers' },
  { id: 'skills', label: 'Skills and tools' },
  { id: 'sessions', label: 'Sessions' },
];

const LIVE_INTERVAL_MS = 30_000;
const LIVE_MAX_DURATION_MS = 30 * 60 * 1000;
const CLOCK_TICK_MS = 5_000;

/** Format a successful refresh timestamp as relative text (§7), paired with an exact UTC tooltip. */
export function formatRelativeRefreshed(timestampMs: number, nowMs: number = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 5) return 'Refreshed just now';
  if (diffSec < 60) return `Refreshed ${diffSec} seconds ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin === 1) return 'Refreshed 1 minute ago';
  if (diffMin < 60) return `Refreshed ${diffMin} minutes ago`;
  const diffHr = Math.floor(diffMin / 60);
  return diffHr === 1 ? 'Refreshed 1 hour ago' : `Refreshed ${diffHr} hours ago`;
}

/** Map raw SQL/HTTP errors to plain human reasons so raw backend error strings stay off the Usage page. */
export function plainUsageError(sectionLabel: string, rawError: string | null | undefined): string | null {
  if (!rawError) return null;
  const lower = rawError.toLowerCase();
  if (
    lower.includes('permission') ||
    lower.includes('unauthorized') ||
    lower.includes('forbidden') ||
    lower.includes('access denied') ||
    /\b(401|403)\b/.test(lower)
  ) {
    return `You don't have permission to read ${sectionLabel}. Ask a workspace admin for access to cap_obs.`;
  }
  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('warehouse') ||
    lower.includes('starting') ||
    /\b(503|504)\b/.test(lower)
  ) {
    return `The SQL warehouse didn't respond in time while loading ${sectionLabel}. Wait a moment and retry.`;
  }
  if (lower.includes('table_or_view_not_found') || lower.includes('does not exist') || /\b404\b/.test(lower)) {
    return `The ${sectionLabel} table isn't available in this catalog yet.`;
  }
  return `Couldn't load ${sectionLabel} right now. Try refreshing in a moment.`;
}

export function formatSuccessRate(succeeded: number, judged: number): { label: string; tone: Tone } {
  if (judged <= 0) return { label: 'No traffic', tone: 'neutral' };
  const rawPct = (succeeded / judged) * 100;
  // Floor near-100% non-exact rates to 99.9% so failures are never hidden behind 100.0%.
  const displayPct = succeeded < judged && rawPct >= 99.95 ? 99.9 : rawPct;
  const label = `${displayPct.toFixed(1)}%`;
  const rate = succeeded / judged;
  const tone: Tone = rate >= 0.99 ? 'good' : rate >= 0.95 ? 'warn' : 'bad';
  return { label, tone };
}

export function formatLatencyMs(ms: number | null | undefined): { value: string; unit: string } | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms >= 1000) {
    return { value: (ms / 1000).toFixed(1), unit: 's' };
  }
  return { value: String(Math.round(ms)), unit: 'ms' };
}

export function csvEscapeCell(raw: string | number | boolean | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  // Neutralize spreadsheet formula prefixes (CWE-1236) on text cells only; real numbers stay numeric.
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildCsvDocument(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null | undefined>>
): string {
  const lines = [headers.map(csvEscapeCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(csvEscapeCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

interface ModelRowView {
  serviceName: string;
  shortName: string;
  requests: number;
  succeeded: number;
  throttled: number;
  denied: number;
  serverErrors: number;
  judged: number;
  worstDailyP95Ms: number | null;
  outputTokens: number;
  requesters: number;
  listCost: number | null;
  currencyCode: string | null;
}

interface HarnessRowView {
  key: string;
  codingAgent: string;
  agentVersion: string;
  requesterType: string;
  principals: number;
  requests: number;
  lastSeenAt: string;
}

interface DeveloperRowView {
  key: string;
  requester: string;
  requesterType: string;
  totalAgents: number;
  totalRequests: number;
  lastSeenAt: string;
  harnesses: Array<{ codingAgent: string; agents: number; requests: number; nullSessionRequests: number }>;
}

interface SkillToolRowView {
  component: string;
  kindLabel: string;
  catalogTab: 'skills' | 'mcp';
  sessions30d: number;
  share: number | null;
}

interface SessionDayRowView {
  key: string;
  sessionDate: string;
  requesterType: string;
  sessions: number;
  modelErrors: number;
  looped: number | null;
  touchedCredentials: number | null;
  toolErrors: number | null;
  traceFlagsLoading: boolean;
  traceFlagsError: boolean;
}

type SelectedDetail =
  | { kind: 'model'; row: ModelRowView }
  | { kind: 'harness'; row: HarnessRowView }
  | { kind: 'developer'; row: DeveloperRowView }
  | { kind: 'skill'; row: SkillToolRowView }
  | { kind: 'session'; row: SessionDayRowView };

function callerTypeLabel(requesterType: string): string {
  return requesterType === 'USER' ? 'Developers' : 'Kit service principals';
}

function handleInteractiveRowKeyDown(event: KeyboardEvent<HTMLTableRowElement>, onOpen: (el: HTMLElement) => void) {
  if (event.target !== event.currentTarget) return;
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    onOpen(event.currentTarget);
  }
}

/**
 * Kit §9.2 Usage workbench:
 * - Primary action: None; Export CSV, Refresh, and Live (30s) toggle are secondary outline actions.
 * - Filter bar: time range (7d / 24h), harness, model service, developer.
 * - 4 KitStat metrics: requests, spend, success, p95.
 * - One time series (`HomeSpendCard`: Spend / Requests / Errors).
 * - 5 Lava-underlined single-table tabs: Models, Harnesses, Developers, Skills and tools, Sessions.
 * - Clicking a row opens a SidePanel (stays open across Live ticks and manual refreshes; Sessions links to MLflow traces).
 */
export function UsageWorkbench() {
  const [timeRange, setTimeRange] = useState<UsageTimeRange>('7d');
  const [harnessFilter, setHarnessFilter] = useState<string>('all');
  const [serviceFilter, setServiceFilter] = useState<string>('all');
  const [developerFilter, setDeveloperFilter] = useState<string>('all');
  const [activeTab, setActiveTab] = useState<UsageTabId>('models');
  const [liveEnabled, setLiveEnabled] = useState(false);
  const [liveTimedOut, setLiveTimedOut] = useState(false);
  const [tabVisible, setTabVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'
  );
  const [lastRefreshSucceededByRange, setLastRefreshSucceededByRange] = useState<
    Partial<Record<UsageTimeRange, number>>
  >({});
  const [refreshStatusByRange, setRefreshStatusByRange] = useState<
    Partial<Record<UsageTimeRange, 'ok' | 'partial' | 'failed'>>
  >({});
  const [isRevalidating, setIsRevalidating] = useState(false);
  const [clockNow, setClockNow] = useState(() => Date.now());

  const kit = useKit();
  const params = useCatalogParams();

  const serviceUsage7d = useSwrAnalyticsQuery('service_usage_7d', params);
  const serviceDaily7d = useSwrAnalyticsQuery('service_usage_daily_7d', params);
  const gateway24h = useSwrAnalyticsQuery('gateway_24h', params);
  const harnessVersions = useSwrAnalyticsQuery('harness_versions', params);
  const active1h = useSwrAnalyticsQuery('fleet_active_1h', params);
  const adoption30d = useSwrAnalyticsQuery('value_adoption_7d', params);
  const fastSessions = useSwrAnalyticsQuery('fleet_sessions_fast', params);
  const traceSessions = useSwrAnalyticsQuery('sessions_7d', params);
  const bundles = useJson<BundleRow[]>('/api/cc/bundles');

  const [selectedDetail, setSelectedDetail] = useState<SelectedDetail | null>(null);
  const [returnFocusEl, setReturnFocusEl] = useState<FocusableElement | null>(null);

  // Kit §9.2: Live refreshes only the stats query for the active time range plus the active tab's newest rows (1–2 queries/tick).
  // Daily chart, adoption, harness_versions, trace flags, and bundles stay on their normal SWR cadence.
  const tickRevalidatorsRef = useRef<{
    range: UsageTimeRange;
    stats?: () => Promise<boolean>;
    tab?: () => Promise<boolean>;
  }>({ range: timeRange });
  useEffect(() => {
    tickRevalidatorsRef.current = {
      range: timeRange,
      stats: timeRange === '24h' ? gateway24h.revalidate : serviceUsage7d.revalidate,
      tab:
        activeTab === 'sessions'
          ? fastSessions.revalidate
          : activeTab === 'developers'
            ? active1h.revalidate
            : undefined,
    };
  }, [
    active1h.revalidate,
    activeTab,
    fastSessions.revalidate,
    gateway24h.revalidate,
    serviceUsage7d.revalidate,
    timeRange,
  ]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const triggerRefresh = useCallback(() => {
    const { range, stats, tab } = tickRevalidatorsRef.current;
    const tasks: Array<{ kind: 'stats' | 'tab'; fn: () => Promise<boolean> }> = [];
    if (typeof stats === 'function') tasks.push({ kind: 'stats', fn: stats });
    if (typeof tab === 'function') tasks.push({ kind: 'tab', fn: tab });
    if (tasks.length === 0) return;

    setIsRevalidating(true);
    void Promise.allSettled(tasks.map((t) => t.fn())).then((results) => {
      if (!mountedRef.current) return;
      setIsRevalidating(false);
      const outcomes = results.map((r) => r.status === 'fulfilled' && r.value === true);
      const statsIdx = tasks.findIndex((t) => t.kind === 'stats');
      const statsSucceeded = statsIdx >= 0 ? outcomes[statsIdx] : false;
      const succeededCount = outcomes.filter(Boolean).length;

      // Stamp "Refreshed" from the stats query only, keyed by the range that ran,
      // so failing stats or a different range's tick never claims fresh totals.
      if (statsSucceeded) {
        const now = Date.now();
        setLastRefreshSucceededByRange((prev) => ({ ...prev, [range]: now }));
        setClockNow(now);
      }

      const nextStatus: 'ok' | 'partial' | 'failed' =
        succeededCount === tasks.length ? 'ok' : succeededCount > 0 ? 'partial' : 'failed';
      setRefreshStatusByRange((prev) => ({ ...prev, [range]: nextStatus }));
    });
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    let wasHidden = document.visibilityState === 'hidden';
    const onVisibilityChange = () => {
      const nowVisible = document.visibilityState !== 'hidden';
      setTabVisible(nowVisible);
      if (wasHidden && nowVisible && liveEnabled) {
        triggerRefresh();
      }
      wasHidden = !nowVisible;
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [liveEnabled, triggerRefresh]);

  useEffect(() => {
    if (!liveEnabled || !tabVisible) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      triggerRefresh();
    }, LIVE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [liveEnabled, tabVisible, triggerRefresh]);

  // Turn Live off automatically after 30 minutes so a forgotten tab never keeps the warehouse awake indefinitely.
  useEffect(() => {
    if (!liveEnabled) return;
    const stopTimer = setTimeout(() => {
      setLiveEnabled(false);
      setLiveTimedOut(true);
    }, LIVE_MAX_DURATION_MS);
    return () => clearTimeout(stopTimer);
  }, [liveEnabled]);

  const newestSucceededAtMs = useMemo(() => {
    const statsSucceededAt =
      timeRange === '24h' ? (gateway24h.lastSucceededAt ?? null) : (serviceUsage7d.lastSucceededAt ?? null);
    const refreshSucceededAt = lastRefreshSucceededByRange[timeRange] ?? null;
    const candidates = [statsSucceededAt, refreshSucceededAt].filter(
      (ts): ts is number => typeof ts === 'number' && Number.isFinite(ts)
    );
    return candidates.length > 0 ? Math.max(...candidates) : null;
  }, [gateway24h.lastSucceededAt, lastRefreshSucceededByRange, serviceUsage7d.lastSucceededAt, timeRange]);

  useEffect(() => {
    if (newestSucceededAtMs === null || !tabVisible) return;
    const clockTimer = setInterval(() => {
      setClockNow(Date.now());
    }, CLOCK_TICK_MS);
    return () => clearInterval(clockTimer);
  }, [newestSucceededAtMs, tabVisible]);

  const livePaused = liveEnabled && !tabVisible;

  const onToggleLive = () => {
    setLiveEnabled((prev) => {
      const next = !prev;
      if (next) {
        setLiveTimedOut(false);
      }
      return next;
    });
  };

  const onManualRefresh = triggerRefresh;

  const openDetail = (detail: SelectedDetail, trigger: FocusableElement | null) => {
    setReturnFocusEl(trigger);
    setSelectedDetail(detail);
  };

  const evalsExperimentHref = useMemo(() => {
    const expId = bundles.data?.map((b) => b.ids['experiments.cap_evals']).find(Boolean);
    if (expId) return workspaceLink(kit, `/ml/experiments/${expId}`);
    return workspaceLink(kit, '/ml/experiments');
  }, [bundles.data, kit]);

  // Normalized rows for each of the 5 single-table tabs
  const allModelRows = useMemo<ModelRowView[]>(() => {
    return (serviceUsage7d.data ?? []).map((r) => {
      const requests = r.requests ?? 0;
      const denied = r.denied ?? 0;
      const throttled = r.throttled ?? 0;
      const judged = Math.max(0, requests - denied - throttled);
      return {
        serviceName: r.service_name,
        shortName: shortModel(r.service_name),
        requests,
        succeeded: r.succeeded ?? 0,
        throttled,
        denied,
        serverErrors: r.server_errors ?? 0,
        judged,
        worstDailyP95Ms:
          r.worst_daily_p95_ms !== null && r.worst_daily_p95_ms !== undefined && r.worst_daily_p95_ms > 0
            ? r.worst_daily_p95_ms
            : null,
        outputTokens: r.output_tokens ?? 0,
        requesters: r.requesters ?? 0,
        listCost:
          r.list_cost !== null && r.list_cost !== undefined && Number.isFinite(r.list_cost) ? r.list_cost : null,
        currencyCode: r.currency_code ?? 'USD',
      };
    });
  }, [serviceUsage7d.data]);

  const allHarnessRows = useMemo<HarnessRowView[]>(() => {
    return (harnessVersions.data ?? []).map((r) => ({
      key: `${r.coding_agent}::${r.agent_version}::${r.requester_type}`,
      codingAgent: r.coding_agent,
      agentVersion: r.agent_version || 'unversioned',
      requesterType: r.requester_type,
      principals: r.principals ?? 0,
      requests: r.requests ?? 0,
      lastSeenAt: r.last_seen_at,
    }));
  }, [harnessVersions.data]);

  const allDeveloperRows = useMemo<DeveloperRowView[]>(() => {
    const byKey = new Map<string, DeveloperRowView>();
    for (const r of active1h.data ?? []) {
      const key = `${r.requester}::${r.requester_type}`;
      const existing = byKey.get(key);
      const entry = {
        codingAgent: r.coding_agent,
        agents: r.agents ?? 0,
        requests: r.requests ?? 0,
        nullSessionRequests: r.null_session_requests ?? 0,
      };
      if (!existing) {
        byKey.set(key, {
          key,
          requester: r.requester,
          requesterType: r.requester_type,
          totalAgents: entry.agents,
          totalRequests: entry.requests,
          lastSeenAt: r.last_seen_at,
          harnesses: [entry],
        });
      } else {
        existing.totalAgents += entry.agents;
        existing.totalRequests += entry.requests;
        if (r.last_seen_at && (!existing.lastSeenAt || r.last_seen_at > existing.lastSeenAt)) {
          existing.lastSeenAt = r.last_seen_at;
        }
        existing.harnesses.push(entry);
      }
    }
    return Array.from(byKey.values()).sort(
      (a, b) =>
        (a.requesterType === 'USER' ? 0 : 1) - (b.requesterType === 'USER' ? 0 : 1) ||
        b.totalRequests - a.totalRequests ||
        a.requester.localeCompare(b.requester)
    );
  }, [active1h.data]);

  const allSkillToolRows = useMemo<SkillToolRowView[]>(() => {
    const rows = adoption30d.data ?? [];
    const total30d = rows.find((r) => r.kind === 'total_30d')?.sessions_30d ?? 0;
    return rows
      .filter((r) => r.kind === 'component' && (r.sessions_30d ?? 0) > 0)
      .sort((a, b) => (b.sessions_30d ?? 0) - (a.sessions_30d ?? 0) || a.component.localeCompare(b.component))
      .map((r) => {
        const lower = r.component.toLowerCase();
        const isMcp = lower.includes('mcp') || lower.startsWith('tool:');
        return {
          component: r.component,
          kindLabel: isMcp ? 'MCP / tool' : 'Skill',
          catalogTab: isMcp ? 'mcp' : 'skills',
          sessions30d: r.sessions_30d ?? 0,
          share: total30d > 0 ? (r.sessions_30d ?? 0) / total30d : null,
        };
      });
  }, [adoption30d.data]);

  const allSessionRows = useMemo<SessionDayRowView[]>(() => {
    const traceByKey = new Map((traceSessions.data ?? []).map((r) => [`${r.session_date}::${r.requester_type}`, r]));
    return (fastSessions.data ?? []).map((r) => {
      const key = `${r.session_date}::${r.requester_type}`;
      const trace = traceByKey.get(key);
      return {
        key,
        sessionDate: r.session_date,
        requesterType: r.requester_type,
        sessions: r.sessions ?? 0,
        modelErrors: r.model_errors ?? 0,
        looped: trace ? (trace.looped ?? 0) : null,
        touchedCredentials: trace ? (trace.touched_credentials ?? 0) : null,
        toolErrors: trace ? (trace.tool_errors ?? 0) : null,
        traceFlagsLoading: traceSessions.loading && traceSessions.data === null,
        traceFlagsError: Boolean(traceSessions.error),
      };
    });
  }, [fastSessions.data, traceSessions.data, traceSessions.error, traceSessions.loading]);

  // Filter options
  const harnessOptions = useMemo(() => {
    const set = new Set<string>();
    for (const r of allHarnessRows) if (r.codingAgent) set.add(r.codingAgent);
    for (const d of allDeveloperRows) for (const h of d.harnesses) if (h.codingAgent) set.add(h.codingAgent);
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [allHarnessRows, allDeveloperRows]);

  const serviceOptions = useMemo(
    () =>
      allModelRows
        .map((r) => ({ value: r.serviceName, label: r.shortName }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [allModelRows]
  );

  const developerOptions = useMemo(
    () => allDeveloperRows.map((d) => d.requester).sort((a, b) => a.localeCompare(b)),
    [allDeveloperRows]
  );

  // Filtered datasets
  const filteredModels = useMemo(
    () => (serviceFilter === 'all' ? allModelRows : allModelRows.filter((r) => r.serviceName === serviceFilter)),
    [allModelRows, serviceFilter]
  );

  const filteredDailyRows = useMemo(() => {
    if (!serviceDaily7d.data) return null;
    if (serviceFilter === 'all') return serviceDaily7d.data;
    return serviceDaily7d.data.filter((r) => r.service_name === serviceFilter);
  }, [serviceDaily7d.data, serviceFilter]);

  const filteredAggregateRows = useMemo(() => {
    if (!serviceUsage7d.data) return null;
    if (serviceFilter === 'all') return serviceUsage7d.data;
    return serviceUsage7d.data.filter((r) => r.service_name === serviceFilter);
  }, [serviceUsage7d.data, serviceFilter]);

  const filteredHarnesses = useMemo(
    () => (harnessFilter === 'all' ? allHarnessRows : allHarnessRows.filter((r) => r.codingAgent === harnessFilter)),
    [allHarnessRows, harnessFilter]
  );

  const filteredDevelopers = useMemo(() => {
    return allDeveloperRows.filter((d) => {
      if (developerFilter !== 'all' && d.requester !== developerFilter) return false;
      if (harnessFilter !== 'all' && !d.harnesses.some((h) => h.codingAgent === harnessFilter)) return false;
      return true;
    });
  }, [allDeveloperRows, developerFilter, harnessFilter]);

  const hasActiveFilter =
    timeRange !== '7d' || harnessFilter !== 'all' || serviceFilter !== 'all' || developerFilter !== 'all';

  const rollupFreshness = useMemo(() => computeUsageRollupFreshness(serviceUsage7d.data), [serviceUsage7d.data]);

  // Top 4 stats computation (strictly honest: skeleton on loading, Unknown on error/unpriced/unavailable, never $0 or 0)
  const kpiStats = useMemo(() => {
    if (timeRange === '24h') {
      const r = gateway24h.data?.[0];
      const loading = gateway24h.loading && !r;
      const failed = Boolean(gateway24h.error);
      const requests = r ? (r.requests ?? 0) : null;
      const succeeded = r ? (r.succeeded ?? 0) : 0;
      const throttled = r ? (r.throttled ?? 0) : 0;
      const denied = r ? (r.denied ?? 0) : 0;
      const serverErrors = r ? (r.server_errors ?? 0) : 0;
      const judged = requests !== null ? Math.max(0, requests - denied - throttled) : 0;
      const success = formatSuccessRate(succeeded, judged);
      return {
        loading,
        failed,
        awaitingRollup: false,
        error: gateway24h.error,
        periodLabel: '24h',
        requests,
        requestsCaveat: r?.last_request_at ? `Last request ${ago(r.last_request_at)}` : 'Last 24 hours across gateway',
        spendState: 'unavailable_24h' as const,
        spendValue: null as string | null,
        spendPartial: false,
        spendCaveat: 'Daily list cost is aggregated on the 7-day view',
        successLabel: success.label,
        successTone: success.tone,
        successCaveat: `${count(throttled)} throttled, ${count(serverErrors)} server errors`,
        p95: null as { value: string; unit: string } | null,
        p95Caveat: 'Worst daily p95 is aggregated on the 7-day view',
      };
    }

    const loading = serviceUsage7d.loading && serviceUsage7d.data === null;
    const failed = Boolean(serviceUsage7d.error);
    const awaitingRollup = !loading && !failed && serviceUsage7d.data !== null && serviceUsage7d.data.length === 0;
    let totalRequests = 0;
    let totalSucceeded = 0;
    let totalThrottled = 0;
    let totalJudged = 0;
    let totalServerErrors = 0;
    let pricedCost = 0;
    let pricedServices = 0;
    let unpricedServices = 0;
    let worstP95Ms: number | null = null;
    let currency: string | null = 'USD';

    for (const m of filteredModels) {
      totalRequests += m.requests;
      totalSucceeded += m.succeeded;
      totalThrottled += m.throttled;
      totalJudged += m.judged;
      totalServerErrors += m.serverErrors;
      if (m.currencyCode) currency = m.currencyCode;
      if (m.listCost !== null) {
        pricedCost += m.listCost;
        pricedServices += 1;
      } else if (m.requests > 0) {
        unpricedServices += 1;
      }
      if (m.worstDailyP95Ms !== null && (worstP95Ms === null || m.worstDailyP95Ms > worstP95Ms)) {
        worstP95Ms = m.worstDailyP95Ms;
      }
    }

    const success = formatSuccessRate(totalSucceeded, totalJudged);
    const p95 = formatLatencyMs(worstP95Ms);

    let spendState: 'ready' | 'partial' | 'unknown' | 'empty' | 'awaiting';
    let spendValue: string | null = null;
    let spendCaveat: string;
    if (awaitingRollup) {
      spendState = 'awaiting';
      spendValue = 'Awaiting first rollup';
      spendCaveat = 'awaiting first rollup';
    } else if (totalRequests === 0) {
      spendState = 'empty';
      spendValue = 'No traffic';
      spendCaveat = 'No model service requests in the last 7 days including today UTC';
    } else if (pricedServices === 0 && unpricedServices > 0) {
      spendState = 'unknown';
      spendCaveat = `List prices missing for ${unpricedServices} active ${unpricedServices === 1 ? 'service' : 'services'} (last 7 days including today UTC)`;
    } else if (unpricedServices > 0) {
      spendState = 'partial';
      spendValue = money(pricedCost, currency);
      spendCaveat = `Partial list price, last 7 days including today UTC (${unpricedServices} unpriced ${unpricedServices === 1 ? 'service' : 'services'} omitted)`;
    } else {
      spendState = 'ready';
      spendValue = money(pricedCost, currency);
      spendCaveat = 'List price, last 7 days including today UTC';
    }

    return {
      loading,
      failed,
      awaitingRollup,
      error: serviceUsage7d.error,
      periodLabel: '7d',
      requests: awaitingRollup ? null : totalRequests,
      requestsCaveat: awaitingRollup
        ? 'awaiting first rollup'
        : serviceFilter === 'all'
          ? `Last 7 days incl. today UTC across ${count(filteredModels.length)} model ${filteredModels.length === 1 ? 'service' : 'services'}`
          : `Filtered to ${escapeInvisibleChars(shortModel(serviceFilter))} (last 7 days incl. today UTC)`,
      spendState,
      spendValue,
      spendPartial: spendState === 'partial',
      spendCaveat,
      successLabel: awaitingRollup ? 'Awaiting first rollup' : success.label,
      successTone: awaitingRollup ? ('neutral' as const) : success.tone,
      successCaveat: awaitingRollup
        ? 'awaiting first rollup'
        : `${count(totalThrottled)} throttled, ${count(totalServerErrors)} server errors`,
      p95,
      p95Caveat: awaitingRollup
        ? 'awaiting first rollup'
        : p95
          ? 'Worst daily p95 across matching services'
          : 'No latency samples in the last 7 days',
    };
  }, [
    filteredModels,
    gateway24h.data,
    gateway24h.error,
    gateway24h.loading,
    serviceFilter,
    serviceUsage7d.data,
    serviceUsage7d.error,
    serviceUsage7d.loading,
    timeRange,
  ]);

  const exportCurrentTabCsv = useCallback(() => {
    let csv = '';
    if (activeTab === 'models') {
      csv = buildCsvDocument(
        [
          'service_name',
          'requests',
          'succeeded',
          'throttled',
          'denied',
          'server_errors',
          'worst_daily_p95_ms',
          'output_tokens',
          'requesters',
          'list_cost',
          'currency_code',
        ],
        filteredModels.map((r) => [
          r.serviceName,
          r.requests,
          r.succeeded,
          r.throttled,
          r.denied,
          r.serverErrors,
          r.worstDailyP95Ms ?? '',
          r.outputTokens,
          r.requesters,
          r.listCost ?? 'Unknown',
          r.currencyCode ?? '',
        ])
      );
    } else if (activeTab === 'harnesses') {
      csv = buildCsvDocument(
        ['coding_agent', 'agent_version', 'requester_type', 'principals', 'requests', 'last_seen_at'],
        filteredHarnesses.map((r) => [
          r.codingAgent,
          r.agentVersion,
          r.requesterType,
          r.principals,
          r.requests,
          r.lastSeenAt,
        ])
      );
    } else if (activeTab === 'developers') {
      csv = buildCsvDocument(
        ['requester', 'requester_type', 'active_agents_1h', 'requests_1h', 'harnesses', 'last_seen_at'],
        filteredDevelopers.map((r) => [
          r.requester,
          r.requesterType,
          r.totalAgents,
          r.totalRequests,
          r.harnesses.map((h) => h.codingAgent).join('; '),
          r.lastSeenAt,
        ])
      );
    } else if (activeTab === 'skills') {
      csv = buildCsvDocument(
        ['component', 'kind', 'sessions_30d', 'share'],
        allSkillToolRows.map((r) => [
          r.component,
          r.kindLabel,
          r.sessions30d,
          r.share !== null ? `${(r.share * 100).toFixed(1)}%` : '',
        ])
      );
    } else {
      csv = buildCsvDocument(
        ['session_date', 'requester_type', 'sessions', 'model_errors', 'looped', 'touched_credentials', 'tool_errors'],
        allSessionRows.map((r) => [
          r.sessionDate,
          r.requesterType,
          r.sessions,
          r.modelErrors,
          r.looped ?? '',
          r.touchedCredentials ?? '',
          r.toolErrors ?? '',
        ])
      );
    }

    if (typeof window === 'undefined' || typeof Blob === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return;
    }
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `usage-${activeTab}-${timeRange}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }, [activeTab, allSessionRows, allSkillToolRows, filteredDevelopers, filteredHarnesses, filteredModels, timeRange]);

  const activeRowCount =
    activeTab === 'models'
      ? filteredModels.length
      : activeTab === 'harnesses'
        ? filteredHarnesses.length
        : activeTab === 'developers'
          ? filteredDevelopers.length
          : activeTab === 'skills'
            ? allSkillToolRows.length
            : allSessionRows.length;

  const refreshStatus = refreshStatusByRange[timeRange] ?? 'ok';
  const activeStatsAsOf = timeRange === '24h' ? gateway24h.asOf : serviceUsage7d.asOf;
  const lastSucceededUtc =
    newestSucceededAtMs !== null ? new Date(newestSucceededAtMs).toISOString().replace(/\.\d{3}Z$/, 'Z') : undefined;
  const freshnessLabel =
    newestSucceededAtMs !== null
      ? formatRelativeRefreshed(newestSucceededAtMs, Math.max(clockNow, newestSucceededAtMs))
      : (activeStatsAsOf ?? 'Gateway feed lags ~25 min');

  return (
    <div className="min-w-0 max-w-full space-y-5" data-testid="usage-workbench">
      {/* Header actions bar (Kit §9.2: primary action = None; Live toggle + secondary Export CSV) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 text-xs text-muted-foreground">
          <EvidenceChip level="Observed" />
          <SourceInfoPopover source="cap_obs.service_usage_7d_rollup, cap_obs.service_usage_daily_7d_rollup, cap_obs.gateway_requests, cap_obs.agent_sessions" />
          <span data-testid="usage-freshness-label" title={lastSucceededUtc}>
            {freshnessLabel}
          </span>
          {timeRange === '7d' && !kpiStats.loading && !kpiStats.failed && (
            <UsageRollupStamp freshness={rollupFreshness} testId="usage-workbench-rollup-stamp" />
          )}
          {refreshStatus !== 'ok' && (
            <span data-testid="usage-refresh-failed-note" className="text-danger">
              {refreshStatus === 'partial' ? 'Latest refresh partly failed' : 'Latest refresh failed'}
            </span>
          )}
          {liveTimedOut && (
            <span data-testid="usage-live-timeout-note" className="text-foreground font-medium">
              Live turned off after 30 minutes
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-pressed={liveEnabled}
            data-testid="usage-live-toggle"
            onClick={onToggleLive}
            className={cn(liveEnabled && 'border-success-line bg-success-subtle text-foreground')}
          >
            <Radio className={cn('size-3.5 mr-1.5', liveEnabled && !livePaused && 'text-success')} aria-hidden="true" />
            {liveEnabled ? (livePaused ? 'Live (paused)' : 'Live (30s)') : 'Live'}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="usage-refresh-btn"
            disabled={isRevalidating}
            onClick={onManualRefresh}
            title="Refresh usage queries"
          >
            <RefreshCw className={cn('size-3.5 mr-1.5', isRevalidating && 'animate-spin')} aria-hidden="true" />
            Refresh
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="usage-export-csv"
            disabled={activeRowCount === 0}
            onClick={exportCurrentTabCsv}
          >
            <Download className="size-3.5 mr-1.5" aria-hidden="true" />
            Export CSV
          </Button>
        </div>
      </div>

      {/* Filter bar (Kit §9.2: time range, harness, model service, developer) */}
      <div data-testid="usage-filter-bar" className="flex flex-wrap items-end gap-3 border-y border-rule py-3 text-xs">
        <label className="space-y-1">
          <span className="block font-medium text-muted-foreground">Time range</span>
          <select
            aria-label="Time range"
            data-testid="usage-filter-range"
            value={timeRange}
            onChange={(e) => {
              setTimeRange(e.target.value === '24h' ? '24h' : '7d');
              setClockNow(Date.now());
            }}
            className="h-8 rounded-md border border-border bg-card px-2.5 text-xs text-foreground"
          >
            <option value="7d">Last 7 days</option>
            <option value="24h">Last 24 hours</option>
          </select>
        </label>

        <label className="space-y-1">
          <span className="block font-medium text-muted-foreground">Harness</span>
          <select
            aria-label="Harness filter"
            data-testid="usage-filter-harness"
            value={harnessFilter}
            onChange={(e) => setHarnessFilter(e.target.value)}
            className="h-8 rounded-md border border-border bg-card px-2.5 text-xs text-foreground"
          >
            <option value="all">All harnesses</option>
            {harnessOptions.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        </label>

        <label className="space-y-1">
          <span className="block font-medium text-muted-foreground">Model service</span>
          <select
            aria-label="Model service filter"
            data-testid="usage-filter-service"
            value={serviceFilter}
            onChange={(e) => setServiceFilter(e.target.value)}
            className="h-8 rounded-md border border-border bg-card px-2.5 text-xs text-foreground"
          >
            <option value="all">All model services</option>
            {serviceOptions.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>

        <label className="space-y-1">
          <span className="block font-medium text-muted-foreground">Developer</span>
          <select
            aria-label="Developer filter"
            data-testid="usage-filter-developer"
            value={developerFilter}
            onChange={(e) => setDeveloperFilter(e.target.value)}
            className="h-8 rounded-md border border-border bg-card px-2.5 text-xs text-foreground"
          >
            <option value="all">All developers</option>
            {developerOptions.map((dev) => (
              <option key={dev} value={dev}>
                {dev}
              </option>
            ))}
          </select>
        </label>

        {hasActiveFilter && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="usage-clear-filters"
            onClick={() => {
              setTimeRange('7d');
              setHarnessFilter('all');
              setServiceFilter('all');
              setDeveloperFilter('all');
            }}
            className="h-8 px-2.5 text-xs text-link"
          >
            Clear filters
          </Button>
        )}
      </div>

      {kpiStats.failed && (
        <KitBanner
          variant="risk"
          title="Couldn't load gateway usage totals"
          action={
            <Button type="button" variant="outline" size="sm" onClick={onManualRefresh}>
              Retry
            </Button>
          }
        >
          Some summary metrics are unavailable. Other breakdowns below continue to load independently.
        </KitBanner>
      )}

      {/* Four stats on page background (Kit §9.2: requests, spend, success, p95) */}
      <div data-testid="usage-kpi-strip">
        <KitStatStrip columns={4}>
          <KitStat
            label={`Requests (${kpiStats.periodLabel})`}
            value={
              !kpiStats.loading && !kpiStats.failed && kpiStats.requests !== null ? count(kpiStats.requests) : undefined
            }
            unit="requests"
            loading={kpiStats.loading}
            unknown={kpiStats.failed || kpiStats.requests === null}
            unknownReason={kpiStats.awaitingRollup ? 'awaiting first rollup' : "Couldn't read gateway request totals"}
            caveat={kpiStats.requestsCaveat}
            testId="usage-stat-requests"
          />
          <KitStat
            label={`Spend (${kpiStats.periodLabel})`}
            value={
              !kpiStats.loading && !kpiStats.failed && kpiStats.spendValue !== null ? kpiStats.spendValue : undefined
            }
            loading={kpiStats.loading}
            unknown={kpiStats.failed || kpiStats.spendState === 'unknown' || kpiStats.spendState === 'unavailable_24h'}
            unknownReason={kpiStats.failed ? "Couldn't read gateway list cost" : kpiStats.spendCaveat}
            partial={kpiStats.spendPartial}
            caveat={kpiStats.spendCaveat}
            testId="usage-stat-spend"
          />
          <KitStat
            label={`Success (${kpiStats.periodLabel})`}
            value={!kpiStats.loading && !kpiStats.failed ? kpiStats.successLabel : undefined}
            tone={!kpiStats.loading && !kpiStats.failed ? kpiStats.successTone : undefined}
            loading={kpiStats.loading}
            unknown={kpiStats.failed}
            unknownReason="Couldn't compute gateway success rate"
            caveat={kpiStats.successCaveat}
            testId="usage-stat-success"
          />
          <KitStat
            label={`p95 latency (${kpiStats.periodLabel})`}
            value={!kpiStats.loading && !kpiStats.failed && kpiStats.p95 ? kpiStats.p95.value : undefined}
            unit={!kpiStats.loading && !kpiStats.failed && kpiStats.p95 ? kpiStats.p95.unit : undefined}
            loading={kpiStats.loading}
            unknown={kpiStats.failed || kpiStats.p95 === null}
            unknownReason={kpiStats.failed ? "Couldn't read gateway latency" : kpiStats.p95Caveat}
            caveat={kpiStats.p95Caveat}
            testId="usage-stat-p95"
          />
        </KitStatStrip>
      </div>

      {/* One time series with metric toggle (Spend / Requests / Errors) */}
      <HomeSpendCard
        dailyRows={serviceDaily7d.error ? null : filteredDailyRows}
        aggregateRows={serviceUsage7d.error ? null : filteredAggregateRows}
        changeDates={[]}
        loading={isSpendCardLoading(serviceDaily7d, serviceUsage7d)}
        error={
          serviceDaily7d.error && serviceUsage7d.error
            ? plainUsageError('daily gateway activity', serviceDaily7d.error)
            : null
        }
      />

      {/* Tabs, each a single table (Kit §9.2: Models, Harnesses, Developers, Skills and tools, Sessions) */}
      <section
        className="rounded-xl border border-border bg-card overflow-hidden"
        data-testid="usage-breakdown-section"
      >
        <div
          className="flex flex-wrap items-center justify-between gap-3 border-b border-rule px-5 pt-3"
          data-testid="usage-breakdown-tabs"
        >
          <div className="flex flex-wrap items-center gap-5" role="tablist" aria-label="Usage breakdown tables">
            {USAGE_TABS.map((tab) => {
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`usage-tab-${tab.id}`}
                  onClick={() => setActiveTab(tab.id)}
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
          <div className="flex items-center gap-3 pb-2 text-xs text-muted-foreground">
            {activeTab === 'models' &&
              !serviceUsage7d.error &&
              !(serviceUsage7d.loading && serviceUsage7d.data === null) && (
                <UsageRollupStamp freshness={rollupFreshness} testId="usage-models-tab-rollup-stamp" />
              )}
            <span>Select a row for details</span>
          </div>
        </div>

        <div className="p-0">
          {activeTab === 'models' && (
            <DataState
              data={serviceUsage7d.data === null ? null : filteredModels}
              loading={serviceUsage7d.loading && serviceUsage7d.data === null}
              warming={serviceUsage7d.warming}
              error={plainUsageError('model service usage', serviceUsage7d.error)}
              empty={
                serviceFilter === 'all'
                  ? 'No model service usage yet — awaiting first rollup.'
                  : 'No usage matches the selected model service.'
              }
            >
              {(rows) => (
                <div className="w-full overflow-x-auto">
                  <Table data-testid="usage-table-models">
                    <TableHeader>
                      <TableRow className="bg-muted/35 hover:bg-muted/35">
                        <TableHead className="pl-5 text-xs">Model service</TableHead>
                        <TableHead className="text-right text-xs">Requests (7d)</TableHead>
                        <TableHead className="text-right text-xs">Success</TableHead>
                        <TableHead className="text-right text-xs">Worst daily p95</TableHead>
                        <TableHead className="text-right text-xs">Output tokens</TableHead>
                        <TableHead className="text-right text-xs">List cost (7d)</TableHead>
                        <TableHead className="pr-5 text-right text-xs">Details</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((row) => {
                        const rate = formatSuccessRate(row.succeeded, row.judged);
                        const p95 = formatLatencyMs(row.worstDailyP95Ms);
                        return (
                          <TableRow
                            key={row.serviceName}
                            tabIndex={0}
                            className="cursor-pointer hover:bg-muted/35 focus-visible:outline-2 focus-visible:outline-ring"
                            onClick={(e) => openDetail({ kind: 'model', row }, e.currentTarget)}
                            onKeyDown={(e) =>
                              handleInteractiveRowKeyDown(e, (el) => openDetail({ kind: 'model', row }, el))
                            }
                          >
                            <TableCell className="pl-5 text-xs font-mono font-medium text-foreground">
                              {escapeInvisibleChars(row.shortName)}
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              {count(row.requests)}
                            </TableCell>
                            <TableCell className="text-right text-xs">
                              <StatusBadge tone={rate.tone}>{rate.label}</StatusBadge>
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              {p95 ? `${p95.value} ${p95.unit}` : 'Unknown'}
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              {count(row.outputTokens)}
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              {row.listCost !== null ? money(row.listCost, row.currencyCode) : 'Unknown'}
                            </TableCell>
                            <TableCell className="pr-5 text-right">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-7 px-2 text-xs text-link"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openDetail({ kind: 'model', row }, e.currentTarget);
                                }}
                              >
                                Inspect
                              </Button>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </DataState>
          )}

          {activeTab === 'harnesses' && (
            <DataState
              data={harnessVersions.data === null ? null : filteredHarnesses}
              loading={harnessVersions.loading && harnessVersions.data === null}
              warming={harnessVersions.warming}
              error={plainUsageError('harness usage', harnessVersions.error)}
              empty="No harness activity recorded in the last 7 days."
            >
              {(rows) => (
                <div className="w-full overflow-x-auto">
                  <Table data-testid="usage-table-harnesses">
                    <TableHeader>
                      <TableRow className="bg-muted/35 hover:bg-muted/35">
                        <TableHead className="pl-5 text-xs">Harness</TableHead>
                        <TableHead className="text-xs">Version</TableHead>
                        <TableHead className="text-xs">Caller type</TableHead>
                        <TableHead className="text-right text-xs">Principals (7d)</TableHead>
                        <TableHead className="text-right text-xs">Requests (7d)</TableHead>
                        <TableHead className="text-right text-xs">Last seen</TableHead>
                        <TableHead className="pr-5 text-right text-xs">Details</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((row) => (
                        <TableRow
                          key={row.key}
                          tabIndex={0}
                          className="cursor-pointer hover:bg-muted/35 focus-visible:outline-2 focus-visible:outline-ring"
                          onClick={(e) => openDetail({ kind: 'harness', row }, e.currentTarget)}
                          onKeyDown={(e) =>
                            handleInteractiveRowKeyDown(e, (el) => openDetail({ kind: 'harness', row }, el))
                          }
                        >
                          <TableCell className="pl-5 text-xs font-medium text-foreground">
                            {escapeInvisibleChars(row.codingAgent)}
                          </TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground">
                            {escapeInvisibleChars(row.agentVersion)}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {callerTypeLabel(row.requesterType)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {count(row.principals)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {count(row.requests)}
                          </TableCell>
                          <TableCell className="text-right text-xs text-muted-foreground" title={utc(row.lastSeenAt)}>
                            {ago(row.lastSeenAt)}
                          </TableCell>
                          <TableCell className="pr-5 text-right">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs text-link"
                              onClick={(e) => {
                                e.stopPropagation();
                                openDetail({ kind: 'harness', row }, e.currentTarget);
                              }}
                            >
                              Inspect
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </DataState>
          )}

          {activeTab === 'developers' && (
            <div>
              <p
                data-testid="usage-developers-window-note"
                className="border-b border-rule bg-muted/20 px-5 py-2 text-xs text-muted-foreground"
              >
                Per-developer activity covers the last hour (not the selected {timeRange === '7d' ? '7-day' : '24-hour'}{' '}
                filter window; feed lags ~25 min).
              </p>
              <DataState
                data={active1h.data === null ? null : filteredDevelopers}
                loading={active1h.loading && active1h.data === null}
                warming={active1h.warming}
                error={plainUsageError('active developers', active1h.error)}
                empty={`No developers or service principals active in the last hour. Per-developer activity is tracked over 1 hour rather than the selected ${timeRange === '7d' ? '7-day' : '24-hour'} window (feed lags ~25 min).`}
              >
                {(rows) => (
                  <div className="w-full overflow-x-auto">
                    <Table data-testid="usage-table-developers">
                      <TableHeader>
                        <TableRow className="bg-muted/35 hover:bg-muted/35">
                          <TableHead className="pl-5 text-xs">Developer / principal</TableHead>
                          <TableHead className="text-xs">Caller type</TableHead>
                          <TableHead className="text-xs">Harnesses</TableHead>
                          <TableHead className="text-right text-xs">Active agents (1h)</TableHead>
                          <TableHead className="text-right text-xs">Requests (1h)</TableHead>
                          <TableHead className="text-right text-xs">Last seen</TableHead>
                          <TableHead className="pr-5 text-right text-xs">Details</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {rows.map((row) => (
                          <TableRow
                            key={row.key}
                            tabIndex={0}
                            className="cursor-pointer hover:bg-muted/35 focus-visible:outline-2 focus-visible:outline-ring"
                            onClick={(e) => openDetail({ kind: 'developer', row }, e.currentTarget)}
                            onKeyDown={(e) =>
                              handleInteractiveRowKeyDown(e, (el) => openDetail({ kind: 'developer', row }, el))
                            }
                          >
                            <TableCell className="pl-5 text-xs font-mono font-medium text-foreground">
                              {escapeInvisibleChars(row.requester)}
                            </TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {callerTypeLabel(row.requesterType)}
                            </TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {row.harnesses.map((h) => escapeInvisibleChars(h.codingAgent)).join(', ')}
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              {count(row.totalAgents)}
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              {count(row.totalRequests)}
                            </TableCell>
                            <TableCell className="text-right text-xs text-muted-foreground" title={utc(row.lastSeenAt)}>
                              {ago(row.lastSeenAt)}
                            </TableCell>
                            <TableCell className="pr-5 text-right">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-7 px-2 text-xs text-link"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openDetail({ kind: 'developer', row }, e.currentTarget);
                                }}
                              >
                                Inspect
                              </Button>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </DataState>
            </div>
          )}

          {activeTab === 'skills' && (
            <DataState
              data={adoption30d.data === null ? null : allSkillToolRows}
              loading={adoption30d.loading && adoption30d.data === null}
              warming={adoption30d.warming}
              error={plainUsageError('skills and tools usage', adoption30d.error)}
              empty={
                adoption30d.data?.some((r) => r.kind === 'total_30d' && (r.sessions_30d ?? 0) > 0)
                  ? 'No shipped skill or MCP calls recorded in human sessions over the last 30 days.'
                  : 'Skill and tool usage is unknown. No human session traces are available for the last 30 days.'
              }
            >
              {(rows) => (
                <div className="w-full overflow-x-auto">
                  <Table data-testid="usage-table-skills">
                    <TableHeader>
                      <TableRow className="bg-muted/35 hover:bg-muted/35">
                        <TableHead className="pl-5 text-xs">Skill or tool</TableHead>
                        <TableHead className="text-xs">Kind</TableHead>
                        <TableHead className="text-right text-xs">Human sessions (30d)</TableHead>
                        <TableHead className="text-right text-xs">Share of sessions</TableHead>
                        <TableHead className="pr-5 text-right text-xs">Details</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((row) => (
                        <TableRow
                          key={row.component}
                          tabIndex={0}
                          className="cursor-pointer hover:bg-muted/35 focus-visible:outline-2 focus-visible:outline-ring"
                          onClick={(e) => openDetail({ kind: 'skill', row }, e.currentTarget)}
                          onKeyDown={(e) =>
                            handleInteractiveRowKeyDown(e, (el) => openDetail({ kind: 'skill', row }, el))
                          }
                        >
                          <TableCell className="pl-5 text-xs font-mono font-medium text-foreground">
                            {escapeInvisibleChars(row.component)}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">{row.kindLabel}</TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {count(row.sessions30d)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {row.share !== null ? pct(row.share) : 'Unknown'}
                          </TableCell>
                          <TableCell className="pr-5 text-right">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs text-link"
                              onClick={(e) => {
                                e.stopPropagation();
                                openDetail({ kind: 'skill', row }, e.currentTarget);
                              }}
                            >
                              Inspect
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </DataState>
          )}

          {activeTab === 'sessions' && (
            <DataState
              data={fastSessions.data === null ? null : allSessionRows}
              loading={fastSessions.loading && fastSessions.data === null}
              warming={fastSessions.warming}
              error={plainUsageError('agent sessions', fastSessions.error)}
              empty="No agent sessions recorded in the last 7 days."
            >
              {(rows) => (
                <div className="w-full overflow-x-auto">
                  <Table data-testid="usage-table-sessions">
                    <TableHeader>
                      <TableRow className="bg-muted/35 hover:bg-muted/35">
                        <TableHead className="pl-5 text-xs">Date (UTC)</TableHead>
                        <TableHead className="text-xs">Caller type</TableHead>
                        <TableHead className="text-right text-xs">Sessions</TableHead>
                        <TableHead className="text-right text-xs">Model errors</TableHead>
                        <TableHead className="text-right text-xs">Looped</TableHead>
                        <TableHead className="text-right text-xs">Tool errors</TableHead>
                        <TableHead className="pr-5 text-right text-xs">Trace</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((row) => (
                        <TableRow
                          key={row.key}
                          tabIndex={0}
                          className="cursor-pointer hover:bg-muted/35 focus-visible:outline-2 focus-visible:outline-ring"
                          onClick={(e) => openDetail({ kind: 'session', row }, e.currentTarget)}
                          onKeyDown={(e) =>
                            handleInteractiveRowKeyDown(e, (el) => openDetail({ kind: 'session', row }, el))
                          }
                        >
                          <TableCell className="pl-5 text-xs font-mono font-medium text-foreground">
                            {row.sessionDate}
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {callerTypeLabel(row.requesterType)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {count(row.sessions)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {count(row.modelErrors)}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {row.traceFlagsLoading
                              ? 'Loading…'
                              : row.traceFlagsError
                                ? 'Unknown'
                                : row.looped !== null
                                  ? count(row.looped)
                                  : '—'}
                          </TableCell>
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {row.traceFlagsLoading
                              ? 'Loading…'
                              : row.traceFlagsError
                                ? 'Unknown'
                                : row.toolErrors !== null
                                  ? count(row.toolErrors)
                                  : '—'}
                          </TableCell>
                          <TableCell className="pr-5 text-right">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs text-link"
                              onClick={(e) => {
                                e.stopPropagation();
                                openDetail({ kind: 'session', row }, e.currentTarget);
                              }}
                            >
                              Trace details
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </DataState>
          )}
        </div>
      </section>

      {/* Row detail side panel (Kit §9.2: a row opens a side panel; a session opens its trace) */}
      <SidePanel
        open={selectedDetail !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedDetail(null);
        }}
        returnFocusTo={returnFocusEl}
        title={
          selectedDetail?.kind === 'model'
            ? escapeInvisibleChars(selectedDetail.row.shortName)
            : selectedDetail?.kind === 'harness'
              ? `${escapeInvisibleChars(selectedDetail.row.codingAgent)} ${escapeInvisibleChars(selectedDetail.row.agentVersion)}`
              : selectedDetail?.kind === 'developer'
                ? escapeInvisibleChars(selectedDetail.row.requester)
                : selectedDetail?.kind === 'skill'
                  ? escapeInvisibleChars(selectedDetail.row.component)
                  : selectedDetail?.kind === 'session'
                    ? `Sessions on ${selectedDetail.row.sessionDate}`
                    : ''
        }
        titleMono={
          selectedDetail?.kind === 'model' || selectedDetail?.kind === 'developer' || selectedDetail?.kind === 'skill'
        }
        subtitle={
          selectedDetail?.kind === 'model'
            ? 'Last 7 days model service usage'
            : selectedDetail?.kind === 'harness'
              ? `${callerTypeLabel(selectedDetail.row.requesterType)}, last 7 days`
              : selectedDetail?.kind === 'developer'
                ? `${callerTypeLabel(selectedDetail.row.requesterType)}, last hour`
                : selectedDetail?.kind === 'skill'
                  ? `${selectedDetail.row.kindLabel}, observed in human sessions (30d)`
                  : selectedDetail?.kind === 'session'
                    ? `${callerTypeLabel(selectedDetail.row.requesterType)} trace flags & session summary`
                    : undefined
        }
        secondaryActions={
          selectedDetail?.kind === 'model' ? (
            <Button type="button" variant="outline" size="sm" asChild>
              <Link to="/catalog">Open in Catalog</Link>
            </Button>
          ) : selectedDetail?.kind === 'skill' ? (
            <Button type="button" variant="outline" size="sm" asChild>
              <Link to={`/catalog?tab=${selectedDetail.row.catalogTab}`}>Open in Catalog</Link>
            </Button>
          ) : selectedDetail?.kind === 'session' ? (
            <Button type="button" variant="outline" size="sm" asChild>
              <a href={evalsExperimentHref ?? '#'} target="_blank" rel="noopener noreferrer">
                <ExternalLinkIcon className="size-3.5 mr-1.5" aria-hidden="true" />
                Open MLflow traces
              </a>
            </Button>
          ) : undefined
        }
      >
        {selectedDetail?.kind === 'model' && (
          <div className="space-y-4 text-xs" data-testid="usage-sidepanel-model">
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-lg border border-rule p-3 space-y-1">
                <div className="text-muted-foreground">Requests (7d)</div>
                <div className="text-base font-semibold tabular-nums text-foreground">
                  {count(selectedDetail.row.requests)}
                </div>
              </div>
              <div className="rounded-lg border border-rule p-3 space-y-1">
                <div className="text-muted-foreground">List cost (7d)</div>
                <div className="text-base font-semibold tabular-nums text-foreground">
                  {selectedDetail.row.listCost !== null
                    ? money(selectedDetail.row.listCost, selectedDetail.row.currencyCode)
                    : 'Unknown'}
                </div>
              </div>
              <div className="rounded-lg border border-rule p-3 space-y-1">
                <div className="text-muted-foreground">Throttled (429) / Denied (403)</div>
                <div className="font-mono text-sm text-foreground">
                  {count(selectedDetail.row.throttled)} / {count(selectedDetail.row.denied)}
                </div>
              </div>
              <div className="rounded-lg border border-rule p-3 space-y-1">
                <div className="text-muted-foreground">Server errors (5xx)</div>
                <div className="font-mono text-sm text-foreground">{count(selectedDetail.row.serverErrors)}</div>
              </div>
            </div>
            <dl className="space-y-2 border-t border-rule pt-3">
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Full service name</dt>
                <dd className="font-mono text-foreground break-all text-right">
                  {escapeInvisibleChars(selectedDetail.row.serviceName)}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Unique requesters (7d)</dt>
                <dd className="font-mono text-foreground">{count(selectedDetail.row.requesters)}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Output tokens (7d)</dt>
                <dd className="font-mono text-foreground">{count(selectedDetail.row.outputTokens)}</dd>
              </div>
            </dl>
          </div>
        )}

        {selectedDetail?.kind === 'harness' && (
          <dl className="space-y-2.5 text-xs" data-testid="usage-sidepanel-harness">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Harness</dt>
              <dd className="font-medium text-foreground">{escapeInvisibleChars(selectedDetail.row.codingAgent)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Version</dt>
              <dd className="font-mono text-foreground">{escapeInvisibleChars(selectedDetail.row.agentVersion)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Principals (7d)</dt>
              <dd className="font-mono text-foreground">{count(selectedDetail.row.principals)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Requests (7d)</dt>
              <dd className="font-mono text-foreground">{count(selectedDetail.row.requests)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Last seen</dt>
              <dd className="text-foreground">{utc(selectedDetail.row.lastSeenAt)}</dd>
            </div>
          </dl>
        )}

        {selectedDetail?.kind === 'developer' && (
          <div className="space-y-4 text-xs" data-testid="usage-sidepanel-developer">
            <dl className="space-y-2">
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Active agents (1h)</dt>
                <dd className="font-mono text-foreground">{count(selectedDetail.row.totalAgents)}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Requests (1h)</dt>
                <dd className="font-mono text-foreground">{count(selectedDetail.row.totalRequests)}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Last seen</dt>
                <dd className="text-foreground">{utc(selectedDetail.row.lastSeenAt)}</dd>
              </div>
            </dl>
            <div className="space-y-2 border-t border-rule pt-3">
              <div className="font-medium text-foreground">By harness (last hour)</div>
              {selectedDetail.row.harnesses.map((h) => (
                <div
                  key={h.codingAgent}
                  className="flex items-center justify-between gap-2 rounded-md border border-rule px-3 py-2"
                >
                  <span className="font-medium text-foreground">{escapeInvisibleChars(h.codingAgent)}</span>
                  <span className="font-mono text-muted-foreground">
                    {count(h.agents)} agents, {count(h.requests)} requests
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {selectedDetail?.kind === 'skill' && (
          <dl className="space-y-2.5 text-xs" data-testid="usage-sidepanel-skill">
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Kind</dt>
              <dd className="text-foreground">{selectedDetail.row.kindLabel}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Human sessions (30d)</dt>
              <dd className="font-mono text-foreground">{count(selectedDetail.row.sessions30d)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-muted-foreground">Share of all sessions</dt>
              <dd className="font-mono text-foreground">
                {selectedDetail.row.share !== null ? pct(selectedDetail.row.share) : 'Unknown'}
              </dd>
            </div>
          </dl>
        )}

        {selectedDetail?.kind === 'session' && (
          <div className="space-y-4 text-xs" data-testid="usage-sidepanel-session">
            <dl className="space-y-2">
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Date (UTC)</dt>
                <dd className="font-mono text-foreground">{selectedDetail.row.sessionDate}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Sessions</dt>
                <dd className="font-mono text-foreground">{count(selectedDetail.row.sessions)}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Model errors</dt>
                <dd className="font-mono text-foreground">{count(selectedDetail.row.modelErrors)}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Looped sessions</dt>
                <dd className="font-mono text-foreground">
                  {selectedDetail.row.traceFlagsError
                    ? 'Unknown'
                    : selectedDetail.row.looped !== null
                      ? count(selectedDetail.row.looped)
                      : 'Loading…'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Touched credentials</dt>
                <dd className="font-mono text-foreground">
                  {selectedDetail.row.traceFlagsError
                    ? 'Unknown'
                    : selectedDetail.row.touchedCredentials !== null
                      ? count(selectedDetail.row.touchedCredentials)
                      : 'Loading…'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted-foreground">Tool errors</dt>
                <dd className="font-mono text-foreground">
                  {selectedDetail.row.traceFlagsError
                    ? 'Unknown'
                    : selectedDetail.row.toolErrors !== null
                      ? count(selectedDetail.row.toolErrors)
                      : 'Loading…'}
                </dd>
              </div>
            </dl>
            <div className="rounded-md border border-rule bg-muted/25 px-3 py-2.5 text-muted-foreground leading-relaxed">
              Session flags come from <code>cap_obs.agent_sessions</code> (flags only, no message text). Inspect full
              individual traces in <ExternalLink href={evalsExperimentHref}>Databricks MLflow experiments</ExternalLink>
              .
            </div>
          </div>
        )}
      </SidePanel>
    </div>
  );
}
