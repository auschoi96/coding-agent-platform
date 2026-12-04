import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

export class MemoryStorage implements Storage {
  private map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  keys(): string[] {
    return Array.from(this.map.keys());
  }
}

interface MiniNode {
  nodeType: number;
  parentNode: MiniContainer | null;
  ownerDocument: MiniDocument;
  nodeValue?: string;
  data?: string;
}

interface MiniContainer extends MiniNode {
  childNodes: MiniNode[];
  appendChild(child: MiniNode): MiniNode;
  removeChild(child: MiniNode): MiniNode;
  insertBefore(newNode: MiniNode, refNode: MiniNode | null): MiniNode;
}

interface MiniDocument {
  nodeType: number;
  defaultView: unknown;
  activeElement: MiniElement | null;
  rootContainer?: MiniElement;
  addEventListener: EventTarget['addEventListener'];
  removeEventListener: EventTarget['removeEventListener'];
  dispatchEvent: EventTarget['dispatchEvent'];
  createElement(tag: string): MiniElement;
  createElementNS(namespaceURI: string, tag: string): MiniElement;
  createTextNode(text: string): MiniNode;
  createComment(text: string): MiniNode;
  createDocumentFragment(): MiniContainer;
}

class MiniElement extends EventTarget implements MiniContainer {
  nodeType = 1;
  tagName: string;
  nodeName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  ownerDocument: MiniDocument;
  parentNode: MiniContainer | null = null;
  childNodes: MiniNode[] = [];
  style: Record<string, string> = {};
  selected = false;
  defaultSelected = false;
  private attrs = new Map<string, string>();

  get value(): string {
    return this.attrs.get('value') ?? '';
  }

  set value(v: string) {
    this.attrs.set('value', String(v));
  }

  get options(): MiniElement[] {
    return this.childNodes.filter((c): c is MiniElement => c instanceof MiniElement && c.tagName === 'OPTION');
  }

  constructor(tag: string, ownerDocument: MiniDocument) {
    super();
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.ownerDocument = ownerDocument;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  appendChild(child: MiniNode): MiniNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  insertBefore(newNode: MiniNode, refNode: MiniNode | null): MiniNode {
    if (!refNode) return this.appendChild(newNode);
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) return this.appendChild(newNode);
    newNode.parentNode = this;
    this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }

  get textContent(): string {
    return this.childNodes
      .map((c) => (c.nodeType === 3 ? (c.nodeValue ?? '') : c instanceof MiniElement ? c.textContent : ''))
      .join('');
  }

  set textContent(value: string) {
    for (const c of this.childNodes) {
      c.parentNode = null;
    }
    this.childNodes = [];
    if (value) {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }

  get isConnected(): boolean {
    const root = this.ownerDocument.rootContainer;
    if (!root || this === root) return true;
    let cur: MiniNode | null = this.parentNode;
    while (cur) {
      if (cur === root) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  focus(): void {
    if (this.isConnected) {
      this.ownerDocument.activeElement = this;
    }
  }

  closest(selector: string): MiniElement | null {
    const targetTag = selector.trim().toUpperCase();
    if (this.tagName === targetTag) return this;
    let cur: MiniNode | null = this.parentNode;
    while (cur) {
      if (cur instanceof MiniElement && cur.tagName === targetTag) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
}

export function installTestDom(): {
  windowTarget: EventTarget;
  document: MiniDocument;
  container: MiniElement;
  cleanup: () => void;
} {
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevElement = (globalThis as Record<string, unknown>).Element;
  const prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
  const prevHTMLIFrameElement = (globalThis as Record<string, unknown>).HTMLIFrameElement;
  const prevNode = (globalThis as Record<string, unknown>).Node;

  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const windowTarget = new EventTarget() as EventTarget & {
    document?: MiniDocument;
    HTMLIFrameElement?: unknown;
  };
  const docTarget = new EventTarget();
  const doc: MiniDocument = {
    nodeType: 9,
    defaultView: windowTarget,
    activeElement: null,
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
    createElement(tag: string) {
      return new MiniElement(tag, doc);
    },
    createElementNS(namespaceURI: string, tag: string) {
      const el = new MiniElement(tag, doc);
      el.namespaceURI = namespaceURI;
      return el;
    },
    createTextNode(text: string) {
      return { nodeType: 3, nodeValue: String(text), data: String(text), ownerDocument: doc, parentNode: null };
    },
    createComment(text: string) {
      return { nodeType: 8, nodeValue: String(text), data: String(text), ownerDocument: doc, parentNode: null };
    },
    createDocumentFragment() {
      const frag: MiniContainer = {
        nodeType: 11,
        parentNode: null,
        ownerDocument: doc,
        childNodes: [],
        appendChild(child: MiniNode) {
          frag.childNodes.push(child);
          child.parentNode = frag;
          return child;
        },
        removeChild(child: MiniNode) {
          const idx = frag.childNodes.indexOf(child);
          if (idx >= 0) frag.childNodes.splice(idx, 1);
          child.parentNode = null;
          return child;
        },
        insertBefore(newNode: MiniNode, refNode: MiniNode | null) {
          if (!refNode) return frag.appendChild(newNode);
          const idx = frag.childNodes.indexOf(refNode);
          if (idx < 0) return frag.appendChild(newNode);
          newNode.parentNode = frag;
          frag.childNodes.splice(idx, 0, newNode);
          return newNode;
        },
      };
      return frag;
    },
  };

  class MockIFrame {}
  windowTarget.document = doc;
  windowTarget.HTMLIFrameElement = MockIFrame;

  (globalThis as Record<string, unknown>).window = windowTarget;
  (globalThis as Record<string, unknown>).document = doc;
  (globalThis as Record<string, unknown>).Element = MiniElement;
  (globalThis as Record<string, unknown>).HTMLElement = MiniElement;
  (globalThis as Record<string, unknown>).HTMLIFrameElement = MockIFrame;
  (globalThis as Record<string, unknown>).Node = Object;

  const container = doc.createElement('div');
  doc.rootContainer = container;

  return {
    windowTarget,
    document: doc,
    container,
    cleanup: () => {
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDocument;
      (globalThis as Record<string, unknown>).Element = prevElement;
      (globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement;
      (globalThis as Record<string, unknown>).HTMLIFrameElement = prevHTMLIFrameElement;
      (globalThis as Record<string, unknown>).Node = prevNode;
    },
  };
}

export function mountReact(
  element: React.ReactElement,
  container: MiniElement
): { rerender: (el: React.ReactElement) => void; unmount: () => void } {
  let root: Root | null = null;
  act(() => {
    root = createRoot(container as never);
    root.render(element);
  });
  return {
    rerender: (el: React.ReactElement) => {
      act(() => {
        root?.render(el);
      });
    },
    unmount: () => {
      act(() => {
        root?.unmount();
      });
    },
  };
}
