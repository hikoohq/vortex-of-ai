import { build } from "esbuild";
import { buildPtyHelper } from "./build-pty-helper.mjs";

if (process.platform === "darwin" || process.platform === "linux") await buildPtyHelper();
await build({
  entryPoints: {
    "module-worker": "src/module-worker.ts", "host-mcp": "src/host-mcp.ts",
    "external-mcp": "src/external-mcp.ts",
    "daemon-entry": "src/daemon-entry.ts", "service-entry": "src/daemon-entry.ts",
  },
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  platform: "node",
  format: "esm",
  bundle: true,
  target: "node20",
  banner: {
    js: "import {createRequire as makeRequire} from 'node:module';const require=makeRequire(import.meta.url);",
  },
});
