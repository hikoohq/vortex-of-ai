import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolvePluginManifest } from "./manifest-methods.mjs";

const root = process.cwd();
const manifest = await resolvePluginManifest(root);
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
if (pkg.version !== manifest.version)
  throw new Error(`package.json version (${pkg.version}) does not match PLUGIN_MANIFEST (${manifest.version}).`);
const manifestPath = join(root, "plugin.json");

await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`Synced ${manifestPath} (${manifest.id}@${manifest.version})`);
