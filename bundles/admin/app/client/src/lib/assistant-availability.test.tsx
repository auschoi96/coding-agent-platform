import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from './test-dom';

vi.mock('@databricks/appkit-ui/js', () => ({ sql: { string: (v: string) => v } }));
vi.mock('@databricks/appkit-ui/react', () => ({ useAnalyticsQuery: vi.fn() }));

import {
  AssistantAvailabilityProvider,
  deriveAssistantAvailability,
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
});
