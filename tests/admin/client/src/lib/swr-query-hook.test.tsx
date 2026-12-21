import { act, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, MemoryStorage, mountReact } from './test-dom';
import { scopedSwrParams } from '@/lib/swr-cache';

const originalScope = { workspaceUrl: 'https://ws.example.com', workspaceId: '1', target: 'prod' };
let scope = originalScope;
const gatewayParams = scopedSwrParams(originalScope, { catalog: 'prod_cat' });

interface MockLiveState {
  data: unknown;
  loading: boolean;
  error: string | null;
  errorCode: string | null;
  warehouseStatus: unknown;
}

let liveState: MockLiveState = {
  data: null,
  loading: true,
  error: null,
  errorCode: null,
  warehouseStatus: null,
};

vi.mock('@databricks/appkit-ui/react', () => ({
  useAnalyticsQuery: () => liveState,
}));

vi.mock('@/lib/kit', () => ({
  useKit: () => ({
    catalog: 'prod_cat',
    kitFolder: '/Workspace/kit',
    ...scope,
    probeAppId: 'probe-1',
    user: 'alice@example.com',
  }),
  useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: 'prod_cat' } }),
}));

import {
  buildSwrCacheKey,
  parseAnalyticsQueryBody,
  SWR_ENTRY_PREFIX,
  SWR_KEY_PREFIX,
  useSwrAnalyticsQuery,
  writeSwrCache,
  type SwrAnalyticsQueryResult,
} from '@/lib/swr-query';
import { buildCompareModel, type CompareMeasurementInput } from '@app/shared/evals-compare';
import { buildMeasurementsPage } from '@app/shared/evals-measurements';

describe('useSwrAnalyticsQuery behavioural tests (H1-H6)', () => {
  let store: MemoryStorage;
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    scope = originalScope;
    store = new MemoryStorage();
    vi.stubGlobal('sessionStorage', store);
    dom = installTestDom();
    liveState = {
      data: null,
      loading: true,
      error: null,
      errorCode: null,
      warehouseStatus: null,
    };
  });

  afterEach(() => {
    dom.cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function renderSwrHook() {
    let latest: SwrAnalyticsQueryResult<unknown> | null = null;
    function Harness({ onResult }: { onResult: (r: SwrAnalyticsQueryResult<unknown>) => void }) {
      const result = useSwrAnalyticsQuery('gateway_24h', { catalog: 'prod_cat' } as never);
      useEffect(() => {
        onResult(result);
      });
      return null;
    }
    const handleResult = (r: SwrAnalyticsQueryResult<unknown>) => {
      latest = r;
    };
    const mounted = mountReact(<Harness onResult={handleResult} />, dom.container);
    return {
      get current(): SwrAnalyticsQueryResult<unknown> {
        if (!latest) throw new Error('Hook did not render');
        return latest;
      },
      rerender: () => mounted.rerender(<Harness onResult={handleResult} />),
      unmount: () => mounted.unmount(),
    };
  }

  it('H1: hides cached rows and returns error when live.error is a non-auth error (HTTP 500)', () => {
    writeSwrCache({
      catalog: 'prod_cat',
      user: 'alice@example.com',
      queryKey: 'gateway_24h',
      params: gatewayParams,
      data: [{ requests: 42 }],
      storage: store,
    });

    liveState = {
      data: null,
      loading: false,
      error: 'HTTP 500 Internal Server Error',
      errorCode: 'INTERNAL_ERROR',
      warehouseStatus: null,
    };

    const hook = renderSwrHook();
    expect(hook.current.data).toBeNull();
    expect(hook.current.isStale).toBe(false);
    expect(hook.current.error).toBe('HTTP 500 Internal Server Error');
    hook.unmount();
  });

  it('H2 & H3: clears sessionStorage SWR keys and hides cached rows on auth failure (401/403 or errorCode)', () => {
    store.setItem('unrelated-key', 'keep');
    writeSwrCache({
      catalog: 'prod_cat',
      user: 'alice@example.com',
      queryKey: 'gateway_24h',
      params: gatewayParams,
      data: [{ requests: 42 }],
      storage: store,
    });
    expect(store.keys().some((k) => k.startsWith(SWR_ENTRY_PREFIX))).toBe(true);

    // Case 1: HTTP 401 in live.error
    liveState = {
      data: null,
      loading: false,
      error: 'HTTP 401 Unauthorized',
      errorCode: null,
      warehouseStatus: null,
    };

    const hook = renderSwrHook();
    expect(hook.current.data).toBeNull();
    expect(store.keys().filter((k) => k.startsWith(SWR_KEY_PREFIX))).toEqual([]);
    expect(store.getItem('unrelated-key')).toBe('keep');

    // Auth error clears to null while live.loading becomes true
    liveState = {
      data: null,
      loading: true,
      error: null,
      errorCode: null,
      warehouseStatus: null,
    };
    hook.rerender();
    expect(hook.current.data).toBeNull();
    hook.unmount();
  });

  it('H3: hides cached rows and clears cache when errorCode is FORBIDDEN even if live.error is null', () => {
    writeSwrCache({
      catalog: 'prod_cat',
      user: 'alice@example.com',
      queryKey: 'gateway_24h',
      params: gatewayParams,
      data: [{ requests: 99 }],
      storage: store,
    });
    liveState = {
      data: null,
      loading: false,
      error: null,
      errorCode: 'FORBIDDEN',
      warehouseStatus: null,
    };
    const hook = renderSwrHook();
    expect(hook.current.data).toBeNull();
    expect(store.keys().filter((k) => k.startsWith(SWR_KEY_PREFIX))).toEqual([]);
    hook.unmount();
  });

  it.each([{ workspaceUrl: 'https://other.example.com' }, { workspaceId: '2' }, { target: 'dev' }])(
    'isolates cached Home results on remount after a scope change %j',
    (change) => {
      const cold = liveState;
      const previous = { ...cold, loading: false, data: [{ requests: 42 }] };
      liveState = previous;
      renderSwrHook().unmount();
      liveState = cold;
      const same = renderSwrHook();
      expect(same.current).toMatchObject({ data: [{ requests: 42 }], isStale: true });
      same.unmount();
      scope = { ...scope, ...change };
      const other = renderSwrHook();
      expect(other.current).toMatchObject({ data: null, isStale: false, loading: true });
      liveState = previous;
      other.rerender();
      expect(other.current.data).toBeNull();
      liveState = { ...previous, data: [{ requests: 7 }] };
      other.rerender();
      expect(other.current.data).toEqual([{ requests: 7 }]);
      other.unmount();
    }
  );

  it('evicts a live PERMISSION_DENIED result even with retained rows, including on a cold remount', () => {
    const cold = liveState;
    liveState = { ...cold, loading: false, data: [{ requests: 42 }] };
    const hook = renderSwrHook();
    liveState = { ...liveState, errorCode: 'PERMISSION_DENIED' };
    hook.rerender();
    expect(hook.current.data).toBeNull();
    expect(store.keys().filter((k) => k.startsWith(SWR_KEY_PREFIX))).toEqual([]);
    hook.unmount();
    liveState = cold;
    const next = renderSwrHook();
    expect(next.current).toMatchObject({ data: null, isStale: false });
    next.unmount();
  });

  it('keeps a denied retry hidden after another failure and remount until access returns', async () => {
    liveState = { ...liveState, loading: false, data: [{ requests: 99 }] };
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: 'Not authorized to read this table' }))
      .mockResolvedValueOnce(Response.json({ error: 'Query failed' }, { status: 500 }))
      .mockResolvedValueOnce(Response.json([{ requests: '8' }]));
    vi.stubGlobal('fetch', request);
    const hook = renderSwrHook();
    expect(hook.current.data).toEqual([{ requests: 99 }]);
    for (const reason of ['Not authorized', 'Query failed']) {
      await act(async () => {
        expect(await hook.current.revalidate?.()).toBe(false);
      });
      expect(hook.current.error).toContain(reason);
      expect(hook.current.data).toBeNull();
      expect(store.keys().filter((k) => k.startsWith(SWR_ENTRY_PREFIX))).toEqual([]);
    }
    hook.unmount();
    const next = renderSwrHook();
    expect(next.current.data).toBeNull();
    await act(async () => {
      expect(await next.current.revalidate?.()).toBe(true);
    });
    expect(next.current.data).toEqual([{ requests: 8 }]);
    expect(request).toHaveBeenCalledTimes(3);
    next.unmount();
  });

  it.each([401, 403])('shows a successful retry after access returns and hides it again on HTTP %i', async (status) => {
    liveState = {
      data: null,
      loading: false,
      error: 'Query execution failed',
      errorCode: 'FORBIDDEN',
      warehouseStatus: null,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ type: 'result', data: [{ requests: '14' }] }))
      .mockResolvedValueOnce(Response.json({ error: 'Query execution failed' }, { status }));
    vi.stubGlobal('fetch', fetchMock);
    const hook = renderSwrHook();
    expect(hook.current.data).toBeNull();
    await act(async () => {
      expect(await hook.current.revalidate?.()).toBe(true);
    });
    expect(hook.current.data).toEqual([{ requests: 14 }]);
    expect(hook.current.error).toBeNull();
    expect(hook.current.errorCode).toBeNull();
    expect(hook.current.loading).toBe(false);
    hook.rerender();
    expect(hook.current.data).toEqual([{ requests: 14 }]);
    await act(async () => {
      expect(await hook.current.revalidate?.()).toBe(false);
    });
    expect(hook.current.data).toBeNull();
    expect(hook.current.errorCode).toBe(status === 403 ? 'FORBIDDEN' : 'UNAUTHENTICATED');
    expect(store.keys().filter((k) => k.startsWith(SWR_KEY_PREFIX))).toEqual([]);
    hook.unmount();
  });

  it('does not carry a successful retry into a second identical denial', async () => {
    const denied = { data: null, loading: false, error: 'Forbidden', errorCode: 'FORBIDDEN', warehouseStatus: null };
    liveState = denied;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json([{ requests: '7' }])));
    const hook = renderSwrHook();
    await act(async () => {
      expect(await hook.current.revalidate?.()).toBe(true);
    });
    expect(hook.current.data).toEqual([{ requests: 7 }]);
    liveState = { ...denied, loading: true, error: null, errorCode: null };
    hook.rerender();
    liveState = denied;
    hook.rerender();
    expect(hook.current.data).toBeNull();
    expect(hook.current.errorCode).toBe('FORBIDDEN');
    expect(store.keys().filter((k) => k.startsWith(SWR_KEY_PREFIX))).toEqual([]);
    hook.unmount();
  });

  it('H4: never writes live.data to SWR cache when live.error is truthy', () => {
    liveState = {
      data: [{ requests: 999 }],
      loading: false,
      error: 'Query execution failed',
      errorCode: null,
      warehouseStatus: null,
    };

    const hook = renderSwrHook();
    const cacheKey = buildSwrCacheKey('prod_cat', 'alice@example.com', 'gateway_24h', gatewayParams);
    expect(store.getItem(cacheKey)).toBeNull();
    expect(store.keys().filter((k) => k.startsWith(SWR_ENTRY_PREFIX))).toEqual([]);
    hook.unmount();
  });

  it('H6: returns cached rows with refreshing=true, isStale=true, loading=false while live query is in flight', () => {
    const cachedRows = [{ requests: 123 }];
    writeSwrCache({
      catalog: 'prod_cat',
      user: 'alice@example.com',
      queryKey: 'gateway_24h',
      params: gatewayParams,
      data: cachedRows,
      storage: store,
    });

    liveState = {
      data: null,
      loading: true,
      error: null,
      errorCode: null,
      warehouseStatus: null,
    };

    const hook = renderSwrHook();
    expect(hook.current.data).toEqual(cachedRows);
    expect(hook.current.refreshing).toBe(true);
    expect(hook.current.isStale).toBe(true);
    expect(hook.current.loading).toBe(false);
    expect(hook.current.asOf).toBe('as of just now');
    hook.unmount();
  });

  it('H5: sets warming=true after 2000ms of cold loading and resets to false when loading finishes', () => {
    vi.useFakeTimers();

    liveState = {
      data: null,
      loading: true,
      error: null,
      errorCode: null,
      warehouseStatus: null,
    };

    const hook = renderSwrHook();
    expect(hook.current.loading).toBe(true);
    expect(hook.current.warming).toBe(false);

    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(hook.current.warming).toBe(false);

    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(hook.current.warming).toBe(true);

    // Loading completes -> warming resets to false
    liveState = {
      data: [{ requests: 5 }],
      loading: false,
      error: null,
      errorCode: null,
      warehouseStatus: null,
    };
    hook.rerender();
    expect(hook.current.loading).toBe(false);
    expect(hook.current.warming).toBe(false);

    // Loading starts again for < 2000ms -> warming stays false
    store.clear();
    liveState = {
      data: null,
      loading: true,
      error: null,
      errorCode: null,
      warehouseStatus: null,
    };
    hook.rerender();
    expect(hook.current.warming).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(hook.current.warming).toBe(false);

    hook.unmount();
  });

  it('D5b: coerces JSON_ARRAY string numeric cells at the useSwrAnalyticsQuery boundary (live and cached)', () => {
    // 1. Pre-existing cached row with uncoerced string cells must be coerced on read
    writeSwrCache({
      catalog: 'prod_cat',
      user: 'alice@example.com',
      queryKey: 'gateway_24h',
      params: gatewayParams,
      data: [{ requests: '120', succeeded: '115', denied: '2', throttled: '1', server_errors: '2', failed: '5' }],
      storage: store,
    });
    liveState = {
      data: null,
      loading: true,
      error: null,
      errorCode: null,
      warehouseStatus: null,
    };
    const hook = renderSwrHook();
    expect(hook.current.isStale).toBe(true);
    expect(hook.current.data).toEqual([
      { requests: 120, succeeded: 115, denied: 2, throttled: 1, server_errors: 2, failed: 5 },
    ]);

    // 2. Live JSON_ARRAY string rows are coerced (and non-numeric strings become null, never NaN or 0)
    liveState = {
      data: [{ requests: '500', succeeded: '490', denied: '0', throttled: '', server_errors: 'N/A', failed: null }],
      loading: false,
      error: null,
      errorCode: null,
      warehouseStatus: null,
    };
    hook.rerender();
    expect(hook.current.isStale).toBe(false);
    expect(hook.current.data).toEqual([
      { requests: 500, succeeded: 490, denied: 0, throttled: null, server_errors: null, failed: null },
    ]);
    hook.unmount();
  });

  it('U1: revalidate() fires a real POST /api/analytics/query/:key request, updates data + lastSucceededAt on success, and never moves lastSucceededAt on failure', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T06:00:00Z'));

    liveState = {
      data: [{ requests: 100 }],
      loading: false,
      error: null,
      errorCode: null,
      warehouseStatus: null,
    };

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const hook = renderSwrHook();
    await act(async () => {
      await Promise.resolve();
    });
    const initialStamp = hook.current.lastSucceededAt;
    expect(initialStamp).toBe(new Date('2026-12-05T06:00:00Z').getTime());

    // 1. Successful SSE revalidation at +30s fires real request, updates rows, and advances lastSucceededAt
    vi.setSystemTime(new Date('2026-12-05T06:00:30Z'));
    fetchMock.mockResolvedValueOnce(
      new Response('data: {"type":"result","data":[{"requests":"250"}]}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    );

    let ok1 = false;
    await act(async () => {
      ok1 = (await hook.current.revalidate?.()) ?? false;
    });
    expect(ok1).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/analytics/query/gateway_24h');
    expect(hook.current.data).toEqual([{ requests: 250 }]);
    expect(hook.current.lastSucceededAt).toBe(new Date('2026-12-05T06:00:30Z').getTime());

    // 2. Failed revalidation at +60s returns false and does NOT advance lastSucceededAt
    vi.setSystemTime(new Date('2026-12-05T06:01:00Z'));
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'SQL warehouse timeout' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    let ok2 = true;
    await act(async () => {
      ok2 = (await hook.current.revalidate?.()) ?? true;
    });
    expect(ok2).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(hook.current.lastSucceededAt).toBe(new Date('2026-12-05T06:00:30Z').getTime());

    hook.unmount();
  });

  it('parseAnalyticsQueryBody skips AppKit warehouse_status events and : heartbeat comments, and treats code/message-only SSE payloads as errors', () => {
    const realStream = [
      'data: {"type":"warehouse_status","status":{"state":"STARTING","elapsedMs":1200}}',
      '',
      ': heartbeat',
      '',
      'data: {"type":"warehouse_status","status":{"state":"RUNNING","elapsedMs":4500}}',
      '',
      ': heartbeat',
      '',
      'data: {"type":"result","data":[{"requests":42,"succeeded":40}]}',
      '',
    ].join('\n');
    expect(parseAnalyticsQueryBody(realStream)).toEqual({
      ok: true,
      data: [{ requests: 42, succeeded: 40 }],
    });

    const codeOnlyErr = 'data: {"code":"WAREHOUSE_STOPPED"}\n\n';
    expect(parseAnalyticsQueryBody(codeOnlyErr)).toEqual({
      ok: false,
      error: 'WAREHOUSE_STOPPED',
      errorCode: 'WAREHOUSE_STOPPED',
    });

    const msgOnlyErr = 'data: {"message":"Statement timed out"}\n\n';
    expect(parseAnalyticsQueryBody(msgOnlyErr)).toEqual({
      ok: false,
      error: 'Statement timed out',
      errorCode: null,
    });
  });

  it('SQL JSON_ARRAY string booleans ("false"/"true") flow through useSwrAnalyticsQuery -> coerceAnalyticsRows -> buildMeasurementsPage -> buildCompareModel without false quarantine or Run void', async () => {
    const rawListRows = [
      {
        measurement_id: 'job-1001',
        latest_gated_at: '2026-12-10T12:00:00Z',
        measurement_started_at: '2026-12-10T11:30:00Z',
        suite_digest: 'digest-example-v1',
        needs_you: 'false',
        measurement_sandbox_void: 'false',
        needs_you_count: '0',
        total_measurements: '2',
        meas_row_num: '1',
        is_reference: 'true',
        normalized_verdict: 'no_baseline',
        run_id: 'job-1001',
        mlflow_run_id: 'mlflow-1001',
        harness: 'claude-code',
        model: 'test_cat.cap_gateway.coding_sonnet',
        variant: 'current',
        suite: 'suites/example-evaluation.yaml',
        trigger: 'one_time',
        verdict: 'no_baseline',
        reasons: '[]',
        mde: null,
        pass_at_1: '0.25',
        baseline_pass_at_1: null,
        delta: null,
        ci_low: null,
        ci_high: null,
        tasks: '2',
        stable_tasks_broken: '[]',
        valid_trials: '8',
        excluded_trials: '0',
        est_list_cost_per_success: '0.80',
        gated_at: '2026-12-10T12:00:00Z',
        card_verdict: 'no_baseline',
        card_better: null,
        card_costs_more: null,
        card_margin: null,
        card_broken: null,
        card_broken_kinds: null,
        card_incomplete_kinds: null,
        card_hack_class: null,
        card_behavior_hack_count: null,
        card_quarantined_tasks: null,
        card_quarantined_task_count: null,
        card_review_provenance: null,
        card_comparison: 'job-1001',
        card_arm: 'current',
        card_cross_time_caveat: null,
        measurement_group: null,
        suite_role: 'value',
        card_launch_mode: 'measure_first',
        pre_registered_claim: 'better',
        card_mcp_replay: null,
        card_fallback: null,
        card_tested: null,
        card_informative_tasks: null,
        card_task_movement: null,
        card_cost_basis: null,
        card_cost_priced: null,
        card_cost_left_out: null,
        card_cost_left_out_reason: null,
        card_price_list_version: null,
        pass_at_1_basis: 'task_mean',
        skills: '[]',
      },
      {
        measurement_id: 'job-1001',
        latest_gated_at: '2026-12-10T12:00:00Z',
        measurement_started_at: '2026-12-10T11:30:00Z',
        suite_digest: 'digest-example-v1',
        needs_you: 'false',
        measurement_sandbox_void: 'false',
        needs_you_count: '0',
        total_measurements: '2',
        meas_row_num: '1',
        is_reference: 'false',
        normalized_verdict: 'better',
        run_id: 'job-1001-cand',
        mlflow_run_id: 'mlflow-1001-cand',
        harness: 'claude-code',
        model: 'test_cat.cap_gateway.coding_sonnet',
        variant: 'arm:with-skill',
        suite: 'suites/example-evaluation.yaml',
        trigger: 'one_time',
        verdict: 'improvement',
        reasons: '[]',
        mde: '0.15',
        pass_at_1: '0.75',
        baseline_pass_at_1: '0.25',
        delta: '0.50',
        ci_low: '0.20',
        ci_high: '0.80',
        tasks: '2',
        stable_tasks_broken: '[]',
        valid_trials: '8',
        excluded_trials: '0',
        est_list_cost_per_success: '0.60',
        gated_at: '2026-12-10T12:00:00Z',
        card_verdict: 'better',
        card_better: 'true',
        card_costs_more: null,
        card_margin: '0.10',
        card_broken: null,
        card_broken_kinds: null,
        card_incomplete_kinds: null,
        card_hack_class: null,
        card_behavior_hack_count: null,
        card_quarantined_tasks: null,
        card_quarantined_task_count: null,
        card_review_provenance: null,
        card_comparison: 'job-1001',
        card_arm: 'with-skill',
        card_cross_time_caveat: null,
        measurement_group: null,
        suite_role: 'value',
        card_launch_mode: 'measure_first',
        pre_registered_claim: 'better',
        card_mcp_replay: null,
        card_fallback: null,
        card_tested: null,
        card_informative_tasks: null,
        card_task_movement: null,
        card_cost_basis: null,
        card_cost_priced: null,
        card_cost_left_out: null,
        card_cost_left_out_reason: null,
        card_price_list_version: null,
        pass_at_1_basis: 'task_mean',
        skills: '["example-skill"]',
      },
      {
        measurement_id: 'job-1002',
        latest_gated_at: '2026-12-11T12:00:00Z',
        measurement_started_at: '2026-12-11T11:30:00Z',
        suite_digest: 'digest-example-v1',
        needs_you: 'false',
        measurement_sandbox_void: 'false',
        needs_you_count: '0',
        total_measurements: '2',
        meas_row_num: '2',
        is_reference: 'true',
        normalized_verdict: 'no_baseline',
        run_id: 'job-1002',
        mlflow_run_id: 'mlflow-1002',
        harness: 'codex',
        model: 'test_cat.cap_gateway.coding_codex',
        variant: 'current',
        suite: 'suites/example-evaluation.yaml',
        trigger: 'one_time',
        verdict: 'no_baseline',
        reasons: '[]',
        mde: null,
        pass_at_1: '0.25',
        baseline_pass_at_1: null,
        delta: null,
        ci_low: null,
        ci_high: null,
        tasks: '2',
        stable_tasks_broken: '[]',
        valid_trials: '8',
        excluded_trials: '0',
        est_list_cost_per_success: '0.70',
        gated_at: '2026-12-11T12:00:00Z',
        card_verdict: 'no_baseline',
        card_better: null,
        card_costs_more: null,
        card_margin: null,
        card_broken: null,
        card_broken_kinds: null,
        card_incomplete_kinds: null,
        card_hack_class: null,
        card_behavior_hack_count: null,
        card_quarantined_tasks: null,
        card_quarantined_task_count: null,
        card_review_provenance: null,
        card_comparison: 'job-1002',
        card_arm: 'current',
        card_cross_time_caveat: null,
        measurement_group: null,
        suite_role: 'value',
        card_launch_mode: 'measure_first',
        pre_registered_claim: 'better',
        card_mcp_replay: null,
        card_fallback: null,
        card_tested: null,
        card_informative_tasks: null,
        card_task_movement: null,
        card_cost_basis: null,
        card_cost_priced: null,
        card_cost_left_out: null,
        card_cost_left_out_reason: null,
        card_price_list_version: null,
        pass_at_1_basis: 'task_mean',
        skills: '[]',
      },
      {
        measurement_id: 'job-1002',
        latest_gated_at: '2026-12-11T12:00:00Z',
        measurement_started_at: '2026-12-11T11:30:00Z',
        suite_digest: 'digest-example-v1',
        needs_you: 'false',
        measurement_sandbox_void: 'false',
        needs_you_count: '0',
        total_measurements: '2',
        meas_row_num: '2',
        is_reference: 'false',
        normalized_verdict: 'better',
        run_id: 'job-1002-cand',
        mlflow_run_id: 'mlflow-1002-cand',
        harness: 'codex',
        model: 'test_cat.cap_gateway.coding_codex',
        variant: 'arm:with-skill',
        suite: 'suites/example-evaluation.yaml',
        trigger: 'one_time',
        verdict: 'improvement',
        reasons: '[]',
        mde: '0.15',
        pass_at_1: '0.75',
        baseline_pass_at_1: '0.25',
        delta: '0.50',
        ci_low: '0.20',
        ci_high: '0.80',
        tasks: '2',
        stable_tasks_broken: '[]',
        valid_trials: '8',
        excluded_trials: '0',
        est_list_cost_per_success: '0.55',
        gated_at: '2026-12-11T12:00:00Z',
        card_verdict: 'better',
        card_better: 'true',
        card_costs_more: null,
        card_margin: '0.10',
        card_broken: null,
        card_broken_kinds: null,
        card_incomplete_kinds: null,
        card_hack_class: null,
        card_behavior_hack_count: null,
        card_quarantined_tasks: null,
        card_quarantined_task_count: null,
        card_review_provenance: null,
        card_comparison: 'job-1002',
        card_arm: 'with-skill',
        card_cross_time_caveat: null,
        measurement_group: null,
        suite_role: 'value',
        card_launch_mode: 'measure_first',
        pre_registered_claim: 'better',
        card_mcp_replay: null,
        card_fallback: null,
        card_tested: null,
        card_informative_tasks: null,
        card_task_movement: null,
        card_cost_basis: null,
        card_cost_priced: null,
        card_cost_left_out: null,
        card_cost_left_out_reason: null,
        card_price_list_version: null,
        pass_at_1_basis: 'task_mean',
        skills: '["example-skill"]',
      },
    ];

    // Live SQL Statement API JSON_ARRAY shape: booleans arrive as "true"/"false" strings, numbers as strings.
    const rawCompareTaskRows = [
      {
        measurement_id: 'job-1001',
        run_id: 'job-1001',
        suite: 'suites/example-evaluation.yaml',
        suite_digest: 'digest-example-v1',
        task_name: 'task-alpha',
        task_checksum: 'sha-task-a',
        is_reference: 'true',
        is_sandbox_void: 'false',
        is_withheld: 'false',
        is_quarantined: 'false',
        score_status: 'verified',
        card_quarantined_tasks: null,
        pass_count: '1',
        trial_count: '4',
        agent_p50_sec: '42.5',
      },
      {
        measurement_id: 'job-1001',
        run_id: 'job-1001',
        suite: 'suites/example-evaluation.yaml',
        suite_digest: 'digest-example-v1',
        task_name: 'task-beta',
        task_checksum: 'sha-task-b',
        is_reference: 'true',
        is_sandbox_void: 'false',
        is_withheld: 'false',
        is_quarantined: 'false',
        score_status: 'verified',
        card_quarantined_tasks: null,
        pass_count: '1',
        trial_count: '4',
        agent_p50_sec: '48.0',
      },
      {
        measurement_id: 'job-1001',
        run_id: 'job-1001-cand',
        suite: 'suites/example-evaluation.yaml',
        suite_digest: 'digest-example-v1',
        task_name: 'task-alpha',
        task_checksum: 'sha-task-a',
        is_reference: 'false',
        is_sandbox_void: 'false',
        is_withheld: 'false',
        is_quarantined: 'false',
        score_status: 'verified',
        card_quarantined_tasks: null,
        pass_count: '3',
        trial_count: '4',
        agent_p50_sec: '39.0',
      },
      {
        measurement_id: 'job-1001',
        run_id: 'job-1001-cand',
        suite: 'suites/example-evaluation.yaml',
        suite_digest: 'digest-example-v1',
        task_name: 'task-beta',
        task_checksum: 'sha-task-b',
        is_reference: 'false',
        is_sandbox_void: 'false',
        is_withheld: 'false',
        is_quarantined: 'false',
        score_status: 'verified',
        card_quarantined_tasks: null,
        pass_count: '3',
        trial_count: '4',
        agent_p50_sec: '41.0',
      },
      {
        measurement_id: 'job-1002',
        run_id: 'job-1002',
        suite: 'suites/example-evaluation.yaml',
        suite_digest: 'digest-example-v1',
        task_name: 'task-alpha',
        task_checksum: 'sha-task-a',
        is_reference: 'true',
        is_sandbox_void: 'false',
        is_withheld: 'false',
        is_quarantined: 'false',
        score_status: 'verified',
        card_quarantined_tasks: null,
        pass_count: '1',
        trial_count: '4',
        agent_p50_sec: '35.0',
      },
      {
        measurement_id: 'job-1002',
        run_id: 'job-1002',
        suite: 'suites/example-evaluation.yaml',
        suite_digest: 'digest-example-v1',
        task_name: 'task-beta',
        task_checksum: 'sha-task-b',
        is_reference: 'true',
        is_sandbox_void: 'false',
        is_withheld: 'false',
        is_quarantined: 'false',
        score_status: 'verified',
        card_quarantined_tasks: null,
        pass_count: '1',
        trial_count: '4',
        agent_p50_sec: '37.0',
      },
      {
        measurement_id: 'job-1002',
        run_id: 'job-1002-cand',
        suite: 'suites/example-evaluation.yaml',
        suite_digest: 'digest-example-v1',
        task_name: 'task-alpha',
        task_checksum: 'sha-task-a',
        is_reference: 'false',
        is_sandbox_void: 'false',
        is_withheld: 'false',
        is_quarantined: 'false',
        score_status: 'verified',
        card_quarantined_tasks: null,
        pass_count: '3',
        trial_count: '4',
        agent_p50_sec: '33.0',
      },
      {
        measurement_id: 'job-1002',
        run_id: 'job-1002-cand',
        suite: 'suites/example-evaluation.yaml',
        suite_digest: 'digest-example-v1',
        task_name: 'task-beta',
        task_checksum: 'sha-task-b',
        is_reference: 'false',
        is_sandbox_void: 'false',
        is_withheld: 'false',
        is_quarantined: 'false',
        score_status: 'verified',
        card_quarantined_tasks: null,
        pass_count: '3',
        trial_count: '4',
        agent_p50_sec: '34.0',
      },
      // Include one genuinely quarantined task ("true") to verify string "true" still quarantines that task only.
      {
        measurement_id: 'job-1001',
        run_id: 'job-1001',
        suite: 'suites/example-evaluation.yaml',
        suite_digest: 'digest-example-v1',
        task_name: 'task-quarantined',
        task_checksum: 'sha-task-q',
        is_reference: 'true',
        is_sandbox_void: 'false',
        is_withheld: 'false',
        is_quarantined: 'true',
        score_status: 'quarantined',
        card_quarantined_tasks: null,
        pass_count: '0',
        trial_count: '4',
        agent_p50_sec: '20.0',
      },
    ];

    // 1. Run eval_measurements_list through useSwrAnalyticsQuery -> coerceAnalyticsRows
    liveState = {
      data: rawListRows,
      loading: false,
      error: null,
      errorCode: null,
      warehouseStatus: null,
    };
    const listResult: { current: SwrAnalyticsQueryResult<unknown> | null } = { current: null };
    function ListHarness() {
      const res = useSwrAnalyticsQuery('eval_measurements_list', { catalog: 'test_cat' } as never);
      useEffect(() => {
        listResult.current = res;
      });
      return null;
    }
    const mountedList = mountReact(<ListHarness />, dom.container);
    let coercedListRows: Parameters<typeof buildMeasurementsPage>[0];
    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(listResult.current?.data).toBeTruthy();
      coercedListRows = listResult.current!.data as Parameters<typeof buildMeasurementsPage>[0];
      expect(coercedListRows[0]?.is_reference).toBe(true);
      expect(coercedListRows[1]?.is_reference).toBe(false);
      expect(coercedListRows[0]?.needs_you).toBe(false);
      expect(coercedListRows[0]?.measurement_sandbox_void).toBe(false);
    } finally {
      mountedList.unmount();
    }

    const page = buildMeasurementsPage(coercedListRows, { page: 1 });
    expect(page.items).toHaveLength(2);
    for (const item of page.items) {
      expect(item.isSandboxVoid).toBe(false);
      expect(item.needsYou).toBe(false);
      expect(item.referenceArm?.isReference).toBe(true);
      expect(item.candidateArms).toHaveLength(1);
      expect(item.candidateArms[0]?.isReference).toBe(false);
      expect(item.primaryCandidate?.runId).toBe(`${item.measurementId}-cand`);
    }

    // 2. Run eval_compare_tasks through useSwrAnalyticsQuery -> coerceAnalyticsRows
    liveState = {
      data: rawCompareTaskRows,
      loading: false,
      error: null,
      errorCode: null,
      warehouseStatus: null,
    };
    const compareResult: { current: SwrAnalyticsQueryResult<unknown> | null } = { current: null };
    function CompareHarness() {
      const res = useSwrAnalyticsQuery('eval_compare_tasks', {
        catalog: 'test_cat',
        measurement_ids: 'job-1001,job-1002',
      } as never);
      useEffect(() => {
        compareResult.current = res;
      });
      return null;
    }
    const mountedCompare = mountReact(<CompareHarness />, dom.container);
    let coercedTaskRows: Parameters<typeof buildCompareModel>[0]['taskRows'];
    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(compareResult.current?.data).toBeTruthy();
      coercedTaskRows = compareResult.current!.data as Parameters<typeof buildCompareModel>[0]['taskRows'];
      expect(coercedTaskRows[0]?.is_quarantined).toBe(false);
      expect(coercedTaskRows[0]?.is_sandbox_void).toBe(false);
      expect(coercedTaskRows[0]?.is_withheld).toBe(false);
      expect(coercedTaskRows[0]?.is_reference).toBe(true);
      expect(coercedTaskRows[2]?.is_reference).toBe(false);
      expect(coercedTaskRows[8]?.is_quarantined).toBe(true);
      expect(coercedTaskRows[0]?.score_status).toBe('verified');
      expect(coercedTaskRows[8]?.score_status).toBe('quarantined');
    } finally {
      mountedCompare.unmount();
    }

    // 3. Feed coerced list + coerced task rows into buildCompareModel (exact Evals.tsx pipeline)
    const compareMeasurements: CompareMeasurementInput[] = page.items.map((item) => ({
      measurementId: item.measurementId,
      suite: item.suite,
      suiteDigest: item.suiteDigest,
      latestGatedAt: item.latestGatedAt,
      isSandboxVoid: item.isSandboxVoid,
      isWithheld: item.status === 'incomplete' && item.candidateArms.every((a) => a.isWithheld),
      arms: item.allArms.map((arm) => ({
        runId: arm.runId,
        isReference: arm.isReference,
        armLabel: arm.armLabel,
        isWithheld: arm.isWithheld,
        isSandboxVoid: arm.isSandboxVoid,
        configFingerprint: arm.isReference ? `fp-ref-${item.measurementId}` : `fp-cand-${item.measurementId}`,
        configVersionName: arm.armLabel,
        gatedPassAt1: arm.passAt1,
        gatedBaselinePassAt1: arm.baselinePassAt1,
        gatedDelta: arm.isWithheld || arm.isSandboxVoid ? null : arm.delta,
        gatedTasks: arm.tasks,
        estListCostPerSuccess: arm.estListCostPerSuccess,
      })),
    }));

    const model = buildCompareModel({ measurements: compareMeasurements, taskRows: coercedTaskRows });
    expect(model.status).toBe('ready');
    if (model.status !== 'ready') return;

    // Only task-quarantined ("true") is excluded; task-alpha and task-beta ("false") MUST remain shared!
    expect(model.sharedTaskNames).toEqual(['task-alpha', 'task-beta']);
    expect(model.excludedTasks.map((t) => t.taskName)).toEqual(['task-quarantined']);

    // Zero arms are void or withheld; pass rates and paired deltas match live math.
    for (const armRes of model.armResults) {
      expect(armRes.isSandboxVoid).toBe(false);
      expect(armRes.isWithheld).toBe(false);
      expect(armRes.sharedPassRate).not.toBeNull();
    }
    expect(model.armResults.find((a) => a.runId === 'job-1001')?.sharedPassRate).toBeCloseTo(0.25, 6);
    expect(model.armResults.find((a) => a.runId === 'job-1001-cand')?.sharedPassRate).toBeCloseTo(0.75, 6);
    expect(model.armResults.find((a) => a.runId === 'job-1001-cand')?.sharedDeltaFromRef).toBeCloseTo(0.5, 6);
    expect(model.armResults.find((a) => a.runId === 'job-1002-cand')?.sharedDeltaFromRef).toBeCloseTo(0.5, 6);
    for (const row of model.taskMatrix) {
      for (const cell of Object.values(row.cells)) {
        expect(cell.isSandboxVoid).toBe(false);
        expect(cell.isWithheld).toBe(false);
        expect(cell.isQuarantined).toBe(false);
      }
    }
  });
});
