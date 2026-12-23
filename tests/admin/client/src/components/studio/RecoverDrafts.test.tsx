import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RecoverDrafts } from '@/components/studio/RecoverDrafts';
import type { StudySpecRevision } from '@app/shared/study-types';
import { installTestDom, mountReact } from '../../lib/test-dom';

vi.mock('@databricks/appkit-ui/react', () => ({ Button: 'button' }));

const names = ['north', 'south', 'west'];
function studyFor(cases: string[]) {
  return {
    study_id: 'forecast',
    revision_num: 7,
    metrics: [
      { name: 'exact_sum', kind: 'gating', description: 'Add all rows.', source: 'tests', range: [0, 1] },
      {
        name: 'coverage',
        kind: 'side',
        description: 'Rows with <img>\u202e evidence.',
        source: 'tests',
        range: [0, 1],
      },
    ],
    claims_matrix: {
      rows: cases.map((task_slug) => ({
        task_slug,
        prompt_goal: 'Add quantities.',
        gating_reward_rule: 'exact_sum == 1',
        required_metrics: ['exact_sum'],
        report_only_metrics: ['coverage'],
      })),
    },
  } as StudySpecRevision;
}
const study = studyFor(names);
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
const flagged = { ...south, preview: { ...south.preview, requiresReview: true } };
const saved = Array.from({ length: 13 }, (_, i) => draft('case-' + (i + 1), (i + 1).toString(16)));
const allCases = [...saved.map(({ ref }) => ref.taskSlug), 'west'];
function proposal(original: typeof north) {
  const ref = {
    taskSlug: original.ref.taskSlug,
    stagingId: 'stg-0' + original.ref.stagingId.slice(5),
    taskChecksum: '0' + original.ref.taskChecksum.slice(1),
  };
  const changes = [
    {
      line: 7,
      condition: '    if total < 1:  # <img>\u200b',
      before: '        self.skipTest("missing <img>\u202e")',
      after:
        '        from cap_observation import MissingObservation\n        raise MissingObservation("missing <img>\u202e")',
    },
    {
      line: 9,
      condition: '    if left != right:',
      before: '        raise unittest.SkipTest("review inputs that disagree")',
      after: '        raise AssertionError("review inputs that disagree")',
    },
  ];
  return {
    hint: original.hint,
    preview: {
      ...original.preview,
      replacement: { proposedChecksum: ref.taskChecksum, changes },
      files: files.map((file) =>
        file.content === 'independent' ? { ...file, content: changes.map((change) => change.after).join('\n') } : file
      ),
    },
    ref,
    reply: { ...ref, studyId: study.study_id, revision: study.revision_num },
  };
}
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

async function show(drafts: { hint: typeof north.hint; preview: unknown }[], incomplete = false, cases = names) {
  const read = vi.fn((url: string) => {
    const preview = drafts.find((d) => url.endsWith('/' + d.hint.stagingId))?.preview;
    return Promise.resolve(preview instanceof Response ? preview : Response.json(preview ?? null));
  });
  vi.stubGlobal('fetch', read);
  await act(async () => {
    root.rerender(
      <RecoverDrafts
        study={studyFor(cases)}
        missing={cases}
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

// Deliberately allow responses after abort to exercise the handoff to paid drafting.
function holdCopies() {
  const requests: { url: string; init: RequestInit; finish: (response: Response) => void }[] = [];
  vi.stubGlobal(
    'fetch',
    (url: string, init: RequestInit) => new Promise<Response>((finish) => requests.push({ url, init, finish }))
  );
  return requests;
}

function actAndFlush(action: () => void) {
  return act(async () => {
    action();
    await Promise.resolve();
  });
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
    disabled: boolean;
    onClick: () => void;
    onKeyDown: (event: Pick<KeyboardEvent, 'key' | 'preventDefault' | 'stopPropagation'>) => void;
    onChange: (event: { currentTarget: { checked: boolean } }) => void;
  };
}
const button = (id: string) => elements('BUTTON').find((el) => el.getAttribute('data-testid') === id);
const reuse = () => button('reuse-saved-tests');
const bulk = () => button('select-reviewed-copies');
const savedInputs = () => elements('INPUT').filter((el) => el.getAttribute('data-testid')?.startsWith('reuse-draft-'));
const redraft = (name: string) => elements('INPUT').find((el) => el.getAttribute('data-testid') === 'redraft-' + name)!;
const toggle = (target: number | Node) => {
  const input = control(typeof target === 'number' ? savedInputs()[target] : target);
  act(() => input.onChange({ currentTarget: { checked: !input.checked } }));
};
function selectReviewedCopies() {
  const select = control(bulk()!);
  expect(select.disabled).toBe(false);
  act(() => select.onClick());
}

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

it('keeps the ordinary 13-test action and hands off its saved references without creating copies', async () => {
  const read = await show(saved, false, allCases);
  expect(reuse()?.textContent).toBe('Reuse 13 saved tests and draft 1');
  expect(dom.container.textContent).not.toContain('proposed copies');
  expect(bulk()).toBeUndefined();
  expect(elements('INPUT')).toHaveLength(13);
  expect(elements('STRONG')[0].textContent).toBe('west');
  const confirm = control(reuse()!).onClick;
  confirm();
  confirm();
  expect(read).toHaveBeenCalledTimes(13);
  expect(onReuse).toHaveBeenCalledExactlyOnceWith(saved.map((item) => item.ref));
});

it('requires a decision for a single flagged saved test even without proposed copies', async () => {
  const read = await show([north, flagged]);
  expect(savedInputs().map((el) => control(el).checked)).toEqual([true, false]);
  expect(bulk()).toBeUndefined();
  expect(control(redraft('south')).checked).toBe(false);
  expect(elements('STRONG')[0].textContent).toBe('west');
  expect(control(reuse()!).disabled).toBe(true);
  control(reuse()!).onClick();
  expect(onReuse).not.toHaveBeenCalled();
  toggle(1);
  expect(control(reuse()!).disabled).toBe(false);
  expect(reuse()?.textContent).toBe('Reuse 2 saved tests and draft 1');
  control(reuse()!).onClick();
  expect(onReuse).toHaveBeenCalledExactlyOnceWith([north.ref, south.ref]);
  expect(read).toHaveBeenCalledTimes(2);
});

it('keeps an undecided copy out of paid drafts and offers a deliberate fresh start for the full set', async () => {
  const read = await show([proposal(north)]);
  expect(elements('INPUT').every((el) => !control(el).checked)).toBe(true);
  expect(reuse()?.textContent).toBe('Review 1 case to continue');
  expect(control(reuse()!).disabled).toBe(true);
  expect(elements('STRONG')[0].textContent).toBe('south, west');
  expect(dom.container.textContent).toContain('Starting fresh would use model credits');
  expect(dom.container.textContent).toContain('north, south, west');
  control(reuse()!).onClick();
  expect(read).toHaveBeenCalledTimes(1);
  expect(onReuse).not.toHaveBeenCalled();
  control(button('review-starting-fresh')!).onClick();
  expect(onFresh).toHaveBeenCalledOnce();
  expect(onReuse).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
});

it('shows the changed lines and proposed files, and leaves competing versions unselected', async () => {
  const copy = proposal(north);
  const read = await show([copy, other, south]);
  const row = elements('FIELDSET')[0];
  expect(dom.container.textContent).toContain('report-only metric stays unmeasured');
  expect(dom.container.textContent).toContain('required check still fails without evidence');
  expect(dom.container.textContent).toContain('human review');
  expect(dom.container.textContent).toContain('could treat zero as missing');
  expect(dom.container.textContent).toContain('inconsistent inputs may introduce a failing assertion');
  expect(dom.container.textContent).toContain('originals stay unchanged');
  expect(dom.container.textContent).toContain('new checks need fresh proof');
  const changes = elements('DETAILS', row).find(
    (el) => el.getAttribute('data-testid') === 'review-changes-' + north.ref.stagingId
  )!;
  expect(changes.getAttribute('open')).toBeNull();
  expect(elements('SUMMARY', changes)[0].textContent).toBe(
    'Review 2 changes · Mark missing evidence and fail on inconsistent inputs'
  );
  expect(changes.textContent).toContain('Required · exact_sum · Add all rows.');
  expect(changes.textContent).toContain('Report only · coverage · Rows with <img><U+202E> evidence.');
  expect(elements('PRE', changes)).toHaveLength(6);
  expect(row.textContent).toContain('Original 111111111111 → Proposed copy 011111111111');
  expect(row.textContent).toContain('Line 7 · Before');
  expect(row.textContent).toContain('Line 9 · Before');
  expect(elements('IMG')).toHaveLength(0);
  const lines = elements('PRE', row).map((el) => el.textContent);
  expect(lines.slice(0, 6)).toEqual([
    '    if total < 1:  # <img><U+200B>',
    '        self.skipTest("missing <img><U+202E>")',
    '        from cap_observation import MissingObservation\n        raise MissingObservation("missing <img><U+202E>")',
    '    if left != right:',
    '        raise unittest.SkipTest("review inputs that disagree")',
    '        raise AssertionError("review inputs that disagree")',
  ]);
  expect(lines).toEqual(expect.arrayContaining([[lines[2], lines[5]].join('\n')]));
  expect(savedInputs().map((el) => control(el).checked)).toEqual([false, false, true]);
  expect(control(reuse()!).disabled).toBe(true);
  expect(bulk()).toBeUndefined();
  expect(elements('STRONG')[0].textContent).toBe('west');
  toggle(0);
  expect(reuse()?.textContent).toBe('Create 1 copy and reuse 2 selected tests, then draft 1');
  expect(elements('STRONG')[0].textContent).toBe('west');
  toggle(1);
  expect(dom.container.textContent).toContain('2 unchanged · 0 of 1 copy selected · 1 new draft');
  control(reuse()!).onClick();
  expect(onReuse).toHaveBeenCalledExactlyOnceWith([other.ref, south.ref]);
  expect(read).toHaveBeenCalledTimes(3);
});

it('labels only a verified existing copy with the full proposed checksum in the same case', async () => {
  const copy = proposal(north);
  const match = { ...other, preview: { ...other.preview, taskChecksum: copy.ref.taskChecksum, requiresReview: true } };
  const near = draft('north', '5');
  const read = await show([
    match,
    copy,
    { ...near, preview: { ...near.preview, taskChecksum: copy.ref.taskChecksum.slice(0, 63) + 'f' } },
    { ...south, preview: { ...south.preview, taskChecksum: copy.ref.taskChecksum, requiresReview: true } },
  ]);
  const labels = savedInputs().map((input) => input.closest('label')!.textContent);
  expect(labels.map((label) => label.includes('Previously saved copy'))).toEqual([true, false, false, false]);
  expect(savedInputs().every((el) => !control(el).checked)).toBe(true);
  expect(bulk()).toBeUndefined();
  toggle(0);
  expect(control(reuse()!).disabled).toBe(true);
  toggle(3);
  expect(reuse()?.textContent).toBe('Reuse 2 saved tests and draft 1');
  control(reuse()!).onClick();
  expect(read).toHaveBeenCalledTimes(4);
  expect(onReuse).toHaveBeenCalledExactlyOnceWith([
    { ...other.ref, taskChecksum: copy.ref.taskChecksum },
    { ...south.ref, taskChecksum: copy.ref.taskChecksum },
  ]);
});

it('creates only the chosen version and needs no model calls when every case is covered', async () => {
  const copy = proposal(other);
  const west = draft('west', '4');
  await show([proposal(north), copy, south, west]);
  expect(bulk()).toBeUndefined();
  expect(control(reuse()!).disabled).toBe(true);
  expect(elements('STRONG')).toHaveLength(0);
  expect(dom.container.textContent).not.toContain('makes no model calls');
  toggle(1);
  expect(elements('STRONG')).toHaveLength(0);
  expect(dom.container.textContent).toContain('2 unchanged · 1 of 2 copies selected · 0 new drafts');
  expect(dom.container.textContent).toContain('makes no model calls');
  expect(reuse()?.textContent).toBe('Create 1 copy and reuse 3 selected tests');
  const requests = holdCopies();
  await actAndFlush(() => control(reuse()!).onClick());
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toContain(other.hint.stagingId);
  await actAndFlush(() => requests[0].finish(Response.json(copy.reply)));
  expect(onReuse).toHaveBeenCalledExactlyOnceWith([copy.ref, south.ref, west.ref]);
});

it('keeps bulk selection above the list and disabled in place on repeat input without posting', async () => {
  const read = await show([...saved.slice(0, 3), ...saved.slice(3).map(proposal)], false, allCases);
  const select = bulk()!;
  const review = select.closest('details')!;
  const confirm = reuse()!;
  const firstChoice = savedInputs()[3];
  const redraftChoice = redraft('case-4');
  const label = select.textContent;
  expect(review.textContent.indexOf(label)).toBeLessThan(review.textContent.indexOf('case-1'));
  expect(confirm.closest('details')).toBeNull();
  expect(review.textContent).toContain('0 of 10 copies selected');
  selectReviewedCopies();
  expect(bulk()).toBe(select);
  expect(select.textContent).toBe(label);
  expect(control(select).disabled).toBe(true);
  expect(review.textContent).toContain('10 of 10 copies selected');
  expect(savedInputs()[3]).toBe(firstChoice);
  expect(redraft('case-4')).toBe(redraftChoice);
  expect(reuse()).toBe(confirm);
  expect(control(confirm).disabled).toBe(false);
  await actAndFlush(() => control(select).onClick());
  expect(read).toHaveBeenCalledTimes(13);
  expect(onReuse).not.toHaveBeenCalled();
  expect(onFresh).not.toHaveBeenCalled();
  toggle(3);
  expect(bulk()).toBe(select);
  expect(control(select).disabled).toBe(false);
  expect(control(confirm).disabled).toBe(true);
  expect(review.textContent).toContain('9 of 10 copies selected');
});

it('moves focus from the last reviewed case back to selection and forward to charges without submitting', async () => {
  const read = await show([...saved.slice(3).map(proposal), ...saved.slice(0, 3)], false, allCases);
  const region = elements('DIV').find((el) => el.getAttribute('aria-label') === 'Saved tests by case')!;
  const heading = elements('SUMMARY').find(
    (el) => el.closest('details')?.getAttribute('data-testid') === 'review-saved-tests'
  )!;
  const summary = elements('P').find((el) => el.getAttribute('data-testid') === 'selection-summary')!;
  const last = savedInputs().at(-1)!;
  last.focus();
  const preventDefault = vi.fn();
  const stopPropagation = vi.fn();
  control(region).onKeyDown({ key: 'Enter', preventDefault, stopPropagation });
  expect(last.ownerDocument.activeElement).toBe(last);
  expect(preventDefault).not.toHaveBeenCalled();
  control(region).onKeyDown({ key: 'Escape', preventDefault, stopPropagation });
  expect(last.ownerDocument.activeElement).toBe(heading);
  expect(stopPropagation).toHaveBeenCalledOnce();
  expect(control(reuse()!).disabled).toBe(true);
  selectReviewedCopies();
  control(button('jump-to-selection-summary')!).onClick();
  expect(last.ownerDocument.activeElement).toBe(summary);
  expect(summary.textContent).toContain('10 of 10 copies selected');
  expect(summary.textContent).toContain('west');
  expect(read).toHaveBeenCalledTimes(13);
  expect(onReuse).not.toHaveBeenCalled();
});

it('creates the confirmed copies three at a time and reuses checked references in case order', async () => {
  const unchanged = saved.slice(0, 3);
  const copies = saved.slice(3).map(proposal);
  const read = await show([...copies, ...unchanged], false, allCases);
  expect(read).toHaveBeenCalledTimes(13);
  expect(dom.container.textContent).toContain('3 unchanged · 0 of 10 copies selected · 1 new draft');
  expect(savedInputs().filter((el) => control(el).checked)).toHaveLength(3);
  expect(control(reuse()!).disabled).toBe(true);
  expect(reuse()?.textContent).toBe('Review 10 cases to continue');
  expect(bulk()?.closest('details')?.getAttribute('data-testid')).toBe('review-saved-tests');
  expect(bulk()?.textContent).toBe('Select all reviewed copies (10)');
  selectReviewedCopies();
  expect(read).toHaveBeenCalledTimes(13);
  expect(onReuse).not.toHaveBeenCalled();
  expect(control(reuse()!).disabled).toBe(false);
  expect(dom.container.textContent).toContain('3 unchanged · 10 of 10 copies selected · 1 new draft');
  expect(elements('STRONG')[0].textContent).toBe('west');
  expect(reuse()?.textContent).toBe('Create 10 copies and reuse 13 selected tests, then draft 1');
  toggle(3);
  expect(control(reuse()!).disabled).toBe(true);
  expect(elements('STRONG')[0].textContent).toBe('west');
  expect(control(redraft('case-4')).checked).toBe(false);
  toggle(3);
  const requests = holdCopies();
  const confirm = control(reuse()!).onClick;
  await actAndFlush(() => {
    confirm();
    confirm();
  });
  expect(requests).toHaveLength(3);
  expect(dom.container.textContent).toContain('0 of 10 saved');
  expect([...elements('BUTTON'), ...elements('INPUT')].every((el) => control(el).disabled)).toBe(true);
  for (const [done, i] of [2, 1, 0, 3, 4, 5, 6, 7, 8, 9].entries()) {
    expect(onReuse).not.toHaveBeenCalled();
    expect(requests).toHaveLength(Math.min(done + 3, copies.length));
    const { preview, reply } = copies[i];
    const { url, init, finish } = requests[i];
    expect(url).toMatch('/saved-tests/' + preview.taskSlug + '/' + preview.stagingId + '/copy');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      revision: 7,
      taskChecksum: preview.taskChecksum,
      proposedChecksum: preview.replacement.proposedChecksum,
    });
    await actAndFlush(() => finish(Response.json(reply)));
    expect(dom.container.textContent).toContain(done + 1 + ' of 10 saved');
  }
  expect(requests).toHaveLength(10);
  expect(onReuse).toHaveBeenCalledExactlyOnceWith([...unchanged, ...copies].map((item) => item.ref));
});

it('preserves an explicit decline, leaves flagged tests for individual review and bills only the chosen new case', async () => {
  const west = proposal(draft('west', '4'));
  await show([proposal(north), flagged, west]);
  expect(bulk()?.textContent).toBe('Select all reviewed copies (2)');
  toggle(redraft('north'));
  expect(bulk()?.textContent).toBe('Select all reviewed copies (1)');
  selectReviewedCopies();
  expect(savedInputs().map((el) => control(el).checked)).toEqual([false, false, true]);
  expect(control(redraft('north')).checked).toBe(true);
  expect(control(reuse()!).disabled).toBe(true);
  toggle(1);
  expect(control(reuse()!).disabled).toBe(false);
  toggle(redraft('north'));
  expect(control(reuse()!).disabled).toBe(true);
  expect(elements('STRONG')).toHaveLength(0);
  toggle(0);
  expect(control(reuse()!).disabled).toBe(false);
  toggle(redraft('north'));
  expect(control(savedInputs()[0]).checked).toBe(false);
  expect(reuse()?.textContent).toBe('Create 1 copy and reuse 2 selected tests, then draft 1');
  expect(elements('STRONG')[0].textContent).toBe('north');
  const requests = holdCopies();
  await actAndFlush(() => control(reuse()!).onClick());
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toContain(west.hint.stagingId);
  await actAndFlush(() => requests[0].finish(Response.json(west.reply)));
  expect(onReuse).toHaveBeenCalledExactlyOnceWith([south.ref, west.ref]);
});

it.each([true, false])(
  'excludes incomplete discovery or a failed sibling from bulk review (partial=%s)',
  async (partial) => {
    await show([proposal(north), ...(partial ? [] : [{ ...other, preview: null }]), south], partial);
    expect(control(savedInputs()[0]).checked).toBe(false);
    expect(bulk()).toBeUndefined();
    expect(control(reuse()!).disabled).toBe(true);
    toggle(0);
    expect(control(reuse()!).disabled).toBe(false);
  }
);

it('stops the batch on a mismatched receipt without attaching originals, retrying or drafting', async () => {
  const copies = saved.slice(0, 5).map(proposal);
  await show(copies, false, allCases);
  selectReviewedCopies();
  const requests = holdCopies();
  await actAndFlush(() => control(reuse()!).onClick());
  await actAndFlush(() => requests[0].finish(Response.json(copies[0].reply)));
  expect(requests).toHaveLength(4);
  await actAndFlush(() => requests[1].finish(Response.json(copies[1].preview)));
  expect(requests[2].init.signal?.aborted).toBe(true);
  expect(dom.container.textContent).toContain('Some may already be saved. No new drafts were requested.');
  expect(reuse()).toBeUndefined();
  await actAndFlush(() => {
    requests[2].finish(Response.json(copies[2].reply));
    requests[3].finish(Response.json(copies[3].reply));
  });
  expect(requests).toHaveLength(4);
  expect(onReuse).not.toHaveBeenCalled();
  expect(onFresh).not.toHaveBeenCalled();
});

it.each(['pagehide', 'offline', 'popstate', 'unmount', 'change candidates', 'change URL'])(
  'cancels a pending copy on %s and ignores even a valid late response',
  async (event) => {
    const copy = proposal(north);
    await show([copy, south]);
    toggle(0);
    const requests = holdCopies();
    await actAndFlush(() => control(reuse()!).onClick());
    expect(requests).toHaveLength(1);
    if (event === 'unmount') root.rerender(<></>);
    else if (event === 'change candidates') await show([south]);
    else if (event === 'change URL') Object.assign(dom.windowTarget, { location: { href: '/other' } });
    else
      act(() => {
        dom.windowTarget.dispatchEvent(new Event(event));
      });
    if (event !== 'change URL') expect(requests[0].init.signal?.aborted).toBe(true);
    await actAndFlush(() => requests[0].finish(Response.json(copy.reply)));
    expect(requests).toHaveLength(1);
    expect(onReuse).not.toHaveBeenCalled();
    expect(onFresh).not.toHaveBeenCalled();
  }
);

it('does not offer rejected checks or treat a malformed copy as an ordinary saved test', async () => {
  const { hint, preview } = proposal(north);
  await show([
    { hint, preview: { ...preview, replacement: { ...preview.replacement, changes: [] } } },
    { hint: south.hint, preview: new Response('', { status: 422 }) },
  ]);
  expect(reuse()).toBeUndefined();
  expect(elements('INPUT')).toHaveLength(0);
  expect(dom.container.textContent).toContain('Harbor rejected skipped checks or test framework overrides in south');
  expect(dom.container.textContent).toContain('1 saved draft could not be verified');
  expect(elements('STRONG')[0].textContent).toBe('north, south, west');
});

it('keeps thirteen reusable drafts and explains why a check cannot pass for the remaining case', async () => {
  const rejected = Response.json({ error: 'internal detail', reason: 'unobservable' }, { status: 422 });
  await show([...saved, { hint: draft('west', 'e').hint, preview: rejected }], false, allCases);
  expect(dom.container.textContent).toContain('saved draft for west');
  expect(dom.container.textContent).toContain('even the reference answer can’t pass');
  expect(dom.container.textContent).not.toMatch(/internal detail|skipped checks|could not be verified/);
  expect(savedInputs()).toHaveLength(13);
  expect(reuse()?.textContent).toBe('Reuse 13 saved tests and draft 1');
  control(reuse()!).onClick();
  expect(onReuse).toHaveBeenCalledExactlyOnceWith(saved.map((item) => item.ref));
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
