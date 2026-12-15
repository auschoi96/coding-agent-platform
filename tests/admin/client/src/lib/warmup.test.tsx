import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, MemoryStorage, mountReact } from './test-dom';
import { WARMUP_TIMEOUT_MS, triggerWarehouseWarmup, useWarehouseWarmup, warmupStorageKey } from '@/lib/warmup';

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

  it('fires GET /api/cc/warmup at most once per sessionStorage session per catalog', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });

    const first = triggerWarehouseWarmup('prod_cat', { storage: store, fetchImpl: fetchMock });
    // Flag must NOT be persisted before the fetch resolves.
    expect(store.getItem(warmupStorageKey('prod_cat'))).toBeNull();
    const second = triggerWarehouseWarmup('prod_cat', { storage: store, fetchImpl: fetchMock });

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/cc/warmup', { method: 'GET' });

    await Promise.resolve();
    await Promise.resolve();
    expect(store.getItem(warmupStorageKey('prod_cat'))).toBe('1');

    // A different catalog in the same tab fires once for that catalog.
    const other = triggerWarehouseWarmup('dev_cat', { storage: store, fetchImpl: fetchMock });
    expect(other).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('silently swallows network rejections without throwing and leaves sessionStorage unset', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    expect(() => triggerWarehouseWarmup('prod_cat', { storage: store, fetchImpl: fetchMock })).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(store.getItem(warmupStorageKey('prod_cat'))).toBeNull();
  });

  it('useWarehouseWarmup fires once across remounts in the same session', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    function Shell({ catalog }: { catalog: string }) {
      useWarehouseWarmup(catalog);
      return <div>shell</div>;
    }

    const m1 = mountReact(<Shell catalog="prod_cat" />, dom.container);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getItem(warmupStorageKey('prod_cat'))).toBe('1');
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

  it('S2: useWarehouseWarmup aborts at exact 10_000 ms timeout (not aborted at 9_999 ms)', () => {
    vi.useFakeTimers();
    try {
      expect(WARMUP_TIMEOUT_MS).toBe(10_000);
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

      vi.advanceTimersByTime(9_999);
      expect(capturedSignal?.aborted).toBe(false);

      vi.advanceTimersByTime(1);
      expect(capturedSignal?.aborted).toBe(true);
      mounted.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('StrictMode / unmount-abort does not lock sessionStorage; subsequent mount fires warm-up and skips after success', async () => {
    const signals: AbortSignal[] = [];
    const resolvers: Array<(v: { ok: boolean }) => void> = [];
    const rejectors: Array<(err: unknown) => void> = [];
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<{ ok: boolean }>((resolve, reject) => {
        resolvers.push(resolve);
        rejectors.push(reject);
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    function Shell({ catalog }: { catalog: string }) {
      useWarehouseWarmup(catalog);
      return <div>shell</div>;
    }

    // 1. StrictMode runs mount -> unmount (abort #1) -> remount (#2).
    const strictMounted = mountReact(
      <StrictMode>
        <Shell catalog="prod_cat" />
      </StrictMode>,
      dom.container
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(store.getItem(warmupStorageKey('prod_cat'))).toBeNull();

    // Unmount before #2 settles -> #2 is also aborted, sessionStorage MUST still be unset.
    rejectors[0]?.(new DOMException('The operation was aborted.', 'AbortError'));
    strictMounted.unmount();
    expect(signals[1]?.aborted).toBe(true);
    rejectors[1]?.(new DOMException('The operation was aborted.', 'AbortError'));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getItem(warmupStorageKey('prod_cat'))).toBeNull();

    // 2. Subsequent mount STILL fires warm-up because prior mounts aborted.
    const m2 = mountReact(<Shell catalog="prod_cat" />, dom.container);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(signals[2]?.aborted).toBe(false);

    // Resolve #3 cleanly -> sessionStorage is now persisted.
    resolvers[2]?.({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getItem(warmupStorageKey('prod_cat'))).toBe('1');
    m2.unmount();

    // 3. Once a warm-up succeeds, a subsequent mount skips it.
    const m3 = mountReact(<Shell catalog="prod_cat" />, dom.container);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    m3.unmount();
  });
});
