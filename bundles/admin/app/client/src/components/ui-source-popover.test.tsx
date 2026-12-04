import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const capturedCardClasses: string[] = [];

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: 'div' | 'span' | 'button', slot?: string) =>
    function MockUi({
      children,
      className,
      ...rest
    }: {
      children?: ReactNode;
      className?: string;
      [k: string]: unknown;
    }) {
      if (slot === 'card' && typeof className === 'string') {
        capturedCardClasses.push(className);
      }
      const attrs: Record<string, unknown> = {};
      if (className) attrs.className = className;
      if (slot) attrs['data-mock-slot'] = slot;
      for (const [k, v] of Object.entries(rest)) {
        if (k === 'role' || k.startsWith('aria-') || k.startsWith('data-')) attrs[k] = v;
      }
      if (tag === 'button') return <button {...attrs}>{children}</button>;
      if (tag === 'span') return <span {...attrs}>{children}</span>;
      return <div {...attrs}>{children}</div>;
    };
  return {
    Alert: mk('div'),
    AlertDescription: mk('div'),
    AlertTitle: mk('div'),
    Badge: mk('span'),
    Button: mk('button'),
    Card: mk('div', 'card'),
    CardContent: mk('div'),
    CardDescription: mk('div'),
    CardHeader: mk('div'),
    CardTitle: mk('div'),
    Empty: mk('div'),
    EmptyDescription: mk('div'),
    EmptyHeader: mk('div'),
    EmptyTitle: mk('div'),
    Popover: mk('div', 'popover'),
    PopoverContent: mk('div', 'popover-content'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Skeleton: mk('div'),
  };
});

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

import { KpiCard, Panel } from './ui';

describe('F1: Panel & KpiCard Card keeps overflow-hidden and portals source via AppKit Popover', () => {
  it('keeps overflow-hidden on Panel and KpiCard Card and renders Popover with aria-label="Show data source" and Source text', () => {
    capturedCardClasses.length = 0;

    const panelHtml = renderToStaticMarkup(
      <Panel title="Adoption" source="cap_obs.gateway_daily">
        <div>body</div>
      </Panel>
    );
    const kpiHtml = renderToStaticMarkup(<KpiCard label="Active devs" value="12" source="cap_obs.agent_sessions" />);

    expect(capturedCardClasses).toHaveLength(2);
    for (const cls of capturedCardClasses) {
      expect(cls).toContain('overflow-hidden');
      expect(cls).not.toContain('overflow-visible');
    }

    // Both render portal-backed Popover with keyboard-accessible native button trigger and exact Source text
    for (const [html, src] of [
      [panelHtml, 'cap_obs.gateway_daily'],
      [kpiHtml, 'cap_obs.agent_sessions'],
    ] as const) {
      expect(html).toContain('data-mock-slot="popover"');
      expect(html).toContain('data-mock-slot="popover-content"');
      expect(html).toContain('<button type="button"');
      expect(html).toContain('aria-label="Show data source"');
      expect(html).toContain(`Source: ${src}`);
      expect(html).not.toContain('<details');
    }
  });
});
