import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: 'div' | 'span' | 'button') =>
    function MockUi({
      children,
      className,
      onClick,
      disabled,
      ...rest
    }: {
      children?: ReactNode;
      className?: string;
      onClick?: () => void;
      disabled?: boolean;
      [k: string]: unknown;
    }) {
      const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
      if (tag === 'span')
        return (
          <span className={className} data-testid={testId}>
            {children}
          </span>
        );
      if (tag === 'button') {
        return (
          <button type="button" className={className} data-testid={testId} disabled={disabled} onClick={onClick}>
            {children}
          </button>
        );
      }
      return (
        <div className={className} data-testid={testId}>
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
  };
});

import { formatFallbackCompatibilityAckLabel, type FoundationModelOption } from '@app/shared/parts-types';
import { AddModelServiceForm } from '@/components/AddModelServiceForm';

type DomLike = {
  nodeType?: number;
  tagName?: string;
  childNodes?: Iterable<DomLike> | ArrayLike<DomLike>;
  children?: Iterable<DomLike> | ArrayLike<DomLike>;
  textContent?: string | null;
  value?: string;
  getAttribute?: (name: string) => string | null;
};

function findElements(root: DomLike, pred: (el: DomLike) => boolean): DomLike[] {
  const out: DomLike[] = [];
  const walk = (node: DomLike) => {
    if (pred(node)) out.push(node);
    const kids = node.childNodes ?? node.children;
    if (kids) {
      for (const child of Array.from(kids)) walk(child);
    }
  };
  walk(root);
  return out;
}

function getReactProps(el: DomLike): Record<string, unknown> {
  const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
  return (entry?.[1] as Record<string, unknown> | undefined) ?? {};
}

function changeValue(el: DomLike, value: string) {
  act(() => {
    const props = getReactProps(el);
    (props.onChange as ((e: unknown) => void) | undefined)?.({ target: { value } });
  });
}

function clickEl(el: DomLike) {
  act(() => {
    const props = getReactProps(el);
    (props.onClick as (() => void) | undefined)?.();
  });
}

function findButton(root: DomLike, labelPart: string): DomLike {
  const match = findElements(root, (el) => el.tagName === 'BUTTON' && (el.textContent ?? '').includes(labelPart))[0];
  if (!match) throw new Error(`Button containing "${labelPart}" not found`);
  return match;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const V3_OPTIONS: FoundationModelOption[] = [
  {
    fqn: 'system.ai.gpt-6-1-sol',
    shortName: 'gpt-6-1-sol',
    apiTypes: ['OPENAI_RESPONSES'],
    destinationModel: null,
    source: 'v3_model_services',
  },
  {
    fqn: 'system.ai.claude-sonnet-5-5',
    shortName: 'claude-sonnet-5-5',
    apiTypes: ['ANTHROPIC_MESSAGES'],
    destinationModel: null,
    source: 'v3_model_services',
  },
  {
    fqn: 'system.ai.claude-opus-5-5',
    shortName: 'claude-opus-5-5',
    apiTypes: ['ANTHROPIC_MESSAGES'],
    destinationModel: null,
    source: 'v3_model_services',
  },
];

describe('AddModelServiceForm v3 dropdown & destination resolution', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    vi.unstubAllGlobals();
  });

  it('renders v3 selects by default (Claude first, NO databricks- prefix in any option), resolves on select, names picked models in fallback warning, and sends resolved destination models', async () => {
    const dom = installTestDom();
    cleanups.push(dom.cleanup);

    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init });
      if (url === '/api/cc/parts/resolve-model?service=system.ai.claude-opus-5-5') {
        return Promise.resolve(
          jsonResponse({
            resolved: true,
            service: 'system.ai.claude-opus-5-5',
            destinationModel: 'system.ai.databricks-claude-opus-5-5',
            apiTypes: ['ANTHROPIC_MESSAGES'],
          })
        );
      }
      if (url === '/api/cc/parts/resolve-model?service=system.ai.claude-sonnet-5-5') {
        return Promise.resolve(
          jsonResponse({
            resolved: true,
            service: 'system.ai.claude-sonnet-5-5',
            destinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            apiTypes: ['ANTHROPIC_MESSAGES'],
          })
        );
      }
      if (url === '/api/cc/draft/quick-preview') {
        return Promise.resolve(
          jsonResponse({ proposalToken: 'tok-1', action: 'add_model_service', changeId: 'chg-1' })
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    vi.stubGlobal('fetch', mockFetch);

    const onSigned = vi.fn();
    const mounted = mountReact(
      <AddModelServiceForm
        embedded
        existingServiceNames={['coding_default']}
        foundationModels={V3_OPTIONS}
        foundationModelsSource="v3_model_services"
        foundationModelsFallbackReason={null}
        onSignedProposal={onSigned}
      />,
      dom.container
    );
    cleanups.push(mounted.unmount);

    const root: DomLike = dom.container;
    const primarySelect = findElements(
      root,
      (el) => el.tagName === 'SELECT' && el.getAttribute?.('aria-label') === 'Primary model picker'
    )[0];
    const fallbackSelect = findElements(
      root,
      (el) => el.tagName === 'SELECT' && el.getAttribute?.('aria-label') === 'Fallback model picker'
    )[0];
    expect(primarySelect).toBeDefined();
    expect(fallbackSelect).toBeDefined();
    expect(findButton(root, 'Type a model FQN instead')).toBeDefined();

    // Verify option labels: Claude first, NO databricks- prefix anywhere!
    const primaryOptionTexts = findElements(primarySelect, (el) => el.tagName === 'OPTION').map(
      (o) => o.textContent ?? ''
    );
    expect(primaryOptionTexts).toEqual([
      'Select primary system.ai model…',
      'system.ai.claude-opus-5-5',
      'system.ai.claude-sonnet-5-5',
      'system.ai.gpt-6-1-sol',
    ]);
    expect(primaryOptionTexts.some((t) => t.includes('databricks-'))).toBe(false);

    const svcInput = findElements(
      root,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'New model service name'
    )[0];
    changeValue(svcInput, 'coding_opus');

    // Select primary and fallback -> triggers one get-model-service resolution each
    await act(async () => {
      changeValue(primarySelect, 'system.ai.claude-opus-5-5');
      await Promise.resolve();
    });
    await act(async () => {
      changeValue(fallbackSelect, 'system.ai.claude-sonnet-5-5');
      await Promise.resolve();
    });

    expect(fetchCalls.map((c) => c.url)).toEqual([
      '/api/cc/parts/resolve-model?service=system.ai.claude-opus-5-5',
      '/api/cc/parts/resolve-model?service=system.ai.claude-sonnet-5-5',
    ]);

    // Fallback compatibility warning MUST name the exact v3 models the user picked
    expect(root.textContent).toContain(
      formatFallbackCompatibilityAckLabel('system.ai.claude-sonnet-5-5', 'system.ai.claude-opus-5-5')
    );

    // Check fallback ack checkbox and click Preview
    const ackBox = findElements(
      root,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'Fallback compatibility acknowledgement'
    )[0];
    act(() => {
      (getReactProps(ackBox).onChange as (e: unknown) => void)({ target: { checked: true } });
    });

    await act(async () => {
      clickEl(findButton(root, 'Preview & open confirm card'));
      await Promise.resolve();
    });

    expect(root.textContent).toContain(
      "Leave unticked to measure it in evals without adding it to developers' model picker."
    );
    expect(root.textContent).toContain('Anyone in model_service_users can still call it by its full name.');
    expect(root.textContent).toContain("eval-only: not in developers' model picker");

    const previewCall = fetchCalls.find((c) => c.url === '/api/cc/draft/quick-preview');
    expect(previewCall).toBeDefined();
    const previewBody = typeof previewCall!.init?.body === 'string' ? previewCall!.init.body : '{}';
    expect(JSON.parse(previewBody)).toMatchObject({
      kind: 'add_model_service',
      serviceName: 'coding_opus',
      primaryModel: 'system.ai.databricks-claude-opus-5-5',
      fallbackModel: 'system.ai.databricks-claude-sonnet-5-5',
      acknowledgedFallbackCompatibility: true,
      addToClaudeModels: false,
      addToCodexModels: false,
    });
    expect(onSigned).toHaveBeenCalledTimes(1);
  });

  it('fails closed when destination resolution returns an error and keeps Preview disabled', async () => {
    const dom = installTestDom();
    cleanups.push(dom.cleanup);

    const mockFetch: typeof fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse(
          { error: 'Could not look up Unity Gateway model service "system.ai.claude-opus-5-5": 404 not found' },
          404
        )
      )
    );
    vi.stubGlobal('fetch', mockFetch);

    const mounted = mountReact(
      <AddModelServiceForm
        embedded
        existingServiceNames={['coding_default']}
        foundationModels={V3_OPTIONS}
        foundationModelsSource="v3_model_services"
        foundationModelsFallbackReason={null}
        onSignedProposal={vi.fn()}
      />,
      dom.container
    );
    cleanups.push(mounted.unmount);

    const root: DomLike = dom.container;
    const svcInput = findElements(
      root,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'New model service name'
    )[0];
    const primarySelect = findElements(
      root,
      (el) => el.tagName === 'SELECT' && el.getAttribute?.('aria-label') === 'Primary model picker'
    )[0];

    changeValue(svcInput, 'coding_opus');
    await act(async () => {
      changeValue(primarySelect, 'system.ai.claude-opus-5-5');
      await Promise.resolve();
    });

    expect(root.textContent).toContain('404 not found');
    const previewBtn = findButton(root, 'Preview & open confirm card');
    expect(Boolean(getReactProps(previewBtn).disabled)).toBe(true);
  });

  it('shows visible fallback reason in registered-models fallback mode and offers one-click fix when manual v3 FQN is refused at preview', async () => {
    const dom = installTestDom();
    cleanups.push(dom.cleanup);

    const mockFetch: typeof fetch = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/cc/draft/quick-preview') {
        return Promise.resolve(
          jsonResponse(
            {
              error:
                '`system.ai.claude-opus-5-5` is a Unity Gateway service, not a model; use `system.ai.databricks-claude-opus-5-5`.',
              nextAction: 'Use system.ai.databricks-claude-opus-5-5 as the primary model.',
              suggestedModel: {
                field: 'primary',
                service: 'system.ai.claude-opus-5-5',
                destinationModel: 'system.ai.databricks-claude-opus-5-5',
              },
            },
            400
          )
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    vi.stubGlobal('fetch', mockFetch);

    const fallbackOptions: FoundationModelOption[] = [
      {
        fqn: 'system.ai.claude-opus-5-5',
        shortName: 'claude-opus-5-5',
        apiTypes: [],
        destinationModel: 'system.ai.databricks-claude-opus-5-5',
        source: 'registered_models',
      },
    ];
    const mounted = mountReact(
      <AddModelServiceForm
        embedded
        existingServiceNames={['coding_default']}
        foundationModels={fallbackOptions}
        foundationModelsSource="registered_models"
        foundationModelsFallbackReason="Live system.ai v3 model services listing failed (403); showing Unity Catalog registered models in system.ai instead."
        onSignedProposal={vi.fn()}
      />,
      dom.container
    );
    cleanups.push(mounted.unmount);

    const root: DomLike = dom.container;
    expect(root.textContent).toContain('Using Unity Catalog registered-models fallback list');
    expect(root.textContent).toContain('showing Unity Catalog registered models in system.ai instead');

    // Toggle to manual FQN mode -> placeholder uses v3 name (no databricks-)
    clickEl(findButton(root, 'Type a model FQN instead'));
    const primaryInput = findElements(
      root,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'Primary model FQN'
    )[0];
    expect(primaryInput.getAttribute?.('placeholder')).toBe('system.ai.claude-sonnet-5-5');

    const svcInput = findElements(
      root,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'New model service name'
    )[0];
    changeValue(svcInput, 'coding_opus');
    changeValue(primaryInput, 'system.ai.claude-opus-5-5');

    await act(async () => {
      clickEl(findButton(root, 'Preview & open confirm card'));
      await Promise.resolve();
    });

    expect(root.textContent).toContain('is a Unity Gateway service, not a model');
    const fixBtn = findButton(root, 'Use system.ai.databricks-claude-opus-5-5');
    clickEl(fixBtn);

    const updatedPrimary = findElements(
      root,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'Primary model FQN'
    )[0];
    expect(getReactProps(updatedPrimary).value).toBe('system.ai.databricks-claude-opus-5-5');
  });
});
