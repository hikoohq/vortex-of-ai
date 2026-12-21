import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { BrowserWindow, WebContentsView } from "electron";
import { ShellOverlayViewsController } from "./overlay-views.js";
import type { PreferencesStore } from "./preferences.js";
import type { StaticProtocolRegistry } from "./protocol.js";
import { EmbeddedViewManager } from "./views.js";

describe("notification focus restoration", () => {
  it("#26: ShellOverlayViewsController restores host focus when notification center closes explicitly", async () => {
    let hostFocusCalls = 0;
    const children: unknown[] = [];
    const winEmitter = new EventEmitter();
    const wcEmitter = new EventEmitter();
    const win = Object.assign(winEmitter, {
      contentView: {
        children,
        addChildView(view: unknown) {
          const idx = children.indexOf(view);
          if (idx >= 0) children.splice(idx, 1);
          children.push(view);
        },
        removeChildView(view: unknown) {
          const idx = children.indexOf(view);
          if (idx >= 0) children.splice(idx, 1);
        },
      },
      webContents: Object.assign(wcEmitter, {
        isDestroyed: () => false,
        focus: () => {
          hostFocusCalls += 1;
        },
      }),
      isDestroyed: () => false,
      isFocused: () => true,
      getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    }) as unknown as BrowserWindow;

    let nextId = 500;
    class FakeView {
      webContents = Object.assign(new EventEmitter(), {
        id: ++nextId,
        destroyed: false,
        url: "",
        session: { protocol: {} },
        isDestroyed: () => this.webContents.destroyed,
        getURL: () => this.webContents.url,
        loadURL: async (url: string) => {
          this.webContents.url = url;
        },
        send: () => {},
        setBackgroundThrottling: () => {},
        focus: () => {},
        close: () => {
          this.webContents.destroyed = true;
        },
        setWindowOpenHandler: () => {},
      });
      setBackgroundColor() {}
      setVisible() {}
      setBounds() {}
    }

    const views = new EmbeddedViewManager({
      window: win,
      preloadPath: "",
      createView: () => new FakeView() as unknown as WebContentsView,
    });
    const controller = new ShellOverlayViewsController({
      window: win,
      views,
      preferences: { get: () => ({}) } as PreferencesStore,
      staticProtocol: {
        urlFor: (_scope: string, file: string) => `hikoo-ui://sky/${file}`,
        useSession: () => {},
      } as unknown as StaticProtocolRegistry,
      preloadPath: "",
      homeArguments: [],
      WebContentsView: FakeView as unknown as typeof WebContentsView,
      bindOverlayView: () => {},
      onStateChange: () => {},
    });

    try {
      controller.setNotification({ open: true });
      await Promise.resolve();
      const before = hostFocusCalls;
      controller.setNotification({ open: false });
      assert.equal(hostFocusCalls, before + 1, "explicit close (e.g. Escape) must return focus to host window");
    } finally {
      controller.dispose();
    }
  });
});
