import { access, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const root = process.cwd();
const outDir = join(root, "ui");
const app = join(outDir, "src", "main.tsx");
try {
  await access(app);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  console.log("UI build skipped: ui/src/main.tsx is absent.");
  process.exit(0);
}

const require = createRequire(join(root, "package.json"));
const { build } = require("esbuild");
const singleReactPlugin = {
  name: "single-react",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, (args) => ({
      path: require.resolve(args.path),
    }));
  },
};

const [appBuild] = await Promise.all([
  build({
    entryPoints: [app],
    metafile: true,
    outfile: join(outDir, "app.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    sourcemap: false,
    plugins: [singleReactPlugin],
  }),
  build({
    entryPoints: [join(root, "ui", "src", "styles.css")],
    outfile: join(outDir, "styles.css"),
    bundle: true,
    platform: "browser",
    loader: { ".png": "file", ".jpg": "file", ".jpeg": "file", ".svg": "dataurl", ".woff2": "dataurl" },
    assetNames: "assets/[name]",
  }),
]);
// pack-release.mjs lists the licenses of every package bundled into ui/app.js from this file.
await mkdir(join(root, "dist"), { recursive: true });
await writeFile(join(root, "dist", "ui-bundle-inputs.json"),
  JSON.stringify(Object.keys(appBuild.metafile.inputs).map((input) => resolve(root, input))) + "\n");
