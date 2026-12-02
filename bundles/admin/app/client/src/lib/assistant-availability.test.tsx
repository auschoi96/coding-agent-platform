import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from './test-dom';

vi.mock('@databricks/appkit-ui/js', () => ({ sql: { string: (v: string) => v } }));
vi.mock('@databricks/appkit-ui/react', () => ({ useAnalyticsQuery: vi.fn() }));

import {
  AssistantAvailabilityProvider,
  deriveAssistantAvailability,
  isDefinitiveAvailability,
  resetAssistantAvailabilityCache,
  seedAssistantAvailabilityCache,
  useAssistantAvailability,
} from '@/lib/assistant-availability';
import { AUTH_FAILURE_EVENT, KitContext } from '@/lib/kit';
import type { ContextView } from '@/lib/types';

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

const KIT: ContextView = {
  catalog: 'prod_cat',
  target: 'prod',
  user: 'alice@example.com',
  workspaceUrl: 'https://ws.example.com',
  kitFolder: '/Workspace/kit',
  probeAppId: 'probe-1',
};

function StatusProbe({ id }: { id: string }) {
  const { status } = useAssistantAvailability();
  return <span data-testid={id}>{status}</span>;
}

describe('assistant-availability', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    resetAssistantAvailabilityCache();
    dom = installTestDom();
  });

  afterEach(() => {
    resetAssistantAvailabilityCache();
    dom.cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('derives loading, available, and unavailable states accurately', () => {
    expect(deriveAssistantAvailability({ data: null, loading: true, error: null })).toBe('loading');
    expect(deriveAssistantAvailability({ data: { tableMissing: false }, loading: false, error: null })).toBe(
      'available'
    );
    expect(deriveAssistantAvailability({ data: { tableMissing: true }, loading: false, error: null })).toBe(
      'unavailable'
    );
    expect(deriveAssistantAvailability({ data: null, loading: false, error: 'HTTP 403' })).toBe('unavailable');
  });

  it('fetches /api/cc/assistant/sessions once inside AssistantAvailabilityProvider and shares cached status across route remounts', async () => {
    let resolveProbe!: (r: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveProbe = resolve;
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const mounted = mountReact(
      <KitContext.Provider value={KIT}>
        <AssistantAvailabilityProvider>
          <StatusProbe id="first" />
          <StatusProbe id="second" />
        </AssistantAvailabilityProvider>
      </KitContext.Provider>,
      dom.container
    );

    // Only one app-wide probe fires even with multiple consumers.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/cc/assistant/sessions');
    expect(dom.container.textContent).toBe('loadingloading');

    await act(async () => {
      resolveProbe(
        new Response(JSON.stringify({ sessions: [], tableMissing: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
      await Promise.resolve();
    });
    await flush();

    expect(dom.container.textContent).toBe('availableavailable');

    // Mounting a fresh subtree renders "available" synchronously on first paint with zero additional fetches.
    mounted.unmount();
    const remounted = mountReact(
      <KitContext.Provider value={KIT}>
        <AssistantAvailabilityProvider>
          <StatusProbe id="after-nav" />
        </AssistantAvailabilityProvider>
      </KitContext.Provider>,
      dom.container
    );
    expect(dom.container.textContent).toBe('available');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    remounted.unmount();
  });

  it('renders cached status synchronously on first paint without fetching, and clears cache on AUTH_FAILURE_EVENT', async () => {
    seedAssistantAvailabilityCache('available', { catalog: KIT.catalog, user: KIT.user });
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: 'Forbidden' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const mounted = mountReact(
      <KitContext.Provider value={KIT}>
        <StatusProbe id="cached" />
      </KitContext.Provider>,
      dom.container
    );

    expect(dom.container.textContent).toBe('available');
    expect(fetchMock).toHaveBeenCalledTimes(0);

    act(() => {
      dom.windowTarget.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
    });
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(dom.container.textContent).toBe('unavailable');

    mounted.unmount();
  });

  it('treats only 200 and 403 as answers: a 5xx or a network failure is a blip', () => {
    expect(isDefinitiveAvailability({ data: { tableMissing: false }, error: null })).toBe(true);
    expect(isDefinitiveAvailability({ data: { tableMissing: true }, error: null })).toBe(true);
    expect(isDefinitiveAvailability({ data: null, error: 'Forbidden', errorStatus: 403 })).toBe(true);
    expect(isDefinitiveAvailability({ data: null, error: 'HTTP 503', errorStatus: 503 })).toBe(false);
    expect(isDefinitiveAvailability({ data: null, error: 'Failed to fetch', errorStatus: null })).toBe(false);
    expect(isDefinitiveAvailability({ data: null, error: null })).toBe(false);
  });

  it('does not cache an unavailable that came from a 5xx, and retries until the answer is definitive', async () => {
    vi.useFakeTimers();
    try {
      const replies = [
        () => Promise.resolve(new Response(JSON.stringify({ error: 'upstream' }), { status: 503 })),
        () => Promise.reject(new TypeError('Failed to fetch')),
        () => Promise.resolve(new Response(JSON.stringify({ sessions: [], tableMissing: false }), { status: 200 })),
      ];
      const fetchMock = vi.fn(() => replies.shift()!());
      vi.stubGlobal('fetch', fetchMock);
      const mounted = mountReact(
        <KitContext.Provider value={KIT}>
          <AssistantAvailabilityProvider>
            <StatusProbe id="probe" />
          </AssistantAvailabilityProvider>
        </KitContext.Provider>,
        dom.container
      );
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(dom.container.textContent).toBe('unavailable');

      // Not cached: a fresh subtree probes again instead of reading the blip.
      const second = mountReact(
        <KitContext.Provider value={KIT}>
          <StatusProbe id="fresh" />
        </KitContext.Provider>,
        dom.document.createElement('div')
      );
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      second.unmount();

      // The provider retries on its own; the 200 is cached.
      act(() => {
        vi.advanceTimersByTime(15_000);
      });
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(dom.container.textContent).toBe('available');
      mounted.unmount();
      const after = mountReact(
        <KitContext.Provider value={KIT}>
          <StatusProbe id="after" />
        </KitContext.Provider>,
        dom.container
      );
      expect(dom.container.textContent).toBe('available');
      expect(fetchMock).toHaveBeenCalledTimes(3);
      after.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caches a 403 as unavailable and does not retry it', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }))
      );
      vi.stubGlobal('fetch', fetchMock);
      const mounted = mountReact(
        <KitContext.Provider value={KIT}>
          <AssistantAvailabilityProvider>
            <StatusProbe id="probe" />
          </AssistantAvailabilityProvider>
        </KitContext.Provider>,
        dom.container
      );
      await flush();
      expect(dom.container.textContent).toBe('unavailable');
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      mounted.unmount();
      const again = mountReact(
        <KitContext.Provider value={KIT}>
          <StatusProbe id="again" />
        </KitContext.Provider>,
        dom.container
      );
      expect(dom.container.textContent).toBe('unavailable');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      again.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
