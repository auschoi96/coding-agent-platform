import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HarborExamples } from '@/components/HarborExamples';
import { installTestDom, mountReact } from '../lib/test-dom';

vi.mock('@databricks/appkit-ui/react', () => ({
  Button: 'button',
  Card: 'div',
  Empty: 'div',
  EmptyTitle: 'div',
  Input: 'input',
}));

const sources = [
  ['Skill2Env', 'skill2env/datasets/skill2env', 'required input file', 'verified copy'],
  ['SkillsBench', 'benchflow/datasets/skillsbench', 'amended SEC filing', 'answer key'],
  ['Atlas Finance', 'handshake-ai/datasets/atlas-finance', 'reversed payment', 'ledger'],
  ['DABstep', 'adyen/datasets/dabstep', 'retries', 'hand count'],
  ['HIL-Bench SQL Ask Human', 'scale-ai/datasets/hil-bench-sql-ask-human', 'sales invoiced in May', 'approved answers'],
  ['BIRD Mini-Dev', 'birdsql/datasets/bird-mini-dev', 'multiple line items', 'hand-checked list'],
  ['Terminal-Bench', 'terminal-bench/datasets/terminal-bench', 'shared phone number', 'false merges'],
];

let dom: ReturnType<typeof installTestDom>;
let app: ReturnType<typeof mountReact>;
const onAdapt = vi.fn<(prompt: string) => void>();
const request = vi.fn<typeof fetch>();

type Element = typeof dom.container;
function elements(tag: string, root = dom.container): Element[] {
  return root.childNodes.flatMap((child) => {
    if (child.nodeType !== 1) return [];
    const node = child as Element;
    return [...(node.tagName === tag ? [node] : []), ...elements(tag, node)];
  });
}

function control(tag: string) {
  const nodes = elements(tag);
  expect(nodes).toHaveLength(1);
  const key = Object.keys(nodes[0]).find((name) => name.startsWith('__reactProps$'))!;
  return Reflect.get(nodes[0], key) as {
    onClick: () => void;
    onChange: (event: { target: { value: string } }) => void;
  };
}

function search(value: string) {
  act(() => control('INPUT').onChange({ target: { value } }));
}

beforeEach(() => {
  vi.stubGlobal('fetch', request);
  dom = installTestDom();
  app = mountReact(<HarborExamples onAdapt={onAdapt} />, dom.container);
});

afterEach(() => {
  app.unmount();
  dom.cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('Harbor examples', () => {
  it('labels the public references and keeps their source links separate from Studio', () => {
    expect(dom.container.textContent).toContain('Public references only');
    expect(dom.container.textContent).toContain('Nothing is sent, imported or run');
    expect(dom.container.textContent).toContain('External judge');
    const links = elements('A');
    expect(links).toHaveLength(sources.length);
    expect(elements('DETAILS')).toHaveLength(sources.length);
    for (const details of elements('DETAILS')) {
      expect(details.textContent).toContain('Counterexample');
      expect(details.textContent).toContain('Held-out case');
      expect(details.textContent).toMatch(/v\d+\.\d+\.\d+/);
      expect(elements('LI', details)).toHaveLength(2);
    }
    for (const [title, path] of sources) {
      const link = links.find((node) => node.textContent === title);
      expect(link?.getAttribute('href')).toBe(`https://hub.harborframework.com/orgs/${path}`);
      expect(link?.getAttribute('target')).toBe('_blank');
      expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    }
    expect(onAdapt).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('filters by task, topic and metric and recovers from an empty search', () => {
    expect(elements('INPUT')[0].getAttribute('aria-label')).toBe('Search Harbor examples');
    search('  sQl  ');
    expect(elements('A').map((link) => link.textContent)).toEqual(['HIL-Bench SQL Ask Human', 'BIRD Mini-Dev']);
    search('ANALYSIS  retries  percentage');
    expect(elements('A').map((link) => link.textContent)).toEqual(['DABstep']);
    search('no matching benchmark');
    expect(elements('A')).toHaveLength(0);
    expect(dom.container.textContent).toContain('No examples match');
    expect(elements('BUTTON')[0].textContent).toBe('Clear search');
    act(() => control('BUTTON').onClick());
    expect(elements('INPUT')[0].value).toBe('');
    expect(dom.document.activeElement).toBe(elements('INPUT')[0]);
    expect(elements('A')).toHaveLength(sources.length);
    expect(onAdapt).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(sources)('proposes a local benchmark for %s only on request', (title, _path, counterexample, check) => {
    search(title);
    const button = elements('BUTTON')[0];
    expect(button.getAttribute('type')).toBe('button');
    expect(button.getAttribute('aria-label')).toBe(`Adapt in Studio using ${title}`);
    expect(onAdapt).not.toHaveBeenCalled();
    act(() => control('BUTTON').onClick());
    expect(onAdapt).toHaveBeenCalledTimes(1);
    const [prompt] = onAdapt.mock.calls[0];
    expect(prompt).toContain(title);
    expect(prompt).toContain(elements('H3')[0].textContent);
    expect(dom.container.textContent).toContain(counterexample);
    expect(dom.container.textContent).toContain(check);
    expect(prompt).toContain('missing evidence as unknown');
    expect(prompt.length).toBeLessThan(260);
    expect(prompt).toContain(elements('DD').at(-1)!.textContent);
    expect(prompt).not.toMatch(/https?|[;:]/);
    expect(request).not.toHaveBeenCalled();
  });
});
