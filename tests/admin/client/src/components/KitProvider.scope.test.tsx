import { act, type ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expect, it, vi } from 'vitest';
import { KitProvider } from '@/components/KitProvider';
import { AssistantAvailabilityProvider } from '@/lib/assistant-availability';
import { useCatalogParams, useJson } from '@/lib/kit';
import { readSwrCache, scopedSwrParams } from '@/lib/swr-cache';
import { sql } from '@databricks/appkit-ui/js';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import { ChangeSetsPage } from '@/pages/ChangeSets';
import { ValuePage } from '@/pages/Value';
import { installTestDom, MemoryStorage, mountReact } from '../lib/test-dom';

// Use the pinned hook and request store. Skip the browser-only HMR listener
// and chart imports from the full UI barrel in the Node test environment.
vi.mock('@databricks/appkit-ui/react', async () => {
  const hooks = process.cwd() + '/node_modules/@databricks/appkit-ui/dist/react/hooks/';
  vi.doMock(hooks + 'use-query-hmr.js', () => ({ useQueryHMR: () => {} }));
  const hook = hooks + 'use-analytics-query.js?inline';
  const { useAnalyticsQuery } = await vi.importActual<typeof import('@databricks/appkit-ui/react')>(hook);
  const passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return new Proxy(
    { useAnalyticsQuery },
    {
      has: () => true,
      get: (obj, key) =>
        key === 'useAnalyticsQuery' ? obj.useAnalyticsQuery : key === 'then' ? undefined : passthrough,
    }
  );
});

function Changes() {
  const gateway = useSwrAnalyticsQuery('gateway_24h', useCatalogParams());
  return (
    <>
      <input aria-label="Unsaved draft" />
      <span>{gateway.data?.[0]?.requests}</span>
      <ChangeSetsPage />
    </>
  );
}

function changeList(note: string) {
  return Response.json({
    user: note,
    problem: null,
    changes: [
      {
        id: 'chg-' + note,
        note,
        status: 'planned',
        base: { release: 'v1', inputs: 'a' },
        tree: { release: 'v1', inputs: 'b' },
        upgrade: false,
        detail: 'Ready for approval',
      },
    ],
  });
}

const result = (data: unknown[]) => new Response('data: ' + JSON.stringify({ type: 'result', data }) + '\n\n');

function deferredResponse() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each([
  ['loaded', { user: 'bob' }],
  ['pending', { user: 'bob' }],
  ['late denial', { user: 'bob' }],
  ['pending', { catalog: 'other_catalog' }],
  ['loaded', { target: 'test' }],
  ['remount', { workspaceUrl: 'https://other.example.com' }],
] as const)(
  'isolates in-flight analytics and %s Change Sets across %j, then Home navigation',
  async (status, change) => {
    vi.useFakeTimers();
    const dom = installTestDom();
    Object.assign(window, { location: { href: 'https://example.invalid/changes' } });
    Object.defineProperty(document, 'visibilityState', { value: 'visible' });
    const storage = new MemoryStorage();
    vi.stubGlobal('sessionStorage', storage);
    const kit = {
      user: 'alice',
      workspaceUrl: 'https://ws.example.com',
      catalog: 'lab',
      target: 'prod',
      kitFolder: '/kit',
      probeAppId: 'probe',
    };
    const old = deferredResponse();
    const current = deferredResponse();
    const oldList = deferredResponse();
    const currentList = deferredResponse();
    const context = vi.fn(() => Promise.resolve(Response.json(kit)));
    const gateway = vi
      .fn<(signal?: AbortSignal | null) => Promise<Response>>()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise);
    const changes = vi
      .fn<() => Promise<Response>>()
      .mockReturnValueOnce(oldList.promise)
      .mockReturnValueOnce(currentList.promise)
      .mockReturnValueOnce(new Promise(() => {}));
    if (status === 'loaded') oldList.resolve(changeList('alice'));
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url === '/api/cc/context') return context();
        if (url === '/api/cc/change-sets') return changes();
        if (url.endsWith('/gateway_24h')) return gateway(init?.signal);
        if (url.includes('/analytics/query/')) return Promise.resolve(result([]));
        return Promise.resolve(Response.json({}));
      })
    );
    const router = createMemoryRouter(
      [
        { path: '/changes', element: <Changes /> },
        { path: '/', element: <ValuePage /> },
      ],
      { initialEntries: ['/changes'] }
    );
    const page = (
      <KitProvider fallback={() => <span>Loading context</span>}>
        <AssistantAvailabilityProvider initialStatus="unavailable">
          <RouterProvider router={router} />
        </AssistantAvailabilityProvider>
      </KitProvider>
    );
    const refresh = async () => {
      await act(() => {
        vi.advanceTimersByTime(11000);
        document.dispatchEvent(new Event('visibilitychange'));
        return Promise.resolve();
      });
    };
    const app = mountReact(page, dom.container);
    try {
      await act(() => Promise.resolve());
      expect(dom.container.textContent.includes('chg-alice')).toBe(status === 'loaded');
      const draft = dom.container.childNodes[0] as typeof dom.container;
      draft.value = 'unsaved';
      await refresh();
      expect(context).toHaveBeenCalledTimes(2);
      expect(dom.container.childNodes[0]).toBe(draft);
      expect(draft.value).toBe('unsaved');
      expect(changes).toHaveBeenCalledTimes(1);
      expect(gateway).toHaveBeenCalledTimes(1);
      Object.assign(kit, change);
      if (status === 'remount') {
        app.rerender(<></>);
        app.rerender(page);
        await act(() => Promise.resolve());
      } else await refresh();
      expect(dom.container.textContent).not.toContain('chg-alice');
      await act(() => vi.advanceTimersByTimeAsync(0).then(() => undefined));
      await act(async () => {
        old.resolve(result([{ requests: 73195, succeeded: 73194 }]));
        if (status === 'pending' || status === 'remount') oldList.resolve(changeList('alice'));
        await old.promise;
      });
      expect(dom.container.textContent).not.toMatch(/73195|chg-alice/);
      const cache = () =>
        JSON.stringify([
          readSwrCache({ ...kit, queryKey: 'cc_change_sets', params: scopedSwrParams(kit, '/api/cc/change-sets') })
            ?.data,
          readSwrCache({
            ...kit,
            queryKey: 'gateway_24h',
            params: scopedSwrParams(kit, { catalog: sql.string(kit.catalog) }),
          })?.data,
        ]);
      expect(cache()).not.toMatch(/73195|chg-alice/);
      expect(gateway.mock.calls[0][0]).toMatchObject({ aborted: true });
      expect(gateway).toHaveBeenCalledTimes(2);
      expect(changes).toHaveBeenCalledTimes(2);
      expect(dom.container.childNodes[0]).not.toBe(draft);
      await act(async () => {
        current.resolve(result([{ requests: 80, succeeded: 40 }]));
        currentList.resolve(changeList('bob'));
        await Promise.all([current.promise, currentList.promise]);
      });
      expect(dom.container.textContent).toContain('chg-bob');
      if (status === 'late denial') {
        oldList.resolve(Response.json({ error: 'Forbidden' }, { status: 403 }));
        await act(() => oldList.promise.then(() => undefined));
      }
      expect(cache()).toContain('chg-bob');
      expect(cache()).toContain('"requests":80');
      await act(() => router.navigate('/'));
      expect(dom.container.textContent).toContain('50%');
      expect(dom.container.textContent).toContain('1 change is waiting for approval');
      expect(gateway).toHaveBeenCalledTimes(2);
      expect(cache()).not.toMatch(/73195|chg-alice/);
    } finally {
      app.unmount();
      router.dispose();
      vi.advanceTimersByTime(0);
      dom.cleanup();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }
);

it('drops the old JSON result immediately when only the URL changes', async () => {
  const dom = installTestDom();
  const next = deferredResponse();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json('first')).mockReturnValueOnce(next.promise));
  function Read({ path }: { path: string }) {
    const { data, loading } = useJson<string>(path);
    return <span>{data ?? (loading ? 'pending' : 'missing')}</span>;
  }
  const mounted = mountReact(<Read path="/first" />, dom.container);
  try {
    await act(() => Promise.resolve());
    expect(dom.container.textContent).toBe('first');
    mounted.rerender(<Read path="/second" />);
    expect(dom.container.textContent).toBe('pending');
    next.resolve(Response.json('second'));
    await act(() => next.promise.then(() => undefined));
    expect(dom.container.textContent).toBe('second');
  } finally {
    mounted.unmount();
    dom.cleanup();
    vi.unstubAllGlobals();
  }
});
