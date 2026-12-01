import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, MemoryStorage, mountReact } from './test-dom';
import { WARMUP_TIMEOUT_MS, triggerWarehouseWarmup, useWarehouseWarmup, warmupStorageKey } from './warmup';

describe('warehouse warm-up client helper & hook (II-3)', () => {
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

  it('fires GET /api/cc/warmup at most once per sessionStorage session per catalog', () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });

    const first = triggerWarehouseWarmup('prod_cat', { storage: store, fetchImpl: fetchMock });
    const second = triggerWarehouseWarmup('prod_cat', { storage: store, fetchImpl: fetchMock });

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/cc/warmup', { method: 'GET' });
    expect(store.getItem(warmupStorageKey('prod_cat'))).toBe('1');

    // A different catalog in the same tab fires once for that catalog.
    const other = triggerWarehouseWarmup('dev_cat', { storage: store, fetchImpl: fetchMock });
    expect(other).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('silently swallows network rejections without throwing', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    expect(() => triggerWarehouseWarmup('prod_cat', { storage: store, fetchImpl: fetchMock })).not.toThrow();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('useWarehouseWarmup fires once across remounts in the same session', () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    function Shell({ catalog }: { catalog: string }) {
      useWarehouseWarmup(catalog);
      return <div>shell</div>;
    }

    const m1 = mountReact(<Shell catalog="prod_cat" />, dom.container);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    m1.unmount();

    const m2 = mountReact(<Shell catalog="prod_cat" />, dom.container);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    m2.unmount();
  });

  it('useWarehouseWarmup passes an AbortController signal and aborts on unmount, swallowing AbortError', async () => {
    let capturedSignal: AbortSignal | undefined;
    let rejectPending!: (err: unknown) => void;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        rejectPending = reject;
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    function Shell({ catalog }: { catalog: string }) {
      useWarehouseWarmup(catalog);
      return <div>shell</div>;
    }

    const mounted = mountReact(<Shell catalog="prod_cat" />, dom.container);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);

    mounted.unmount();
    expect(capturedSignal?.aborted).toBe(true);

    // Rejecting with AbortError after unmount is swallowed cleanly.
    rejectPending(new DOMException('The operation was aborted.', 'AbortError'));
    await Promise.resolve();
    await Promise.resolve();
  });

  it('useWarehouseWarmup aborts via timeout if request stays pending', () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise(() => {});
      });
      vi.stubGlobal('fetch', fetchMock);

      function Shell({ catalog }: { catalog: string }) {
        useWarehouseWarmup(catalog);
        return <div>shell</div>;
      }

      const mounted = mountReact(<Shell catalog="prod_cat" />, dom.container);
      expect(capturedSignal?.aborted).toBe(false);

      vi.advanceTimersByTime(WARMUP_TIMEOUT_MS);
      expect(capturedSignal?.aborted).toBe(true);
      mounted.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
