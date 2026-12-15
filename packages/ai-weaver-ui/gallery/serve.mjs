// Dev-only gallery for @hikoo-core/ai-weaver-ui 2.0 components.
//   pnpm --filter @hikoo-core/ai-weaver-ui gallery          → serve with live rebuild
//   pnpm --filter @hikoo-core/ai-weaver-ui gallery -- --build → one-off build to gallery/build
// Bundles straight from src/, so it never touches dist/ or the published files.
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = fileURLToPath(new URL(".", import.meta.url));
const require = createRequire(import.meta.url);
const buildOnly = process.argv.includes("--build");
const port = Number(process.env.GALLERY_PORT ?? 5178);

const dedupeReact = {
  name: "dedupe-react",
  setup(build) {
    build.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, (args) => ({ path: require.resolve(args.path) }));
  },
};

const options = {
  entryPoints: [
    { in: join(root, "src", "main.tsx"), out: "main" },
    { in: join(root, "src", "gallery.css"), out: "main" },
  ],
  outdir: join(root, "build"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  sourcemap: !buildOnly,
  define: { "process.env.NODE_ENV": buildOnly ? '"production"' : '"development"' },
  loader: { ".png": "file", ".jpg": "file", ".svg": "dataurl" },
  assetNames: "assets/[name]",
  plugins: [dedupeReact],
  logLevel: "info",
};


if (buildOnly) {
  await esbuild.build(options);
} else {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  const { hosts, port: actual } = await ctx.serve({ servedir: root, host: "127.0.0.1", port });
  console.log(`\n  Hikoo 2.0 component gallery → http://${hosts[0] ?? "127.0.0.1"}:${actual}/\n`);
}
