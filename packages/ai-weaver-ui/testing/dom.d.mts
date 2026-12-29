export class FakeEventTarget {
  listeners: Map<string, Set<(event: unknown) => void>>;
  addEventListener(type: string, fn: (event: unknown) => void): void;
  removeEventListener(type: string, fn: (event: unknown) => void): void;
  dispatchEvent<T extends { type: string }>(event: T): boolean;
}

export class FakeNode extends FakeEventTarget {
  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null, text?: string);
  nodeType: number;
  nodeName: string;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null;
  readonly parentElement: FakeElement | null;
  childNodes: FakeNode[];
  readonly firstChild: FakeNode | null;
  readonly lastChild: FakeNode | null;
  readonly previousSibling: FakeNode | null;
  readonly nextSibling: FakeNode | null;
  readonly isConnected: boolean;
  nodeValue: string;
  textContent: string;
  appendChild<T extends FakeNode>(child: T): T;
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T;
  removeChild<T extends FakeNode>(child: T): T;
  remove(): void;
  replaceChildren(...children: (FakeNode | string)[]): void;
  contains(node: FakeNode | null): boolean;
  findAll(predicate: (el: FakeElement) => boolean): FakeElement[];
  querySelector(selector: string): FakeElement | null;
  querySelectorAll(selector: string): FakeElement[];
}

export class FakeElement extends FakeNode {
  constructor(tagName: string, ownerDocument?: FakeDocument | null, namespaceURI?: string);
  tagName: string;
  namespaceURI: string;
  attributes: Map<string, string>;
  dataset: Record<string, string>;
  style: Record<string, unknown> & {
    setProperty(name: string, value: string): void;
    getPropertyValue(name: string): string;
    removeProperty(name: string): string;
  };
  readonly children: FakeElement[];
  id: string;
  className: string;
  readonly classList: {
    contains(name: string): boolean;
    add(...names: string[]): void;
    remove(...names: string[]): void;
    toggle(name: string, force?: boolean): boolean;
  };
  value: string;
  type: string;
  name: string;
  src: string;
  disabled: boolean;
  readOnly: boolean;
  checked: boolean;
  hidden: boolean;
  inert: boolean;
  tabIndex: number;
  scrollTop: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
  offsetWidth: number;
  offsetHeight: number;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  matches(selector: string): boolean;
  closest(selector: string): FakeElement | null;
  focus(): void;
  blur(): void;
  scrollIntoView(): void;
  scrollTo(): void;
  getBoundingClientRect(): { top: number; left: number; right: number; bottom: number; width: number; height: number };
}

export class FakeDocument extends FakeNode {
  constructor();
  documentElement: FakeElement;
  body: FakeElement;
  head: FakeElement;
  activeElement: FakeElement | null;
  defaultView: Record<string, unknown> | null;
  visibilityState: string;
  createElement(tag: string): FakeElement;
  createElementNS(ns: string, tag: string): FakeElement;
  createTextNode(text: string): FakeNode;
  createComment(text: string): FakeNode;
  createDocumentFragment(): FakeNode;
  getElementById(id: string): FakeElement | null;
}

export function makeMemoryStorage(): {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
};

export interface FakeDom {
  document: FakeDocument;
  doc: FakeDocument;
  window: FakeEventTarget & Record<string, unknown> & {
    document: FakeDocument;
    localStorage: ReturnType<typeof makeMemoryStorage>;
    sessionStorage: ReturnType<typeof makeMemoryStorage>;
    requestAnimationFrame(cb: (time: number) => void): ReturnType<typeof setTimeout>;
    cancelAnimationFrame(id: ReturnType<typeof setTimeout>): void;
  };
  container: FakeElement;
  restore(): void;
}

export function installFakeDom(): FakeDom;
export function withFakeDom<T>(fn: (env: FakeDom) => T | Promise<T>): Promise<T>;
export function getReactProps(el: FakeElement): Record<string, unknown> | undefined;
