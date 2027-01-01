import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  FakeElement,
  getReactProps,
  type FakeDom,
  flushMicrotasks as flush,
  domFixture,
} from "@hikoo-core/ai-weaver-ui/testing/dom";

export { FakeElement, getReactProps, type FakeDom };
export const flushMicrotasks = (rounds = 8) => flush(rounds);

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

export const withFakeDom = domFixture({ globals: { Image: FakeImage }, setupElement(el) { el.scrollHeight = 120; } });
