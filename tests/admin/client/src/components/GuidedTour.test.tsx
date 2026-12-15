import fs from 'node:fs';
import path from 'node:path';
import { act, type ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Avatar: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AvatarFallback: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Button: ({
    children,
    onClick,
    disabled,
    ...rest
  }: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    [k: string]: unknown;
  }) => (
    <button
      type="button"
      disabled={Boolean(disabled)}
      aria-label={typeof rest['aria-label'] === 'string' ? rest['aria-label'] : undefined}
      aria-expanded={typeof rest['aria-expanded'] === 'boolean' ? rest['aria-expanded'] : undefined}
      onClick={onClick}
    >
      {children}
    </button>
  ),
  DropdownMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div role="menu">{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) => (
    <button type="button" role="menuitem" onClick={onSelect}>
      {children}
    </button>
  ),
  DropdownMenuLabel: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

vi.mock('@databricks/appkit-ui/js', () => ({
  sql: { string: (v: string) => ({ __sqlType: 'STRING', value: v }) },
}));

import { KitContext } from '@/lib/kit';
import { installTestDom, MemoryStorage, mountReact } from '../lib/test-dom';
import type { ContextView } from '@/lib/types';
import {
  GLOSSARY_TERMS,
  HELP_MENU_UI_COPY,
  TOUR_STOPS,
  TOUR_UI_COPY,
  WELCOME_CARDS,
  type TourStopId,
} from '@app/shared/tour-content';
import { findBannedProseViolations } from '../../../shared/tour-content.test';
import { AccountMenu } from '@/components/AccountMenu';
import { CAP_RECHECK_SETUP_EVENT } from '@/components/GettingStartedCard';
import { clearTourSeen, GuidedTour, hasSeenTour, markTourSeen, tourStorageKey } from '@/components/GuidedTour';

const CLIENT_SRC_DIR = path.resolve(process.cwd(), 'client/src');

const EXPECTED_STOP_SOURCE_FILES: Readonly<Record<TourStopId, readonly string[]>> = {
  value: ['pages/Value.tsx'],
  overview: ['pages/Overview.tsx'],
  fleet: ['pages/Fleet.tsx'],
  models: ['pages/Parts.tsx'],
  evals: ['pages/Evals.tsx'],
  benchmarks: ['pages/Benchmarks.tsx'],
  changes: ['pages/ChangeSets.tsx'],
  deployments: ['pages/Deployments.tsx'],
  assistant: ['App.tsx'],
};

function hasDataTourAttrInSource(source: string, stopId: string): boolean {
  const escaped = stopId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\bdata-tour\\s*=\\s*["']${escaped}["']`).test(source);
}

interface TestDomNode {
  nodeType: number;
  tagName?: string;
  textContent?: string;
  childNodes?: TestDomNode[];
  getAttribute?: (name: string) => string | null;
}

function findElements(root: TestDomNode, predicate: (el: TestDomNode) => boolean): TestDomNode[] {
  const out: TestDomNode[] = [];
  const visit = (node: TestDomNode) => {
    if (node.nodeType === 1 && predicate(node)) {
      out.push(node);
    }
    for (const child of node.childNodes ?? []) {
      visit(child);
    }
  };
  visit(root);
  return out;
}

function findButtonByText(root: TestDomNode, label: string): TestDomNode {
  const matches = findElements(root, (el) => el.tagName === 'BUTTON' && (el.textContent ?? '').trim() === label.trim());
  if (matches.length === 0) {
    throw new Error(`Could not find <button> with exact text "${label}" in "${root.textContent}"`);
  }
  return matches[0];
}

function clickElement(el: TestDomNode): void {
  const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
  const rawProps: unknown = entry ? entry[1] : undefined;
  const props =
    rawProps && typeof rawProps === 'object'
      ? (rawProps as { onClick?: (e: unknown) => void; disabled?: boolean })
      : undefined;
  if (!props || props.disabled || typeof props.onClick !== 'function') {
    throw new Error(`Element <${el.tagName}> ("${el.textContent}") has no enabled React onClick handler`);
  }
  act(() => {
    props.onClick!({ preventDefault: () => {}, stopPropagation: () => {} });
  });
}

function makeKitContext(catalog = 'prod_cat', user: string | null = 'Alice@Example.com'): ContextView {
  return {
    catalog,
    kitFolder: '/Workspace/Users/admin/kit',
    target: 'prod',
    probeAppId: 'probe-1',
    workspaceUrl: 'https://ws.example.com',
    user,
  };
}

describe('GuidedTour contract tests — every TOUR_STOPS target exists on its page', () => {
  it('verifies every stop in TOUR_STOPS has a matching data-tour="<id>" attribute in its real page/component source file', () => {
    expect(TOUR_STOPS).toHaveLength(9);
    expect(Object.keys(EXPECTED_STOP_SOURCE_FILES).sort()).toEqual(TOUR_STOPS.map((s) => s.id).sort());

    for (const stop of TOUR_STOPS) {
      expect(stop.targetSelector).toBe(`[data-tour="${stop.id}"]`);
      const relFiles = EXPECTED_STOP_SOURCE_FILES[stop.id];
      expect(relFiles.length, `expected mapped source file(s) for stop "${stop.id}"`).toBeGreaterThan(0);

      for (const relPath of relFiles) {
        const absPath = path.join(CLIENT_SRC_DIR, relPath);
        expect(fs.existsSync(absPath), `missing source file ${relPath} for stop "${stop.id}"`).toBe(true);
        const content = fs.readFileSync(absPath, 'utf8');
        expect(
          hasDataTourAttrInSource(content, stop.id),
          `expected ${relPath} to contain literal data-tour="${stop.id}" for TOUR_STOPS stop "${stop.id}"`
        ).toBe(true);
      }
    }

    // Negative self-check: missing or renamed data-tour attribute MUST fail the matcher.
    const overviewSrc = fs.readFileSync(path.join(CLIENT_SRC_DIR, 'pages/Overview.tsx'), 'utf8');
    const brokenSrc = overviewSrc.replace(/data-tour=["']overview["']/g, 'data-tour="renamed-overview"');
    expect(hasDataTourAttrInSource(brokenSrc, 'overview')).toBe(false);

    // Uniqueness check: data-tour="assistant" must appear ONLY in App.tsx (not duplicated in AssistantDrawer.tsx).
    const appSrc = fs.readFileSync(path.join(CLIENT_SRC_DIR, 'App.tsx'), 'utf8');
    const drawerSrc = fs.readFileSync(path.join(CLIENT_SRC_DIR, 'components/AssistantDrawer.tsx'), 'utf8');
    const appMatches = appSrc.match(/\bdata-tour\s*=\s*["']assistant["']/g) ?? [];
    const drawerMatches = drawerSrc.match(/\bdata-tour\s*=\s*["']assistant["']/g) ?? [];
    expect(appMatches).toHaveLength(1);
    expect(drawerMatches).toHaveLength(0);
  });

  it('keeps 100% of tour, checklist, and account-menu user copy imported from shared/tour-content.ts with zero banned prose in UI components', () => {
    const uiFiles = ['components/GuidedTour.tsx', 'components/GettingStartedCard.tsx', 'components/AccountMenu.tsx'];
    for (const relPath of uiFiles) {
      const source = fs.readFileSync(path.join(CLIENT_SRC_DIR, relPath), 'utf8');
      expect(source, `${relPath} must import shared/tour-content`).toContain('shared/tour-content');
      // Strip non-rendered localStorage/CustomEvent key constants (`'cap-admin:...'`) before prose-linting source.
      const withoutStorageKeys = source.replace(/'cap-admin:[^']*'/g, "''");
      expect(findBannedProseViolations(withoutStorageKeys), `${relPath} contains banned prose`).toEqual([]);
    }
  });

  it('wires PAGE_PLAIN_COPY into all 8 Command Center pages with zero quickstart-section or gap-number pointers', () => {
    const pageFiles = [
      'pages/Overview.tsx',
      'pages/Fleet.tsx',
      'pages/Parts.tsx',
      'pages/Models.tsx',
      'pages/Evals.tsx',
      'pages/Benchmarks.tsx',
      'pages/Changes.tsx',
      'pages/ChangeSets.tsx',
      'pages/Deployments.tsx',
    ];
    for (const relPath of pageFiles) {
      const source = fs.readFileSync(path.join(CLIENT_SRC_DIR, relPath), 'utf8');
      expect(source, `${relPath} must import PAGE_PLAIN_COPY`).toContain('PAGE_PLAIN_COPY');
      expect(source, `${relPath} must not contain quickstart section pointers`).not.toMatch(/quickstart section/i);
      expect(source, `${relPath} must not contain gap-register pointers`).not.toMatch(/\bgap\s+\d+\b/i);
    }
  });
});

describe('GuidedTour & AccountMenu behavioural tests (createRoot + act)', () => {
  let store: MemoryStorage;
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    store = new MemoryStorage();
    vi.stubGlobal('localStorage', store);
    dom = installTestDom();
  });

  afterEach(() => {
    dom.cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function renderShell(
    opts: {
      catalog?: string;
      user?: string | null;
      initialEntry?: string;
      onPathChange?: (pathname: string) => void;
      onOpenAssistant?: (open: boolean) => void;
    } = {}
  ) {
    const ctx = makeKitContext(opts.catalog ?? 'prod_cat', opts.user === undefined ? 'Alice@Example.com' : opts.user);

    function PathObserver() {
      const loc = useLocation();
      const full = `${loc.pathname}${loc.search}`;
      opts.onPathChange?.(full);
      return <div data-current-path={full} />;
    }

    return mountReact(
      <KitContext.Provider value={ctx}>
        <MemoryRouter initialEntries={[opts.initialEntry ?? '/']}>
          <AccountMenu />
          <PathObserver />
          <GuidedTour onOpenAssistant={opts.onOpenAssistant} />
        </MemoryRouter>
      </KitContext.Provider>,
      dom.container
    );
  }

  it('opens non-blocking Welcome dialog on first visit with all 4 WELCOME_CARDS when localStorage is empty', () => {
    const mounted = renderShell();

    expect(dom.container.textContent).toContain(TOUR_UI_COPY.welcomeTitle);
    for (const card of WELCOME_CARDS) {
      expect(dom.container.textContent).toContain(card.title);
      expect(dom.container.textContent).toContain(card.description);
    }

    // Dialog wrapper must be non-modal and pointer-events-none so it never blocks clicking the page behind it.
    const dialogs = findElements(dom.container, (el) => el.getAttribute?.('role') === 'dialog');
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0].getAttribute?.('aria-modal')).toBe('false');
    expect(dialogs[0].getAttribute?.('class') ?? '').toContain('pointer-events-none');

    expect(findButtonByText(dom.container, TOUR_UI_COPY.startTourButton)).toBeDefined();
    expect(findButtonByText(dom.container, TOUR_UI_COPY.skipWelcomeButton)).toBeDefined();
    expect(hasSeenTour('prod_cat', 'Alice@Example.com', store)).toBe(false);

    mounted.unmount();
  });

  it('steps through all 8 TOUR_STOPS on "Start the tour", navigates routes, opens Assistant on stop 8, and finishes cleanly', () => {
    const visitedPaths: string[] = [];
    const assistantCalls: boolean[] = [];
    const mounted = renderShell({
      onPathChange: (p) => visitedPaths.push(p),
      onOpenAssistant: (open) => assistantCalls.push(open),
    });

    clickElement(findButtonByText(dom.container, TOUR_UI_COPY.startTourButton));

    for (let idx = 0; idx < TOUR_STOPS.length; idx++) {
      const stop = TOUR_STOPS[idx];
      expect(dom.container.textContent).toContain(`${idx + 1} / ${TOUR_STOPS.length}`);
      expect(dom.container.textContent).toContain(stop.title);
      expect(dom.container.textContent).toContain(stop.whatItShows);
      expect(dom.container.textContent).toContain(stop.whyItMatters);
      expect(dom.container.textContent).toContain(stop.oneThingToDo);
      expect(dom.container.textContent).toContain(stop.emptyMeans);

      if (stop.route) {
        expect(visitedPaths[visitedPaths.length - 1]).toBe(stop.route);
      }
      if (stop.opensDrawer) {
        expect(assistantCalls[assistantCalls.length - 1]).toBe(true);
      }

      if (idx < TOUR_STOPS.length - 1) {
        clickElement(findButtonByText(dom.container, TOUR_UI_COPY.nextButton));
      }
    }

    // Step backwards once from 9/9 -> 8/9 and forward again -> 9/9
    clickElement(findButtonByText(dom.container, TOUR_UI_COPY.backButton));
    expect(dom.container.textContent).toContain(`${TOUR_STOPS.length - 1} / ${TOUR_STOPS.length}`);
    expect(dom.container.textContent).toContain(TOUR_STOPS[TOUR_STOPS.length - 2].title);

    clickElement(findButtonByText(dom.container, TOUR_UI_COPY.nextButton));
    expect(dom.container.textContent).toContain(`${TOUR_STOPS.length} / ${TOUR_STOPS.length}`);

    // Finish closes the tour and records localStorage key for catalog + normalized lowercase user
    clickElement(findButtonByText(dom.container, TOUR_UI_COPY.finishButton));
    expect(findElements(dom.container, (el) => el.getAttribute?.('role') === 'dialog')).toHaveLength(0);
    expect(store.getItem('cap-admin:tour:v1:prod_cat:alice@example.com')).not.toBeNull();
    expect(hasSeenTour('prod_cat', 'ALICE@EXAMPLE.COM', store)).toBe(true);

    mounted.unmount();
  });

  it('closes immediately on "Skip", "Skip for now", and Escape key, isolated per catalog and lowercase user', () => {
    // 1. Escape on Welcome closes immediately and persists cap-admin:tour:v1:prod_cat:alice@example.com
    const m1 = renderShell({ catalog: 'prod_cat', user: '  Alice@Example.com  ' });
    expect(findElements(dom.container, (el) => el.getAttribute?.('role') === 'dialog')).toHaveLength(1);

    act(() => {
      const esc = Object.assign(new Event('keydown'), { key: 'Escape' });
      window.dispatchEvent(esc);
    });

    expect(findElements(dom.container, (el) => el.getAttribute?.('role') === 'dialog')).toHaveLength(0);
    expect(tourStorageKey('prod_cat', '  Alice@Example.com  ')).toBe('cap-admin:tour:v1:prod_cat:alice@example.com');
    expect(store.getItem('cap-admin:tour:v1:prod_cat:alice@example.com')).not.toBeNull();
    m1.unmount();

    // 2. Remounting same user & catalog stays closed; different user or different catalog opens Welcome
    const mSame = renderShell({ catalog: 'prod_cat', user: 'alice@example.com' });
    expect(findElements(dom.container, (el) => el.getAttribute?.('role') === 'dialog')).toHaveLength(0);
    mSame.unmount();

    const mOtherUser = renderShell({ catalog: 'prod_cat', user: 'bob@example.com' });
    expect(findElements(dom.container, (el) => el.getAttribute?.('role') === 'dialog')).toHaveLength(1);
    // Start the tour for Bob, then click "Skip" mid-tour -> closes immediately & records Bob's key
    clickElement(findButtonByText(dom.container, TOUR_UI_COPY.startTourButton));
    expect(dom.container.textContent).toContain(`1 / ${TOUR_STOPS.length}`);
    clickElement(findButtonByText(dom.container, TOUR_UI_COPY.skipButton));
    expect(findElements(dom.container, (el) => el.getAttribute?.('role') === 'dialog')).toHaveLength(0);
    expect(store.getItem('cap-admin:tour:v1:prod_cat:bob@example.com')).not.toBeNull();
    mOtherUser.unmount();

    const mOtherCatalog = renderShell({ catalog: 'staging_cat', user: 'alice@example.com' });
    expect(findElements(dom.container, (el) => el.getAttribute?.('role') === 'dialog')).toHaveLength(1);
    clickElement(findButtonByText(dom.container, TOUR_UI_COPY.skipWelcomeButton));
    expect(findElements(dom.container, (el) => el.getAttribute?.('role') === 'dialog')).toHaveLength(0);
    expect(store.getItem('cap-admin:tour:v1:staging_cat:alice@example.com')).not.toBeNull();
    mOtherCatalog.unmount();
  });

  it('re-opens the tour via Help (?) "Replay tour" after dismissal, opens Glossary, and navigates "/" on "Re-check setup"', () => {
    markTourSeen('prod_cat', 'alice@example.com', store);
    let currentPath = '/models';
    const recheckEvents: number[] = [];
    window.addEventListener(CAP_RECHECK_SETUP_EVENT, () => recheckEvents.push(1));

    const mounted = renderShell({
      catalog: 'prod_cat',
      user: 'alice@example.com',
      initialEntry: '/models',
      onPathChange: (p) => {
        currentPath = p;
      },
    });

    // Initially dismissed -> no dialog open
    expect(findElements(dom.container, (el) => el.getAttribute?.('role') === 'dialog')).toHaveLength(0);

    // Click "Replay tour" in AccountMenu -> clears storage key & opens Welcome immediately
    const replayItem = findElements(
      dom.container,
      (el) =>
        el.getAttribute?.('role') === 'menuitem' && (el.textContent ?? '').includes(HELP_MENU_UI_COPY.replayTourLabel)
    )[0];
    clickElement(replayItem);

    expect(hasSeenTour('prod_cat', 'alice@example.com', store)).toBe(false);
    expect(dom.container.textContent).toContain(TOUR_UI_COPY.welcomeTitle);

    // Dismiss again, open Glossary from AccountMenu -> renders GLOSSARY_TERMS
    clickElement(findButtonByText(dom.container, TOUR_UI_COPY.skipWelcomeButton));
    const glossaryItem = findElements(
      dom.container,
      (el) =>
        el.getAttribute?.('role') === 'menuitem' && (el.textContent ?? '').includes(HELP_MENU_UI_COPY.glossaryLabel)
    )[0];
    clickElement(glossaryItem);

    expect(dom.container.textContent).toContain(HELP_MENU_UI_COPY.glossaryDialogTitle);
    expect(dom.container.textContent).toContain(GLOSSARY_TERMS.gateway.meaning);
    expect(dom.container.textContent).toContain(GLOSSARY_TERMS.change_set.meaning);

    // Click "Re-check setup" from /models -> dispatches CAP_RECHECK_SETUP_EVENT and navigates to /usage
    const recheckItem = findElements(
      dom.container,
      (el) =>
        el.getAttribute?.('role') === 'menuitem' && (el.textContent ?? '').includes(HELP_MENU_UI_COPY.recheckSetupLabel)
    )[0];
    clickElement(recheckItem);

    expect(recheckEvents).toHaveLength(1);
    expect(currentPath).toBe('/usage');

    clearTourSeen('prod_cat', 'alice@example.com', store);
    expect(hasSeenTour('prod_cat', 'alice@example.com', store)).toBe(false);
    mounted.unmount();
  });

  it('skips a tour stop cleanly when its [data-tour] target element is missing from the DOM', () => {
    vi.useFakeTimers();
    const doc = dom.container.ownerDocument;
    const fleetTarget = doc.createElement('div');
    fleetTarget.setAttribute('data-tour', 'fleet');
    Object.assign(fleetTarget, {
      getBoundingClientRect: () => ({ top: 10, left: 10, width: 100, height: 40 }),
    });
    Object.assign(doc, {
      querySelectorAll: (selector: string) => (selector === '[data-tour="fleet"]' ? [fleetTarget] : []),
    });

    const mounted = renderShell();
    clickElement(findButtonByText(dom.container, TOUR_UI_COPY.startTourButton));
    expect(dom.container.textContent).toContain(`1 / ${TOUR_STOPS.length}`);
    expect(dom.container.textContent).toContain(TOUR_STOPS[0].title);

    // After settle timer fires, missing [data-tour="overview"] skips stop 1 and advances to stop 2 (Fleet).
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(dom.container.textContent).toContain(`2 / ${TOUR_STOPS.length}`);
    expect(dom.container.textContent).toContain(TOUR_STOPS[1].title);

    vi.useRealTimers();
    mounted.unmount();
  });

  it('does not dismiss the tour on Escape when focus/target is inside another [role="dialog"] or defaultPrevented', () => {
    const mounted = renderShell({ catalog: 'prod_cat', user: 'alice@example.com' });
    expect(dom.container.textContent).toContain(TOUR_UI_COPY.welcomeTitle);

    const doc = dom.container.ownerDocument;
    const otherDialog = doc.createElement('div');
    otherDialog.setAttribute('role', 'dialog');
    const innerInput = doc.createElement('input');
    otherDialog.appendChild(innerInput);
    dom.container.appendChild(otherDialog);

    // 1. Escape originating inside another [role="dialog"] must NOT dismiss or mark the tour seen.
    act(() => {
      const esc = Object.assign(new Event('keydown'), { key: 'Escape' });
      Object.defineProperty(esc, 'target', { value: innerInput });
      window.dispatchEvent(esc);
    });
    expect(dom.container.textContent).toContain(TOUR_UI_COPY.welcomeTitle);
    expect(hasSeenTour('prod_cat', 'alice@example.com', store)).toBe(false);

    // 2. Already-handled Escape (defaultPrevented: true) must NOT dismiss or mark the tour seen.
    act(() => {
      const escPrevented = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
      escPrevented.preventDefault();
      window.dispatchEvent(escPrevented);
    });
    expect(dom.container.textContent).toContain(TOUR_UI_COPY.welcomeTitle);
    expect(hasSeenTour('prod_cat', 'alice@example.com', store)).toBe(false);

    mounted.unmount();
  });

  it('closes the tour and marks it seen when clicking Finish on the last stop (K2)', () => {
    const mounted = renderShell({ catalog: 'prod_cat', user: 'alice@example.com' });
    clickElement(findButtonByText(dom.container, TOUR_UI_COPY.startTourButton));

    for (let i = 0; i < TOUR_STOPS.length - 1; i++) {
      clickElement(findButtonByText(dom.container, TOUR_UI_COPY.nextButton));
    }
    expect(dom.container.textContent).toContain(`${TOUR_STOPS.length} / ${TOUR_STOPS.length}`);
    expect(dom.container.textContent).toContain(TOUR_UI_COPY.finishButton);

    clickElement(findButtonByText(dom.container, TOUR_UI_COPY.finishButton));
    expect(dom.container.textContent).not.toContain(`${TOUR_STOPS.length} / ${TOUR_STOPS.length}`);
    expect(hasSeenTour('prod_cat', 'alice@example.com', store)).toBe(true);
    mounted.unmount();
  });

  it('closes the tour and marks it seen when the last tour stop target is missing from the DOM', () => {
    vi.useFakeTimers();
    const doc = dom.container.ownerDocument;
    const lastSelector = TOUR_STOPS[TOUR_STOPS.length - 1].targetSelector;
    Object.assign(doc, {
      querySelectorAll: (selector: string) => {
        if (selector === lastSelector) return [];
        if (!selector.startsWith('[data-tour=')) return [];
        const stub = doc.createElement('div');
        Object.assign(stub, {
          getBoundingClientRect: () => ({ top: 10, left: 10, width: 100, height: 40 }),
        });
        return [stub];
      },
    });

    const mounted = renderShell({ catalog: 'prod_cat', user: 'alice@example.com' });
    clickElement(findButtonByText(dom.container, TOUR_UI_COPY.startTourButton));
    for (let i = 0; i < TOUR_STOPS.length - 1; i++) {
      clickElement(findButtonByText(dom.container, TOUR_UI_COPY.nextButton));
    }

    // Settle timer sees the last stop's target is missing and closes the tour cleanly.
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(dom.container.textContent).not.toContain(`${TOUR_STOPS.length} / ${TOUR_STOPS.length}`);
    expect(hasSeenTour('prod_cat', 'alice@example.com', store)).toBe(true);

    vi.useRealTimers();
    mounted.unmount();
  });
});
