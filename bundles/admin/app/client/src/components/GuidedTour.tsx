/* eslint-disable react-refresh/only-export-components */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Badge, Button } from '@databricks/appkit-ui/react';
import {
  ArrowLeft,
  ArrowRight,
  BarChart3,
  Compass,
  FlaskConical,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { useKit } from '@/lib/kit';
import type { ContextView } from '@/lib/types';
import {
  TOUR_STOPS,
  TOUR_UI_COPY,
  WELCOME_CARDS,
  formatTourStepIndicator,
  type WelcomeIconKey,
} from '../../../shared/tour-content';

export const TOUR_STORAGE_PREFIX = 'cap-admin:tour:v1:';
export const CAP_REPLAY_TOUR_EVENT = 'cap-admin:replay-tour';

interface SpotlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

function getDefaultLocalStorage(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
    if (typeof window !== 'undefined' && 'localStorage' in window && window.localStorage) {
      return window.localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

function resolveStorage(storage?: Storage | null): Storage | null {
  return storage === undefined ? getDefaultLocalStorage() : storage;
}

export function tourStorageKey(catalog: string, user: string | null | undefined): string {
  return `${TOUR_STORAGE_PREFIX}${catalog}:${(user ?? '').trim().toLowerCase()}`;
}

export function hasSeenTour(catalog: string, user: string | null | undefined, storage?: Storage | null): boolean {
  if (!catalog) return false;
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    return store.getItem(tourStorageKey(catalog, user)) !== null;
  } catch {
    return false;
  }
}

export function markTourSeen(catalog: string, user: string | null | undefined, storage?: Storage | null): void {
  if (!catalog) return;
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(tourStorageKey(catalog, user), JSON.stringify({ v: 1, seenAt: new Date().toISOString() }));
  } catch {
    // Ignore storage quota or security errors so the tour never traps the user.
  }
}

export function clearTourSeen(catalog: string, user: string | null | undefined, storage?: Storage | null): void {
  if (!catalog) return;
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.removeItem(tourStorageKey(catalog, user));
  } catch {
    // Ignore storage access errors.
  }
}

export function triggerReplayTour(catalog: string, user: string | null | undefined, storage?: Storage | null): void {
  clearTourSeen(catalog, user, storage);
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(CAP_REPLAY_TOUR_EVENT));
  }
}

function WelcomeCardIcon({ iconKey }: { iconKey: WelcomeIconKey }) {
  if (iconKey === 'sliders') return <SlidersHorizontal className="size-4" />;
  if (iconKey === 'bar-chart') return <BarChart3 className="size-4" />;
  if (iconKey === 'shield-check') return <ShieldCheck className="size-4" />;
  return <FlaskConical className="size-4" />;
}

function findTargetElement(selector: string): Element | null {
  if (typeof document === 'undefined') return null;
  try {
    if (typeof document.querySelectorAll === 'function') {
      const list = document.querySelectorAll(selector);
      if (list.length > 0) {
        return list[list.length - 1] ?? null;
      }
    } else if (typeof document.querySelector === 'function') {
      return document.querySelector(selector);
    }
  } catch {
    return null;
  }
  return null;
}

export function GuidedTour({
  onOpenAssistant,
  onTourActiveChange,
}: {
  onOpenAssistant?: (open: boolean) => void;
  onTourActiveChange?: (active: boolean) => void;
}) {
  const kit = useKit();
  const identityKey = `${kit.catalog}:${(kit.user ?? '').trim().toLowerCase()}`;
  return (
    <GuidedTourInner
      key={identityKey}
      kit={kit}
      onOpenAssistant={onOpenAssistant}
      onTourActiveChange={onTourActiveChange}
    />
  );
}

function GuidedTourInner({
  kit,
  onOpenAssistant,
  onTourActiveChange,
}: {
  kit: ContextView;
  onOpenAssistant?: (open: boolean) => void;
  onTourActiveChange?: (active: boolean) => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();

  const [phase, setPhase] = useState<'closed' | 'welcome' | 'touring'>(() =>
    hasSeenTour(kit.catalog, kit.user) ? 'closed' : 'welcome'
  );
  const [stepIndex, setStepIndex] = useState(0);
  const [spotlightRect, setSpotlightRect] = useState<SpotlightRect | null>(null);
  const tourDialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    onTourActiveChange?.(phase === 'touring');
  }, [phase, onTourActiveChange]);

  const dismissTour = useCallback(() => {
    markTourSeen(kit.catalog, kit.user);
    setPhase('closed');
    setSpotlightRect(null);
    onOpenAssistant?.(false);
  }, [kit.catalog, kit.user, onOpenAssistant]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onReplay = () => {
      clearTourSeen(kit.catalog, kit.user);
      setStepIndex(0);
      setSpotlightRect(null);
      setPhase('welcome');
    };
    window.addEventListener(CAP_REPLAY_TOUR_EVENT, onReplay);
    return () => window.removeEventListener(CAP_REPLAY_TOUR_EVENT, onReplay);
  }, [kit.catalog, kit.user]);

  useEffect(() => {
    if (phase === 'closed' || typeof window === 'undefined') return;
    const onKeyDown = (e: Event) => {
      const kb = e as KeyboardEvent;
      if (kb.key !== 'Escape' || kb.defaultPrevented) return;

      const tourDialog = tourDialogRef.current;
      const targetNode = (kb.target as Node | null | undefined) ?? null;
      const activeNode = typeof document !== 'undefined' ? (document.activeElement as Node | null | undefined) : null;
      const sourceNode = targetNode ?? activeNode ?? null;

      // Walk ancestors so this works in both real browsers and lightweight test DOMs.
      let cur: Node | null = sourceNode;
      let closestDialog: Node | null = null;
      let insideTourDialog = false;
      while (cur) {
        if (cur === tourDialog) {
          insideTourDialog = true;
        }
        if (!closestDialog && cur.nodeType === 1) {
          const role = (cur as Element).getAttribute?.('role');
          if (role === 'dialog') {
            closestDialog = cur;
          }
        }
        cur = cur.parentNode ?? null;
      }

      if (closestDialog && closestDialog !== tourDialog) {
        return;
      }
      if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
        const hasOtherDialog = dialogs.some((d) => d !== tourDialog);
        if (hasOtherDialog && !insideTourDialog) {
          return;
        }
      }

      kb.preventDefault();
      dismissTour();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [phase, dismissTour]);

  const activeStop = phase === 'touring' ? (TOUR_STOPS[stepIndex] ?? TOUR_STOPS[0]) : null;

  useEffect(() => {
    if (phase !== 'touring' || !activeStop) return;
    if (activeStop.route) {
      const currentFull = `${location.pathname}${location.search}`;
      if (currentFull !== activeStop.route) {
        void navigate(activeStop.route);
      }
    }
    if (activeStop.opensDrawer) {
      onOpenAssistant?.(true);
    } else {
      onOpenAssistant?.(false);
    }
  }, [phase, activeStop, location.pathname, location.search, navigate, onOpenAssistant]);

  useEffect(() => {
    if (phase !== 'touring' || !activeStop || typeof window === 'undefined') {
      return;
    }

    const measure = () => {
      const el = findTargetElement(activeStop.targetSelector);
      if (!el || typeof el.getBoundingClientRect !== 'function') {
        setSpotlightRect(null);
        return;
      }
      const rect = el.getBoundingClientRect();
      if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
        setSpotlightRect(null);
        return;
      }
      setSpotlightRect({
        top: Math.max(4, rect.top - 6),
        left: Math.max(4, rect.left - 6),
        width: rect.width + 12,
        height: rect.height + 12,
      });
    };

    const settle = () => {
      const el = findTargetElement(activeStop.targetSelector);
      if (!el) {
        setSpotlightRect(null);
        if (stepIndex < TOUR_STOPS.length - 1) {
          setStepIndex((idx) => Math.min(TOUR_STOPS.length - 1, idx + 1));
        } else {
          dismissTour();
        }
        return;
      }
      measure();
    };

    const immediateTimer = setTimeout(measure, 0);
    const settleTimer = setTimeout(settle, 120);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      clearTimeout(immediateTimer);
      clearTimeout(settleTimer);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [phase, activeStop, stepIndex, location.pathname, dismissTour]);

  if (phase === 'closed') return null;

  if (phase === 'welcome') {
    return (
      <div
        ref={tourDialogRef}
        role="dialog"
        aria-modal="false"
        aria-label={TOUR_UI_COPY.welcomeTitle}
        className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex justify-center px-4 sm:bottom-6"
      >
        <div className="pointer-events-auto w-full max-w-3xl rounded-xl border border-border bg-card p-5 shadow-xl ring-1 ring-primary/15 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="inline-flex items-center gap-1.5 text-xs font-medium text-primary">
                <Compass className="size-3.5" />
                <span>{TOUR_UI_COPY.welcomeBadge}</span>
              </div>
              <h2 className="text-lg font-semibold tracking-tight text-foreground">{TOUR_UI_COPY.welcomeTitle}</h2>
              <p className="text-xs text-muted-foreground leading-relaxed">{TOUR_UI_COPY.welcomeSubtitle}</p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 shrink-0 text-muted-foreground"
              aria-label={TOUR_UI_COPY.closeAriaLabel}
              onClick={dismissTour}
            >
              <X className="size-4" />
            </Button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {WELCOME_CARDS.map((card) => (
              <div key={card.id} className="rounded-lg border border-border/70 bg-muted/30 p-3 space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/12 text-primary">
                    <WelcomeCardIcon iconKey={card.iconKey} />
                  </span>
                  <span className="text-xs font-semibold text-foreground">{card.title}</span>
                </div>
                <p className="text-xs text-muted-foreground leading-relaxed">{card.description}</p>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border/60 pt-3">
            <Button type="button" variant="outline" size="sm" onClick={dismissTour}>
              {TOUR_UI_COPY.skipWelcomeButton}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                setStepIndex(0);
                setPhase('touring');
              }}
            >
              {TOUR_UI_COPY.startTourButton}
              <ArrowRight className="size-3.5 ml-1.5" />
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (!activeStop) return null;

  const isFirst = stepIndex === 0;
  const isLast = stepIndex === TOUR_STOPS.length - 1;
  const dockLeftForDrawer = activeStop.opensDrawer;

  return (
    <>
      {spotlightRect && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-[55] rounded-xl ring-2 ring-primary ring-offset-2 ring-offset-background shadow-[0_0_0_4px_rgba(59,130,246,0.18)] transition-all duration-200"
          style={{
            top: `${spotlightRect.top}px`,
            left: `${spotlightRect.left}px`,
            width: `${spotlightRect.width}px`,
            height: `${spotlightRect.height}px`,
          }}
        />
      )}

      <div
        ref={tourDialogRef}
        role="dialog"
        aria-modal="false"
        aria-label={activeStop.title}
        className={
          dockLeftForDrawer
            ? 'pointer-events-none fixed bottom-4 left-4 right-4 z-[60] flex justify-start sm:bottom-6 sm:left-6 sm:right-auto'
            : 'pointer-events-none fixed bottom-4 left-4 right-4 z-[60] flex justify-end sm:bottom-6 sm:left-auto sm:right-6'
        }
      >
        <div className="pointer-events-auto w-full sm:w-[430px] rounded-xl border border-primary/35 bg-card p-4 shadow-xl space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <Badge variant="secondary" className="font-mono text-[11px]">
                {formatTourStepIndicator(stepIndex + 1, TOUR_STOPS.length)}
              </Badge>
              <h2 className="text-sm font-semibold text-foreground truncate">{activeStop.title}</h2>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 shrink-0 text-muted-foreground"
              aria-label={TOUR_UI_COPY.closeAriaLabel}
              onClick={dismissTour}
            >
              <X className="size-3.5" />
            </Button>
          </div>

          <div className="space-y-2 text-xs leading-relaxed">
            <div>
              <span className="font-semibold text-foreground">{TOUR_UI_COPY.whatItShowsLabel}: </span>
              <span className="text-muted-foreground">{activeStop.whatItShows}</span>
            </div>
            <div>
              <span className="font-semibold text-foreground">{TOUR_UI_COPY.whyItMattersLabel}: </span>
              <span className="text-muted-foreground">{activeStop.whyItMatters}</span>
            </div>
            <div className="rounded-md border border-primary/25 bg-primary/5 px-2.5 py-2">
              <span className="font-semibold text-foreground">{TOUR_UI_COPY.oneThingToDoLabel}: </span>
              <span className="text-foreground">{activeStop.oneThingToDo}</span>
            </div>
            <div className="rounded-md border border-border/60 bg-muted/35 px-2.5 py-2 text-[11px] text-muted-foreground">
              <span className="font-medium text-foreground">{TOUR_UI_COPY.emptyMeansLabel}: </span>
              {activeStop.emptyMeans}
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
            <Button type="button" variant="ghost" size="sm" onClick={dismissTour}>
              {TOUR_UI_COPY.skipButton}
            </Button>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isFirst}
                onClick={() => {
                  setSpotlightRect(null);
                  setStepIndex((idx) => Math.max(0, idx - 1));
                }}
              >
                <ArrowLeft className="size-3.5 mr-1" />
                {TOUR_UI_COPY.backButton}
              </Button>
              {isLast ? (
                <Button type="button" size="sm" onClick={dismissTour}>
                  {TOUR_UI_COPY.finishButton}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    setSpotlightRect(null);
                    setStepIndex((idx) => Math.min(TOUR_STOPS.length - 1, idx + 1));
                  }}
                >
                  {TOUR_UI_COPY.nextButton}
                  <ArrowRight className="size-3.5 ml-1" />
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
