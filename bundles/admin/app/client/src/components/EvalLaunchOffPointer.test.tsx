import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/js', () => ({ sql: { string: (v: string) => v } }));
vi.mock('@databricks/appkit-ui/react', () => ({
  useAnalyticsQuery: vi.fn(),
  Button: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void; [k: string]: unknown }) => (
    <button
      type="button"
      data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
      onClick={onClick}
    >
      {children}
    </button>
  ),
}));

import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { EvalLaunchOffPointer } from '@/components/EvalLaunchOffPointer';
import { AssistantAvailabilityProvider, resetAssistantAvailabilityCache } from '@/lib/assistant-availability';
import { installTestDom, mountReact } from '@/lib/test-dom';
import { EVAL_LAUNCH_OFF_COPY } from '../../../shared/tour-content';

type Node = { childNodes?: unknown[]; textContent?: string | null; getAttribute?: (k: string) => string | null };

function byTestId(root: Node, id: string): Node | null {
  if (root.getAttribute?.('data-testid') === id) return root;
  for (const c of root.childNodes ?? []) {
    const hit = c && typeof c === 'object' ? byTestId(c as Node, id) : null;
    if (hit) return hit;
  }
  return null;
}

function click(el: Node | null): void {
  const entry = el ? Object.entries(el).find(([k]) => k.startsWith('__reactProps$')) : undefined;
  const props = entry?.[1] as { onClick?: () => void } | undefined;
  expect(typeof props?.onClick).toBe('function');
  act(() => props!.onClick!());
}

describe('EvalLaunchOffPointer', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    resetAssistantAvailabilityCache();
    dom = installTestDom();
  });

  afterEach(() => {
    resetAssistantAvailabilityCache();
    dom.cleanup();
  });

  it('always shows the manual way, and hides the assistant link when the assistant is unavailable', () => {
    const mounted = mountReact(
      <AssistantAvailabilityProvider initialStatus="unavailable">
        <EvalLaunchOffPointer />
      </AssistantAvailabilityProvider>,
      dom.container
    );
    const text = dom.container.textContent ?? '';
    expect(text).toContain('bundles.admin.allow_eval_launch');
    expect(byTestId(dom.container as unknown as Node, 'eval-launch-off-manual')?.textContent).toContain(
      'cap-draft-change'
    );
    expect(text).toContain('kit-admin');
    expect(text).toContain('docs/admin-playbook.md');
    expect(text).toContain('$25 a launch, $30 a day');
    expect(byTestId(dom.container as unknown as Node, 'eval-launch-off-ask-assistant')).toBeNull();
    mounted.unmount();
  });

  it('opens the assistant with a prompt naming allow_eval_launch, and never sends it', () => {
    const prompts: string[] = [];
    const listener = (e: Event) => prompts.push((e as CustomEvent<{ prompt: string }>).detail.prompt);
    window.addEventListener(CAP_OPEN_ASSISTANT_EVENT, listener);
    const before = vi.fn();
    const mounted = mountReact(
      <AssistantAvailabilityProvider initialStatus="available">
        <EvalLaunchOffPointer onBeforeOpenAssistant={before} />
      </AssistantAvailabilityProvider>,
      dom.container
    );
    expect(byTestId(dom.container as unknown as Node, 'eval-launch-off-manual')).not.toBeNull();
    const ask = byTestId(dom.container as unknown as Node, 'eval-launch-off-ask-assistant');
    expect(ask?.textContent).toContain(EVAL_LAUNCH_OFF_COPY.assistantLabel);
    click(ask);
    expect(before).toHaveBeenCalledTimes(1);
    expect(prompts).toEqual([EVAL_LAUNCH_OFF_COPY.assistantPrompt]);
    expect(prompts[0]).toContain('bundles.admin.allow_eval_launch');
    window.removeEventListener(CAP_OPEN_ASSISTANT_EVENT, listener);
    mounted.unmount();
  });
});
