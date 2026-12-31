import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  FakeElement,
  getReactProps,
  withFakeDom as withSharedFakeDom,
  type FakeDom,
} from "@hikoo-core/ai-weaver-ui/testing/dom";

export { FakeElement, getReactProps, type FakeDom };

const uiSrcDir = fileURLToPath(new URL("../../desktop/ui-src/", import.meta.url));

export async function loadFeedbackUi<T extends { registerSkyI18n: () => void }>(entryExports: string): Promise<T> {
  const { outputFiles: [bundle] } = await build({
    stdin: {
      contents: entryExports + '\nexport * from "./i18n.ts";',
      resolveDir: uiSrcDir,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "es2022",
    jsx: "automatic",
    write: false,
    plugins: [{
      name: "feedback-test-imports",
      setup(builder) {
        // Use the test process's React and UI providers when loading the in-memory bundle.
        builder.onResolve({ filter: /^(?:react(?:-dom)?(?:\/|$)|@hikoo-core\/)/ }, ({ path }) => ({
          path: import.meta.resolve(path),
          external: true,
        }));
      },
    }],
  });
  const url = "data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64");
  const module = await import(url) as T;
  module.registerSkyI18n();
  return module;
}

class FakeImage {
  naturalWidth = 1;
  naturalHeight = 1;
  onload?: () => void;
  onerror?: () => void;
  private source = "";

  set src(value: string) {
    this.source = value;
    queueMicrotask(() => {
      if (value.startsWith("data:image/")) this.onload?.();
      else this.onerror?.();
    });
  }

  get src(): string { return this.source; }
}

function patchFocusTrapQuery(el: FakeElement): FakeElement {
  el.scrollHeight = 120;
  el.querySelectorAll = (selector: string): FakeElement[] => {
    if (selector.includes("data-dialog-stack-layer")) {
      return el.findAll((node) => node.hasAttribute("data-dialog-stack-layer"));
    }
    if (selector.includes("data-autofocus")) {
      return el.findAll((node) => node.hasAttribute("data-autofocus"));
    }
    return el.findAll((node) => {
      if (node.disabled || node.hasAttribute("disabled")) return false;
      if (node.tagName === "BUTTON" || node.tagName === "INPUT" || node.tagName === "SELECT" || node.tagName === "TEXTAREA") {
        return true;
      }
      const ti = node.getAttribute("tabindex");
      return ti !== null && ti !== "-1";
    });
  };
  return el;
}

export async function withFakeDom<T>(fn: (env: FakeDom) => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const hadImage = "Image" in g;
  const prevImage = g.Image;
  g.Image = FakeImage;
  try {
    return await withSharedFakeDom(async (env) => {
      (env.document as unknown as { lang: string }).lang = "zh-CN";
      const origCreate = env.document.createElement.bind(env.document);
      const origCreateNS = env.document.createElementNS.bind(env.document);
      env.document.createElement = (tag: string) => patchFocusTrapQuery(origCreate(tag));
      env.document.createElementNS = (ns: string, tag: string) => patchFocusTrapQuery(origCreateNS(ns, tag));
      patchFocusTrapQuery(env.document.documentElement);
      patchFocusTrapQuery(env.document.body);
      patchFocusTrapQuery(env.container);
      env.document.querySelectorAll = (selector: string) => env.document.documentElement.querySelectorAll(selector);
      env.document.querySelector = (selector: string) => env.document.documentElement.querySelector(selector);
      return await fn(env);
    });
  } finally {
    if (hadImage) g.Image = prevImage;
    else delete g.Image;
  }
}

export async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}
