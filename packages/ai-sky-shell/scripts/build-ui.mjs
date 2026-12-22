import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const outDir = join(root, "desktop", "ui");
const quickFeedbackJs = join(root, "desktop", "ui-src", "quick-feedback-main.tsx");
const quickFeedbackCss = join(root, "desktop", "ui-src", "quick-feedback.css");
const require = createRequire(import.meta.url);

const dedupeReactPlugin = {
  name: "dedupe-react",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, (args) => ({
      path: require.resolve(args.path),
    }));
  },
};

const sharedJsOptions = {
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  minify: true,
  sourcemap: false,
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [dedupeReactPlugin],
};

const sharedCssOptions = {
  bundle: true,
  platform: "browser",
  loader: { ".png": "file", ".jpg": "file", ".jpeg": "file", ".svg": "dataurl", ".woff2": "dataurl" },
  assetNames: "assets/[name]",
};

const builds = [
  build({
    ...sharedJsOptions,
    entryPoints: [join(root, "desktop", "ui-src", "main.tsx")],
    outfile: join(outDir, "tools.js"),
  }),
  build({
    ...sharedJsOptions,
    entryPoints: [join(root, "desktop", "ui-src", "harness-main.tsx")],
    outfile: join(outDir, "harness.js"),
  }),
  build({
    ...sharedJsOptions,
    entryPoints: [join(root, "desktop", "ui-src", "notification-center-main.tsx")],
    outfile: join(outDir, "notification-center.js"),
  }),
  build({
    ...sharedJsOptions,
    entryPoints: [join(root, "desktop", "ui-src", "terminal-drawer-main.tsx")],
    outfile: join(outDir, "terminal-drawer.js"),
  }),
  build({
    ...sharedCssOptions,
    entryPoints: [join(root, "desktop", "ui-src", "styles.css")],
    outfile: join(outDir, "styles.css"),
  }),
  build({
    ...sharedCssOptions,
    entryPoints: [join(root, "desktop", "ui-src", "notification-center.css")],
    outfile: join(outDir, "notification-center.css"),
  }),
  build({
    ...sharedCssOptions,
    entryPoints: [join(root, "desktop", "ui-src", "terminal-drawer.css")],
    outfile: join(outDir, "terminal-drawer.css"),
  }),
];
if (existsSync(quickFeedbackJs)) {
  builds.push(build({
    ...sharedJsOptions,
    entryPoints: [quickFeedbackJs],
    outfile: join(outDir, "quick-feedback.js"),
  }));
}
if (existsSync(quickFeedbackCss)) {
  builds.push(build({
    ...sharedCssOptions,
    entryPoints: [quickFeedbackCss],
    outfile: join(outDir, "quick-feedback.css"),
  }));
}
await Promise.all(builds);
