import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  useAnalyticsQuery: vi.fn(),
}));
vi.mock('@databricks/appkit-ui/js', () => ({
  sql: { string: (v: string) => ({ __sqlType: 'STRING', value: v }) },
}));

import { AUTH_FAILURE_EVENT, useJson, type Fetched } from '@/lib/kit';
import {
  MEASURE_WATCH_ACTIVE_USER_KEY,
  MEASURE_WATCH_STORAGE_KEY_PREFIX,
  upsertWatchedMeasureRuns,
} from '@/lib/measure-run-watch';
import { SWR_ACTIVE_USER_KEY, SWR_ENTRY_PREFIX, SWR_KEY_PREFIX, writeSwrCache } from '@/lib/swr-cache';
import { installTestDom, MemoryStorage, mountReact } from '../lib/test-dom';
import type { ContextView } from '@/lib/types';
import { KitProvider } from '@/components/KitProvider';

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('KitProvider & useJson SWR wiring (K1-K3)', () => {
  let store: MemoryStorage;
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    store = new MemoryStorage();
    vi.stubGlobal('sessionStorage', store);
    dom = installTestDom();
  });

  afterEach(() => {
    dom.cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('K3: useJson dispatches AUTH_FAILURE_EVENT on HTTP 401 and 403, but not on 500 or 200', async () => {
    const events: string[] = [];
    window.addEventListener(AUTH_FAILURE_EVENT, () => events.push(AUTH_FAILURE_EVENT));

    function JsonHarness({ path }: { path: string }) {
      useJson<unknown>(path);
      return null;
    }

    // 401 -> dispatches AUTH_FAILURE_EVENT
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: 'Unauthorized' }),
      })
    );
    const m1 = mountReact(<JsonHarness path="/api/cc/test-401" />, dom.container);
    await flushMicrotasks();
    expect(events.length).toBe(1);
    m1.unmount();

    // 403 -> dispatches AUTH_FAILURE_EVENT
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: () => Promise.resolve({ error: 'Forbidden' }),
      })
    );
    const m2 = mountReact(<JsonHarness path="/api/cc/test-403" />, dom.container);
    await flushMicrotasks();
    expect(events.length).toBe(2);
    m2.unmount();

    // 500 -> does NOT dispatch AUTH_FAILURE_EVENT
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ error: 'Internal Server Error' }),
      })
    );
    const m3 = mountReact(<JsonHarness path="/api/cc/test-500" />, dom.container);
    await flushMicrotasks();
    expect(events.length).toBe(2);
    m3.unmount();

    // 200 -> does NOT dispatch AUTH_FAILURE_EVENT
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ok: true }),
      })
    );
    const m4 = mountReact(<JsonHarness path="/api/cc/test-200" />, dom.container);
    await flushMicrotasks();
    expect(events.length).toBe(2);
    m4.unmount();
  });

  it('K1: mounted KitProvider clears all cap-admin:swr: keys when AUTH_FAILURE_EVENT fires', async () => {
    store.setItem('unrelated-key', 'keep');
    writeSwrCache({
      catalog: 'prod_cat',
      user: 'alice@example.com',
      queryKey: 'gateway_24h',
      params: {},
      data: [{ requests: 10 }],
      storage: store,
    });
    upsertWatchedMeasureRuns(
      { workspaceUrl: 'https://ws.example.com', catalog: 'prod_cat', user: 'alice@example.com' },
      [
        {
          databricksRunId: 7001,
          measurementId: 'job-7001',
          jobKey: 'cap_harbor_regression',
          harness: 'claude-code',
          suite: 'suites/example-evaluation.yaml',
          title: 'Measure example-skill',
          armSummary: 'current vs with-skill',
          runPageUrl: null,
          launchedAtMs: Date.now(),
        },
      ],
      store
    );
    expect(store.keys().some((k) => k.startsWith(SWR_ENTRY_PREFIX))).toBe(true);
    expect(store.keys().some((k) => k.startsWith(MEASURE_WATCH_STORAGE_KEY_PREFIX))).toBe(true);

    const ctx: ContextView = {
      catalog: 'prod_cat',
      kitFolder: '/Workspace/kit',
      target: 'prod',
      probeAppId: 'probe-1',
      workspaceUrl: 'https://ws.example.com',
      user: 'alice@example.com',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(ctx),
      })
    );

    const mounted = mountReact(
      <KitProvider fallback={(_s: Fetched<ContextView>) => <div>loading</div>}>
        <div>ready</div>
      </KitProvider>,
      dom.container
    );
    await flushMicrotasks();

    // Cache still intact for Alice
    expect(store.keys().some((k) => k.startsWith(SWR_ENTRY_PREFIX))).toBe(true);

    // Dispatch AUTH_FAILURE_EVENT -> KitProvider listener clears SWR cache
    act(() => {
      window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
    });
    expect(store.keys().filter((k) => k.startsWith(SWR_KEY_PREFIX))).toEqual([]);
    expect(store.keys().filter((k) => k.startsWith(MEASURE_WATCH_STORAGE_KEY_PREFIX))).toEqual([]);
    expect(store.getItem('unrelated-key')).toBe('keep');
    mounted.unmount();
  });

  it('K2: KitProvider calls syncSwrUser when /api/cc/context returns a new user and clears previous user entries', async () => {
    store.setItem('unrelated-key', 'keep');
    writeSwrCache({
      catalog: 'prod_cat',
      user: 'alice@example.com',
      queryKey: 'sessions_7d',
      params: { catalog: 'prod_cat' },
      data: [{ sessions: 15 }],
      storage: store,
    });
    upsertWatchedMeasureRuns(
      { workspaceUrl: 'https://ws.example.com', catalog: 'prod_cat', user: 'alice@example.com' },
      [
        {
          databricksRunId: 7002,
          measurementId: 'job-7002',
          jobKey: 'cap_harbor_regression',
          harness: 'claude-code',
          suite: 'suites/example-evaluation.yaml',
          title: 'Measure example-skill',
          armSummary: 'current vs with-skill',
          runPageUrl: null,
          launchedAtMs: Date.now(),
        },
      ],
      store
    );
    expect(store.getItem(SWR_ACTIVE_USER_KEY)).toBe('alice@example.com');
    expect(store.keys().some((k) => k.startsWith(SWR_ENTRY_PREFIX))).toBe(true);
    expect(store.keys().some((k) => k.startsWith(MEASURE_WATCH_STORAGE_KEY_PREFIX))).toBe(true);

    const ctx: ContextView = {
      catalog: 'prod_cat',
      kitFolder: '/Workspace/kit',
      target: 'prod',
      probeAppId: 'probe-1',
      workspaceUrl: 'https://ws.example.com',
      user: 'bob@example.com',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(ctx),
      })
    );

    const mounted = mountReact(
      <KitProvider fallback={(_s: Fetched<ContextView>) => <div>loading</div>}>
        <div>ready</div>
      </KitProvider>,
      dom.container
    );
    await flushMicrotasks();

    expect(store.keys().filter((k) => k.startsWith(SWR_ENTRY_PREFIX))).toEqual([]);
    expect(store.getItem(SWR_ACTIVE_USER_KEY)).toBe('bob@example.com');
    expect(store.getItem(MEASURE_WATCH_ACTIVE_USER_KEY)).toBe('bob@example.com');
    expect(
      store.keys().filter((k) => k.startsWith(MEASURE_WATCH_STORAGE_KEY_PREFIX) && k !== MEASURE_WATCH_ACTIVE_USER_KEY)
    ).toEqual([]);
    expect(store.getItem('unrelated-key')).toBe('keep');
    mounted.unmount();
  });
});
