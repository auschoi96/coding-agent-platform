import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RecoverDrafts } from '@/components/studio/RecoverDrafts';
import type { StudySpecRevision } from '@app/shared/study-types';
import { installTestDom, mountReact } from '../../lib/test-dom';

vi.mock('@databricks/appkit-ui/react', () => ({ Button: 'button' }));

const names = ['north', 'south', 'west'];
const study = {
  study_id: 'forecast',
  revision_num: 7,
  claims_matrix: {
    rows: names.map((task_slug) => ({ task_slug, prompt_goal: 'Add quantities.', gating_reward_rule: 'Exact sum.' })),
  },
} as StudySpecRevision;
const instruction = 'Read <img src="x">\nKeep rows\u202e unchanged.';
const files = [
  { path: 'instruction.md', content: instruction },
  { path: 'task.toml', content: 'schema_version = "1.4"' },
  { path: 'environment/base/stock\u200b.csv', content: '10\n-3' },
  { path: 'solution/solve.sh', content: 'reference' },
  { path: 'solution/weak.sh', content: 'weak' },
  { path: 'tests/hidden/checks/test_task.py', content: 'independent' },
  { path: 'tests/metrics.json', content: 'metrics' },
];
function draft(taskSlug: string, digit: string) {
  const stagingId = 'stg-' + digit.repeat(24);
  const ref = { taskSlug, stagingId, taskChecksum: digit.repeat(64) };
  return {
    hint: { taskSlug, stagingId },
    ref,
    preview: { ...ref, studyId: study.study_id, revision: 7, instruction, files },
  };
}
const north = draft('north', '1');
const other = draft('north', '2');
const south = draft('south', '3');
const onReuse = vi.fn();
const onFresh = vi.fn();
const onReload = vi.fn();
let dom: ReturnType<typeof installTestDom>;
let root: ReturnType<typeof mountReact>;
beforeEach(() => {
  dom = installTestDom();
  root = mountReact(<></>, dom.container);
});
afterEach(() => {
  root.unmount();
  dom.cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function show(drafts: { hint: typeof north.hint; preview: unknown }[], incomplete = false) {
  const read = vi.fn((url: string) =>
    Promise.resolve(Response.json(drafts.find((d) => url.endsWith('/' + d.hint.stagingId))?.preview ?? null))
  );
  vi.stubGlobal('fetch', read);
  await act(async () => {
    root.rerender(
      <RecoverDrafts
        study={study}
        missing={names}
        candidates={drafts.map((d) => d.hint)}
        incomplete={incomplete}
        disabled={false}
        notice=""
        onReload={onReload}
        onFresh={onFresh}
        onReuse={onReuse}
      />
    );
    await Promise.resolve();
  });
  expect(onReuse).not.toHaveBeenCalled();
  expect(onFresh).not.toHaveBeenCalled();
  return read;
}

type Node = typeof dom.container;
function elements(tag: string, node = dom.container): Node[] {
  return node.childNodes.flatMap((child) => {
    if (child.nodeType !== 1) return [];
    const el = child as Node;
    return [...(el.tagName === tag ? [el] : []), ...elements(tag, el)];
  });
}
function control(el: Node) {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))!;
  return Object.getOwnPropertyDescriptor(el, key)!.value as {
    checked: boolean;
    onClick: () => void;
    onChange: (event: { currentTarget: { checked: boolean } }) => void;
  };
}
const reuse = () => elements('BUTTON').find((el) => el.getAttribute('data-testid') === 'reuse-saved-tests');
const toggle = (index: number) => {
  const input = control(elements('INPUT')[index]);
  act(() => input.onChange({ currentTarget: { checked: !input.checked } }));
};

it('shows every saved file as escaped text and lists all cases that use model credits before reuse', async () => {
  const read = await show([north, north, south]);
  expect(read).toHaveBeenCalledTimes(2);
  const row = elements('FIELDSET')[0];
  expect(elements('IMG')).toHaveLength(0);
  expect(elements('PRE', row).map((el) => el.textContent)).toEqual([
    'Read <img src="x">\nKeep rows<U+202E> unchanged.',
    ...files.slice(1).map((f) => f.content),
  ]);
  expect(row.textContent).toContain('Fixture environment/base/stock<U+200B>.csv');
  expect(row.textContent).toContain('Independent checks tests/hidden/checks/test_task.py');
  expect(reuse()?.textContent).toBe('Reuse 2 saved tests and draft 1');
  expect(elements('STRONG')[0].textContent).toBe('west');
  toggle(0);
  expect(elements('STRONG')[0].textContent).toBe('north, west');
  expect(onReuse).not.toHaveBeenCalled();
  toggle(0);
  control(reuse()!).onClick();
  expect(onReuse).toHaveBeenCalledExactlyOnceWith([north.ref, south.ref]);
});

it('offers one-click reuse without model calls when each case has a unique match', async () => {
  const west = draft('west', '4');
  await show([west, north, south]);
  expect(dom.container.textContent).toContain('Reusing these files makes no model calls.');
  expect(reuse()?.textContent).toBe('Reuse 3 saved tests');
  control(reuse()!).onClick();
  expect(onReuse).toHaveBeenCalledExactlyOnceWith([north.ref, south.ref, west.ref]);
});

it('checks every version, lets the user switch, and attaches only the chosen reference', async () => {
  const read = await show([north, other]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(reuse()).toBeUndefined();
  toggle(0);
  toggle(1);
  expect(elements('INPUT').map((el) => control(el).checked)).toEqual([false, true]);
  expect(elements('STRONG')[0].textContent).toBe('south, west');
  control(reuse()!).onClick();
  expect(onReuse).toHaveBeenCalledExactlyOnceWith([other.ref]);
});

it('does not preselect a surviving version if another preview failed', async () => {
  await show([north, { ...other, preview: null }]);
  expect(elements('INPUT')).toHaveLength(1);
  expect(reuse()).toBeUndefined();
  toggle(0);
  expect(reuse()?.textContent).toBe('Reuse 1 saved test and draft 2');
});

it('resets selection for partial discovery and allows explicit review of a fresh start', async () => {
  await show([north]);
  expect(reuse()).toBeDefined();
  await show([north], true);
  expect(reuse()).toBeUndefined();
  expect(dom.container.textContent).toContain('incomplete');
  toggle(0);
  expect(reuse()).toBeDefined();
  await act(async () => {
    control(elements('BUTTON').find((el) => el.textContent === 'Check again')!).onClick();
    await Promise.resolve();
  });
  expect(onReload).toHaveBeenCalledOnce();
  expect(reuse()).toBeUndefined();
  await show([], true);
  control(elements('BUTTON').find((el) => el.textContent === 'Review starting fresh')!).onClick();
  expect(onFresh).toHaveBeenCalledOnce();
  expect(onReuse).not.toHaveBeenCalled();
});

it.each([
  { invalid: undefined },
  { invalid: [] },
  { invalid: [null] },
  { invalid: [files[0], files[0]] },
  { invalid: [{ path: 'instruction.md', content: 'different' }] },
  { invalid: [files[0], { path: 'bad', content: 1 }] },
])('refuses missing or invalid file previews (%#)', async ({ invalid }) => {
  await show([{ ...north, preview: { ...north.preview, files: invalid } }]);
  expect(elements('INPUT')).toHaveLength(0);
  expect(reuse()).toBeUndefined();
  expect(dom.container.textContent).toContain('1 saved draft could not be verified');
  expect(dom.container.textContent).toContain('Review starting fresh');
});
