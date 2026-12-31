import { packager } from "@electron/packager";
import { isValidPluginId } from "@hikoo-core/ai-law-contracts";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { TRAY_BOOK_FRAMES } from "../dist/tray-book.js";
// The packager runs inside the vortex workspace, so it reaches the shared release helpers directly.
import { formatNotices, packageNoticesForTree } from "../../ai-tide-core/scripts/release-notices.mjs";
import { resolveLinuxPtyHelperArtifact, resolveWindowsPtyHelperArtifact } from "../../ai-throne-runtime/scripts/build-pty-helper.mjs";
import { assertSingleSpkiPublicKeyPem, findReleaseApp, resolveDesktopIconPath } from "../../../scripts/release/release-catalog.mjs";
import { packMacosArtifacts } from "../../../scripts/release/sign-and-pack-release.mjs";

const { values } = parseArgs({
  args: process.argv.slice(process.argv[2] === "--" ? 3 : 2),
  options: {
    out: { type: "string" },
    key: { type: "string" },
    "revocations-key": { type: "string" },
    identity: { type: "string" },
    platform: { type: "string" },
    arch: { type: "string" },
    "electron-zip-dir": { type: "string" },
    build: { type: "string" },
    bundled: { type: "string" },
    "standalone-plugin": { type: "string" },
    name: { type: "string" },
    "bundle-id": { type: "string" },
    title: { type: "string" },
    version: { type: "string" },
    icon: { type: "string" },
    dmg: { type: "boolean" },
    zip: { type: "boolean" },
    notarize: { type: "boolean", default: false },
    "notary-profile": { type: "string" },
    "require-signed": { type: "boolean", default: false },
    "windows-signed": { type: "boolean", default: false },
    "win-pty-helper": { type: "string" },
    "require-pty-helper": { type: "boolean", default: false },
    unsigned: { type: "boolean", default: false },
    "hikoo-home": { type: "string" },
    "private-home": { type: "string" },
    "market-repo": { type: "string" },
    overwrite: { type: "boolean", default: false },
  },
});
if (values.unsigned && (values.key || values["revocations-key"] || values.identity || values.notarize ||
    values["require-signed"] || values.dmg || values.zip || values.bundled)) {
  throw Error("Unsigned desktop staging does not accept keys, native signing, installers, or bundled plugins.");
}
if (!values.unsigned && !values.key) throw Error("Supply the approved Ed25519 publisher PUBLIC key via --key.");
async function readPublicKey(file) {
  const text = await readFile(resolve(file), "utf8");
  assertSingleSpkiPublicKeyPem(text);
  return text;
}
const keyText = values.key && await readPublicKey(values.key);
const revocationsKey = values["revocations-key"] && await readPublicKey(values["revocations-key"]);
const root = fileURLToPath(new URL("../", import.meta.url)),
  workspace = resolve(root, "../..");
const out = resolve(values.out ?? join(workspace, "out"));
const platform = values.platform ?? process.platform;
const arch = values.arch ?? process.arch;
const requireHelper = !values.unsigned || values["require-pty-helper"];
const windowsPtyHelper = platform === "win32" ? resolveWindowsPtyHelperArtifact(
  values["win-pty-helper"] ?? process.env.HIKOO_WIN_PTY_HELPER, requireHelper,
) : undefined;
const linuxPtyHelper = platform === "linux" ? resolveLinuxPtyHelperArtifact(
  process.env.HIKOO_LINUX_PTY_HELPER, requireHelper, arch,
) : undefined;
if ((values.dmg || values.zip) && (platform !== "darwin" || process.platform !== "darwin"))
  throw Error("DMG and ZIP outputs require a macOS build host and target.");
if (values.notarize && (platform !== "darwin" || process.platform !== "darwin"))
  throw Error("macOS notarization requires a macOS build host and darwin target.");
if ((values.notarize || values["require-signed"]) && platform === "darwin") {
  if (!values.identity || values.identity.trim() === "" || values.identity.trim() === "-") {
    throw Error("Signed/notarized macOS releases require a Developer ID --identity (ad-hoc '-' is not allowed).");
  }
}

const standalonePlugin = values["standalone-plugin"]?.trim() || undefined;
if (standalonePlugin && (!isValidPluginId(standalonePlugin) || standalonePlugin === "app"))
  throw Error("Invalid --standalone-plugin ID.");
if (standalonePlugin && (!values.name?.trim() || !values["bundle-id"]?.trim()))
  throw Error("Standalone packaging requires explicit --name and --bundle-id.");
const desktopDir = join(root, "desktop");
const catalogApp = standalonePlugin
  ? findReleaseApp({ pluginId: standalonePlugin, bundleId: values["bundle-id"]?.trim(), name: values.name?.trim() })
  : findReleaseApp({ appCode: "desktop-main" });
const defaultIconPath = catalogApp
  ? resolveDesktopIconPath(desktopDir, catalogApp, platform)
  : join(desktopDir, platform === "win32" ? "Hikoo.ico" : platform === "linux" ? "Hikoo.png" : "Hikoo.icns");
const iconPath = values.icon ? resolve(values.icon) : defaultIconPath;
if (!existsSync(iconPath)) throw Error(`Icon file not found: ${iconPath}`);
await mkdir(out, { recursive: true });
const temp = await mkdtemp(join(out, ".desktop-"));
try {
  const stage = join(temp, "app");
  const cmd = process.env.npm_execpath;
  if (!cmd) throw Error("Run this command through pnpm.");
  const isWinExe = process.platform === "win32" && /\.exe$/i.test(cmd);
  const child = spawn(
    isWinExe ? cmd : process.execPath,
    [
      ...(isWinExe ? [] : [cmd]),
      "--config.node-linker=hoisted",
      "--config.inject-workspace-packages=true",
      "--filter",
      "@hikoo-core/ai-sky-shell",
      "deploy",
      "--prod",
      stage,
    ],
    { cwd: workspace, stdio: "inherit" },
  );
  await new Promise((ok, fail) => {
    child.on("error", fail);
    child.on("exit", (code) => (code === 0 ? ok() : fail(Error("Could not stage desktop dependencies."))));
  });
  const realStage = await realpath(stage);
  const runtime = await realpath(join(realStage, "node_modules", "@hikoo-core", "ai-throne-runtime"));
  const rel = relative(realStage, runtime);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    throw Error("Staged runtime is outside the application.");
  const runtimeDist = join(runtime, "dist");
  if (platform === "win32") {
    if (windowsPtyHelper) {
      const stagedHelper = join(runtimeDist, "hikoo-pty-helper.exe");
      await copyFile(windowsPtyHelper, stagedHelper);
      resolveWindowsPtyHelperArtifact(stagedHelper, true);
    }
    await rm(join(runtimeDist, "hikoo-pty-helper"), { force: true });
  } else {
    await rm(join(runtimeDist, "hikoo-pty-helper.exe"), { force: true });
    if (platform === "linux") {
      const stagedHelper = join(runtimeDist, "hikoo-pty-helper");
      // Unlink the deployed host binary before copying, even when it is a hard link.
      await rm(stagedHelper, { force: true });
      if (linuxPtyHelper) {
        await copyFile(linuxPtyHelper, stagedHelper);
        await chmod(stagedHelper, 0o755);
      }
    }
  }
  const ptyHelper = values.unsigned && platform === "darwin" ? join(temp, "hikoo-pty-helper") : undefined;
  if (ptyHelper) await rename(join(runtime, "dist", "hikoo-pty-helper"), ptyHelper);
  await rm(join(runtime, "official-key.pem"), { force: true });
  if (revocationsKey) await writeFile(join(runtime, "revocations-key.pem"), revocationsKey, { mode: 0o644 });
  const product = JSON.parse(await readFile(join(root, "desktop", "package.json"), "utf8"));
  const appName = values.name?.trim() || product.productName || "Hikoo";
  const appBundleId = values["bundle-id"]?.trim() || "com.hikoohq.desktop";
  const appVersion = values.version?.trim() || product.version;
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(appVersion)) throw Error("Invalid --version.");
  const appTitle = values.title?.trim() || undefined;
  const pkgName = standalonePlugin ? standalonePlugin.replace(/[^a-z0-9-]+/gi, "-").toLowerCase() : product.name;
  const build = values.build ?? new Date().toISOString().replace(/[-:.TZ]/g, "");
  const standaloneRuntimeIconFile = standalonePlugin && platform !== "darwin"
    ? (platform === "win32" ? "app-icon.ico" : "app-icon.png")
    : undefined;
  const standaloneRuntimeIconSource = standaloneRuntimeIconFile
    ? (
        (platform === "win32" && iconPath.toLowerCase().endsWith(".ico")) ||
        (platform === "linux" && iconPath.toLowerCase().endsWith(".png"))
          ? iconPath
          : (catalogApp ? resolveDesktopIconPath(desktopDir, catalogApp, platform) : undefined)
      )
    : undefined;
  const hasStandaloneRuntimeIcon = Boolean(
    standaloneRuntimeIconFile && standaloneRuntimeIconSource && existsSync(standaloneRuntimeIconSource),
  );
  const stagedProduct = {
    ...product,
    name: pkgName,
    productName: appName,
    version: appVersion,
    build,
    windowsSigned: values["windows-signed"],
    ...(values["bundle-id"] || standalonePlugin ? { appBundleId } : {}),
    ...(standalonePlugin ? { standalonePlugin } : {}),
    ...(appTitle ? { title: appTitle } : {}),
    ...(hasStandaloneRuntimeIcon ? { runtimeIcon: standaloneRuntimeIconFile } : {}),
  };
  await writeFile(join(stage, "desktop", "package.json"), JSON.stringify(stagedProduct) + "\n");
  const trayFiles = ["tray", ...TRAY_BOOK_FRAMES.map(frame => `tray-book-${frame}`)]
    .flatMap(name => [`desktop/${name}.png`, `desktop/${name}@2x.png`]);
  if (!standalonePlugin) {
    for (const file of trayFiles) {
      if (!existsSync(join(stage, file))) throw Error(`Missing desktop tray image: ${file}`);
    }
  }
  for (const file of [
    "pnpm-lock.yaml",
    "node_modules/.modules.yaml",
    "node_modules/.pnpm-workspace-state-v1.json",
    "node_modules/.pnpm/lock.yaml",
    "desktop/ui-src",
    "desktop/icons",
    "desktop/Hikoo.icns",
    "desktop/Hikoo.ico",
    "desktop/Hikoo.png",
    ...(standalonePlugin
      ? ["desktop/Hikoo-open.png", "desktop/Hikoo-open.ico", ...trayFiles]
      : platform === "win32"
        ? ["desktop/Hikoo-open.png"]
        : ["desktop/Hikoo-open.ico"]),
  ])
    await rm(join(stage, file), { recursive: true, force: true });
  if (hasStandaloneRuntimeIcon) {
    await copyFile(standaloneRuntimeIconSource, join(stage, "desktop", standaloneRuntimeIconFile));
  }
  const devFilePattern = /\.(?:map|ts|tsx|cts|mts|md)$/i;
  // License files stay even as Markdown: bundled packages must keep them, and the legal notices below read them.
  const licenseFilePattern = /^(?:licen[cs]e|copying|notice)(?:[.-].*)?$/i;
  const pruneDevArtifacts = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) await pruneDevArtifacts(target);
      else if (entry.isFile() && devFilePattern.test(entry.name) && !licenseFilePattern.test(entry.name)) await rm(target, { force: true });
    }
  };
  await pruneDevArtifacts(stage);
  // Compiled tests and their fixtures stay out of the app bundle.
  const isTestArtifact = (name) => /\.test\.(?:[cm]?js|d\.[cm]?ts)(?:\.map)?$/.test(name);
  const dropTests = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) await (entry.name === "test" ? rm(target, { recursive: true, force: true }) : dropTests(target));
      else if (isTestArtifact(entry.name)) await rm(target, { force: true });
    }
  };
  await dropTests(join(realStage, "dist"));
  for (const name of await readdir(join(realStage, "node_modules", "@hikoo-core")).catch(() => [])) {
    const dir = await realpath(join(realStage, "node_modules", "@hikoo-core", name));
    const inside = relative(realStage, dir);
    if (isAbsolute(inside) || inside === ".." || inside.startsWith(".." + sep)) continue;
    await dropTests(join(dir, "dist"));
  }
  await writeFile(
    join(stage, "package.json"),
    JSON.stringify({
      version: appVersion,
      type: "module",
      name: pkgName,
      productName: appName,
      main: "desktop/main.mjs",
    }) + "\n",
  );
  const version = JSON.parse(
    await readFile(join(root, "node_modules", "electron", "package.json"), "utf8"),
  ).version;
  const extraResource = [];
  if (keyText) {
    const file = join(temp, "official-key.pem");
    await writeFile(file, keyText, { mode: 0o644 });
    extraResource.push(file);
  }
  if (values.bundled) {
    const source = resolve(values.bundled), bundled = join(temp, "bundled-plugins");
    const releases = (await readdir(source, { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.endsWith(".tar.gz")).map(entry => entry.name).sort();
    await mkdir(bundled);
    for (const archive of releases) {
      await copyFile(join(source, archive), join(bundled, archive));
      await copyFile(join(source, archive + ".signature.json"), join(bundled, archive + ".signature.json"));
    }
    await writeFile(join(bundled, "manifest.json"), JSON.stringify({ specVersion: "1", releases }, null, 2) + "\n");
    extraResource.push(bundled);
  }
  // Legal notices travel inside the signed app: Hikoo's licenses, Electron's, and every bundled package.
  const legal = join(temp, "legal");
  await mkdir(legal);
  for (const file of ["LICENSE", "LICENSING.md"]) await copyFile(join(workspace, file), join(legal, file));
  const electronDist = join(root, "node_modules", "electron", "dist");
  for (const [file, name] of [["LICENSE", "ELECTRON-LICENSE"], ["LICENSES.chromium.html", "LICENSES.chromium.html"]]) {
    if (existsSync(join(electronDist, file))) await copyFile(join(electronDist, file), join(legal, name));
  }
  const packages = await packageNoticesForTree(join(stage, "node_modules"));
  await writeFile(join(legal, "THIRD_PARTY_NOTICES.txt"), formatNotices(`Software bundled in ${appName} ${appVersion}`, packages));
  extraResource.push(legal);
  const usesPlist = platform === "darwin" || platform === "mas";
  const isolatedHome = values["hikoo-home"] ? resolve(values["hikoo-home"]) : undefined;
  const isolatedPrivateHome = values["private-home"] ? resolve(values["private-home"]) : undefined;
  const marketRepo = values["market-repo"];
  const lsEnv = {};
  if (isolatedHome) {
    lsEnv.HIKOO_HOME = isolatedHome;
    lsEnv.HIKOO_DISABLE_AUTOSTART = "1";
    lsEnv.HIKOO_DISABLE_PROTOCOL_REGISTRATION = "1";
    lsEnv.HIKOO_SKIP_APP_RELOCATE = "1";
  }
  if (isolatedPrivateHome) lsEnv.HIKOO_PRIVATE_HOME = isolatedPrivateHome;
  if (marketRepo) lsEnv.HIKOO_MARKET_REPO = marketRepo;
  const paths = await packager({
    dir: stage,
    out,
    tmpdir: temp,
    name: appName,
    appBundleId,
    electronVersion: version,
    electronZipDir: values["electron-zip-dir"] ? resolve(values["electron-zip-dir"]) : undefined,
    platform,
    arch,
    extraResource,
    icon: iconPath,
    // ASAR matches basenames for patterns without a slash, including under hidden staging directories.
    asar: { unpack: "{*.node,hikoo-pty-helper,hikoo-pty-helper.exe,module-worker.mjs,host-mcp.mjs,external-mcp.mjs,daemon-entry.mjs,main.mjs,service-entry.mjs}" },
    prune: false,
    derefSymlinks: false,
    overwrite: values.overwrite,
    ...(usesPlist ? { extendInfo: {
      ...(!standalonePlugin && !isolatedHome ? { CFBundleURLTypes: [
        {
          CFBundleURLName: "Hikoo Deep Link",
          CFBundleURLSchemes: ["hikoo"],
        },
      ] } : {}),
      ...(Object.keys(lsEnv).length
        ? {
            LSEnvironment: {
              MallocNanoZone: "0",
              ...lsEnv,
            },
          }
        : {}),
    } } : {}),
    download: process.env.electron_config_cache
      ? { cacheRoot: process.env.electron_config_cache }
      : undefined,
    ...(usesPlist && values.identity
      ? {
          osxSign: {
            identity: values.identity,
            ...(values.identity === "-"
              ? { identityValidation: false, preAutoEntitlements: false, optionsForFile: () => ({ hardenedRuntime: false }) }
              : { optionsForFile: () => ({ hardenedRuntime: true }) }),
          },
        }
      : {}),
  });
  if (!paths.length) throw Error("Output already exists; select a fresh output directory.");
  if (usesPlist) {
    for (const path of paths) {
      const app = join(path, appName + ".app");
      if (ptyHelper) {
        const helpers = join(app, "Contents", "Helpers");
        await mkdir(helpers, { recursive: true });
        await copyFile(ptyHelper, join(helpers, basename(ptyHelper)));
      }
      await packMacosArtifacts({
        app, appName, artifactBase: path, temp,
        dmg: values.dmg, zip: values.zip, identity: values.identity, notarize: values.notarize,
        notaryProfile: values["notary-profile"],
      });
    }
  }
  console.log(paths.join("\n"));
} finally {
  await rm(temp, { recursive: true, force: true });
}
