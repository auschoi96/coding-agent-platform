import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../../lib/test-dom';

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') =>
    function MockUi({
      children,
      className,
      onClick,
      onKeyDown,
      onSelect,
      disabled,
      asChild,
      ...rest
    }: {
      children?: ReactNode;
      className?: string;
      onClick?: (e: unknown) => void;
      onKeyDown?: (e: unknown) => void;
      onSelect?: () => void;
      disabled?: boolean;
      asChild?: boolean;
      [k: string]: unknown;
    }) {
      if (asChild) return <>{children}</>;
      const attrs: Record<string, unknown> = {};
      if (className) attrs.className = className;
      for (const [k, v] of Object.entries(rest)) {
        if (k === 'role' || k === 'title' || k === 'tabIndex' || k.startsWith('aria-') || k.startsWith('data-')) {
          attrs[k] = v;
        }
      }
      if (tag === 'button') {
        return (
          <button type="button" disabled={Boolean(disabled)} onClick={onClick ?? onSelect} {...attrs}>
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span {...attrs}>{children}</span>;
      if (tag === 'table') return <table {...attrs}>{children}</table>;
      if (tag === 'thead') return <thead {...attrs}>{children}</thead>;
      if (tag === 'tbody') return <tbody {...attrs}>{children}</tbody>;
      if (tag === 'tr')
        return (
          <tr onClick={onClick as never} onKeyDown={onKeyDown as never} {...attrs}>
            {children}
          </tr>
        );
      if (tag === 'th') return <th {...attrs}>{children}</th>;
      if (tag === 'td') return <td {...attrs}>{children}</td>;
      return (
        <div onClick={onClick as never} {...attrs}>
          {children}
        </div>
      );
    };

  return {
    Alert: mk('div'),
    AlertDescription: mk('div'),
    AlertTitle: mk('div'),
    Badge: mk('span'),
    Button: mk('button'),
    Card: mk('div'),
    CardContent: mk('div'),
    CardDescription: mk('div'),
    CardHeader: mk('div'),
    CardTitle: mk('div'),
    DropdownMenu: mk('div'),
    DropdownMenuContent: mk('div'),
    DropdownMenuItem: mk('button'),
    DropdownMenuSeparator: () => <hr data-testid="dropdown-separator" />,
    DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Empty: mk('div'),
    EmptyDescription: mk('div'),
    EmptyHeader: mk('div'),
    EmptyTitle: mk('div'),
    Popover: mk('div'),
    PopoverContent: mk('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div role="dialog">{children}</div> : null,
    SheetContent: mk('div'),
    SheetDescription: ({ asChild, children }: { asChild?: boolean; children?: ReactNode }) =>
      asChild ? <>{children}</> : <div>{children}</div>,
    SheetHeader: mk('div'),
    SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) => (
      <h2 className={className}>{children}</h2>
    ),
    Skeleton: mk('div'),
    Table: mk('table'),
    TableBody: mk('tbody'),
    TableCell: mk('td'),
    TableHead: mk('th'),
    TableHeader: mk('thead'),
    TableRow: mk('tr'),
  };
});

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

import { KpiCard, Stat, StatusBadge, Stepper } from '@/components/ui';
import {
  AttentionList,
  Chip,
  EVIDENCE_LEVELS,
  EvidenceChip,
  KitBanner,
  KitStat,
  KitStatStrip,
  KitTableRow,
  MAX_ATTENTION_ITEMS,
  SectionEvidenceHeader,
  SidePanel,
  TableCardShell,
  TableNameCell,
  TableNumericCell,
  TableRowOverflowMenu,
  type AttentionItemData,
} from '@/components/kit/index';

describe('Kit Step 3 shared pieces (§6, §8.1, §8.2)', () => {
  let dom: ReturnType<typeof installTestDom> | null = null;

  afterEach(() => {
    dom?.cleanup();
    dom = null;
  });

  it('Stat / KpiCard: uses <dl> with left rule (no tile), caveat beats comparison, and loading/unknown never render 0 or $0', () => {
    const readyHtml = renderToStaticMarkup(
      <KitStatStrip columns={3}>
        <KitStat
          label="p95 latency"
          value="47.0"
          unit="s"
          comparison="+12% vs prior week"
          caveat="Billing lags about a day."
        />
        <KitStat label="Sessions" value="14" partial caveat="Partial: some harnesses don't report session IDs" />
        <KitStat label="Active developers" value="4" comparison="+1 vs prior week" />
      </KitStatStrip>
    );
    expect(readyHtml).toContain('<dl');
    expect(readyHtml).toContain('border-l border-border');
    expect(readyHtml).toContain('47.0 s');
    // Caveat wins over prior-period comparison (kit §6)
    expect(readyHtml).toContain('Billing lags about a day.');
    expect(readyHtml).not.toContain('+12% vs prior week');
    // Without a caveat, comparison renders
    expect(readyHtml).toContain('+1 vs prior week');
    // Partial shows caution dot
    expect(readyHtml).toContain('bg-warning');

    // Loading state keeps title visible and renders skeleton, NEVER 0
    const loadingHtml = renderToStaticMarkup(
      <KitStat label="Spend per developer-day" value={0} loading comparison="$0.00" />
    );
    expect(loadingHtml).toContain('data-stat-state="loading"');
    expect(loadingHtml).toContain('Spend per developer-day');
    expect(loadingHtml).toContain('aria-label="Loading Spend per developer-day"');
    expect(loadingHtml).not.toContain('$0');

    // Unknown state renders "Unknown" + reason in muted text, NEVER 0 or $0
    const unknownHtml = renderToStaticMarkup(
      <KitStat label="Cost per passed task" value={null} unknown unknownReason="Billing hasn't landed yet." />
    );
    expect(unknownHtml).toContain('data-stat-state="unknown"');
    expect(unknownHtml).toContain('Unknown');
    expect(unknownHtml).toContain('Billing hasn&#x27;t landed yet.');
    expect(unknownHtml).not.toContain('$0');

    // Swapped KpiCard & Stat also use <dl> + left rule and handle loading/unknown safely
    const kpiLoading = renderToStaticMarkup(
      <KpiCard label="Sessions (7d)" value={0} loading source="cap_obs.agent_sessions" />
    );
    expect(kpiLoading).toContain('<dl');
    expect(kpiLoading).toContain('data-stat-state="loading"');
    expect(kpiLoading).toContain('aria-label="Show data source"');

    const statUnknown = renderToStaticMarkup(
      <Stat label="Cost" value={null} unknown unknownReason="No list price configured." />
    );
    expect(statUnknown).toContain('<dl');
    expect(statUnknown).toContain('Unknown');
    expect(statUnknown).toContain('No list price configured.');
  });

  it('Chip, EvidenceChip & SectionEvidenceHeader: pins exact §8.1 labels, formula behind ⓘ, and stale caution dot', () => {
    expect(EVIDENCE_LEVELS).toEqual(['Measured', 'Observed', 'Estimated', 'Partial', 'Unknown']);

    const chipsHtml = renderToStaticMarkup(
      <div>
        <Chip variant="neutral">Claude Code</Chip>
        <Chip variant="outline">Observed</Chip>
        <Chip variant="success">Measured</Chip>
        <Chip variant="caution">Partial</Chip>
        <Chip variant="risk">Regressed</Chip>
        <Chip variant="info">Running</Chip>
        <Chip variant="sample">Sample values</Chip>
        <StatusBadge tone="info">In progress</StatusBadge>
      </div>
    );
    expect(chipsHtml).toContain('h-6');
    expect(chipsHtml).toContain('rounded-full');
    expect(chipsHtml).toContain('border-dashed');
    expect(chipsHtml).toContain('bg-info-subtle text-link border-info-line');
    expect(chipsHtml).toContain('In progress');

    const now = Date.parse('2026-12-04T19:30:00Z');
    const observedHeader = renderToStaticMarkup(
      <SectionEvidenceHeader
        title="Adoption and spend"
        evidence="Observed"
        source="cap_obs.gateway_daily"
        updatedAt="2026-12-04T19:26:00Z"
        now={now}
      />
    );
    expect(observedHeader).toContain('Adoption and spend');
    expect(observedHeader).toContain('Observed');
    expect(observedHeader).toContain('aria-label="Show data source"');
    expect(observedHeader).toContain('Updated 4 min ago');
    expect(observedHeader).toContain('data-stale="false"');

    const estimatedStaleHeader = renderToStaticMarkup(
      <SectionEvidenceHeader
        title="Projected spend"
        evidence="Estimated"
        source="cap_obs.gateway_cost_daily"
        formula="7d daily average x 30"
        updatedAt="2026-12-04T13:30:00Z"
        stale
        now={now}
      />
    );
    expect(estimatedStaleHeader).toContain('Estimated');
    expect(estimatedStaleHeader).toContain('Formula: 7d daily average x 30');
    expect(estimatedStaleHeader).toContain('Updated 6 h ago');
    expect(estimatedStaleHeader).toContain('data-stale="true"');
    expect(estimatedStaleHeader).toContain('bg-warning');

    const partialAndUnknown = renderToStaticMarkup(
      <div>
        <EvidenceChip level="Measured" />
        <EvidenceChip level="Partial" note="codex omits session IDs" />
        <EvidenceChip level="Unknown" note="no rows yet" />
      </div>
    );
    expect(partialAndUnknown).toContain('Measured');
    expect(partialAndUnknown).toContain('Partial: codex omits session IDs');
    expect(partialAndUnknown).toContain('Unknown: no rows yet');
    expect(partialAndUnknown).toContain('text-muted-foreground');
  });

  it('AttentionList: ranks items, shows at most 3 without undercounting total or hiding overflow, and handles loading, empty, and error states', () => {
    expect(MAX_ATTENTION_ITEMS).toBe(3);
    const items: AttentionItemData[] = [
      { id: 'e', severity: 'info', rank: 5, sentence: 'Item five with 5 rows.', linkLabel: 'Open five', to: '/usage' },
      { id: 'd', severity: 'info', rank: 4, sentence: 'Item four with 4 rows.', linkLabel: 'Open four', to: '/usage' },
      {
        id: 'b',
        severity: 'caution',
        rank: 2,
        sentence: 'Item two with 2 flags.',
        linkLabel: 'Review flags',
        to: '/evals',
      },
      {
        id: 'a',
        severity: 'risk',
        rank: 1,
        sentence: 'Item one with 1 error.',
        linkLabel: 'Inspect error',
        to: '/changes',
      },
      {
        id: 'c',
        severity: 'caution',
        rank: 3,
        sentence: 'Item three with 3 runs.',
        linkLabel: 'See runs',
        to: '/evals',
      },
    ];
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AttentionList items={items} overflowTo="/usage?view=fleet" />
      </MemoryRouter>
    );
    // 5 items -> 3 shown, badge shows total (5), and "2 more" link points to /usage?view=fleet (no silent undercount)
    expect(html).toContain('data-testid="attention-count">5<');
    expect(html.indexOf('Item one with 1 error.')).toBeLessThan(html.indexOf('Item two with 2 flags.'));
    expect(html.indexOf('Item two with 2 flags.')).toBeLessThan(html.indexOf('Item three with 3 runs.'));
    expect(html).not.toContain('Item four with 4 rows.');
    expect(html).not.toContain('Item five with 5 rows.');
    expect(html).toContain('data-testid="attention-overflow"');
    expect(html).toContain('href="/usage?view=fleet"');
    expect(html).toContain('2 more');

    const threeHtml = renderToStaticMarkup(
      <MemoryRouter>
        <AttentionList items={items.slice(2)} overflowTo="/usage?view=fleet" />
      </MemoryRouter>
    );
    expect(threeHtml).toContain('data-testid="attention-count">3<');
    expect(threeHtml).not.toContain('data-testid="attention-overflow"');

    const emptyHtml = renderToStaticMarkup(
      <MemoryRouter>
        <AttentionList items={[]} />
      </MemoryRouter>
    );
    expect(emptyHtml).toContain('Nothing needs you right now.');

    const loadingHtml = renderToStaticMarkup(
      <MemoryRouter>
        <AttentionList items={[]} loading />
      </MemoryRouter>
    );
    expect(loadingHtml).toContain('Needs attention');
    expect(loadingHtml).toContain('aria-label="Loading Needs attention"');

    const errorHtml = renderToStaticMarkup(
      <MemoryRouter>
        <AttentionList items={[]} error="Gateway telemetry failed." onRetry={vi.fn()} />
      </MemoryRouter>
    );
    expect(errorHtml).toContain('Gateway telemetry failed.');
    expect(errorHtml).toContain('Retry');

    // R1: unchecked sources suppress "Nothing needs you right now." and show muted "Couldn't check: ..." + Retry
    const uncheckedEmptyHtml = renderToStaticMarkup(
      <MemoryRouter>
        <AttentionList
          items={[]}
          uncheckedLabels={['spend cap', 'approvals (not permitted)']}
          onRetryUnchecked={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(uncheckedEmptyHtml).not.toContain('Nothing needs you right now.');
    expect(uncheckedEmptyHtml).toContain('data-testid="attention-unchecked"');
    expect(uncheckedEmptyHtml).toContain('Couldn&#x27;t check: spend cap, approvals (not permitted)');
    expect(uncheckedEmptyHtml).toContain('Retry');

    // 4c S1: default in-place disclosure expands remaining items without navigating away
    const dom = installTestDom();
    const { unmount } = mountReact(
      <MemoryRouter>
        <AttentionList items={items} />
      </MemoryRouter>,
      dom.container
    );
    try {
      expect(dom.container.textContent).toContain('Item one with 1 error.');
      expect(dom.container.textContent).not.toContain('Item four with 4 rows.');
      expect(dom.container.textContent).toContain('2 more');

      const findTestId = (root: unknown, id: string): Record<string, unknown> | null => {
        if (!root || typeof root !== 'object') return null;
        const n = root as { getAttribute?: (k: string) => string | null; childNodes?: unknown[] };
        if (n.getAttribute?.('data-testid') === id) return root as Record<string, unknown>;
        for (const c of n.childNodes ?? []) {
          const hit = findTestId(c, id);
          if (hit) return hit;
        }
        return null;
      };
      const toggleBtn = findTestId(dom.container, 'attention-overflow-toggle');
      expect(toggleBtn).not.toBeNull();
      // 4c Nit 3: disclosure toggle wires aria-controls to the attention <ul> id
      const controlsId = (toggleBtn as { getAttribute?: (k: string) => string | null }).getAttribute?.('aria-controls');
      expect(controlsId).toBeTruthy();
      const findById = (root: unknown, id: string): boolean => {
        if (!root || typeof root !== 'object') return false;
        const n = root as { getAttribute?: (k: string) => string | null; childNodes?: unknown[] };
        if (n.getAttribute?.('id') === id) return true;
        return (n.childNodes ?? []).some((c) => findById(c, id));
      };
      expect(findById(dom.container, controlsId!)).toBe(true);
      const propsEntry = Object.entries(toggleBtn!).find(([k]) => k.startsWith('__reactProps$'));
      const onClick = (propsEntry?.[1] as { onClick?: () => void } | undefined)?.onClick;
      expect(typeof onClick).toBe('function');
      act(() => {
        onClick!();
      });
      expect(dom.container.textContent).toContain('Item four with 4 rows.');
      expect(dom.container.textContent).toContain('Item five with 5 rows.');
      expect(dom.container.textContent).toContain('Show fewer');
    } finally {
      unmount();
      dom.cleanup();
    }
  });

  it('KitBanner: renders icon, sentence-case bold title (no uppercase), optional single action, and non-collapsible risk', () => {
    const riskHtml = renderToStaticMarkup(
      <KitBanner
        variant="risk"
        title="This plan deletes or replaces 1 resource."
        action={<button type="button">Show the resource</button>}
      >
        Check it before you approve.
      </KitBanner>
    );
    expect(riskHtml).toContain('role="alert"');
    expect(riskHtml).toContain('data-collapsible="false"');
    expect(riskHtml).toContain('bg-destructive-subtle');
    expect(riskHtml).toContain('border-destructive-line');
    expect(riskHtml).toContain('This plan deletes or replaces 1 resource.');
    expect(riskHtml).toContain('Show the resource');
    expect(riskHtml).not.toContain('uppercase');

    const cautionHtml = renderToStaticMarkup(<KitBanner variant="caution" title="You are the only approver." />);
    expect(cautionHtml).toContain('bg-warning-subtle');
    expect(cautionHtml).toContain('You are the only approver.');
  });

  it('Stepper: renders no card, done = navy disc with check, current = Lava ring, later = Gray Lines ring', () => {
    const html = renderToStaticMarkup(
      <Stepper
        steps={[
          { id: 'draft', label: 'Drafted', state: 'done' },
          { id: 'plan', label: 'Planned', state: 'done' },
          { id: 'approve', label: 'Approve', state: 'active' },
          { id: 'apply', label: 'Apply', state: 'pending' },
        ]}
      />
    );
    expect(html).toContain('<ol');
    expect(html).toContain('aria-current="step"');
    // Done = Navy disc
    expect(html).toMatch(/data-step-state="done"[^>]*border-primary bg-primary text-primary-foreground/);
    // Current = Lava RING (not filled bg-primary)
    expect(html).toMatch(/data-step-state="active"[^>]*border-brand bg-card text-brand/);
    expect(html).not.toMatch(/data-step-state="active"[^>]*bg-primary/);
    // Later = Gray Lines ring
    expect(html).toMatch(/data-step-state="pending"[^>]*border-border bg-transparent text-muted-foreground/);
  });

  it('SidePanel: renders 440px Sheet with loading/error/empty/destructive-behind-rule and returns focus to triggering row on close', () => {
    const loadingHtml = renderToStaticMarkup(
      <SidePanel open onOpenChange={vi.fn()} title="coding_default" titleMono loading />
    );
    expect(loadingHtml).toContain('sm:w-[440px]');
    expect(loadingHtml).toContain('coding_default');
    expect(loadingHtml).toContain('aria-label="Loading panel details"');

    const emptyHtml = renderToStaticMarkup(
      <SidePanel open onOpenChange={vi.fn()} title="coding_default" empty="No recent runs recorded." />
    );
    expect(emptyHtml).toContain('No recent runs recorded.');

    const errorHtml = renderToStaticMarkup(
      <SidePanel open onOpenChange={vi.fn()} title="coding_default" error="Could not load service." onRetry={vi.fn()} />
    );
    expect(errorHtml).toContain('Could not load service.');
    expect(errorHtml).toContain('Retry');

    const fullHtml = renderToStaticMarkup(
      <SidePanel
        open
        onOpenChange={vi.fn()}
        title="coding_default"
        titleMono
        statusChip={<Chip variant="success">Live</Chip>}
        subtitle="Listed for Claude Code"
        primaryAction={<button type="button">Measure a change to this model</button>}
        secondaryActions={<button type="button">Roll back to an earlier version</button>}
        destructiveSection={{
          title: 'Kill switch',
          description: 'Blocks every call to this service until you restore it.',
          actionLabel: 'Turn off',
          onAction: vi.fn(),
        }}
      >
        <div>Routing facts</div>
      </SidePanel>
    );
    expect(fullHtml).toContain('data-testid="side-panel-actions"');
    expect(fullHtml).toContain('data-testid="side-panel-destructive"');
    expect(fullHtml).toContain('border-t border-rule');
    expect(fullHtml).toContain('Turn off');

    // Interactive real-DOM focus return test: closing the SidePanel restores focus to a real connected <tr>.
    dom = installTestDom();
    const triggerRow = dom.document.createElement('tr');
    dom.container.appendChild(triggerRow);
    expect(triggerRow.isConnected).toBe(true);
    const panelContainer = dom.document.createElement('div');
    dom.container.appendChild(panelContainer);

    const mounted = mountReact(
      <SidePanel open onOpenChange={vi.fn()} returnFocusTo={triggerRow} title="Run 101">
        <div>Details</div>
      </SidePanel>,
      panelContainer
    );
    dom.document.activeElement = null;
    act(() => {
      mounted.rerender(
        <SidePanel open={false} onOpenChange={vi.fn()} returnFocusTo={triggerRow} title="Run 101">
          <div>Details</div>
        </SidePanel>
      );
    });
    expect(dom.document.activeElement).toBe(triggerRow);
    mounted.unmount();
  });

  it('TableConventions: renders overflow-x-auto card, handles loading/empty/unknown without 0, guards child keydown (S1), and overflow menu stops row click propagation', () => {
    const shellEmpty = renderToStaticMarkup(
      <TableCardShell
        title="Model services"
        empty
        emptyMessage="No model services configured yet."
        emptyAction={<button type="button">Add model</button>}
      >
        <table />
      </TableCardShell>
    );
    expect(shellEmpty).toContain('No model services configured yet.');
    expect(shellEmpty).toContain('Add model');

    const shellLoading = renderToStaticMarkup(
      <TableCardShell title="Model services" loading>
        <table />
      </TableCardShell>
    );
    expect(shellLoading).toContain('aria-label="Loading table"');

    const onOpenDetail = vi.fn();
    const onInspect = vi.fn();
    const tableElement = (
      <TableCardShell title="Recent runs">
        <table>
          <tbody>
            <KitTableRow onOpenDetail={onOpenDetail}>
              <td>
                <a href="https://example.invalid/run/1" data-testid="child-run-link">
                  101
                </a>
              </td>
              <TableNameCell name="coding_default" secondary="sonnet, then fallback" mono />
              <TableNumericCell value={null} unknown />
              <TableNumericCell loading />
              <td>
                <TableRowOverflowMenu
                  rowLabel="coding_default"
                  actions={[
                    { id: 'inspect', label: 'Inspect details', onSelect: onInspect },
                    { id: 'kill', label: 'Turn off', onSelect: vi.fn(), destructive: true },
                  ]}
                />
              </td>
            </KitTableRow>
          </tbody>
        </table>
      </TableCardShell>
    );

    const staticTableHtml = renderToStaticMarkup(tableElement);
    expect(staticTableHtml).toContain('overflow-x-auto');
    expect(staticTableHtml).toContain('Unknown');
    expect(staticTableHtml).toContain('aria-label="Loading value"');
    expect(staticTableHtml).toContain('data-testid="dropdown-separator"');

    // Interactive click propagation & S1 keydown target guard test using MiniElement tree + React props
    type TreeNode = {
      tagName?: string;
      childNodes?: ReadonlyArray<unknown>;
      getAttribute?: (name: string) => string | null;
    };
    const isTreeNode = (v: unknown): v is TreeNode => typeof v === 'object' && v !== null;
    const findNode = (root: unknown, pred: (el: TreeNode) => boolean): TreeNode | null => {
      if (!isTreeNode(root)) return null;
      if (pred(root)) return root;
      for (const child of root.childNodes ?? []) {
        const hit = findNode(child, pred);
        if (hit) return hit;
      }
      return null;
    };
    const reactPropsOf = (el: TreeNode): { onClick?: (e: unknown) => void; onKeyDown?: (e: unknown) => void } => {
      const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
      return entry ? (entry[1] as { onClick?: (e: unknown) => void; onKeyDown?: (e: unknown) => void }) : {};
    };

    dom = installTestDom();
    const mounted = mountReact(tableElement, dom.container);

    // Clicking the overflow trigger calls stopPropagation() and must NOT open the row detail handler
    const overflowBtn = findNode(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'row-overflow-coding_default'
    );
    const childLink = findNode(dom.container, (el) => el.getAttribute?.('data-testid') === 'child-run-link');
    expect(overflowBtn).not.toBeNull();
    expect(childLink).not.toBeNull();

    const stopPropagation = vi.fn();
    act(() => {
      reactPropsOf(overflowBtn!).onClick?.({ stopPropagation });
    });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onOpenDetail).not.toHaveBeenCalled();

    const row = findNode(dom.container, (el) => el.tagName === 'TR');
    expect(row).not.toBeNull();

    // S1: Enter on child <a> link or Enter/Space on child overflow button must NOT open row panel or call preventDefault
    const linkPrevent = vi.fn();
    act(() => {
      reactPropsOf(row!).onKeyDown?.({
        key: 'Enter',
        target: childLink,
        currentTarget: row,
        preventDefault: linkPrevent,
      });
    });
    expect(linkPrevent).not.toHaveBeenCalled();
    expect(onOpenDetail).not.toHaveBeenCalled();

    const btnPrevent = vi.fn();
    act(() => {
      reactPropsOf(row!).onKeyDown?.({
        key: ' ',
        target: overflowBtn,
        currentTarget: row,
        preventDefault: btnPrevent,
      });
    });
    expect(btnPrevent).not.toHaveBeenCalled();
    expect(onOpenDetail).not.toHaveBeenCalled();

    // Clicking the row or pressing Enter/Space directly on the row (target === currentTarget) opens the SidePanel
    act(() => {
      reactPropsOf(row!).onClick?.({ currentTarget: row });
    });
    expect(onOpenDetail).toHaveBeenCalledTimes(1);
    const rowPrevent = vi.fn();
    act(() => {
      reactPropsOf(row!).onKeyDown?.({
        key: 'Enter',
        target: row,
        currentTarget: row,
        preventDefault: rowPrevent,
      });
    });
    expect(rowPrevent).toHaveBeenCalledTimes(1);
    expect(onOpenDetail).toHaveBeenCalledTimes(2);
    mounted.unmount();
  });
});
