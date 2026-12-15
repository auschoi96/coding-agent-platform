import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children }: { children?: ReactNode; [k: string]: unknown }) {
      const Tag = tag;
      return <Tag>{children}</Tag>;
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Card: passthrough('div'),
    CardAction: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardFooter: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Checkbox: passthrough('span'),
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
    DialogContent: passthrough('div'),
    DialogDescription: passthrough('div'),
    DialogFooter: passthrough('div'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('div'),
    DropdownMenu: passthrough('div'),
    DropdownMenuContent: passthrough('div'),
    DropdownMenuItem: passthrough('button'),
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Input: passthrough('span'),
    Label: passthrough('span'),
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Select: passthrough('div'),
    SelectContent: passthrough('div'),
    SelectItem: passthrough('div'),
    SelectTrigger: passthrough('div'),
    SelectValue: passthrough('span'),
    Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
    SheetContent: passthrough('div'),
    SheetDescription: ({ asChild, children }: { asChild?: boolean; children?: ReactNode }) =>
      asChild ? <>{children}</> : <div>{children}</div>,
    SheetHeader: passthrough('div'),
    SheetTitle: passthrough('div'),
    Skeleton: passthrough('div'),
    Table: passthrough('table'),
    TableBody: passthrough('tbody'),
    TableCell: passthrough('td'),
    TableHead: passthrough('th'),
    TableHeader: passthrough('thead'),
    TableRow: passthrough('tr'),
    Textarea: passthrough('span'),
    Tooltip: passthrough('div'),
    TooltipContent: passthrough('div'),
    TooltipProvider: passthrough('div'),
    TooltipTrigger: passthrough('div'),
    useAnalyticsQuery: () => ({ data: [], loading: false, error: null }),
  };
});

vi.mock('@/lib/kit', () => ({
  useKit: () => ({ catalog: 'cap_cat', user: 'alice@example.com' }),
  useCatalogParams: () => ({ catalog: 'cap_cat' }),
  useJson: (path: string) => {
    if (path === '/api/cc/config') {
      return {
        loading: false,
        error: null,
        data: {
          updateTime: '2026-11-30T00:00:00Z',
          defaultAgent: 'CODING_AGENT_CLAUDE_CODE',
          agents: [
            {
              agent: 'CODING_AGENT_CLAUDE_CODE',
              source: 'model_services',
              models: ['cap_cat.cap_gateway.coding_default'],
              defaults: { default_model: 'cap_cat.cap_gateway.coding_default' },
              location: null,
            },
          ],
          mcpServers: [],
          skills: [],
          otherFields: [],
        },
      };
    }
    if (path === '/api/cc/model-services') {
      return {
        loading: false,
        error: null,
        data: {
          principals: {},
          services: [
            {
              name: 'cap_cat.cap_gateway.coding_default',
              owner: 'cap-owners',
              destinations: ['system.ai.databricks-claude-sonnet-5-5'],
              fallbacks: [],
              apiTypes: ['anthropic/v1/messages'],
              rateLimits: [],
              callers: [{ principal: 'alice@example.com', privilege: 'EXECUTE', inheritedFrom: null }],
              error: null,
            },
          ],
        },
      };
    }
    return { loading: false, error: null, data: null };
  },
}));

import { ModelsPage } from '@/pages/Models';

describe('Models page (Catalog Kit §9.3) quick-edit actions', () => {
  it('renders merged Model services table with Add model and overflow actions on Models tab, plus per-harness Edit models/Edit settings and Edit model access under Policy', () => {
    const modelsHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/parts']}>
        <ModelsPage />
      </MemoryRouter>
    );
    expect(modelsHtml).toContain('Add model');
    expect(modelsHtml).toContain('Model services');
    expect(modelsHtml).toContain('Measure a change to this model');
    expect(modelsHtml).toContain('Roll back to an earlier version');
    expect(modelsHtml).toContain('Turn off');

    const policyHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/parts?tab=harnesses']}>
        <ModelsPage />
      </MemoryRouter>
    );
    expect(policyHtml).toContain('Edit models');
    expect(policyHtml).toContain('Edit settings');
    expect(policyHtml).not.toContain('Edit harness settings');
    expect(policyHtml).toContain('Edit model access');
    expect(policyHtml).toContain('Offer system.ai model');
    expect(policyHtml).not.toContain('·');
  });
});
