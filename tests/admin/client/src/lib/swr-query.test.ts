import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSwrCacheKey,
  canonicalizeParams,
  clearSwrCache,
  DEFAULT_SWR_MAX_AGE_MS,
  formatAsOf,
  isAllowedSwrQueryKey,
  isAuthFailure,
  readSwrCache,
  stableParamsHash,
  SWR_ACTIVE_USER_KEY,
  SWR_ALLOWED_QUERY_KEYS,
  SWR_ENTRY_PREFIX,
  SWR_KEY_PREFIX,
  syncSwrUser,
  WARMING_THRESHOLD_MS,
  writeSwrCache,
} from '@/lib/swr-cache';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  keys(): string[] {
    return Array.from(this.map.keys());
  }
}

describe('swr-query', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('cache key & stable params hashing', () => {
    it('builds keys with the exact cap-admin:swr:v1 format and lowercased user', () => {
      const params = { catalog: { __sqlType: 'STRING', value: 'my_cat' } };
      const hash = stableParamsHash(params);
      const key = buildSwrCacheKey('my_cat', 'Alice.Admin@Example.COM', 'gateway_24h', params);
      expect(key).toBe(`${SWR_ENTRY_PREFIX}my_cat:alice.admin@example.com:gateway_24h:${hash}`);
      expect(key.startsWith('cap-admin:swr:v1:')).toBe(true);
    });

    it('hashes structurally equal params identically regardless of key order', () => {
      const a = { probe: { __sqlType: 'STRING', value: 'sp-1' }, catalog: { __sqlType: 'STRING', value: 'cat_a' } };
      const b = { catalog: { value: 'cat_a', __sqlType: 'STRING' }, probe: { value: 'sp-1', __sqlType: 'STRING' } };
      expect(canonicalizeParams(a)).toBe(canonicalizeParams(b));
      expect(stableParamsHash(a)).toBe(stableParamsHash(b));
    });

    it('produces distinct hashes for distinct parameter values', () => {
      const a = { catalog: 'cat_a' };
      const b = { catalog: 'cat_b' };
      expect(stableParamsHash(a)).not.toBe(stableParamsHash(b));
    });
  });

  describe('allowlist enforcement (aggregate cards only)', () => {
    it('allows all aggregate card query keys and caches them in sessionStorage', () => {
      const store = new MemoryStorage();
      const now = 1_700_000_000_000;
      for (const queryKey of SWR_ALLOWED_QUERY_KEYS) {
        expect(isAllowedSwrQueryKey(queryKey)).toBe(true);
        const rows = [{ count: 42 }];
        expect(
          writeSwrCache({
            catalog: 'prod_cat',
            user: 'admin@example.com',
            queryKey,
            params: { catalog: 'prod_cat' },
            data: rows,
            now,
            storage: store,
          })
        ).toBe(true);
        const hit = readSwrCache<typeof rows>({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey,
          params: { catalog: 'prod_cat' },
          now: now + 5_000,
          storage: store,
        });
        expect(hit).toEqual({ v: 1, savedAt: now, data: rows });
      }
    });

    it('refuses to store or read non-allowlisted query keys (e.g. transcripts/prompts)', () => {
      const store = new MemoryStorage();
      const forbidden = ['agent_turns', 'assistant_sessions', 'transcript_detail', 'user_prompts', ''];
      for (const key of forbidden) {
        expect(isAllowedSwrQueryKey(key)).toBe(false);
        const wrote = writeSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: key,
          params: {},
          data: [{ prompt: 'secret prompt text' }],
          now: 1_700_000_000_000,
          storage: store,
        });
        expect(wrote).toBe(false);
        expect(store.length).toBe(0);

        // Even if an entry were manually placed in storage, readSwrCache refuses it.
        const rawKey = buildSwrCacheKey('prod_cat', 'admin@example.com', key, {});
        store.setItem(rawKey, JSON.stringify({ v: 1, savedAt: 1_700_000_000_000, data: [{ prompt: 'secret' }] }));
        const hit = readSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: key,
          params: {},
          now: 1_700_000_000_000,
          storage: store,
        });
        expect(hit).toBeNull();
        store.clear();
      }
    });

    it('never touches localStorage', () => {
      const fakeSession = new MemoryStorage();
      const fakeLocal = new MemoryStorage();
      const localSetSpy = vi.spyOn(fakeLocal, 'setItem');
      const localGetSpy = vi.spyOn(fakeLocal, 'getItem');
      const localRemoveSpy = vi.spyOn(fakeLocal, 'removeItem');

      vi.stubGlobal('sessionStorage', fakeSession);
      vi.stubGlobal('localStorage', fakeLocal);

      try {
        expect(
          writeSwrCache({
            catalog: 'prod_cat',
            user: 'admin@example.com',
            queryKey: 'gateway_24h',
            params: { catalog: 'prod_cat' },
            data: [{ requests: 10 }],
            now: 1_700_000_000_000,
          })
        ).toBe(true);
        expect(
          readSwrCache({
            catalog: 'prod_cat',
            user: 'admin@example.com',
            queryKey: 'gateway_24h',
            params: { catalog: 'prod_cat' },
            now: 1_700_000_000_000,
          })?.data
        ).toEqual([{ requests: 10 }]);
        clearSwrCache();

        expect(localSetSpy).not.toHaveBeenCalled();
        expect(localGetSpy).not.toHaveBeenCalled();
        expect(localRemoveSpy).not.toHaveBeenCalled();
        expect(fakeLocal.length).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe('user isolation, sign-out & auth-error clearing', () => {
    it('clears all cap-admin:swr: entries when the signed-in user changes, preserving unrelated keys', () => {
      const store = new MemoryStorage();
      store.setItem('unrelated-app-key', 'keep-me');

      writeSwrCache({
        catalog: 'prod_cat',
        user: 'alice@example.com',
        queryKey: 'sessions_7d',
        params: { catalog: 'prod_cat' },
        data: [{ sessions: 12 }],
        now: 1_700_000_000_000,
        storage: store,
      });
      writeSwrCache({
        catalog: 'prod_cat',
        user: 'alice@example.com',
        queryKey: 'eval_runs',
        params: {},
        data: [{ run_id: '1' }],
        now: 1_700_000_000_000,
        storage: store,
      });

      expect(store.keys().filter((k) => k.startsWith(SWR_KEY_PREFIX)).length).toBe(3); // 2 entries + active user

      // Bob signs in in the same browser tab -> all of Alice's entries are wiped immediately.
      const cleared = syncSwrUser('bob@example.com', store);
      expect(cleared).toBe(true);
      expect(store.getItem('unrelated-app-key')).toBe('keep-me');
      expect(store.getItem(SWR_ACTIVE_USER_KEY)).toBe('bob@example.com');
      expect(store.keys().filter((k) => k.startsWith(SWR_ENTRY_PREFIX))).toEqual([]);

      // Even reading directly as Bob without calling syncSwrUser first wipes Alice's cache.
      writeSwrCache({
        catalog: 'prod_cat',
        user: 'bob@example.com',
        queryKey: 'gateway_24h',
        params: {},
        data: [{ requests: 5 }],
        now: 1_700_000_000_000,
        storage: store,
      });
      const charlieHit = readSwrCache({
        catalog: 'prod_cat',
        user: 'charlie@example.com',
        queryKey: 'gateway_24h',
        params: {},
        now: 1_700_000_000_000,
        storage: store,
      });
      expect(charlieHit).toBeNull();
      expect(store.keys().filter((k) => k.startsWith(SWR_ENTRY_PREFIX))).toEqual([]);
      expect(store.getItem(SWR_ACTIVE_USER_KEY)).toBe('charlie@example.com');
    });

    it('clears all cap-admin:swr: entries on sign-out (null or empty user)', () => {
      const store = new MemoryStorage();
      store.setItem('other-key', 'stay');
      writeSwrCache({
        catalog: 'prod_cat',
        user: 'alice@example.com',
        queryKey: 'canary_latest',
        params: {},
        data: [{ harness: 'claude-code' }],
        now: 1_700_000_000_000,
        storage: store,
      });
      expect(store.keys().some((k) => k.startsWith(SWR_KEY_PREFIX))).toBe(true);

      expect(syncSwrUser(null, store)).toBe(true);
      expect(store.keys().filter((k) => k.startsWith(SWR_KEY_PREFIX))).toEqual([]);
      expect(store.getItem('other-key')).toBe('stay');
    });

    it('detects 401/403 and unauthorized/forbidden responses cleanly', () => {
      expect(isAuthFailure('HTTP 401')).toBe(true);
      expect(isAuthFailure('Request failed with status 403')).toBe(true);
      expect(isAuthFailure('Unauthorized access')).toBe(true);
      expect(isAuthFailure('Forbidden')).toBe(true);
      expect(isAuthFailure(null, 'UNAUTHENTICATED')).toBe(true);
      expect(isAuthFailure(null, 'FORBIDDEN')).toBe(true);
      expect(isAuthFailure('Query execution failed', null)).toBe(false);
      expect(isAuthFailure('HTTP 500', 'INTERNAL_ERROR')).toBe(false);
      expect(isAuthFailure(null, null)).toBe(false);
    });
  });

  describe('formatAsOf & warming threshold', () => {
    it('formats relative cache freshness labels honestly', () => {
      const base = 1_700_000_000_000;
      expect(formatAsOf(base, base)).toBe('as of just now');
      expect(formatAsOf(base, base + 59_000)).toBe('as of just now');
      expect(formatAsOf(base, base - 10_000)).toBe('as of just now');
      expect(formatAsOf(base, base + 60_000)).toBe('as of 1m ago');
      expect(formatAsOf(base, base + 3 * 60_000 + 20_000)).toBe('as of 3m ago');
      expect(formatAsOf(base, base + 59 * 60_000)).toBe('as of 59m ago');
      expect(formatAsOf(base, base + 60 * 60_000)).toBe('as of 1h ago');
      expect(formatAsOf(base, base + 47 * 60 * 60_000)).toBe('as of 47h ago');
      expect(formatAsOf(base, base + 48 * 60 * 60_000)).toBe('as of 2d ago');
    });

    it('sets the cold-start warming cue threshold to 2,000 ms', () => {
      expect(WARMING_THRESHOLD_MS).toBe(2000);
    });
  });

  describe('quota, expiry, and storage failure resilience', () => {
    it('handles QuotaExceededError and SecurityError without throwing', () => {
      const throwingStore: Storage = {
        get length(): number {
          throw new DOMException('Blocked', 'SecurityError');
        },
        clear() {
          throw new DOMException('Blocked', 'SecurityError');
        },
        getItem() {
          throw new DOMException('Blocked', 'SecurityError');
        },
        key() {
          throw new DOMException('Blocked', 'SecurityError');
        },
        removeItem() {
          throw new DOMException('Blocked', 'SecurityError');
        },
        setItem() {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        },
      };

      expect(
        writeSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: 'gateway_24h',
          params: {},
          data: [{ requests: 1 }],
          storage: throwingStore,
        })
      ).toBe(false);
      expect(
        readSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: 'gateway_24h',
          params: {},
          storage: throwingStore,
        })
      ).toBeNull();
      expect(() => clearSwrCache(throwingStore)).not.toThrow();
      expect(syncSwrUser('admin@example.com', throwingStore)).toBe(false);
    });

    it('gracefully degrades when storage is unavailable (null)', () => {
      expect(
        writeSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: 'gateway_24h',
          params: {},
          data: [{ requests: 1 }],
          storage: null,
        })
      ).toBe(false);
      expect(
        readSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: 'gateway_24h',
          params: {},
          storage: null,
        })
      ).toBeNull();
      expect(() => clearSwrCache(null)).not.toThrow();
    });

    it('evicts corrupted and expired entries on read', () => {
      const store = new MemoryStorage();
      const key = buildSwrCacheKey('prod_cat', 'admin@example.com', 'gateway_24h', {});
      store.setItem(SWR_ACTIVE_USER_KEY, 'admin@example.com');

      // Corrupted JSON
      store.setItem(key, '{not-json');
      expect(
        readSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: 'gateway_24h',
          params: {},
          storage: store,
        })
      ).toBeNull();
      expect(store.getItem(key)).toBeNull();

      // Expired entry
      const oldTime = 1_700_000_000_000;
      store.setItem(key, JSON.stringify({ v: 1, savedAt: oldTime, data: [{ requests: 1 }] }));
      expect(
        readSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: 'gateway_24h',
          params: {},
          maxAgeMs: 60_000,
          now: oldTime + 120_000,
          storage: store,
        })
      ).toBeNull();
      expect(store.getItem(key)).toBeNull();

      // Unsupported version (v: 2) is rejected and evicted (S10)
      store.setItem(key, JSON.stringify({ v: 2, savedAt: oldTime, data: [{ requests: 1 }] }));
      expect(
        readSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: 'gateway_24h',
          params: {},
          now: oldTime + 1_000,
          storage: store,
        })
      ).toBeNull();
      expect(store.getItem(key)).toBeNull();

      // Future savedAt is treated as expired and evicted
      store.setItem(key, JSON.stringify({ v: 1, savedAt: oldTime + 60_000, data: [{ requests: 1 }] }));
      expect(
        readSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: 'gateway_24h',
          params: {},
          now: oldTime,
          storage: store,
        })
      ).toBeNull();
      expect(store.getItem(key)).toBeNull();
    });

    it('enforces the 30-minute default max age cap', () => {
      expect(DEFAULT_SWR_MAX_AGE_MS).toBe(30 * 60 * 1000);
      const store = new MemoryStorage();
      const savedAt = 1_700_000_000_000;
      writeSwrCache({
        catalog: 'prod_cat',
        user: 'admin@example.com',
        queryKey: 'gateway_24h',
        params: {},
        data: [{ requests: 7 }],
        now: savedAt,
        storage: store,
      });

      // 29 minutes later: still fresh
      expect(
        readSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: 'gateway_24h',
          params: {},
          now: savedAt + 29 * 60 * 1000,
          storage: store,
        })?.data
      ).toEqual([{ requests: 7 }]);

      // 31 minutes later: expired and evicted
      expect(
        readSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: 'gateway_24h',
          params: {},
          now: savedAt + 31 * 60 * 1000,
          storage: store,
        })
      ).toBeNull();
      expect(store.getItem(buildSwrCacheKey('prod_cat', 'admin@example.com', 'gateway_24h', {}))).toBeNull();
    });

    it('rejects a manually planted valid v1 entry for a non-allowlisted query key on read (S4a)', () => {
      const store = new MemoryStorage();
      const now = 1_700_000_000_000;
      store.setItem(SWR_ACTIVE_USER_KEY, 'alice@example.com');
      const plantedKey = buildSwrCacheKey('cat', 'alice@example.com', 'assistant_sessions', {});
      store.setItem(plantedKey, JSON.stringify({ v: 1, savedAt: now, data: [{ session_id: 's1' }] }));

      const hit = readSwrCache({
        catalog: 'cat',
        user: 'alice@example.com',
        queryKey: 'assistant_sessions',
        params: {},
        now: now + 1_000,
        storage: store,
      });
      expect(hit).toBeNull();
    });

    it('refuses oversized entries to protect sessionStorage quota', () => {
      const store = new MemoryStorage();
      const huge = [{ blob: 'x'.repeat(600 * 1024) }];
      expect(
        writeSwrCache({
          catalog: 'prod_cat',
          user: 'admin@example.com',
          queryKey: 'gateway_24h',
          params: {},
          data: huge,
          storage: store,
        })
      ).toBe(false);
    });
  });
});
