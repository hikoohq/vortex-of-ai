import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_UI_PREFERENCES, type UiBridge, type UiPreferences } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import { formatVortexError } from "./errors.js";
import {
  applyMediaRestoreSnapshot,
  canOfferSystemDefaultOpen,
  classifyMediaPlaybackError,
  isUnrecognizedKeyRpcError,
  LocalFileFallbackActions,
  LocalMediaPlayer,
  syncMediaPlaybackOnActiveChange,
} from "./local-media-player.js";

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

describe("LocalMediaPlayer guards & errors", () => {
  it("L0 canOfferSystemDefaultOpen blocks unsafe/extensionless targets and allows normal documents/archives/media", () => {
    assert.equal(canOfferSystemDefaultOpen("sample-archive.zip"), true);
    assert.equal(canOfferSystemDefaultOpen("demo.mp4"), true);
    assert.equal(canOfferSystemDefaultOpen("large-log.txt"), true);
    assert.equal(canOfferSystemDefaultOpen("archive-sample.bin"), false);
    assert.equal(canOfferSystemDefaultOpen("unsafe-script.sh"), false);
    assert.equal(canOfferSystemDefaultOpen("archive-sample.bin ."), false);
    assert.equal(canOfferSystemDefaultOpen("Makefile"), false);
    assert.equal(canOfferSystemDefaultOpen(""), false);
  });

  it("isUnrecognizedKeyRpcError matches only legacy strict-schema unknown-key rejections", () => {
    const keys = ["includeMedia", "includeMediaStream"] as const;
    assert.equal(
      isUnrecognizedKeyRpcError(
        {
          code: "INVALID_ARGUMENT",
          details: {
            issues: [{ code: "unrecognized_keys", message: "Unrecognized keys: \"includeMedia\", \"includeMediaStream\"" }],
          },
        },
        keys,
      ),
      true,
    );
    assert.equal(
      isUnrecognizedKeyRpcError(
        { code: "INVALID_ARGUMENT", message: "Unrecognized key(s) in object: 'includeMediaStream'" },
        keys,
      ),
      true,
    );
    assert.equal(
      isUnrecognizedKeyRpcError(
        {
          code: "INVALID_ARGUMENT",
          details: {
            issues: [
              { code: "unrecognized_keys", message: "Unrecognized keys: \"includeMedia\"" },
              { code: "invalid_type", message: "Required" },
            ],
          },
        },
        keys,
      ),
      false,
    );
    assert.equal(
      isUnrecognizedKeyRpcError({ code: "FORBIDDEN", message: "Unrecognized key: includeMedia" }, keys),
      false,
    );
  });

  it("formats OPEN_PATH_UNAVAILABLE (AP-1148), REVEAL_UNAVAILABLE (AP-1104), UNSAFE_OPEN_BLOCKED (AP-1159), and LOCAL_FILE_PROTECTED (AP-1160) in both zh-CN and en", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.match(
        formatVortexError({ code: "FORBIDDEN", details: { code: "UNSAFE_OPEN_BLOCKED" } }),
        /安全保护.*可执行程序.*AP-1159/,
      );
      assert.match(
        formatVortexError({ code: "NOT_SUPPORTED", details: { code: "OPEN_PATH_UNAVAILABLE" } }),
        /系统默认应用.*AP-1148/,
      );
      assert.match(
        formatVortexError({ code: "NOT_SUPPORTED", details: { code: "REVEAL_UNAVAILABLE" } }),
        /文件管理器中定位.*AP-1104/,
      );
      const protectedZh = formatVortexError({ code: "FORBIDDEN", details: { code: "LOCAL_FILE_PROTECTED" } });
      assert.match(protectedZh, /受保护目录.*符号链接.*AP-1160/);
      assert.doesNotMatch(protectedZh, /出于安全保护|当前上下文无权执行此操作/);

      i18n.set("en");
      assert.match(
        formatVortexError({ code: "FORBIDDEN", details: { code: "UNSAFE_OPEN_BLOCKED" } }),
        /executables, scripts, and extensionless files.*AP-1159/i,
      );
      assert.match(
        formatVortexError({ code: "NOT_SUPPORTED", details: { code: "OPEN_PATH_UNAVAILABLE" } }),
        /system default app is unavailable.*AP-1148/i,
      );
      assert.match(
        formatVortexError({ code: "NOT_SUPPORTED", details: { code: "REVEAL_UNAVAILABLE" } }),
        /revealing files in your file manager is unavailable.*AP-1104/i,
      );
      const protectedEn = formatVortexError({ code: "FORBIDDEN", details: { code: "LOCAL_FILE_PROTECTED" } });
      assert.match(protectedEn, /protected directories.*symbolic links.*played.*AP-1160/i);
      assert.doesNotMatch(protectedEn, /For security|streamed|permission denied in the current context/i);
    } finally {
      i18n.set(prevLocale);
    }
  });
});

describe("LocalMediaPlayer & LocalFileFallbackActions components", () => {
  it("renders video with bordered default action, updates resolution, and unmounts on decode error with zh-CN/en fallback & busy guard", async () => {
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

      const readyOpenBtn = findElements(host, (el) => el.getAttribute("data-local-media-action") === "open-default")[0]!;
      assert.ok(readyOpenBtn, "Ready video bar should show Open with Default App button");
      assert.ok(
        !readyOpenBtn.className.includes("sp-button--quiet") && readyOpenBtn.className.includes("sp-local-media-bar-action"),
        `Expected bordered right-aligned action button, got class="${readyOpenBtn.className}"`,
      );
      assert.equal(findElements(host, (el) => el.getAttribute("data-local-media-action") === "reveal").length, 1);

      // Simulate loadedmetadata -> renders resolution without duplicate duration pill
      videos[0]!.videoWidth = 1280;
      videos[0]!.videoHeight = 720;
      videos[0]!.duration = 75;
      await act(async () => {
        triggerReactHandler(videos[0]!, "onLoadedMetadata");
      });
      assert.match(host.textContent, /1280×720/);
      assert.doesNotMatch(host.textContent, /1:15/);

      // Trigger decode onError -> must unmount <video> immediately (no dead black box)
      await act(async () => {
        triggerReactHandler(videos[0]!, "onError");
      });
      assert.equal(findElements(host, (el) => el.tagName === "VIDEO").length, 0);
      assert.match(host.textContent, /内置播放器暂不支持该编码格式/);
      assert.match(host.textContent, /用系统默认应用打开/);
      assert.match(host.textContent, /在访达中显示/);
      assert.equal(findElements(host, (el) => el.getAttribute("data-local-media-action") === "reveal").length, 1);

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

  it("renders audio without duplicate filename header, uses File Manager on Linux, and degrades honestly on remote", async () => {
    const prevLocale = i18n.get();
    await withFakeDom(async (_doc, host) => {
      i18n.set("en");
      const root = createRoot(host as unknown as Element);
      const linuxBridge = makeMockBridge("linux");

      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={linuxBridge} scrollbars="native">
            <LocalMediaPlayer
              kind="audio"
              src="http://127.0.0.1:43210/media/audio-1"
              mimeType="audio/wav"
              fileName="voice.wav"
              onOpenDefaultApp={() => {}}
              onRevealInFolder={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      const audios = findElements(host, (el) => el.tagName === "AUDIO");
      assert.equal(audios.length, 1);
      assert.match(audios[0]!.getAttribute("aria-label") ?? "", /voice\.wav/);
      assert.doesNotMatch(host.textContent, /voice\.wav/, "Audio ready state should not duplicate host filename header");
      assert.match(host.textContent, /WAV/);
      const audioOpenBtn = findElements(host, (el) => el.getAttribute("data-local-media-action") === "open-default")[0]!;
      assert.ok(audioOpenBtn.className.includes("sp-local-media-bar-action") && !audioOpenBtn.className.includes("sp-button--quiet"));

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

  it("LocalFileFallbackActions hides Open for unsafe suffixes and renders parent-folder copy for symlinks", async () => {
    const prevLocale = i18n.get();
    await withFakeDom(async (_doc, host) => {
      i18n.set("zh-CN");
      const root = createRoot(host as unknown as Element);
      const macBridge = makeMockBridge("darwin");

      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={macBridge} scrollbars="native">
            <LocalFileFallbackActions
              fileName="archive-sample.bin"
              onOpenDefaultApp={() => {}}
              onRevealInFolder={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      assert.equal(findElements(host, (el) => el.getAttribute("data-local-media-action") === "open-default").length, 0);
      assert.equal(findElements(host, (el) => el.getAttribute("data-local-media-action") === "reveal").length, 1);

      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={macBridge} scrollbars="native">
            <LocalFileFallbackActions
              fileName="sample-archive.zip"
              onOpenDefaultApp={() => {}}
              onRevealInFolder={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      assert.equal(findElements(host, (el) => el.getAttribute("data-local-media-action") === "open-default").length, 1);
      assert.equal(findElements(host, (el) => el.getAttribute("data-local-media-action") === "reveal").length, 1);

      await act(async () => {
        root.render(
          <UiBridgeProvider bridge={macBridge} scrollbars="native">
            <LocalFileFallbackActions
              revealParentFolder
              onRevealInFolder={() => {}}
            />
          </UiBridgeProvider>,
        );
      });
      assert.match(host.textContent, /在访达中打开所在目录/);
      await act(async () => {
        i18n.set("en");
      });
      assert.match(host.textContent, /Show Parent Folder in Finder/);

      await act(async () => {
        root.unmount();
      });
    });
    i18n.set(prevLocale);
  });

  it("W6-25: syncMediaPlaybackOnActiveChange pauses playing media when hidden, keeps currentTime, and never auto-plays on return", () => {
    const media = { paused: false, currentTime: 42.5, pauseCalls: 0, pause() { this.paused = true; this.pauseCalls += 1; } };
    assert.equal(syncMediaPlaybackOnActiveChange(media, true), false);
    assert.equal(media.paused, false);
    assert.equal(syncMediaPlaybackOnActiveChange(media, false), true);
    assert.equal(media.paused, true);
    assert.equal(media.currentTime, 42.5);
    assert.equal(syncMediaPlaybackOnActiveChange(media, false), false);
    assert.equal(syncMediaPlaybackOnActiveChange(media, true), false);
    assert.equal(media.paused, true);
    assert.equal(media.pauseCalls, 1);
  });

  it("W17-D2-07/D4-03: classifies binary stream/decode errors, restores time+intent, stops continuous auto-retry at manual reload, and preserves error on empty refresh", async () => {
    assert.equal(classifyMediaPlaybackError({ errorCode: 3, hasLoadedMetadata: true }), "decode");
    assert.equal(classifyMediaPlaybackError({ errorCode: 1, hasLoadedMetadata: true }), "decode");
    assert.equal(classifyMediaPlaybackError({ errorCode: 4, hasLoadedMetadata: false }), "decode");
    assert.equal(classifyMediaPlaybackError({ errorCode: 2, hasLoadedMetadata: false }), "stream");
    assert.equal(classifyMediaPlaybackError({ errorCode: 4, hasLoadedMetadata: true }), "stream");

    let playCalls = 0;
    const pausedTarget = { currentTime: 0, duration: 300, play: () => { playCalls += 1; } };
    applyMediaRestoreSnapshot(pausedTarget, { time: 142.5, shouldPlay: false }, true);
    assert.equal(pausedTarget.currentTime, 142.5);
    assert.equal(playCalls, 0);

    const playingTarget = { currentTime: 0, duration: 300, play: () => { playCalls += 1; } };
    applyMediaRestoreSnapshot(playingTarget, { time: 90, shouldPlay: true }, true);
    assert.equal(playingTarget.currentTime, 90);
    assert.equal(playCalls, 1);

    // Inactive pane must restore time without resuming playback.
    applyMediaRestoreSnapshot(playingTarget, { time: 110, shouldPlay: true }, false);
    assert.equal(playingTarget.currentTime, 110);
    assert.equal(playCalls, 1);

    // Reuses existing FakeDom: continuous read failure after loadedmetadata lands on manual retry (no infinite loop),
    // empty refresh retains stream-error + manual reload CTA, and code===1 abort triggers 0 refresh calls.
    await withFakeDom(async (_doc, host) => {
      const root = createRoot(host as unknown as Element);
      const bridge = makeMockBridge("darwin");
      let refreshCalls = 0;
      let nextUrl: string | null = "http://127.0.0.1:43210/media/tok-2";
      let currentSrc: string | undefined = "http://127.0.0.1:43210/media/tok-1";
      const renderPlayer = async () => {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <LocalMediaPlayer
                kind="video"
                src={currentSrc}
                fileName="long.mp4"
                fileKey="/tmp/long.mp4"
                unavailableReason={!currentSrc ? "unsupported" : undefined}
                onRefreshStream={async () => {
                  refreshCalls += 1;
                  currentSrc = nextUrl ?? undefined;
                  return nextUrl;
                }}
              />
            </UiBridgeProvider>,
          );
        });
      };
      await renderPlayer();
      const v1 = findElements(host, (el) => el.tagName === "VIDEO")[0]!;
      // code===1 abort must be ignored without RPC or unmount
      (v1 as unknown as Record<string, unknown>).error = { code: 1 };
      await act(async () => { triggerReactHandler(v1, "onError"); });
      assert.equal(refreshCalls, 0);
      assert.equal(findElements(host, (el) => el.tagName === "VIDEO").length, 1);

      // loadedmetadata -> network error -> auto-refreshes once to tok-2
      (v1 as unknown as Record<string, unknown>).error = null;
      await act(async () => { triggerReactHandler(v1, "onLoadedMetadata"); });
      (v1 as unknown as Record<string, unknown>).error = { code: 2 };
      await act(async () => { triggerReactHandler(v1, "onError"); });
      assert.equal(refreshCalls, 1);
      await renderPlayer();

      // tok-2 loads metadata (no seeked/playing progress yet) then fails again -> MUST stop auto-retry & show retry-stream
      const v2 = findElements(host, (el) => el.tagName === "VIDEO")[0]!;
      await act(async () => { triggerReactHandler(v2, "onLoadedMetadata"); });
      (v2 as unknown as Record<string, unknown>).error = { code: 2 };
      await act(async () => { triggerReactHandler(v2, "onError"); });
      assert.equal(refreshCalls, 1);
      assert.equal(findElements(host, (el) => el.getAttribute("data-media-state") === "stream-error").length, 1);
      const retryBtn = findElements(host, (el) => el.getAttribute("data-local-media-action") === "retry-stream")[0]!;
      assert.ok(retryBtn);

      // Manual retry returns null/empty mediaStreamUrl -> stays stream-error with manual reload CTA intact
      nextUrl = null;
      await act(async () => { triggerReactHandler(retryBtn, "onClick"); });
      await renderPlayer();
      assert.equal(refreshCalls, 2);
      assert.equal(findElements(host, (el) => el.getAttribute("data-media-state") === "stream-error").length, 1);
      assert.equal(findElements(host, (el) => el.getAttribute("data-local-media-action") === "retry-stream").length, 1);
      await act(async () => { root.unmount(); });
    });
  });
});
