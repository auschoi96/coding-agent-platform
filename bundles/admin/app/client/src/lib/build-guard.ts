import { CAP_BUILD_ENDPOINT, CAP_BUILD_HEADER } from '../../../shared/build-guard';

type Listener = () => void;

export interface BuildGuardState {
  loadedBuildId: string | null;
  serverBuildId: string | null;
  stale: boolean;
}

export interface InitBuildGuardOptions {
  /** Override origin for tests (defaults to window.location.origin). */
  origin?: string;
  /** Override underlying fetch for tests (defaults to globalThis.fetch). */
  baseFetch?: typeof fetch;
  /** Override target object where fetch is installed (defaults to globalThis). */
  target?: { fetch: typeof fetch };
}

export interface BuildGuardHandle {
  /** Resolves once the initial /api/cc/build probe settles. */
  ready: Promise<string | null>;
  /** Restore the original fetch and reset module state (used by tests). */
  uninstall: () => void;
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

let loadedBuildId: string | null = null;
let serverBuildId: string | null = null;
let stale = false;
let activeHandle: BuildGuardHandle | null = null;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getBuildGuardState(): BuildGuardState {
  return { loadedBuildId, serverBuildId, stale };
}

export function isBuildStale(): boolean {
  return stale;
}

export function subscribeStaleBuild(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetBuildGuardForTests(): void {
  if (activeHandle) {
    activeHandle.uninstall();
    activeHandle = null;
  }
  loadedBuildId = null;
  serverBuildId = null;
  stale = false;
  emit();
}

export function isSameOriginApiUrl(input: RequestInfo | URL, origin: string): boolean {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!raw || !origin) return false;
  try {
    const parsed = new URL(raw, origin);
    return parsed.origin === origin && parsed.pathname.toLowerCase().startsWith('/api/');
  } catch {
    return false;
  }
}

function resolveMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  if (typeof Request !== 'undefined' && input instanceof Request && input.method) {
    return input.method.toUpperCase();
  }
  return 'GET';
}

function observeBuildId(nextBuildId: string | null, status?: number): void {
  const trimmed = nextBuildId?.trim() ?? '';
  if (!trimmed) return;
  serverBuildId = trimmed;
  if (loadedBuildId === null) {
    if (status === 409) {
      if (!stale) {
        stale = true;
        emit();
      }
      return;
    }
    loadedBuildId = trimmed;
    emit();
    return;
  }
  if (trimmed !== loadedBuildId && !stale) {
    stale = true;
    emit();
  }
}

/**
 * Install ONE same-origin fetch interceptor for /api/* requests and record the
 * build ID the page loaded with from GET /api/cc/build.
 *
 * - Injects X-CAP-Build: <loaded id> on every same-origin /api/* request.
 * - Marks the tab stale when any /api/* response carries a different X-CAP-Build.
 */
export function initBuildGuard(options: InitBuildGuardOptions = {}): BuildGuardHandle {
  if (activeHandle) return activeHandle;

  const target = options.target ?? (globalThis as { fetch: typeof fetch });
  const rawFetch = options.baseFetch ?? target.fetch;
  if (typeof rawFetch !== 'function') {
    const noop: BuildGuardHandle = {
      ready: Promise.resolve(null),
      uninstall: () => {
        activeHandle = null;
      },
    };
    activeHandle = noop;
    return noop;
  }

  const origin =
    options.origin ?? (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '');
  const boundRawFetch: typeof fetch = (input, init) => rawFetch.call(globalThis, input, init);

  const ready: Promise<string | null> = (async () => {
    try {
      const res = await boundRawFetch(CAP_BUILD_ENDPOINT, { cache: 'no-store' });
      const headerId = res.headers?.get?.(CAP_BUILD_HEADER)?.trim() ?? '';
      if (headerId) {
        observeBuildId(headerId, res.status);
        return loadedBuildId;
      }
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as { buildId?: unknown } | null;
        if (typeof body?.buildId === 'string' && body.buildId.trim()) {
          observeBuildId(body.buildId.trim(), res.status);
          return loadedBuildId;
        }
      }
    } catch {
      // Transient startup network error: first subsequent /api/* response will record build ID.
    }
    return loadedBuildId;
  })();

  const interceptedFetch: typeof fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!isSameOriginApiUrl(input, origin)) {
      return boundRawFetch(input, init);
    }

    const method = resolveMethod(input, init);
    if (loadedBuildId === null && WRITE_METHODS.has(method)) {
      await ready;
    }

    let response: Response;
    if (loadedBuildId !== null) {
      if (typeof Request !== 'undefined' && input instanceof Request) {
        const merged = new Headers(input.headers);
        if (init?.headers) {
          new Headers(init.headers).forEach((value, key) => {
            merged.set(key, value);
          });
        }
        merged.set(CAP_BUILD_HEADER, loadedBuildId);
        const nextRequest = new Request(input, { ...init, headers: merged });
        response = await boundRawFetch(nextRequest);
      } else {
        const merged = new Headers(init?.headers);
        merged.set(CAP_BUILD_HEADER, loadedBuildId);
        response = await boundRawFetch(input, { ...init, headers: merged });
      }
    } else {
      response = await boundRawFetch(input, init);
    }

    const responseBuildId = response.headers?.get?.(CAP_BUILD_HEADER) ?? null;
    observeBuildId(responseBuildId, response.status);
    return response;
  };

  target.fetch = interceptedFetch;

  const handle: BuildGuardHandle = {
    ready,
    uninstall: () => {
      if (target.fetch === interceptedFetch) {
        target.fetch = rawFetch;
      }
      if (activeHandle === handle) {
        activeHandle = null;
      }
    },
  };
  activeHandle = handle;
  return handle;
}
