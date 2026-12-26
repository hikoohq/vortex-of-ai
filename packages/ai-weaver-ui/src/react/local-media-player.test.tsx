import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_UI_PREFERENCES, type UiBridge, type UiPreferences } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import { formatVortexError } from "./errors.js";
import {
  formatLocalMediaDuration,
  formatLocalMediaSize,
  formatLocalMediaTag,
  LocalMediaPlayer,
} from "./local-media-player.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(__dirname, "..", "..");

class FakeNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private _text = "";

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null, text = "") {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this._text = text;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get nodeValue(): string {
    return this._text;
  }
  set nodeValue(val: string) {
    this._text = String(val ?? "");
  }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._text;
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(val: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._text = String(val ?? "");
      return;
    }
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (val) this.appendChild(new FakeNode(3, "#text", this.ownerDocument, String(val)));
  }
  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  contains(other: FakeNode | null): boolean {
    let cur: FakeNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  disabled = false;
  controls = false;
  playsInline = false;
  preload = "";
  src = "";
  videoWidth = 0;
  videoHeight = 0;
  duration = Number.NaN;
  style: Record<string, unknown> = {
    setProperty() {},
    removeProperty() {},
    getPropertyValue() {
      return "";
    },
  };
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(tagName: string, ownerDocument: FakeDocument, namespaceURI?: string) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    if (namespaceURI) this.namespaceURI = namespaceURI;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }
  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(val: string) {
    this.attributes.set("class", val);
  }
  setAttribute(name: string, val: string): void {
    const str = String(val);
    this.attributes.set(name, str);
    if (name === "disabled") this.disabled = true;
    if (name === "src") this.src = str;
    if (name === "controls") this.controls = true;
    if (name === "preload") this.preload = str;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
    if (name === "src") this.src = "";
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: Record<string, unknown>): boolean {
    const type = String(event.type ?? "");
    const target = event.target ?? this;
    const enriched = {
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
      ...event,
      target,
      currentTarget: this,
    };
    for (const listener of this.listeners.get(type) ?? []) listener(enriched);
    if (enriched.bubbles && this.parentNode instanceof FakeElement) {
      this.parentNode.dispatchEvent({ ...enriched, currentTarget: this.parentNode });
    } else if (enriched.bubbles && this.parentNode instanceof FakeDocument) {
      this.parentNode.dispatchEvent({ ...enriched, currentTarget: this.parentNode });
    }
    return !enriched.defaultPrevented;
  }
  focus(): void {}
  blur(): void {}
}

class FakeDocument extends FakeNode {
  defaultView: Record<string, unknown> = {};
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor() {
    super(9, "#document", null);
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns);
  }
  createTextNode(text: string): FakeNode {
    return new FakeNode(3, "#text", this, text);
  }
  createComment(text: string): FakeNode {
    return new FakeNode(8, "#comment", this, text);
  }
  querySelectorAll(): FakeElement[] {
    return [];
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: Record<string, unknown>): boolean {
    const type = String(event.type ?? "");
    for (const listener of this.listeners.get(type) ?? []) listener(event);
    return true;
  }
}

function findElements(root: FakeNode, pred: (el: FakeElement) => boolean): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeNode) => {
    if (node instanceof FakeElement && pred(node)) out.push(node);
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function makeMockBridge(platform: string, nodeId = "local"): UiBridge {
  const prefs: UiPreferences = {
    ...DEFAULT_UI_PREFERENCES,
    locale: i18n.get(),
  };
  return {
    platform,
    nodeId,
    invoke: async () => undefined as never,
    onEvent: () => () => undefined,
    getPreferences: async () => prefs,
    setPreferences: async () => prefs,
    onPreferencesChange: () => () => undefined,
  };
}

function reactProps(el: FakeElement): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? (((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) ?? {}) : {};
}

function triggerReactHandler(el: FakeElement, prop: string, event: Record<string, unknown> = {}): void {
  const fn = reactProps(el)[prop];
  if (typeof fn === "function") {
    (fn as (ev: unknown) => void)({
      target: el,
      currentTarget: el,
      preventDefault() {},
      stopPropagation() {},
      ...event,
    });
    return;
  }
  el.dispatchEvent({ type: prop.replace(/^on/, "").toLowerCase(), target: el, ...event });
}

async function withFakeDom<T>(fn: (doc: FakeDocument, host: FakeElement) => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLIFrameElement",
    "SVGElement",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of keys) {
    if (key in g) saved.set(key, g[key]);
  }
  class FakeIFrameElement extends FakeElement {}
  const doc = new FakeDocument();
  const win: Record<string, unknown> = {
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: "http://localhost/", pathname: "/", search: "", hash: "" },
  };
  doc.defaultView = win;
  g.window = win;
  g.document = doc;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.SVGElement = FakeElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  const host = doc.createElement("div");
  doc.body.appendChild(host);
  try {
    return await fn(doc, host);
  } finally {
    for (const key of keys) {
      if (saved.has(key)) g[key] = saved.get(key);
      else delete g[key];
    }
  }
}

describe("LocalMediaPlayer helpers & errors", () => {
  it("formats media tag, size, and duration cleanly", () => {
    assert.equal(formatLocalMediaTag("video/mp4", "clip.mp4"), "MP4");
    assert.equal(formatLocalMediaTag("video/quicktime", "clip.mov"), "MOV");
    assert.equal(formatLocalMediaTag("audio/mp4", "voice.m4a"), "M4A");
    assert.equal(formatLocalMediaTag("audio/mpeg", "song.mp3"), "MP3");
    assert.equal(formatLocalMediaTag(undefined, "clip.webm"), "WEBM");

    assert.equal(formatLocalMediaSize(512), "512 B");
    assert.equal(formatLocalMediaSize(2048), "2.0 KB");
    assert.equal(formatLocalMediaSize(5 * 1024 * 1024), "5.0 MB");

    assert.equal(formatLocalMediaDuration(9), "0:09");
    assert.equal(formatLocalMediaDuration(125), "2:05");
    assert.equal(formatLocalMediaDuration(3665), "1:01:05");
    assert.equal(formatLocalMediaDuration(Number.NaN), "");
  });

  it("formats OPEN_PATH_UNAVAILABLE and UNSAFE_OPEN_BLOCKED in both zh-CN and en", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.match(
        formatVortexError({ code: "FORBIDDEN", details: { code: "UNSAFE_OPEN_BLOCKED" } }),
        /安全保护.*可执行程序/,
      );
      assert.match(
        formatVortexError({ code: "NOT_SUPPORTED", details: { code: "OPEN_PATH_UNAVAILABLE" } }),
        /系统默认应用/,
      );

      i18n.set("en");
      assert.match(
        formatVortexError({ code: "FORBIDDEN", details: { code: "UNSAFE_OPEN_BLOCKED" } }),
        /executables, scripts, and extensionless files/i,
      );
      assert.match(
        formatVortexError({ code: "NOT_SUPPORTED", details: { code: "OPEN_PATH_UNAVAILABLE" } }),
        /system default app is unavailable/i,
      );
    } finally {
      i18n.set(prevLocale);
    }
  });
});

describe("LocalMediaPlayer component", () => {
  it("renders video, updates metadata, and unmounts video cleanly on decode error with zh-CN/en fallback & busy guard", async () => {
    const prevLocale = i18n.get();
    await withFakeDom(async (_doc, host) => {
      i18n.set("zh-CN");
      let openCalls = 0;
      let revealCalls = 0;
      let resolveOpen: (() => void) | null = null;
      const onOpenDefaultApp = () =>
        new Promise<void>((resolve) => {
          openCalls += 1;
          resolveOpen = resolve;
        });
      const onRevealInFolder = () => {
        revealCalls += 1;
      };

      const root = createRoot(host as unknown as Element);
      const bridge = makeMockBridge("darwin");
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <LocalMediaPlayer
              kind="video"
              src="http://127.0.0.1:43210/media/tok-1"
              mimeType="video/mp4"
              fileName="demo.mp4"
              fileSize={2_097_152}
              onOpenDefaultApp={onOpenDefaultApp}
              onRevealInFolder={onRevealInFolder}
            />
          </UiBridgeProvider>,
        );
      });

      const videos = findElements(host, (el) => el.tagName === "VIDEO");
      assert.equal(videos.length, 1);
      assert.equal(videos[0]?.src, "http://127.0.0.1:43210/media/tok-1");
      assert.equal(videos[0]?.getAttribute("preload"), "metadata");
      assert.match(host.textContent, /MP4/);
      assert.match(host.textContent, /2\.0 MB/);

      // Simulate loadedmetadata
      videos[0]!.videoWidth = 1280;
      videos[0]!.videoHeight = 720;
      videos[0]!.duration = 75;
      await act(async () => {
        triggerReactHandler(videos[0]!, "onLoadedMetadata");
      });
      assert.match(host.textContent, /1280×720/);
      assert.match(host.textContent, /1:15/);

      // Trigger decode onError -> must unmount <video> immediately (no dead black box)
      await act(async () => {
        triggerReactHandler(videos[0]!, "onError");
      });
      assert.equal(findElements(host, (el) => el.tagName === "VIDEO").length, 0);
      assert.match(host.textContent, /内置播放器暂不支持该编码格式/);
      assert.match(host.textContent, /用系统默认应用打开/);
      assert.match(host.textContent, /在访达中显示/);

      // Click Open Default App twice while pending -> busy re-entry guard keeps call count at 1
      const openBtn = findElements(host, (el) => el.getAttribute("data-local-media-action") === "open-default")[0]!;
      await act(async () => {
        triggerReactHandler(openBtn, "onClick");
      });
      assert.equal(openCalls, 1);
      assert.equal(openBtn.disabled, true);
      await act(async () => {
        triggerReactHandler(openBtn, "onClick");
      });
      assert.equal(openCalls, 1);
      await act(async () => {
        resolveOpen?.();
      });
      assert.equal(openBtn.disabled, false);

      // Click Reveal in Finder
      const revealBtn = findElements(host, (el) => el.getAttribute("data-local-media-action") === "reveal")[0]!;
      await act(async () => {
        triggerReactHandler(revealBtn, "onClick");
      });
      assert.equal(revealCalls, 1);

      // Switch locale to en -> labels update live
      await act(async () => {
        i18n.set("en");
      });
      assert.match(host.textContent, /Built-in player cannot decode this format/);
      assert.match(host.textContent, /Open with Default App/);
      assert.match(host.textContent, /Show in Finder/);

      // Switch src -> clears error state immediately and remounts <video>
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={bridge} scrollbars="native">
            <LocalMediaPlayer
              kind="video"
              src="http://127.0.0.1:43210/media/tok-2"
              mimeType="video/webm"
              fileName="ok.webm"
              onOpenDefaultApp={onOpenDefaultApp}
            />
          </UiBridgeProvider>,
        );
      });
      const recoveredVideos = findElements(host, (el) => el.tagName === "VIDEO");
      assert.equal(recoveredVideos.length, 1);
      assert.equal(recoveredVideos[0]?.src, "http://127.0.0.1:43210/media/tok-2");

      await act(async () => {
        root.unmount();
      });
    });
    i18n.set(prevLocale);
  });

  it("renders audio card, non-macOS File Manager label, and remote honest degradation with zero dead buttons", async () => {
    const prevLocale = i18n.get();
    await withFakeDom(async (_doc, host) => {
      i18n.set("en");
      const root = createRoot(host as unknown as Element);
      const linuxBridge = makeMockBridge("linux");

      // Audio normal state on Linux
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={linuxBridge} scrollbars="native">
            <LocalMediaPlayer
              kind="audio"
              src="http://127.0.0.1:43210/media/audio-1"
              mimeType="audio/wav"
              fileName="voice.wav"
              fileSize={4096}
              onRevealInFolder={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      const audios = findElements(host, (el) => el.tagName === "AUDIO");
      assert.equal(audios.length, 1);
      assert.match(host.textContent, /voice\.wav/);
      assert.match(host.textContent, /WAV/);

      // Audio error on Linux shows "Show in File Manager" (not Finder)
      await act(async () => {
        triggerReactHandler(audios[0]!, "onError");
      });
      assert.equal(findElements(host, (el) => el.tagName === "AUDIO").length, 0);
      assert.match(host.textContent, /Show in File Manager/);
      assert.doesNotMatch(host.textContent, /Finder/);

      // Remote unavailable state: mounts NO video/audio and renders ZERO action buttons even if callbacks passed
      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={linuxBridge} scrollbars="native">
            <LocalMediaPlayer
              kind="video"
              src={null}
              mimeType="video/mp4"
              fileName="remote-clip.mp4"
              unavailableReason="remote"
              onOpenDefaultApp={() => {}}
              onRevealInFolder={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      assert.equal(findElements(host, (el) => el.tagName === "VIDEO" || el.tagName === "AUDIO").length, 0);
      assert.equal(findElements(host, (el) => el.tagName === "BUTTON").length, 0);
      assert.match(host.textContent, /remote or web mode/i);

      await act(async () => {
        root.unmount();
      });
    });
    i18n.set(prevLocale);
  });

  it("local-media.css obeys zero hardcoded hex, zero transition:all, and zero bare z-index rules", async () => {
    const css = await readFile(join(pkgRoot, "styles", "local-media.css"), "utf8");
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.equal(/#[0-9a-f]{3,8}\b/i.test(stripped), false, "local-media.css must not hardcode hex colors");
    assert.equal(/transition\s*:[^;]*\ball\b/i.test(stripped), false, "local-media.css must not use transition: all");
    assert.equal(/z-index\s*:\s*\d+/i.test(stripped), false, "local-media.css must not use bare z-index");
    assert.match(css, /@container\s*\(max-width:/);
    assert.match(css, /data-sp-theme="night"/);
  });
});
