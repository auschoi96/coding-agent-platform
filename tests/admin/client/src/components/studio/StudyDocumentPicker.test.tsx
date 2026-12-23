import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { StudyDocumentPicker } from '@/components/studio/StudyDocumentPicker';
import { installTestDom, mountReact } from '../../lib/test-dom';

vi.mock('@databricks/appkit-ui/react', () => ({ Button: 'button' }));

type Controls = {
  disabled: boolean;
  checked: boolean;
  value: string;
  onClick: () => void;
  onChange: (event: { currentTarget: { files?: File[]; value?: string; checked?: boolean } }) => void;
};

type PropsKey = `__reactProps$${string}`;
type TestNode = {
  [key: PropsKey]: Controls;
  tagName?: string;
  getAttribute?: (key: string) => string | null;
  childNodes?: object[];
};

function picker() {
  const dom = installTestDom();
  const change = vi.fn();
  const view = (disabled: boolean) => <StudyDocumentPicker disabled={disabled} onChange={change} />;
  const root = mountReact(view(false), dom.container);
  function find(id: string): TestNode | undefined {
    const queue: object[] = [dom.container];
    while (queue.length) {
      const node = queue.shift() as TestNode;
      if (node.getAttribute?.('data-testid') === 'study-document-' + id) return node;
      queue.push(...(node.childNodes ?? []));
    }
    return undefined;
  }
  function control(id: string): Controls {
    const node = find(id);
    if (node) {
      const key = Object.keys(node).find((key): key is PropsKey => key.startsWith('__reactProps$'));
      if (key) return node[key];
    }
    throw new Error('Missing picker control ' + id);
  }
  return {
    change,
    find,
    control,
    select: (file: File) => control('input').onChange({ currentTarget: { files: [file] } }),
    content: () => dom.container.textContent,
    disable: () => root.rerender(view(true)),
    cleanup: () => {
      root.unmount();
      dom.cleanup();
    },
  };
}

it('keeps format guidance collapsed and consent hidden until a file is selected', () => {
  const p = picker();
  try {
    expect(p.content()).toContain('Attach document');
    expect(p.content()).toContain('Formats');
    expect(p.content()).toContain('Google Docs');
    expect(p.content()).toContain('8 MiB');
    expect(p.content()).toContain('30 pages');
    expect(p.content()).toContain('96 KiB');
    expect(p.find('formats')?.tagName).toBe('DETAILS');
    expect(p.find('formats')?.getAttribute?.('open')).toBeNull();
    expect(p.find('preview')).toBeUndefined();
    expect(p.find('review')).toBeUndefined();
    expect(p.content()).not.toContain('workspace traces');
    expect(p.change).not.toHaveBeenCalled();
  } finally {
    p.cleanup();
  }
});

it('keeps a 66,143-byte export local until the filename and all the text are reviewed', async () => {
  const p = picker();
  const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network'));
  try {
    const name = 'a'.repeat(196) + '.txt';
    const text = 'Review rows.\n'.repeat(5100).slice(0, 66_143);
    const exportFile = new File([text], name);
    expect(exportFile.size).toBe(66_143);
    await act(() => Promise.resolve(p.select(exportFile)));
    expect(p.content()).toContain(name);
    expect(p.content()).toContain(`${(66_143).toLocaleString()} / ${(98_304).toLocaleString()} UTF-8 bytes`);
    expect(p.content()).toContain('original file stays in your browser');
    expect(p.content()).toContain('reviewed the filename and text');
    expect(p.control('preview')).toMatchObject({
      value: text,
      spellCheck: false,
      autoCapitalize: 'none',
      autoCorrect: 'off',
      autoComplete: 'off',
      wrap: 'soft',
    });
    expect(p.change.mock.calls).toEqual([[null, true]]);
    act(() => p.control('review').onChange({ currentTarget: { checked: true } }));
    expect(p.change).toHaveBeenLastCalledWith({ name, text }, false);
    expect(p.find('preview')).toBeUndefined();
    expect(p.content()).not.toContain('Review rows.');
    expect(request).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
    p.cleanup();
  }
});

it('requires review for each edit, communicates repeat sharing and clears the attachment', async () => {
  const p = picker();
  try {
    await act(() => Promise.resolve(p.select(new File(['Notes'], 'notes.md'))));
    expect(p.content()).toContain('each design message');
    expect(p.content()).toContain('remain in chat history');
    expect(p.content()).toContain('reused when you resume');
    expect(p.content()).toContain('workspace traces');
    expect(p.change.mock.calls).toEqual([[null, true]]);
    expect(p.control('preview').value).toBe('Notes');
    const review = () => act(() => p.control('review').onChange({ currentTarget: { checked: true } }));
    const edit = (value: string) => act(() => p.control('preview').onChange({ currentTarget: { value } }));
    review();
    expect(p.change).toHaveBeenLastCalledWith({ name: 'notes.md', text: 'Notes' }, false);
    expect(p.content()).toContain('Sent with each design message');
    expect(p.content()).not.toContain('workspace traces');
    expect(p.find('preview')).toBeUndefined();
    expect(p.find('review')).toBeUndefined();
    expect(p.find('formats')).toBeUndefined();
    expect(p.find('attach')).toBeUndefined();
    expect(p.content()).toContain('notes.md');
    expect(p.content()).toContain('Edit');
    expect(p.content()).toContain('Remove');
    act(() => p.control('edit').onClick());
    expect(p.change).toHaveBeenLastCalledWith(null, true);
    expect(p.control('preview').value).toBe('Notes');
    expect(p.control('review').checked).toBe(false);
    expect(p.content()).toContain('workspace traces');
    edit('é'.repeat(48 * 1024) + 'a');
    expect(p.content()).toContain('96 KiB');
    expect(p.control('preview')).toMatchObject({ 'aria-invalid': true });
    review();
    expect(p.change).toHaveBeenLastCalledWith(null, true);
    expect(p.control('review').disabled).toBe(true);
    expect(p.control('review').checked).toBe(false);
    edit('Hidden\u200btext');
    expect(p.control('review').disabled).toBe(true);
    edit('<'.repeat(22_000));
    expect(p.control('review').disabled).toBe(true);
    edit('  ');
    expect(p.control('review').disabled).toBe(true);
    edit('Updated');
    expect(p.control('review').disabled).toBe(false);
    review();
    expect(p.change).toHaveBeenLastCalledWith({ name: 'notes.md', text: 'Updated' }, false);
    act(() => p.control('remove').onClick());
    expect(p.change).toHaveBeenLastCalledWith(null, false);
    expect(p.content()).not.toContain('notes.md');
    expect(p.content()).toContain('Attach document');
    p.disable();
    expect(p.control('input').disabled).toBe(true);
    expect(p.control('attach').disabled).toBe(true);
  } finally {
    p.cleanup();
  }
});

it('requires fresh review for a same-name replacement and sends only the edited version', async () => {
  const p = picker();
  try {
    const name = 'notes.csv';
    await act(() => Promise.resolve(p.select(new File(['old,notes'], name))));
    act(() => p.control('review').onChange({ currentTarget: { checked: true } }));
    expect(p.control('replace').disabled).toBe(false);
    const choose = vi.fn();
    Object.assign(p.find('input')!, { click: choose });
    act(() => p.control('replace').onClick());
    expect(choose).toHaveBeenCalledOnce();
    p.change.mockClear();
    const target = { files: [new File(['new,notes'], name)], value: name };
    await act(() => Promise.resolve(p.control('input').onChange({ currentTarget: target })));
    expect(target.value).toBe('');
    expect(p.change.mock.calls).toEqual([[null, true]]);
    expect(p.control('preview').value).toBe('new,notes');
    expect(p.control('review').checked).toBe(false);
    act(() => p.control('preview').onChange({ currentTarget: { value: 'new,reviewed' } }));
    act(() => p.control('review').onChange({ currentTarget: { checked: true } }));
    expect(p.change).toHaveBeenLastCalledWith({ name, text: 'new,reviewed' }, false);
    p.disable();
    for (const id of ['input', 'edit', 'replace', 'remove']) expect(p.control(id).disabled).toBe(true);
  } finally {
    p.cleanup();
  }
});

it('prevents stale reads and failed replacements from reattaching text', async () => {
  const p = picker();
  try {
    const file = new File(['Old'], 'original.md');
    let finish!: (value: ArrayBuffer) => void;
    const read = new Promise<ArrayBuffer>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(file, 'arrayBuffer').mockReturnValue(read);
    act(() => p.select(file));
    await act(() => Promise.resolve(p.select(new File(['New'], 'replacement.md'))));
    await act(() => Promise.resolve(finish(new TextEncoder().encode('Old').buffer)));
    expect(p.control('preview').value).toBe('New');
    act(() => p.control('review').onChange({ currentTarget: { checked: true } }));
    const invalid = new File(['private text'], 'private name\u200b.txt');
    await act(() => Promise.resolve(p.select(invalid)));
    expect(p.change).toHaveBeenLastCalledWith(null, true);
    expect(p.content()).toContain('Replace or remove');
    expect(p.content()).not.toContain('private');
    expect(p.content()).not.toContain('replacement.md');
    expect(p.find('review')).toBeUndefined();
    expect(p.find('preview')).toBeUndefined();
    act(() => p.control('remove').onClick());
    expect(p.change).toHaveBeenLastCalledWith(null, false);
  } finally {
    p.cleanup();
  }
});

it('removes a pending read even if it completes later', async () => {
  const p = picker();
  try {
    const file = new File(['Private notes'], 'pending.md');
    let finish!: (data: ArrayBuffer) => void;
    vi.spyOn(file, 'arrayBuffer').mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    act(() => p.select(file));
    expect(p.content()).toContain('Reading in your browser');
    act(() => p.control('remove').onClick());
    await act(() => Promise.resolve(finish(new TextEncoder().encode('Private notes').buffer)));
    expect(p.change.mock.calls).toEqual([
      [null, true],
      [null, false],
    ]);
    expect(p.find('preview')).toBeUndefined();
    expect(p.find('review')).toBeUndefined();
    expect(p.content()).toContain('Attach document');
  } finally {
    p.cleanup();
  }
});
