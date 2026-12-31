import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  FakeElement as SharedFakeElement,
  withFakeDom as withSharedFakeDom,
  type FakeDocument as SharedFakeDocument,
} from "@hikoo-core/ai-weaver-ui/testing/dom";
import {
  DraftFlipGhost,
  isReducedMotionActive,
  measureCardTargetRect,
  shouldIgnoreFormEsc,
  useDraftFlipMotion,
  type DraftFlipMotionController,
  type FlipRect,
} from "./draft-motion.js";

interface AnimateCall {
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  resolve: () => void;
  cancelled: boolean;
}

type FakeElement = Omit<SharedFakeElement, "findAll"> & {
  rect: FlipRect;
  animate?: (keyframes: Keyframe[], options: KeyframeAnimationOptions) => { finished: Promise<void>; cancel: () => void };
  findAll(predicate: (el: FakeElement) => boolean): FakeElement[];
};

type FakeDocument = Omit<SharedFakeDocument, "createElement" | "createElementNS" | "body" | "documentElement"> & {
  body: FakeElement;
  documentElement: FakeElement;
  createElement(tag: string): FakeElement;
  createElementNS(ns: string, tag: string): FakeElement;
};

function patchMotionEl(el: SharedFakeElement, onAnimate?: (el: FakeElement) => void): FakeElement {
  const rec = el as FakeElement;
  rec.rect = { left: 0, top: 0, width: 200, height: 60 };
  rec.getBoundingClientRect = () => {
    const { left, top, width, height } = rec.rect;
    return { left, top, width, height, right: left + width, bottom: top + height };
  };
  for (const attr of ["hidden", "inert"] as const) {
    Object.defineProperty(rec, attr, {
      get: () => rec.attributes.has(attr),
      set: (val: boolean) => {
        if (val) rec.attributes.set(attr, "");
        else rec.attributes.delete(attr);
      },
      configurable: true,
    });
  }
  onAnimate?.(rec);
  return rec;
}

async function withFakeDom<T>(
  fn: (env: {
    document: FakeDocument;
    container: FakeElement;
    setMatchMediaReduced: (value: boolean) => void;
    animateCalls: AnimateCall[];
    enableAnimate: (enabled: boolean) => void;
  }) => Promise<T>,
): Promise<T> {
  return withSharedFakeDom(async ({ document: sharedDoc, window: win, container: sharedContainer }) => {
    let matchMediaReduced = false;
    let animateEnabled = true;
    const animateCalls: AnimateCall[] = [];
    const attachAnimate = (el: FakeElement) => {
      if (!animateEnabled) return;
      el.animate = (keyframes, options) => {
        let resolve!: () => void;
        const finished = new Promise<void>((res) => { resolve = res; });
        const call: AnimateCall = { keyframes, options, resolve, cancelled: false };
        animateCalls.push(call);
        return {
          finished,
          cancel: () => { call.cancelled = true; },
        };
      };
    };
    win.matchMedia = (query: string) => ({
      matches: query.includes("prefers-reduced-motion: reduce") ? matchMediaReduced : false,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    const origCreate = sharedDoc.createElement.bind(sharedDoc);
    const origCreateNS = sharedDoc.createElementNS.bind(sharedDoc);
    const doc = sharedDoc as FakeDocument;
    doc.createElement = (tag: string) => patchMotionEl(origCreate(tag), attachAnimate);
    doc.createElementNS = (ns: string, tag: string) => patchMotionEl(origCreateNS(ns, tag));
    patchMotionEl(sharedDoc.documentElement);
    patchMotionEl(sharedDoc.body);
    const container = patchMotionEl(sharedContainer, attachAnimate);
    return await fn({
      document: doc,
      container,
      setMatchMediaReduced: (v) => { matchMediaReduced = v; },
      animateCalls,
      enableAnimate: (v) => { animateEnabled = v; },
    });
  });
}

describe("draft-motion shared primitives & FLIP controller", () => {
  it("detects reduced motion from SSR, explicit dataset flag, and media query", async () => {
    assert.equal(isReducedMotionActive(), true, "SSR without document defaults to reduced motion");

    await withFakeDom(async ({ document, setMatchMediaReduced }) => {
      assert.equal(isReducedMotionActive(), false);
      document.documentElement.dataset.spReducedMotion = "true";
      assert.equal(isReducedMotionActive(), true);
      delete document.documentElement.dataset.spReducedMotion;
      assert.equal(isReducedMotionActive(), false);
      setMatchMediaReduced(true);
      assert.equal(isReducedMotionActive(), true);
    });
  });

  it("ignores form Esc during IME composition, expanded comboboxes, or open overlays", async () => {
    await withFakeDom(async ({ document }) => {
      const input = document.createElement("input");
      document.body.appendChild(input);

      assert.equal(shouldIgnoreFormEsc({ key: "Enter", defaultPrevented: false, target: input } as unknown as KeyboardEvent), true);
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: true, target: input } as unknown as KeyboardEvent), true);
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: false, isComposing: true, target: input } as unknown as KeyboardEvent), true);
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: false, keyCode: 229, target: input } as unknown as KeyboardEvent), true);
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: false, target: input } as unknown as KeyboardEvent), false);

      // Expanded combobox blocks Esc
      input.setAttribute("role", "combobox");
      input.setAttribute("aria-expanded", "true");
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: false, target: input } as unknown as KeyboardEvent), true);
      input.removeAttribute("aria-expanded");
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: false, target: input } as unknown as KeyboardEvent), false);

      // Open popover/dialog blocks Esc
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      document.body.appendChild(dialog);
      assert.equal(shouldIgnoreFormEsc({ key: "Escape", defaultPrevented: false, target: input } as unknown as KeyboardEvent), true);
    });
  });

  it("F-01: blocks Esc for active .paper-popover / menu / alertdialog and ignores hidden/inert/closing background dialogs", async () => {
    await withFakeDom(async ({ document }) => {
      const input = document.createElement("input");
      document.body.appendChild(input);
      const escEvent = () => ({ key: "Escape", defaultPrevented: false, target: input }) as unknown as KeyboardEvent;

      // 1. Active .paper-popover, .sp-menu-list, [role="menu"], [role="alertdialog"] must block form Esc
      for (const setup of [
        (el: FakeElement) => { el.className = "paper-popover"; },
        (el: FakeElement) => { el.className = "sp-menu-list"; },
        (el: FakeElement) => { el.setAttribute("role", "menu"); },
        (el: FakeElement) => { el.setAttribute("role", "alertdialog"); },
      ]) {
        const overlay = document.createElement("div");
        setup(overlay);
        document.body.appendChild(overlay);
        assert.equal(shouldIgnoreFormEsc(escEvent()), true);
        document.body.removeChild(overlay);
      }

      // 2. Background keep-alive tab / hidden / inert / closing dialogs must NOT block form Esc
      for (const markInactive of [
        (panel: FakeElement) => { panel.hidden = true; },
        (panel: FakeElement) => { panel.setAttribute("data-scope-active", "false"); },
        (panel: FakeElement) => { panel.inert = true; },
        (panel: FakeElement) => { panel.setAttribute("aria-hidden", "true"); },
        (panel: FakeElement) => { panel.setAttribute("data-state", "closing"); },
      ]) {
        const bgTab = document.createElement("div");
        markInactive(bgTab);
        const hiddenDialog = document.createElement("div");
        hiddenDialog.setAttribute("role", "dialog");
        bgTab.appendChild(hiddenDialog);
        document.body.appendChild(bgTab);
        assert.equal(shouldIgnoreFormEsc(escEvent()), false);
        document.body.removeChild(bgTab);
      }

      // 3. Anti-case: host dialog excludes itself when passed as `container`, but still blocks on nested/portaled overlays
      const drawer = document.createElement("div");
      drawer.className = "publish-drawer-root";
      drawer.setAttribute("role", "dialog");
      const drawerInput = document.createElement("input");
      drawer.appendChild(drawerInput);
      document.body.appendChild(drawer);
      const drawerEsc = () => ({ key: "Escape", defaultPrevented: false, target: drawerInput }) as unknown as KeyboardEvent;

      assert.equal(shouldIgnoreFormEsc(drawerEsc(), drawer as unknown as HTMLElement), false);

      const childPopover = document.createElement("div");
      childPopover.className = "paper-popover";
      drawer.appendChild(childPopover);
      assert.equal(shouldIgnoreFormEsc(drawerEsc(), drawer as unknown as HTMLElement), true);
      drawer.removeChild(childPopover);

      const confirmAlert = document.createElement("div");
      confirmAlert.setAttribute("role", "alertdialog");
      document.body.appendChild(confirmAlert);
      assert.equal(shouldIgnoreFormEsc(drawerEsc(), drawer as unknown as HTMLElement), true);
      document.body.removeChild(confirmAlert);
      document.body.removeChild(drawer);
    });
  });

  it("measures target card rect only when visible inside an unhidden list panel", async () => {
    await withFakeDom(async ({ document }) => {
      const panel = document.createElement("div");
      panel.className = "sld-list-panel";
      panel.rect = { left: 20, top: 60, width: 320, height: 400 };
      const wrap = document.createElement("div");
      const cell = document.createElement("div");
      cell.className = "paper-cardlist-cell";
      cell.setAttribute("data-card-key", "item-1");
      cell.rect = { left: 28, top: 120, width: 304, height: 64 };
      wrap.appendChild(cell);
      panel.appendChild(wrap);
      document.body.appendChild(panel);

      assert.deepEqual(measureCardTargetRect(wrap as unknown as HTMLElement, "item-1"), {
        left: 28,
        top: 120,
        width: 304,
        height: 64,
      });
      assert.equal(measureCardTargetRect(wrap as unknown as HTMLElement, "missing"), null);
      assert.equal(measureCardTargetRect(null, "item-1"), null);

      // Hidden panel returns null
      panel.setAttribute("aria-hidden", "true");
      assert.equal(measureCardTargetRect(wrap as unknown as HTMLElement, "item-1"), null);
      panel.removeAttribute("aria-hidden");

      // Scrolled completely below panel returns null
      cell.rect = { left: 28, top: 520, width: 304, height: 64 };
      assert.equal(measureCardTargetRect(wrap as unknown as HTMLElement, "item-1"), null);
    });
  });

  it("animates FLIP ghost with exact Beat-3 parameters, clears on finish, and honors reduced-motion & selection-drift anti-cases", async () => {
    await withFakeDom(async ({ document, container, animateCalls }) => {
      let ctrl!: DraftFlipMotionController;
      let panelEl!: FakeElement;
      let cardEl!: FakeElement;

      function Harness({
        createOpen,
        selectedId,
        selectedVisible,
      }: {
        createOpen: boolean;
        selectedId: string | null;
        selectedVisible: boolean;
      }) {
        const listWrapRef = useRef<HTMLDivElement | null>(null);
        ctrl = useDraftFlipMotion({ listWrapRef, createOpen, selectedId, selectedVisible });
        return (
          <div
            className="sld-list-panel"
            ref={(el) => {
              if (el) {
                panelEl = el as unknown as FakeElement;
                panelEl.rect = { left: 10, top: 50, width: 320, height: 500 };
              }
            }}
          >
            <div ref={listWrapRef}>
              {selectedVisible && selectedId && (
                <div
                  className="paper-cardlist-cell"
                  data-card-key={selectedId}
                  ref={(el) => {
                    if (el) {
                      cardEl = el as unknown as FakeElement;
                      cardEl.rect = { left: 20, top: 180, width: 300, height: 42 };
                    }
                  }}
                />
              )}
            </div>
            <DraftFlipGhost ghost={ctrl.flipGhost} ghostRef={ctrl.flipGhostRef} density="compact" />
          </div>
        );
      }

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(<Harness createOpen selectedId={null} selectedVisible={false} />);
        });

        // 1. Happy path: stage flip with tall sourceRect (height clamped to 84) -> close create & reveal card
        ctrl.stageFlip({
          id: "ws-1",
          title: "Workspace Alpha",
          meta: "1 repo",
          sourceRect: { left: 400, top: 100, width: 600, height: 500 },
        });
        await act(async () => {
          root.render(<Harness createOpen={false} selectedId="ws-1" selectedVisible />);
        });
        assert.equal(animateCalls.length, 1);
        const call1 = animateCalls[0]!;
        assert.equal(call1.options.duration, 300);
        assert.equal(call1.options.easing, "cubic-bezier(0.23, 1, 0.32, 1)");
        assert.equal(call1.options.fill, "forwards");
        assert.equal(call1.keyframes[0]?.transform, "translate3d(0, 0, 0) scale(1, 1)");
        assert.equal(call1.keyframes[0]?.opacity, 0.96);
        // dx = 20 - 400 = -380, dy = 180 - 100 = 80, sx = 300 / 600 = 0.5, sy = 42 / 84 = 0.5
        assert.equal(call1.keyframes[1]?.transform, "translate3d(-380px, 80px, 0) scale(0.5, 0.5)");
        assert.equal(call1.keyframes[1]?.opacity, 0.14);
        const ghostEl = document.body.findAll((el) => el.className.includes("paper-flip-ghost"))[0];
        assert.ok(ghostEl, "expected .paper-flip-ghost portal element");
        assert.equal(ghostEl.style.left, "400px");
        assert.equal(ghostEl.style.top, "100px");
        assert.equal(ghostEl.style.width, "600px");
        assert.equal(ghostEl.style.height, "84px", "sourceRect height must clamp to 84px");

        // Resolving WAAPI animation unmounts the ghost cleanly
        await act(async () => {
          call1.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        assert.equal(document.body.findAll((el) => el.className.includes("paper-flip-ghost")).length, 0);

        // 2. Anti-case: user switches selection to another item before create closes -> pending flip dropped
        await act(async () => {
          root.render(<Harness createOpen selectedId="ws-1" selectedVisible />);
        });
        ctrl.stageFlip({
          id: "ws-2",
          title: "Workspace Beta",
          meta: "0 repos",
          sourceRect: { left: 400, top: 100, width: 600, height: 200 },
        });
        await act(async () => {
          root.render(<Harness createOpen={false} selectedId="ws-other" selectedVisible />);
        });
        assert.equal(animateCalls.length, 1, "stale pending flip must not animate onto a different selected item");

        // 3. Anti-case: reduced motion active skips flip completely
        document.documentElement.dataset.spReducedMotion = "true";
        await act(async () => {
          root.render(<Harness createOpen selectedId={null} selectedVisible={false} />);
        });
        ctrl.stageFlip({
          id: "ws-3",
          title: "Workspace Gamma",
          meta: "0 repos",
          sourceRect: { left: 400, top: 100, width: 600, height: 200 },
        });
        await act(async () => {
          root.render(<Harness createOpen={false} selectedId="ws-3" selectedVisible />);
        });
        assert.equal(animateCalls.length, 1, "reduced motion must short-circuit FLIP animation");
        delete document.documentElement.dataset.spReducedMotion;

        // 4. Anti-case: resetFlip mid-animation cancels WAAPI animation and unmounts ghost
        await act(async () => {
          root.render(<Harness createOpen selectedId={null} selectedVisible={false} />);
        });
        ctrl.stageFlip({
          id: "ws-4",
          title: "Workspace Delta",
          meta: "2 repos",
          sourceRect: { left: 400, top: 100, width: 600, height: 70 },
        });
        await act(async () => {
          root.render(<Harness createOpen={false} selectedId="ws-4" selectedVisible />);
        });
        assert.equal(animateCalls.length, 2);
        const call2 = animateCalls[1]!;
        assert.equal(call2.cancelled, false);
        await act(async () => {
          ctrl.resetFlip();
        });
        assert.equal(call2.cancelled, true, "resetFlip must cancel in-flight WAAPI animation");
        assert.equal(document.body.findAll((el) => el.className.includes("paper-flip-ghost")).length, 0);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("clears flip ghost gracefully when element.animate is unavailable", async () => {
    await withFakeDom(async ({ document, container, enableAnimate }) => {
      enableAnimate(false);
      let ctrl!: DraftFlipMotionController;

      function Harness({ createOpen, selectedId }: { createOpen: boolean; selectedId: string | null }) {
        const listWrapRef = useRef<HTMLDivElement | null>(null);
        ctrl = useDraftFlipMotion({
          listWrapRef,
          createOpen,
          selectedId,
          selectedVisible: Boolean(selectedId),
        });
        return (
          <div className="sld-list-panel">
            <div ref={listWrapRef}>
              {selectedId && <div className="paper-cardlist-cell" data-card-key={selectedId} />}
            </div>
            <DraftFlipGhost ghost={ctrl.flipGhost} ghostRef={ctrl.flipGhostRef} />
          </div>
        );
      }

      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(<Harness createOpen selectedId={null} />);
        });
        ctrl.stageFlip({
          id: "no-waapi",
          title: "Fallback Card",
          meta: "meta",
          sourceRect: { left: 300, top: 80, width: 500, height: 60 },
        });
        await act(async () => {
          root.render(<Harness createOpen={false} selectedId="no-waapi" />);
        });
        assert.equal(document.body.findAll((el) => el.className.includes("paper-flip-ghost")).length, 0);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });
});
