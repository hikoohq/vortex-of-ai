export class FakeEventTarget {
  listeners: Map<string, Set<(event: unknown) => void>>;
  addEventListener(type: string, fn: (event: unknown) => void, options?: boolean | { capture?: boolean }): void;
  removeEventListener(type: string, fn: (event: unknown) => void, options?: boolean | { capture?: boolean }): void;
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
  readonly lastElementChild: FakeElement | null;
  data: string;
  appendData(value: string): void;
  append(...items: (FakeNode | string)[]): void;
  replaceChild<T extends FakeNode>(next: FakeNode, old: T): T;
  cloneNode(deep?: boolean): FakeNode;
  isEqualNode(other: FakeNode | null): boolean;
  html(): string;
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
  find(predicate: (el: FakeElement) => boolean): FakeElement | null;
  querySelector(selector: string): FakeElement | null;
  querySelectorAll(selector: string): FakeElement[];
}

export class FakeText extends FakeNode {
  constructor(text: string, doc: FakeDocument | null);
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
  defaultValue: string;
  placeholder: string;
  selectionStart: number;
  selectionEnd: number;
  setSelectionRange(start: number, end: number): void;
  select(): void;
  click(): void;
  setAttributeNS(ns: string | null, name: string, value: string): void;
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
  getClientRects(): ReturnType<FakeElement["getBoundingClientRect"]>[];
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
  hidden: boolean;
  focusedLog: { id: string; name: string; tag: string }[];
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
  focusedLog: FakeDocument["focusedLog"];
  restore(): void;
}

export interface FakeDomOptions {
  setupElement?: (el: FakeElement) => void;
  syncRaf?: boolean;
  reducedMotion?: boolean;
  globals?: Record<string, unknown>;
  window?: Record<string, unknown>;
}
export function installFakeDom(options?: FakeDomOptions): FakeDom;
export function withFakeDom<T>(fn: (env: FakeDom) => T | Promise<T>, options?: FakeDomOptions): Promise<T>;
export function domFixture(options: FakeDomOptions): <T>(fn: (env: FakeDom) => T | Promise<T>) => Promise<T>;
export interface AnimateCall {
  el: FakeElement;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  resolve: () => void;
  cancelled: boolean;
}
export function recordAnimations(el: FakeElement, calls: AnimateCall[]): void;
export function getReactProps(el: FakeElement): Record<string, unknown> | undefined;
export function reactProps(el: FakeElement): Record<string, unknown>;
export function triggerReactProp(el: FakeElement, prop: string, event?: Record<string, unknown>): unknown;
export function flushMicrotasks(rounds?: number, waitMs?: number): Promise<void>;
export function registerModuleAliases(aliases: Record<string, string>): void;
export function ensureUnifiedReact(from: string, aliases?: Record<string, string>): void;
export class FakeMessageChannel {
  port1: { onmessage: ((ev: { data: unknown }) => void) | null };
  port2: { postMessage: (data: unknown) => void };
}
export function trackMessageChannels(t: { after(fn: () => void): void }): void;
