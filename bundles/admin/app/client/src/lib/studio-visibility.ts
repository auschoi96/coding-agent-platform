import { useCallback, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { UNSAFE_LocationContext } from 'react-router';
import { resolveEvalsHubView } from './navigation';
import { createVisibilityAwareScheduler, isDocumentHidden } from './poll-visibility';

function subscribe(notify: () => void) {
  document.addEventListener('visibilitychange', notify);
  return () => document.removeEventListener('visibilitychange', notify);
}

// Studio can also render standalone, without a router. In the Evals hub it
// stays mounted with its drafts when the user switches to another view.
export function useStudioVisibility(preparing = false) {
  const location = useContext(UNSAFE_LocationContext)?.location;
  const hidden = useSyncExternalStore(subscribe, isDocumentHidden, () => false);
  const visible = !hidden && (!location || resolveEvalsHubView(new URLSearchParams(location.search)) === 'studio');
  // Defer the first GET without remounting editors or refetching idle pages on every tab return.
  const [opened, setOpened] = useState(visible || preparing);
  if ((visible || preparing) && !opened) setOpened(true);
  return { visible, opened };
}

// Pause the existing async observer in place, including all parallel proof
// readers. Remounting the suite here would discard its submission receipts.
export function useStudioPoll() {
  const { visible } = useStudioVisibility();
  const active = useRef(visible);
  const pending = useRef(new Set<() => void>());
  useLayoutEffect(() => {
    active.current = visible;
    if (visible) for (const resume of pending.current) resume();
  }, [visible]);
  // Only the continuation of an explicit action supplies a background delay.
  // Restored watches wait for the user to return.
  return useCallback((signal: AbortSignal, delay = 0, backgroundMs?: number) => {
    return new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const scheduler = createVisibilityAwareScheduler(() => {
        if (active.current) finish();
      });
      const background = backgroundMs === undefined ? undefined : setTimeout(finish, backgroundMs);
      function finish() {
        clearTimeout(background);
        pending.current.delete(scheduler.runNow);
        scheduler.stop();
        signal.removeEventListener('abort', finish);
        if (signal.aborted) reject(new DOMException('Stopped watching this run.', 'AbortError'));
        else resolve();
      }
      signal.addEventListener('abort', finish, { once: true });
      pending.current.add(scheduler.runNow);
      if (delay) scheduler.schedule(delay);
      else scheduler.runNow();
    });
  }, []);
}
