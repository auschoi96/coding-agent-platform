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
    edit('é'.repeat(25 * 1024));
    expect(p.change).toHaveBeenLastCalledWith(null, true);
    expect(p.control('review').disabled).toBe(true);
    expect(p.control('review').checked).toBe(false);
    edit('Hidden\u200btext');
    expect(p.control('review').disabled).toBe(true);
    edit('Updated');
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
    act(() => p.control('edit').onClick());
    await act(() => Promise.resolve(p.select(new File([''], 'empty.txt'))));
    expect(p.change).toHaveBeenLastCalledWith(null, true);
    expect(p.content()).toContain('Replace or remove');
    act(() => p.control('remove').onClick());
    expect(p.change).toHaveBeenLastCalledWith(null, false);
  } finally {
    p.cleanup();
  }
});
