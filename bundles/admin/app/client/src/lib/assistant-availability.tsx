import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useJson, useKit } from '@/lib/kit';

const AUTH_FAILURE_EVENT_NAME = 'cap-admin:auth-failure';

export type AssistantAvailabilityStatus = 'loading' | 'available' | 'unavailable';

export interface AssistantAvailability {
  status: AssistantAvailabilityStatus;
  available: boolean;
  loading: boolean;
}

interface SessionsProbeResponse {
  tableMissing?: boolean;
}

const availabilityCache = new Map<string, 'available' | 'unavailable'>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const fn of listeners) fn();
}

function cacheKeyFor(catalog: string, user: string | null): string {
  return `${catalog}\0${user ?? ''}`;
}

export function deriveAssistantAvailability(probe: {
  data: SessionsProbeResponse | null;
  loading: boolean;
  error: string | null;
}): AssistantAvailabilityStatus {
  if (probe.loading && probe.data === null && !probe.error) {
    return 'loading';
  }
  if (probe.data !== null && !probe.error && probe.data.tableMissing !== true) {
    return 'available';
  }
  return 'unavailable';
}

const TRANSIENT_RETRY_MS = 15_000;
const MAX_TRANSIENT_RETRIES = 3;

/** 200 (available, or `tableMissing`) and 403 are answers worth caching; a 5xx or a network failure is a blip, retried instead. */
export function isDefinitiveAvailability(probe: {
  data: SessionsProbeResponse | null;
  error: string | null;
  errorStatus?: number | null;
}): boolean {
  if (probe.error === null) return probe.data !== null;
  return probe.errorStatus === 403;
}

export function resetAssistantAvailabilityCache(): void {
  availabilityCache.clear();
  notifyListeners();
}

export function seedAssistantAvailabilityCache(
  status: 'available' | 'unavailable',
  opts: { catalog?: string; user?: string | null } = {}
): void {
  availabilityCache.set(cacheKeyFor(opts.catalog ?? '', opts.user ?? null), status);
  notifyListeners();
}

const AssistantAvailabilityContext = createContext<AssistantAvailability | null>(null);

function useOptionalKit(): { catalog: string; user: string | null } | null {
  try {
    return useKit();
  } catch {
    return null;
  }
}

function useAssistantAvailabilityProbe(enabled: boolean): AssistantAvailability {
  const kit = useOptionalKit();
  const key = cacheKeyFor(kit?.catalog ?? '', kit?.user ?? null);
  const [, setTick] = useState(0);
  const [retries, setRetries] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const bump = () => setTick((t) => t + 1);
    listeners.add(bump);
    const onAuthFailure = () => {
      let cleared = false;
      for (const [entryKey, entryStatus] of availabilityCache.entries()) {
        if (entryStatus === 'available') {
          availabilityCache.delete(entryKey);
          cleared = true;
        }
      }
      if (cleared) {
        notifyListeners();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener(AUTH_FAILURE_EVENT_NAME, onAuthFailure);
    }
    return () => {
      listeners.delete(bump);
      if (typeof window !== 'undefined') {
        window.removeEventListener(AUTH_FAILURE_EVENT_NAME, onAuthFailure);
      }
    };
  }, [enabled]);

  const cached = enabled ? (availabilityCache.get(key) ?? null) : null;
  const probe = useJson<SessionsProbeResponse>(enabled && cached === null ? '/api/cc/assistant/sessions' : null);
  const status: AssistantAvailabilityStatus = !enabled ? 'loading' : (cached ?? deriveAssistantAvailability(probe));

  const definitive = isDefinitiveAvailability(probe);
  useEffect(() => {
    if (!enabled || cached !== null || !definitive) return;
    if (status === 'available' || status === 'unavailable') {
      availabilityCache.set(key, status);
      notifyListeners();
    }
  }, [cached, definitive, enabled, key, status]);

  const transient = enabled && cached === null && probe.error !== null && !definitive;
  const reload = probe.reload;
  useEffect(() => {
    if (!transient || retries >= MAX_TRANSIENT_RETRIES) return;
    const timer = setTimeout(() => {
      setRetries((n) => n + 1);
      reload();
    }, TRANSIENT_RETRY_MS);
    return () => clearTimeout(timer);
  }, [transient, retries, reload]);

  return {
    status,
    available: status === 'available',
    loading: status === 'loading',
  };
}

/**
 * Probes `/api/cc/assistant/sessions` once at the app root and shares the cached
 * availability across every page so route switches render Assistant controls on
 * the first paint without duplicate fetches or late pop-in.
 */
export function AssistantAvailabilityProvider({
  children,
  initialStatus,
}: {
  children: ReactNode;
  initialStatus?: AssistantAvailabilityStatus;
}) {
  const probed = useAssistantAvailabilityProbe(initialStatus === undefined);
  const value: AssistantAvailability =
    initialStatus !== undefined
      ? {
          status: initialStatus,
          available: initialStatus === 'available',
          loading: initialStatus === 'loading',
        }
      : probed;
  return <AssistantAvailabilityContext.Provider value={value}>{children}</AssistantAvailabilityContext.Provider>;
}

export function useAssistantAvailability(): AssistantAvailability {
  const fromContext = useContext(AssistantAvailabilityContext);
  const fallback = useAssistantAvailabilityProbe(fromContext === null);
  return fromContext ?? fallback;
}
