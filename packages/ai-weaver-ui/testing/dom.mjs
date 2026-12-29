// Shared by Node tests only. Keep component-specific behavior in the consuming fixture.
export class FakeEventTarget {
  listeners = new Map();

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(event) {
    for (const fn of [...(this.listeners.get(event.type) ?? [])]) fn.call(this, event);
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
      for (const node of [...child.childNodes]) this.insertBefore(node, ref);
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
      value: "", name: "", type: "", src: "", tabIndex: 0,
      scrollTop: 0, scrollHeight: 100, clientWidth: 1280, clientHeight: 100, offsetWidth: 200, offsetHeight: 32,
    });
  }

  get children() { return this.childNodes.filter(node => node instanceof FakeElement); }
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
    if (["value", "type", "name", "src"].includes(name)) this[name] = text;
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
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  scrollIntoView() {}
  scrollTo() {}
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

class FakeText extends FakeNode {
  constructor(text, doc) { super(3, "#text", doc, text); }
}

export class FakeDocument extends FakeNode {
  defaultView = null;
  visibilityState = "visible";

  constructor() {
    super(9, "#document", null);
    this.documentElement = this.appendChild(this.createElement("html"));
    this.head = this.documentElement.appendChild(this.createElement("head"));
    this.body = this.documentElement.appendChild(this.createElement("body"));
    this.activeElement = this.body;
  }
  createElement(tag) {
    const Element = htmlTypes[tag.toLowerCase()] ?? FakeElement;
    return new Element(tag, this);
  }
  createElementNS(ns, tag) { return new FakeElement(tag, this, ns); }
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

export function installFakeDom() {
  const document = new FakeDocument();
  const container = document.body.appendChild(document.createElement("div"));
  const frames = new Set();
  const globals = {
    document, Node: FakeNode, Text: FakeText, Element: FakeElement, HTMLElement: FakeElement, SVGElement: FakeElement,
    ...Object.fromEntries(Object.values(htmlTypes).map(type => [type.name, type])),
    MutationObserver, ResizeObserver,
    localStorage: makeMemoryStorage(), sessionStorage: makeMemoryStorage(),
    requestAnimationFrame(cb) {
      const id = setTimeout(() => { frames.delete(id); cb(Date.now()); }, 0);
      frames.add(id);
      return id;
    },
    cancelAnimationFrame(id) { clearTimeout(id); frames.delete(id); },
  };
  const window = Object.assign(new FakeEventTarget(), globals, {
    innerWidth: 1280, innerHeight: 800,
    setTimeout, clearTimeout, setInterval, clearInterval,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: el => el.style,
  });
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
  return { document, doc: document, window, container, restore };
}

export async function withFakeDom(fn) {
  const env = installFakeDom();
  try {
    return await fn(env);
  } finally {
    env.restore();
  }
}

export function getReactProps(el) {
  const key = Object.keys(el).find(name => name.startsWith("__reactProps$"));
  return key ? el[key] : undefined;
}
