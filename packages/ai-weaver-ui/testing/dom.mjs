// Shared by Node tests only. Keep component-specific behavior in the consuming fixture.
import { createRequire, register } from "node:module";
import { pathToFileURL } from "node:url";

const capture = options => options === true || options?.capture;
export class FakeEventTarget {
  listeners = new Map();

  addEventListener(type, fn, options) {
    const listeners = capture(options) ? this.captures ??= new Map() : this.listeners;
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  }
  removeEventListener(type, fn, options) {
    (capture(options) ? this.captures : this.listeners)?.get(type)?.delete(fn);
  }
  dispatchEvent(event) {
    for (const list of [this.captures, this.listeners])
      for (const fn of [...(list?.get(event.type) ?? [])]) fn.call(this, event);
    return !event.defaultPrevented;
  }
}

export class FakeNode extends FakeEventTarget {
  parentNode = null;
  childNodes = [];

  constructor(nodeType, nodeName, ownerDocument, text = "") {
    super();
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this.nodeValue = text;
  }

  get parentElement() { return this.parentNode instanceof FakeElement ? this.parentNode : null; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get lastElementChild() { return this.childNodes.findLast(child => child.nodeType === 1) ?? null; }
  get data() { return this.nodeValue; }
  set data(value) { this.nodeValue = String(value ?? ""); }
  appendData(value) { this.data += value; }
  append(...items) {
    for (const item of items) this.appendChild(typeof item === "string" ? new FakeText(item, this.ownerDocument) : item);
  }
  replaceChild(next, old) {
    if (old === next || old.parentNode !== this) return old;
    this.insertBefore(next, old);
    return this.removeChild(old);
  }
  cloneNode(deep = false) {
    const copy = this.nodeType === 1 ? new FakeElement(this.tagName, this.ownerDocument, this.namespaceURI)
      : this.nodeType === 3 ? new FakeText(this.data, this.ownerDocument)
      : new FakeNode(this.nodeType, this.nodeName, this.ownerDocument, this.data);
    if (this.nodeType === 1) {
      for (const [key, value] of this.attributes) copy.setAttribute(key, value);
      for (const key of ["title", "start", "href", "defaultChecked"]) copy[key] = this[key];
      Object.assign(copy.dataset, this.dataset);
      Object.assign(copy.style, this.style);
    }
    if (deep) for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    return copy;
  }
  // Structural snapshot for incremental rendering comparisons, not browser HTML.
  html() {
    if (this.nodeType === 3) return this.data.replaceAll("<", "&lt;");
    const children = this.childNodes.map(child => child.html()).join("");
    if (this.nodeType === 11) return children;
    const shell = [this.nodeName, this.nodeValue, this.title, this.type, this.start, this.href, this.defaultChecked,
      this.dataset, this.style, this.attributes && [...this.attributes]];
    return "<" + JSON.stringify(shell) + ">" + children + "</>";
  }
  isEqualNode(other) { return this === other || (other?.nodeType === this.nodeType && this.html() === other.html()); }
  dispatchEvent(raw) {
    if (this.nodeType === 9) return super.dispatchEvent(raw);
    const event = { target: this, srcElement: this, bubbles: true, cancelable: true, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stopped = this.immediate = true; }, ...raw };
    const path = [];
    for (let el = this; el; el = el.parentNode) path.push(el);
    const invoke = (el, list) => {
      event.currentTarget = el;
      for (const fn of [...(list?.get(event.type) ?? [])]) {
        fn.call(el, event);
        if (event.immediate) break;
      }
    };
    for (let i = path.length - 1; i >= 0 && !event.stopped; i--) invoke(path[i], path[i].captures);
    for (const el of path) {
      if (event.stopped) break;
      invoke(el, el.listeners);
      if (!event.bubbles) break;
    }
    return !event.defaultPrevented;
  }
  get previousSibling() {
    const siblings = this.parentNode?.childNodes;
    return siblings?.[siblings.indexOf(this) - 1] ?? null;
  }
  get nextSibling() {
    const siblings = this.parentNode?.childNodes;
    return siblings?.[siblings.indexOf(this) + 1] ?? null;
  }
  get isConnected() { return this.nodeType === 9 || !!this.parentNode?.isConnected; }
  contains(node) {
    for (; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
  get textContent() {
    return this.nodeType === 3 || this.nodeType === 8
      ? this.nodeValue
      : this.childNodes.map(child => child.textContent).join("");
  }
  set textContent(value) {
    const text = String(value ?? "");
    if (this.nodeType === 3 || this.nodeType === 8) this.nodeValue = text;
    else if (text) this.replaceChildren(text);
    else this.replaceChildren();
  }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, ref) {
    if (child === ref) return child;
    if (child.nodeType === 11) {
      const index = ref ? this.childNodes.indexOf(ref) : -1;
      const tail = index < 0 ? [] : this.childNodes.splice(index);
      for (const node of child.childNodes) { node.parentNode = this; this.childNodes.push(node); }
      child.childNodes.length = 0;
      for (const node of tail) this.childNodes.push(node);
      return child;
    }
    child.remove();
    child.parentNode = this;
    const index = ref ? this.childNodes.indexOf(ref) : -1;
    if (index < 0) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    return child;
  }
  removeChild(child) {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) {
      this.childNodes.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove() { this.parentNode?.removeChild(this); }
  replaceChildren(...children) {
    for (const node of this.childNodes) node.parentNode = null;
    this.childNodes.length = 0;
    for (const node of children) {
      this.appendChild(typeof node === "string" ? new FakeText(node, this.ownerDocument) : node);
    }
  }

  findAll(predicate) {
    const found = [];
    const visit = parent => {
      for (const child of parent.childNodes) {
        if (child instanceof FakeElement && predicate(child)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelectorAll(selector) { return this.findAll(el => el.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  find(test) { return this.findAll(test)[0] ?? null; }
}

const dataKey = name => name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
const flags = new Map(["hidden", "disabled", "checked", "inert", "readOnly"].map(name => [name.toLowerCase(), name]));

export class FakeElement extends FakeNode {
  attributes = new Map();
  dataset = {};
  style = {
    setProperty(name, value) { this[name] = String(value); },
    getPropertyValue(name) { return this[name] ?? ""; },
    removeProperty(name) {
      const value = this.getPropertyValue(name);
      delete this[name];
      return value;
    },
  };

  constructor(tagName, ownerDocument = null, namespaceURI = "http://www.w3.org/1999/xhtml") {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = this.nodeName;
    this.namespaceURI = namespaceURI;
    for (const flag of flags.values()) this[flag] = false;
    Object.assign(this, {
      value: "", defaultValue: "", selectionStart: 0, selectionEnd: 0, src: "", tabIndex: 0,
      scrollTop: 0, scrollHeight: 100, clientWidth: 1280, clientHeight: 100, offsetWidth: 200, offsetHeight: 32,
    });
  }

  get children() { return this.childNodes.filter(node => node instanceof FakeElement); }
  get value() { return this._value; }
  set value(value) { this._value = String(value ?? ""); }
  get name() { return this.getAttribute("name") ?? ""; }
  set name(value) { this.setAttribute("name", value); }
  get type() { return this.getAttribute("type") ?? (this.tagName === "INPUT" ? "text" : ""); }
  set type(value) { this.setAttribute("type", value); }
  get placeholder() { return this.getAttribute("placeholder") ?? ""; }
  set placeholder(value) { this.setAttribute("placeholder", value); }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  select() { this.setSelectionRange(0, this.value.length); }
  click() { this.dispatchEvent({ type: "click", bubbles: true, button: 0, detail: 1 }); }
  setAttributeNS(_ns, name, value) { this.setAttribute(name, value); }
  get id() { return this.getAttribute("id") ?? ""; }
  set id(value) { this.setAttribute("id", value); }
  get className() { return this.getAttribute("class") ?? ""; }
  set className(value) { this.setAttribute("class", value); }
  get classList() {
    const read = () => new Set(this.className.split(/\s+/).filter(Boolean));
    const change = (names, add) => {
      const tokens = read();
      for (const name of names) {
        if (add) tokens.add(name);
        else tokens.delete(name);
      }
      this.className = [...tokens].join(" ");
    };
    return {
      contains: name => read().has(name),
      add: (...names) => change(names, true),
      remove: (...names) => change(names, false),
      toggle(name, force = !read().has(name)) { change([name], force); return force; },
    };
  }
  setAttribute(name, value) {
    const text = String(value);
    this.attributes.set(name, text);
    if (flags.has(name)) this[flags.get(name)] = true;
    if (name === "value" || name === "src") this[name] = text;
    if (name === "tabindex") this.tabIndex = Number(text);
    if (name.startsWith("data-")) this.dataset[dataKey(name)] = text;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (flags.has(name)) this[flags.get(name)] = false;
    if (name === "src") this.src = "";
    if (name.startsWith("data-")) delete this.dataset[dataKey(name)];
  }
  getAttribute(name) {
    return (name.startsWith("data-") ? this.dataset[dataKey(name)] : this.attributes.get(name)) ?? null;
  }
  hasAttribute(name) { return this.getAttribute(name) !== null; }

  matches(selector) {
    return selector.split(",").some(raw => {
      let part = raw.trim();
      if (!part) return false;
      if (/:not\(\[disabled\]\)|:not\(:disabled\)/.test(part) && this.disabled) return false;
      part = part.replace(/:not\(\[disabled\]\)|:not\(:disabled\)/g, "");
      const tag = /^[a-z][\w-]*/i.exec(part)?.[0];
      if (tag && tag.toUpperCase() !== this.tagName) return false;
      if (tag) part = part.slice(tag.length);
      while (part) {
        const token = /^(?:#([\w-]+)|\.([\w-]+)|\[([\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s'"\]]+)))?\])/.exec(part);
        if (!token) return false;
        const [match, id, cls, attr, double, single, bare] = token;
        if (id && this.id !== id) return false;
        if (cls && !this.classList.contains(cls)) return false;
        const value = double ?? single ?? bare;
        if (attr && (value === undefined ? !this.hasAttribute(attr) : this.getAttribute(attr) !== value)) return false;
        part = part.slice(match.length);
      }
      return true;
    });
  }
  closest(selector) {
    for (let el = this; el instanceof FakeElement; el = el.parentNode) if (el.matches(selector)) return el;
    return null;
  }
  focus() {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
      this.ownerDocument.focusedLog.push({ id: this.id, name: this.name, tag: this.tagName });
    }
  }
  blur() { if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  scrollIntoView() {}
  scrollTo() {}
  getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()]; }
  getBoundingClientRect() {
    const { offsetWidth: width, offsetHeight: height } = this;
    return { top: 0, left: 0, right: width, bottom: height, width, height };
  }
}

const htmlTypes = {
  __proto__: null,
  input: class HTMLInputElement extends FakeElement {},
  textarea: class HTMLTextAreaElement extends FakeElement {},
  select: class HTMLSelectElement extends FakeElement {},
  button: class HTMLButtonElement extends FakeElement {},
  iframe: class HTMLIFrameElement extends FakeElement {},
};

export class FakeText extends FakeNode {
  constructor(text, doc) { super(3, "#text", doc, text); }
}

export class FakeDocument extends FakeNode {
  defaultView = null;
  visibilityState = "visible";
  hidden = false;
  oninput = null;
  focusedLog = [];

  constructor(setupElement) {
    super(9, "#document", null);
    this.setupElement = setupElement;
    this.documentElement = this.appendChild(this.createElement("html"));
    this.head = this.documentElement.appendChild(this.createElement("head"));
    this.body = this.documentElement.appendChild(this.createElement("body"));
    this.activeElement = this.body;
  }
  createElement(tag) {
    const Element = htmlTypes[tag.toLowerCase()] ?? FakeElement;
    const el = new Element(tag, this);
    this.setupElement?.(el);
    return el;
  }
  createElementNS(ns, tag) {
    const el = new FakeElement(tag, this, ns);
    this.setupElement?.(el);
    return el;
  }
  createTextNode(text) { return new FakeText(String(text), this); }
  createComment(text) { return new FakeNode(8, "#comment", this, String(text)); }
  createDocumentFragment() { return new FakeNode(11, "#document-fragment", this); }
  getElementById(id) { return this.findAll(el => el.getAttribute("id") === id)[0] ?? null; }
}

export function makeMemoryStorage() {
  const store = new Map();
  return {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: key => { store.delete(key); },
    clear: () => store.clear(),
  };
}

class MutationObserver {
  observe() {}
  disconnect() {}
}
class ResizeObserver extends MutationObserver {
  unobserve() {}
}

export function installFakeDom({ setupElement, syncRaf, reducedMotion, globals: extras, window: overrides } = {}) {
  const document = new FakeDocument(setupElement);
  const container = document.body.appendChild(document.createElement("div"));
  const frames = new Set();
  const globals = {
    document, Node: FakeNode, Text: FakeText, Element: FakeElement, HTMLElement: FakeElement, SVGElement: FakeElement,
    ...Object.fromEntries(Object.values(htmlTypes).map(type => [type.name, type])),
    MutationObserver, ResizeObserver,
    localStorage: makeMemoryStorage(), sessionStorage: makeMemoryStorage(),
    requestAnimationFrame(cb) {
      if (syncRaf) { cb(0); return 1; }
      const id = setTimeout(() => { frames.delete(id); cb(Date.now()); }, 0);
      frames.add(id);
      return id;
    },
    cancelAnimationFrame(id) { clearTimeout(id); frames.delete(id); },
    ...extras,
  };
  const window = Object.assign(new FakeEventTarget(), globals, {
    innerWidth: 1280, innerHeight: 800,
    setTimeout, clearTimeout, setInterval, clearInterval,
    location: { href: "http://localhost/", pathname: "/", search: "", hash: "" },
    matchMedia: () => ({ matches: !!reducedMotion, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: el => el.style,
  }, overrides);
  document.defaultView = window;

  // Node can expose lazy storage getters. Save descriptors without invoking them.
  const saved = new Map();
  for (const [key, value] of Object.entries({ ...globals, window, IS_REACT_ACT_ENVIRONMENT: true })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  function restore() {
    for (const id of frames) clearTimeout(id);
    frames.clear();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    saved.clear();
  }
  return { document, doc: document, window, container, restore, focusedLog: document.focusedLog };
}

export async function withFakeDom(fn, options) {
  const env = installFakeDom(options);
  try {
    return await fn(env);
  } finally {
    env.restore();
  }
}

export const domFixture = options => fn => withFakeDom(fn, options);

export function recordAnimations(el, calls) {
  el.animate = (keyframes, options) => {
    let resolve;
    const finished = new Promise(done => { resolve = done; });
    const call = { el, keyframes, options, resolve, cancelled: false };
    calls.push(call);
    return { finished, cancel: () => { call.cancelled = true; } };
  };
}

export function getReactProps(el) {
  const key = Object.keys(el).find(name => name.startsWith("__reactProps$"));
  return key ? el[key] : undefined;
}

export const reactProps = el => getReactProps(el) ?? {};
export function triggerReactProp(el, prop, event = {}) {
  const fn = reactProps(el)[prop];
  if (typeof fn === "function") return fn({ target: el, currentTarget: el, button: 0, preventDefault() {}, stopPropagation() {}, ...event });
}
export async function flushMicrotasks(rounds = 6, waitMs) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
  if (waitMs !== undefined) await new Promise(resolve => setTimeout(resolve, waitMs));
}

export function registerModuleAliases(aliases) {
  const loader = `const urls = ${JSON.stringify(aliases)};
    export function resolve(name, context, next) {
      return Object.hasOwn(urls, name) ? { url: urls[name], shortCircuit: true } : next(name, context);
    }`;
  register("data:text/javascript;base64," + Buffer.from(loader).toString("base64"));
}
let registered = false;
export function ensureUnifiedReact(from, aliases) {
  if (registered) return;
  const require = createRequire(from);
  const names = ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-dom/client", "react-dom/server"];
  registerModuleAliases({ ...Object.fromEntries(names.map(name => [name, pathToFileURL(require.resolve(name)).href])), ...aliases });
  registered = true;
}

export class FakeMessageChannel {
  port1 = { onmessage: null };
  port2 = { postMessage: data => setTimeout(() => this.port1.onmessage?.({ data }), 0).unref() };
}
export function trackMessageChannels(t) {
  const Channel = globalThis.MessageChannel, channels = [];
  globalThis.MessageChannel = class extends Channel {
    constructor() { super(); channels.push(this); }
  };
  t.after(() => {
    for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
    globalThis.MessageChannel = Channel;
  });
}
