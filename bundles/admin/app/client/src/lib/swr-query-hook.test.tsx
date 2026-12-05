import { act, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, MemoryStorage, mountReact } from './test-dom';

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
    target: 'prod',
    probeAppId: 'probe-1',
    workspaceUrl: 'https://ws.example.com',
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
} from './swr-query';

describe('useSwrAnalyticsQuery behavioural tests (H1-H6)', () => {
  let store: MemoryStorage;
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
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
      params: { catalog: 'prod_cat' },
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
      params: { catalog: 'prod_cat' },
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
      params: { catalog: 'prod_cat' },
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

  it('H4: never writes live.data to SWR cache when live.error is truthy', () => {
    liveState = {
      data: [{ requests: 999 }],
      loading: false,
      error: 'Query execution failed',
      errorCode: null,
      warehouseStatus: null,
    };

    const hook = renderSwrHook();
    const cacheKey = buildSwrCacheKey('prod_cat', 'alice@example.com', 'gateway_24h', { catalog: 'prod_cat' });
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
      params: { catalog: 'prod_cat' },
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
      params: { catalog: 'prod_cat' },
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
});
