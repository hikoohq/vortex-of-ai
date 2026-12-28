import * as assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_UI_PREFERENCES,
  NOTIFICATIONS_CHANGED_EVENT,
  unavailable,
  type NotificationCenterItem,
  type NotificationCenterSnapshot,
  type UiBridge,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import { dialogStack, ESCAPE_PRIORITY_POPOVER } from "./dialog-stack.js";
import { selectUninstalledGuideAdapters } from "./harness-install-guide.js";
import {
  filterNotificationItems,
  formatNotificationBadgeCount,
  NotificationCenterPanel,
  resolveNotificationCopy,
} from "./notification-center.js";
import { PaperToastProvider } from "./paper-toast.js";

afterEach(() => {
  i18n.set("zh-CN");
});

const baseItem = (overrides: Partial<NotificationCenterItem>): NotificationCenterItem => ({
  id: "n-1",
  dedupKey: "system:test:1",
  category: "system",
  severity: "info",
  title: "Fallback title",
  body: "Fallback body",
  createdAt: "2026-12-07T10:00:00.000Z",
  updatedAt: "2026-12-07T10:00:00.000Z",
  read: false,
  dismissed: false,
  ...overrides,
});

test("resolveNotificationCopy formats bilingual copy from structured fields", () => {
  const restart = baseItem({
    category: "client-restart",
    clientRestart: {
      targetId: "antigravity",
      displayName: "Antigravity",
      currentVersion: "0.3.16",
      targetVersion: "0.3.17",
      recoveryAction: "reopen-desktop",
    },
  });
  const quotaLow = baseItem({
    category: "quota",
    severity: "warn",
    quota: {
      scope: "gateway",
      scopeId: "opencode-go",
      displayName: "OpenCode Go",
      state: "low",
      windowKey: "5h",
      remainingPercent: 18,
    },
  });
  const update = baseItem({
    code: "APP_UPDATE_AVAILABLE",
    fingerprint: "0.3.18",
  });
  const permDenied = baseItem({
    code: "MACOS_PERMISSION_DENIED",
    body: "Accessibility permission denied (raw English fallback)",
  });
  const updateReq = baseItem({
    code: "APP_UPDATE_REQUIRED",
    fingerprint: "0.4.0",
    body: "Stale initial locale body",
  });

  i18n.set("zh-CN");
  assert.match(resolveNotificationCopy(restart, "zh-CN").title, /Antigravity/);
  assert.match(resolveNotificationCopy(restart, "zh-CN").body, /v0\.3\.16 → v0\.3\.17/);
  assert.match(resolveNotificationCopy(quotaLow, "zh-CN").title, /额度偏低/);
  assert.match(resolveNotificationCopy(quotaLow, "zh-CN").body, /18%/);
  assert.match(resolveNotificationCopy(update, "zh-CN").title, /v0\.3\.18/);
  assert.match(resolveNotificationCopy(permDenied, "zh-CN").body, /辅助功能/);
  assert.match(resolveNotificationCopy(updateReq, "zh-CN").body, /最低兼容版本/);

  i18n.set("en");
  assert.match(resolveNotificationCopy(restart, "en").title, /Antigravity/);
  assert.match(resolveNotificationCopy(quotaLow, "en").title, /OpenCode Go quota low/i);
  assert.match(resolveNotificationCopy(update, "en").title, /v0\.3\.18/);
  assert.match(resolveNotificationCopy(permDenied, "en").body, /System Settings/i);
  assert.match(resolveNotificationCopy(updateReq, "en").body, /minimum supported version/i);
});

test("filterNotificationItems orders unread first, excludes dismissed, and formats badge", () => {
  const items = [
    baseItem({ id: "read-new", category: "quota", read: true, updatedAt: "2026-12-07T12:00:00.000Z" }),
    baseItem({ id: "unread-old", category: "quota", read: false, updatedAt: "2026-12-07T09:00:00.000Z" }),
    baseItem({ id: "unread-new", category: "system", read: false, updatedAt: "2026-12-07T11:00:00.000Z" }),
    baseItem({ id: "gone", category: "quota", read: false, dismissed: true, updatedAt: "2026-12-07T13:00:00.000Z" }),
  ];
  assert.deepEqual(
    filterNotificationItems(items, "all").map((i) => i.id),
    ["unread-new", "unread-old", "read-new"],
  );
  assert.deepEqual(
    filterNotificationItems(items, "quota").map((i) => i.id),
    ["unread-old", "read-new"],
  );
  assert.equal(formatNotificationBadgeCount(0), "");
  assert.equal(formatNotificationBadgeCount(7), "7");
  assert.equal(formatNotificationBadgeCount(120), "99+");
});

test("selectUninstalledGuideAdapters filters registered/discovered adapters", () => {
  const adapters = [
    { targetId: "zed", displayName: "Zed", installGuide: { summary: "Install Zed", downloadUrl: "https://zed.dev", steps: ["Download"] } },
    { targetId: "aider", displayName: "Aider", installGuide: { summary: "Install Aider", downloadUrl: "https://aider.chat", steps: ["pip"] } },
    { targetId: "codex", displayName: "Codex", installGuide: { summary: "Install Codex", downloadUrl: "https://openai.com", steps: ["npm"] } },
    { targetId: "claude", displayName: "Claude", installGuide: { summary: "Install Claude", downloadUrl: "https://claude.ai", steps: ["npm"] } },
    { targetId: "empty", displayName: "Empty" },
  ];
  const out = selectUninstalledGuideAdapters(adapters, new Set(["codex"]), new Set(["claude"]));
  assert.deepEqual(out.map((a) => a.targetId), ["aider", "zed"]);
});

test("resolveNotificationCopy localizes native account quota alerts without leaking the raw native-* ID", () => {
  const nativeId = "native-codex-cli";
  const mk = (state: "low" | "exhausted" | "reset") => baseItem({
    category: "quota",
    severity: state === "reset" ? "info" : "warn",
    quota: { scope: "account", scopeId: nativeId, state, windowKey: "5h", remainingPercent: 12 },
  });
  for (const [locale, label] of [["zh-CN", "本机原生"], ["en", "Local Native"]] as const) {
    i18n.set(locale);
    for (const state of ["low", "exhausted", "reset"] as const) {
      const copy = resolveNotificationCopy(mk(state), locale);
      const text = `${copy.title} ${copy.body} ${copy.badgeLabel}`;
      assert.doesNotMatch(text, /native-/, `${locale}/${state} must not leak raw native-* ID`);
      assert.ok(text.includes(label), `${locale}/${state} must include localized native label`);
    }
  }
});

test("resolveNotificationCopy prefers the loaded account record: native slot localizes, legacy native-* managed row keeps its own name", () => {
  const nativeId = "native-codex-cli";
  const legacyId = "native-backup";
  const legacyItem = baseItem({
    category: "quota",
    severity: "warn",
    quota: { scope: "account", scopeId: legacyId, displayName: "旧托管", state: "low", windowKey: "5h", remainingPercent: 15 },
  });
  i18n.set("zh-CN");
  // With records: only isNative === true localizes; a legacy managed row keeps its displayName (not mislabeled as native slot).
  const records = new Map<string, { id: string; isNative?: true }>([
    [nativeId, { id: nativeId, isNative: true }],
    [legacyId, { id: legacyId }],
  ]);
  const legacyCopy = resolveNotificationCopy(legacyItem, "zh-CN", Date.now(), records);
  assert.match(legacyCopy.title, /旧托管/);
  assert.doesNotMatch(legacyCopy.title, /本机原生/);
  const nativeItem = baseItem({
    category: "quota",
    severity: "warn",
    quota: { scope: "account", scopeId: nativeId, state: "exhausted", windowKey: "7d", remainingPercent: 0 },
  });
  const nativeCopy = resolveNotificationCopy(nativeItem, "zh-CN", Date.now(), records);
  assert.match(nativeCopy.title, /本机原生/);
  assert.doesNotMatch(`${nativeCopy.title} ${nativeCopy.body}`, /native-/);
  // Without records, prefix fallback still protects the raw ID from leaking.
  const fallback = resolveNotificationCopy(nativeItem, "zh-CN");
  assert.match(fallback.title, /本机原生/);
  assert.doesNotMatch(`${fallback.title} ${fallback.body}`, /native-/);
});

test("V18-33: resolveNotificationCopy resolves managed account labels and never leaks raw UUIDs", () => {
  const uuid = "6f8a3c21-4b92-4e1a-9d07-8a1c3f5b2e10";
  const persistedNoName = baseItem({
    category: "quota",
    severity: "warn",
    quota: { scope: "account", scopeId: uuid, state: "exhausted", windowKey: "5h", remainingPercent: 0 },
  });
  const persistedRawUuidName = baseItem({
    category: "quota",
    severity: "warn",
    quota: { scope: "account", scopeId: uuid, displayName: uuid, state: "low", windowKey: "5h", remainingPercent: 10 },
  });
  const persistedReadableName = baseItem({
    category: "quota",
    severity: "warn",
    quota: { scope: "account", scopeId: uuid, displayName: "工作主号", state: "low", windowKey: "5h", remainingPercent: 12 },
  });

  // 1) Active account record: prefer label, then accountLabel.
  i18n.set("zh-CN");
  const byLabel = resolveNotificationCopy(
    persistedNoName,
    "zh-CN",
    Date.now(),
    new Map([[uuid, { id: uuid, label: "个人 Pro", accountLabel: "me@example.com" }]]),
  );
  assert.match(byLabel.title, /个人 Pro/);
  assert.doesNotMatch(`${byLabel.title} ${byLabel.body}`, new RegExp(uuid, "i"));

  const byAccountLabel = resolveNotificationCopy(
    persistedRawUuidName,
    "zh-CN",
    Date.now(),
    new Map([[uuid, { id: uuid, accountLabel: "me@example.com" }]]),
  );
  assert.match(byAccountLabel.title, /me@example\.com/);
  assert.doesNotMatch(`${byAccountLabel.title} ${byAccountLabel.body}`, new RegExp(uuid, "i"));

  // 2) Deleted account with persisted readable displayName still preserves it.
  const deletedWithName = resolveNotificationCopy(persistedReadableName, "zh-CN", Date.now(), new Map());
  assert.match(deletedWithName.title, /工作主号/);

  // 3) Deleted account without readable displayName falls back to localized generic label, never raw UUID.
  const deletedZh = resolveNotificationCopy(persistedNoName, "zh-CN", Date.now(), new Map());
  assert.match(deletedZh.title, /托管账号/);
  assert.doesNotMatch(`${deletedZh.title} ${deletedZh.body}`, new RegExp(uuid, "i"));

  i18n.set("en");
  const deletedEn = resolveNotificationCopy(persistedNoName, "en", Date.now(), new Map());
  assert.match(deletedEn.title, /Managed account/);
  assert.doesNotMatch(`${deletedEn.title} ${deletedEn.body}`, new RegExp(uuid, "i"));
});

class MiniNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: MiniDoc | null;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  constructor(nodeType: number, nodeName: string, ownerDocument: MiniDoc | null) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get isConnected(): boolean { return this.parentNode !== null; }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v && this.ownerDocument) this.appendChild(this.ownerDocument.createTextNode(v));
  }
  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    return child;
  }
  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

class MiniText extends MiniNode {
  nodeValue: string;
  constructor(text: string, doc: MiniDoc) {
    super(3, "#text", doc);
    this.nodeValue = text;
  }
  override get textContent() { return this.nodeValue; }
}

class MiniEl extends MiniNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  style: Record<string, unknown> = { setProperty() {}, removeProperty() {} };
  disabled = false;
  constructor(tag: string, doc: MiniDoc) {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
  }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v: string) { this.attrs.set("class", v); }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  addEventListener() {}
  removeEventListener() {}
  closest(selector: string): MiniEl | null {
    const tags = selector.split(",").map((s) => s.trim().toUpperCase());
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur instanceof MiniEl && tags.includes(cur.tagName)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  findAll(pred: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = [];
    const walk = (n: MiniNode) => {
      if (n instanceof MiniEl && pred(n)) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
}

class MiniDoc extends MiniNode {
  defaultView: unknown = null;
  body: MiniEl;
  documentElement: MiniEl;
  constructor() {
    super(9, "#document", null);
    this.documentElement = new MiniEl("html", this);
    this.body = new MiniEl("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string) { return new MiniEl(tag, this); }
  createElementNS(_ns: string, tag: string) { return new MiniEl(tag, this); }
  createTextNode(text: string) { return new MiniText(text, this); }
  addEventListener() {}
  removeEventListener() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
}

class MiniIFrame extends MiniEl {}

function setupMiniDom() {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement", "SVGElement",
    "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const k of keys) if (k in g) saved.set(k, g[k]);

  const doc = new MiniDoc();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const raf = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
  const cancelRaf = (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  const win = {
    document: doc,
    Node: MiniNode,
    Element: MiniEl,
    HTMLElement: MiniEl,
    HTMLIFrameElement: MiniIFrame,
    SVGElement: MiniEl,
    requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf,
    getSelection: () => ({ toString: () => "" }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  doc.defaultView = win;
  Object.assign(g, {
    window: win, document: doc, Node: MiniNode, Element: MiniEl, HTMLElement: MiniEl,
    HTMLIFrameElement: MiniIFrame, SVGElement: MiniEl, requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf, IS_REACT_ACT_ENVIRONMENT: true,
  });

  const reactProps = (el: MiniEl) => {
    const k = Object.keys(el).find((key) => key.startsWith("__reactProps$"));
    return k ? ((el as unknown as Record<string, unknown>)[k] as Record<string, unknown>) : {};
  };
  const flush = async (n = 6) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
  };
  const restore = () => {
    for (const k of keys) {
      if (saved.has(k)) g[k] = saved.get(k);
      else delete g[k];
    }
  };
  return { doc, container, reactProps, flush, restore };
}

test("NotificationCenterPanel ignores stale notifications.list responses after newer events and shows retryable initial load error", async () => {
  const { container, reactProps, flush, restore } = setupMiniDom();

  i18n.set("zh-CN");
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  let listCalls = 0;
  let resolveSecondList: ((snap: NotificationCenterSnapshot) => void) | null = null;
  const staleSnap: NotificationCenterSnapshot = {
    items: [baseItem({ id: "stale", title: "过期通知" })],
    unreadCount: 1,
    restartTargets: [],
  };
  const liveSnap: NotificationCenterSnapshot = {
    items: [baseItem({ id: "live", title: "实时推送通知" })],
    unreadCount: 1,
    restartTargets: [],
  };

  const bridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    invoke: async <TResult = unknown>(method: string) => {
      if (method === "notifications.list") {
        listCalls += 1;
        if (listCalls === 1) throw unavailable("daemon restarting");
        return (await new Promise<NotificationCenterSnapshot>((resolve) => {
          resolveSecondList = resolve;
        })) as TResult;
      }
      if (method === "harnessAccounts.list") return { accounts: [] } as TResult;
      return {} as TResult;
    },
    onEvent: (topic, fn) => {
      let set = listeners.get(topic);
      if (!set) {
        set = new Set();
        listeners.set(topic, set);
      }
      set.add(fn);
      return () => { listeners.get(topic)?.delete(fn); };
    },
    getPreferences: async () => DEFAULT_UI_PREFERENCES,
    setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
    onPreferencesChange: () => () => {},
  };

  const root = createRoot(container as unknown as Element);
  try {
    // 1) Initial load fails -> shows explicit load-error EmptyState with Retry (not "暂无通知")
    await act(async () => {
      root.render(
        createElement(UiBridgeProvider, {
          bridge,
          scrollbars: "native",
          children: createElement(PaperToastProvider, {
            children: createElement(NotificationCenterPanel, { visible: true }),
          }),
        }),
      );
      await flush();
    });
    assert.match(container.textContent, /读取消息失败/);
    assert.doesNotMatch(container.textContent, /暂无通知/);

    // 2) Click Retry -> starts 2nd notifications.list in-flight; meanwhile a fresher event arrives
    const retryBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("重试"))[0];
    assert.ok(retryBtn, "expected Retry button on initial load error");
    await act(async () => {
      (reactProps(retryBtn).onClick as () => void)();
      await flush();
    });
    assert.equal(listCalls, 2);
    assert.ok(resolveSecondList, "expected in-flight 2nd notifications.list");

    await act(async () => {
      for (const fn of listeners.get(NOTIFICATIONS_CHANGED_EVENT) ?? []) fn(liveSnap);
      await flush();
    });
    assert.match(container.textContent, /实时推送通知/);

    // 3) Stale in-flight notifications.list resolves AFTER the event -> must NOT clobber newer event snapshot!
    await act(async () => {
      resolveSecondList!(staleSnap);
      await flush();
    });
    assert.match(container.textContent, /实时推送通知/);
    assert.doesNotMatch(container.textContent, /过期通知/);
  } finally {
    await act(async () => { root.unmount(); });
    restore();
  }
});

test("NotificationCenterPanel card body click & keyboard open primary navigate target, mark read, and guard dismiss/restart cards", async () => {
  const { container, reactProps, flush, restore } = setupMiniDom();

  i18n.set("zh-CN");
  const navCalls: unknown[] = [];
  const markedReadIds: string[][] = [];
  const dismissedIds: string[] = [];
  let closeCalls = 0;
  let currentItems: NotificationCenterItem[] = [
    baseItem({
      id: "group-alert",
      dedupKey: "system:group-idle:ws-1",
      title: "研发组长时间无进展",
      body: "已超过 30 分钟无新消息，点击直达群聊。",
      severity: "warn",
      read: false,
      actions: [
        {
          kind: "navigate",
          label: "前往群聊",
          payload: { pageId: "written-chat", section: "chat", workspaceId: "ws-1" },
        },
      ],
    }),
    baseItem({
      id: "restart-alert",
      dedupKey: "client-restart:antigravity",
      category: "client-restart",
      read: false,
      clientRestart: {
        targetId: "antigravity",
        displayName: "Antigravity",
        recoveryAction: "reopen-desktop",
      },
      actions: [
        {
          kind: "recover-harness",
          label: "立即重启",
          targetId: "antigravity",
          action: "reopen-desktop",
          requiresConfirm: true,
        },
      ],
    }),
  ];

  const makeSnap = (): NotificationCenterSnapshot => ({
    items: currentItems,
    unreadCount: currentItems.filter((i) => !i.dismissed && !i.read).length,
    restartTargets: [],
  });

  const bridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    invoke: async <TResult = unknown>(method: string, params?: Record<string, unknown>) => {
      if (method === "notifications.list") return makeSnap() as TResult;
      if (method === "harnessAccounts.list") return { accounts: [] } as TResult;
      if (method === "notifications.markRead") {
        const ids = (params?.ids as string[] | undefined) ?? [];
        markedReadIds.push(ids);
        currentItems = currentItems.map((it) => (ids.includes(it.id) ? { ...it, read: true } : it));
        return makeSnap() as TResult;
      }
      if (method === "notifications.dismiss") {
        const id = String(params?.id ?? "");
        dismissedIds.push(id);
        currentItems = currentItems.map((it) => (it.id === id ? { ...it, dismissed: true } : it));
        return makeSnap() as TResult;
      }
      return {} as TResult;
    },
    onEvent: () => () => {},
    getPreferences: async () => DEFAULT_UI_PREFERENCES,
    setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
    onPreferencesChange: () => () => {},
  };

  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => {
      root.render(
        createElement(UiBridgeProvider, {
          bridge,
          scrollbars: "native",
          children: createElement(PaperToastProvider, {
            children: createElement(NotificationCenterPanel, {
              visible: true,
              onClose: () => { closeCalls += 1; },
              onNavigate: (payload) => { navCalls.push(payload); },
            }),
          }),
        }),
      );
      await flush();
    });

    const cards = container.findAll((el) => el.tagName === "ARTICLE");
    assert.equal(cards.length, 2);
    const groupCard = cards.find((c) => c.textContent.includes("研发组长时间无进展"))!;
    const restartCard = cards.find((c) => c.textContent.includes("Antigravity"))!;
    assert.ok(groupCard && restartCard);
    assert.equal(groupCard.getAttribute("data-clickable"), "true");
    assert.equal(groupCard.getAttribute("tabindex"), "0");
    assert.equal(restartCard.getAttribute("data-clickable"), null);
    assert.equal(restartCard.getAttribute("tabindex"), null);

    // 1) Clicking card body of navigate notification marks read, navigates, and closes panel.
    const titleEl = groupCard.findAll((el) => el.tagName === "H3")[0]!;
    await act(async () => {
      (reactProps(groupCard).onClick as (ev: unknown) => void)({ target: titleEl });
      await flush();
    });
    assert.deepEqual(navCalls, [{ pageId: "written-chat", section: "chat", workspaceId: "ws-1" }]);
    assert.deepEqual(markedReadIds, [["group-alert"]]);
    assert.equal(closeCalls, 1);

    // 2) Keyboard Enter on the card itself navigates; Enter originating on a nested button does not double-fire.
    let prevented = false;
    await act(async () => {
      (reactProps(groupCard).onKeyDown as (ev: unknown) => void)({
        key: "Enter",
        target: groupCard,
        currentTarget: groupCard,
        defaultPrevented: false,
        nativeEvent: { isComposing: false },
        preventDefault: () => { prevented = true; },
      });
      await flush();
    });
    assert.equal(prevented, true);
    assert.equal(navCalls.length, 2);
    assert.equal(closeCalls, 2);

    const dismissBtn = groupCard.findAll((el) => el.tagName === "BUTTON" && el.className.includes("sp-nc-dismiss-btn"))[0]!;
    await act(async () => {
      (reactProps(groupCard).onKeyDown as (ev: unknown) => void)({
        key: "Enter",
        target: dismissBtn,
        currentTarget: groupCard,
        defaultPrevented: false,
        nativeEvent: { isComposing: false },
        preventDefault: () => {},
      });
      await flush();
    });
    assert.equal(navCalls.length, 2, "key events from nested controls must not trigger card navigation");

    // 3) Clicking card body of client-restart card only marks read and never triggers navigation or skips confirmation.
    await act(async () => {
      (reactProps(restartCard).onClick as (ev: unknown) => void)({ target: restartCard });
      await flush();
    });
    assert.equal(navCalls.length, 2);
    assert.equal(closeCalls, 2);
    assert.deepEqual(markedReadIds.at(-1), ["restart-alert"]);

    // 4) Clicking Dismiss button calls notifications.dismiss and does NOT navigate or close.
    let stopped = false;
    await act(async () => {
      (reactProps(dismissBtn).onClick as (ev: unknown) => void)({
        stopPropagation: () => { stopped = true; },
      });
      await flush();
    });
    assert.equal(stopped, true);
    assert.deepEqual(dismissedIds, ["group-alert"]);
    assert.equal(navCalls.length, 2);
    assert.equal(closeCalls, 2);
  } finally {
    await act(async () => { root.unmount(); });
    restore();
  }
});

test("V18-33: NotificationCenterPanel renders managed account label from harnessAccounts.list instead of raw UUID", async () => {
  class MiniNode {
    parentNode: MiniNode | null = null;
    childNodes: MiniNode[] = [];
    constructor(public nodeType: number, public nodeName: string, public ownerDocument: MiniDoc | null) {}
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling(): MiniNode | null { return this.parentNode ? (this.parentNode.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null) : null; }
    get textContent(): string { return this.childNodes.map((c) => c.textContent).join(""); }
    set textContent(v: string) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (v && this.ownerDocument) this.appendChild(this.ownerDocument.createTextNode(v));
    }
    appendChild<T extends MiniNode>(child: T): T {
      child.parentNode?.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
      if (!ref) return this.appendChild(child);
      child.parentNode?.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
      return child;
    }
    removeChild<T extends MiniNode>(child: T): T {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
  }
  class MiniText extends MiniNode {
    constructor(public nodeValue: string, doc: MiniDoc) { super(3, "#text", doc); }
    override get textContent() { return this.nodeValue; }
  }
  class MiniEl extends MiniNode {
    tagName: string;
    namespaceURI = "http://www.w3.org/1999/xhtml";
    attrs = new Map<string, string>();
    dataset: Record<string, string> = {};
    style: Record<string, unknown> = { setProperty() {}, removeProperty() {} };
    disabled = false;
    constructor(tag: string, doc: MiniDoc) { super(1, tag.toUpperCase(), doc); this.tagName = tag.toUpperCase(); }
    get className() { return this.attrs.get("class") ?? ""; }
    set className(v: string) { this.attrs.set("class", v); }
    setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
    getAttribute(k: string) { return this.attrs.get(k) ?? null; }
    removeAttribute(k: string) { this.attrs.delete(k); }
    addEventListener() {}
    removeEventListener() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  }
  class MiniDoc extends MiniNode {
    defaultView: unknown = null;
    documentElement = new MiniEl("html", this);
    body = new MiniEl("body", this);
    constructor() { super(9, "#document", null); this.documentElement.appendChild(this.body); this.appendChild(this.documentElement); }
    createElement(tag: string) { return new MiniEl(tag, this); }
    createElementNS(_ns: string, tag: string) { return new MiniEl(tag, this); }
    createTextNode(text: string) { return new MiniText(text, this); }
    addEventListener() {}
    removeEventListener() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }

  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement",
    "SVGElement", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const k of keys) if (k in g) saved.set(k, g[k]);
  class MiniIFrame extends MiniEl {}
  const doc = new MiniDoc();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const raf = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
  const cancelRaf = (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  const win = {
    document: doc, Node: MiniNode, Element: MiniEl, HTMLElement: MiniEl, HTMLIFrameElement: MiniIFrame, SVGElement: MiniEl,
    requestAnimationFrame: raf, cancelAnimationFrame: cancelRaf, addEventListener: () => {}, removeEventListener: () => {},
  };
  doc.defaultView = win;
  Object.assign(g, {
    window: win, document: doc, Node: MiniNode, Element: MiniEl, HTMLElement: MiniEl, HTMLIFrameElement: MiniIFrame,
    SVGElement: MiniEl, requestAnimationFrame: raf, cancelAnimationFrame: cancelRaf, IS_REACT_ACT_ENVIRONMENT: true,
  });

  const managedUuid = "8f11b40e-90b5-4a7d-9b81-2f4c1a03f9b2";
  const deletedUuid = "11111111-2222-4333-8444-555555555555";
  const snap: NotificationCenterSnapshot = {
    items: [
      baseItem({ id: "acct-live", dedupKey: `quota:account:${managedUuid}`, category: "quota", severity: "warn",
        quota: { scope: "account", scopeId: managedUuid, state: "low", windowKey: "5h", remainingPercent: 9 } }),
      baseItem({ id: "acct-gone", dedupKey: `quota:account:${deletedUuid}`, category: "quota", severity: "warn",
        quota: { scope: "account", scopeId: deletedUuid, state: "exhausted", windowKey: "5h", remainingPercent: 0 } }),
    ],
    unreadCount: 2,
    restartTargets: [],
  };
  const bridge: UiBridge = {
    platform: "darwin", nodeId: "local",
    invoke: async <TResult = unknown>(method: string) => {
      if (method === "notifications.list") return snap as TResult;
      if (method === "harnessAccounts.list") {
        return { accounts: [{ id: managedUuid, targetId: "codex-cli", label: "托管主号", accountLabel: "main@example.com" }] } as TResult;
      }
      return {} as TResult;
    },
    onEvent: () => () => {},
    getPreferences: async () => DEFAULT_UI_PREFERENCES,
    setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
    onPreferencesChange: () => () => {},
  };

  i18n.set("zh-CN");
  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => {
      root.render(createElement(UiBridgeProvider, {
        bridge, scrollbars: "native",
        children: createElement(PaperToastProvider, { children: createElement(NotificationCenterPanel, { visible: true }) }),
      }));
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });
    const text = container.textContent;
    assert.match(text, /托管主号/);
    assert.match(text, /托管账号/);
    assert.doesNotMatch(text, new RegExp(managedUuid, "i"));
    assert.doesNotMatch(text, new RegExp(deletedUuid, "i"));
  } finally {
    await act(async () => { root.unmount(); });
    for (const k of keys) { if (saved.has(k)) g[k] = saved.get(k); else delete g[k]; }
  }
});

test("W3-31: resolveNotificationCopy formats quota windows cleanly (5H/7D/30D/1M/windowLabel), removes 剩/remaining, hides bare balance, and separates reset countdown", () => {
  const nowMs = Date.parse("2026-12-27T00:00:00.000Z");
  const resetsIn2h = new Date(nowMs + 2 * 3_600_000).toISOString();
  const cases: Array<{
    quota: NonNullable<NotificationCenterItem["quota"]>;
    expectZh: RegExp;
    expectEn: RegExp;
    forbid?: RegExp;
  }> = [
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "5h", remainingPercent: 10, resetsAt: resetsIn2h },
      expectZh: /网关「OpenCode Go」 · 5H 10% · 2 小时后重置/,
      expectEn: /Gateway OpenCode Go · 5H 10% · Resets in 2h/,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "7d", remainingPercent: 65 },
      expectZh: /· 7D 65%$/,
      expectEn: /· 7D 65%$/,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "30d", remainingPercent: 60 },
      expectZh: /· 30D 60%$/,
      expectEn: /· 30D 60%$/,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "1m", remainingPercent: 90 },
      expectZh: /· 1M 90%$/,
      expectEn: /· 1M 90%$/,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "primary", windowMinutes: 43200, remainingPercent: 5 },
      expectZh: /· 30D 5%$/,
      expectEn: /· 30D 5%$/,
      forbid: /\bprimary\b/i,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "exhausted", windowKey: "secondary", windowMinutes: 1440, remaining: 0, remainingPercent: 0 },
      expectZh: /· 1D 0%$/,
      expectEn: /· 1D 0%$/,
      forbid: /\bsecondary\b/i,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "extra-secondary", windowMinutes: 60 },
      expectZh: /· Extra 1H$/,
      expectEn: /· Extra 1H$/,
      forbid: /NaN|undefined|0%/i,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "balance", remaining: 0.9, limit: 10, unit: "usd" },
      expectZh: /· \$0\.9 \/ \$10$/,
      expectEn: /· \$0\.9 \/ \$10$/,
      forbid: /\bbalance\b/i,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "secondary", windowMinutes: 1, remainingPercent: 90 },
      expectZh: /· 1M 90%$/,
      expectEn: /· 1M 90%$/,
      forbid: /\bsecondary\b/i,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "extra-primary", windowMinutes: 43200, remainingPercent: 55 },
      expectZh: /· Extra 30D 55%$/,
      expectEn: /· Extra 30D 55%$/,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "extra-5h", remainingPercent: 4 },
      expectZh: /· Extra 5H 4%$/,
      expectEn: /· Extra 5H 4%$/,
      forbid: /\bextra-5h\b/i,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "extra-7d", remainingPercent: 5 },
      expectZh: /· Extra 7D 5%$/,
      expectEn: /· Extra 7D 5%$/,
      forbid: /\bextra-7d\b/i,
    },
    {
      quota: { scope: "account", scopeId: "acc-1", displayName: "Pro", state: "exhausted", windowKey: "3p-5h", windowLabel: "Claude 5h", remainingPercent: 0 },
      expectZh: /· Claude 5H 0%$/,
      expectEn: /· Claude 5H 0%$/,
    },
    {
      quota: { scope: "account", scopeId: "acc-1", displayName: "Pro", state: "low", windowKey: "3p-5h", windowLabel: "3P Models 5h", remainingPercent: 20 },
      expectZh: /· 第三方 5H 20%$/,
      expectEn: /· 3P 5H 20%$/,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "rpm", remainingPercent: 5 },
      expectZh: /· RPM 5%$/,
      expectEn: /· RPM 5%$/,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "tpmonth", remainingPercent: 15 },
      expectZh: /· 30D TPM 15%$/,
      expectEn: /· 30D TPM 15%$/,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "low", windowKey: "balance", remaining: 0.9, unit: "usd" },
      expectZh: /· \$0\.9/,
      expectEn: /· \$0\.9/,
      forbid: /\bbalance\b/i,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "reset", windowKey: "30d" },
      expectZh: /30D 额度窗口已恢复可用/,
      expectEn: /30D quota window is available again/,
    },
    {
      quota: { scope: "gateway", scopeId: "gw-1", displayName: "OpenCode Go", state: "reset", windowKey: "balance" },
      expectZh: /网关「OpenCode Go」额度已恢复可用/,
      expectEn: /Gateway OpenCode Go quota is available again/,
      forbid: /\bbalance\b/i,
    },
  ];

  for (const tc of cases) {
    const item = baseItem({ category: "quota", severity: tc.quota.state === "reset" ? "info" : "warn", quota: tc.quota });
    i18n.set("zh-CN");
    const zh = resolveNotificationCopy(item, "zh-CN", nowMs);
    assert.match(zh.body, tc.expectZh, `zh-CN mismatch for ${tc.quota.windowKey}: ${zh.body}`);
    assert.doesNotMatch(`${zh.title} ${zh.body}`, /剩|已用|remaining|\bleft\b/i);
    if (tc.forbid) assert.doesNotMatch(zh.body, tc.forbid);

    i18n.set("en");
    const en = resolveNotificationCopy(item, "en", nowMs);
    assert.match(en.body, tc.expectEn, `en mismatch for ${tc.quota.windowKey}: ${en.body}`);
    assert.doesNotMatch(`${en.title} ${en.body}`, /剩|已用|remaining|\bleft\b/i);
    if (tc.forbid) assert.doesNotMatch(en.body, tc.forbid);
  }
});

test("W6-15: 1st Escape cancels restart confirmation before outer overlay closes, 2nd closes overlay, and hiding clears confirm", async () => {
  const { doc, container, reactProps, flush, restore } = setupMiniDom();
  const docKeyHandlers: Array<(e: KeyboardEvent) => void> = [];
  const winKeyHandlers: Array<(e: KeyboardEvent) => void> = [];
  (doc as unknown as Record<string, unknown>).addEventListener = (t: string, fn: (e: KeyboardEvent) => void) => { if (t === "keydown") docKeyHandlers.push(fn); };
  (doc as unknown as Record<string, unknown>).removeEventListener = (t: string, fn: (e: KeyboardEvent) => void) => { const i = docKeyHandlers.indexOf(fn); if (t === "keydown" && i >= 0) docKeyHandlers.splice(i, 1); };
  const win = doc.defaultView as Record<string, unknown>;
  win.addEventListener = (t: string, fn: (e: KeyboardEvent) => void) => { if (t === "keydown") winKeyHandlers.push(fn); };
  win.removeEventListener = (t: string, fn: (e: KeyboardEvent) => void) => { const i = winKeyHandlers.indexOf(fn); if (t === "keydown" && i >= 0) winKeyHandlers.splice(i, 1); };
  const dispatchEsc = async () => {
    await act(async () => {
      let stopped = false;
      const ev = { key: "Escape", isComposing: false, defaultPrevented: false, preventDefault() { ev.defaultPrevented = true; }, stopImmediatePropagation() { stopped = true; } };
      for (const fn of [...docKeyHandlers]) { fn(ev as unknown as KeyboardEvent); if (stopped) break; }
      if (!stopped) for (const fn of [...winKeyHandlers]) fn(ev as unknown as KeyboardEvent);
      await flush(3);
    });
  };
  const snap: NotificationCenterSnapshot = {
    items: [baseItem({
      id: "r-1", category: "client-restart", severity: "warn",
      clientRestart: { targetId: "antigravity", displayName: "Antigravity", recoveryAction: "reopen-desktop" },
      actions: [{ kind: "recover-harness", targetId: "antigravity", action: "reopen-desktop", label: "重启", requiresConfirm: true }],
    })],
    unreadCount: 1, restartTargets: [],
  };
  const bridge: UiBridge = {
    platform: "darwin", nodeId: "local",
    invoke: async <T = unknown>(m: string) => (m === "notifications.list" ? snap : { accounts: [] }) as T,
    onEvent: () => () => {}, getPreferences: async () => DEFAULT_UI_PREFERENCES,
    setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, ...p }), onPreferencesChange: () => () => {},
  };
  let overlayClosed = 0;
  let panelClosed = 0;
  const unregOuter = dialogStack.registerEscapeInterceptor(() => null, () => { overlayClosed += 1; return true; }, ESCAPE_PRIORITY_POPOVER);
  const root = createRoot(container as unknown as Element);
  const renderPanel = (visible: boolean) => createElement(UiBridgeProvider, {
    bridge, scrollbars: "native",
    children: createElement(PaperToastProvider, { children: createElement(NotificationCenterPanel, { visible, onClose: () => { panelClosed += 1; } }) }),
  });
  try {
    await act(async () => { root.render(renderPanel(true)); await flush(); });
    const openConfirm = async () => {
      const actions = container.findAll((el) => el.className.includes("sp-nc-card-actions"))[0];
      const btn = actions?.findAll((el) => el.tagName === "BUTTON")[0];
      assert.ok(btn);
      await act(async () => { (reactProps(btn).onClick as (() => void))?.(); await flush(3); });
    };
    await openConfirm();
    assert.equal(container.findAll((el) => el.getAttribute("role") === "alertdialog").length, 1);

    await dispatchEsc();
    assert.equal(container.findAll((el) => el.getAttribute("role") === "alertdialog").length, 0);
    assert.equal(overlayClosed, 0);
    assert.equal(panelClosed, 0);

    await dispatchEsc();
    assert.equal(overlayClosed, 1);

    await openConfirm();
    await act(async () => { root.render(renderPanel(false)); await flush(3); });
    await act(async () => { root.render(renderPanel(true)); await flush(3); });
    assert.equal(container.findAll((el) => el.getAttribute("role") === "alertdialog").length, 0);
  } finally {
    await act(async () => { root.unmount(); });
    unregOuter();
    restore();
  }
});
