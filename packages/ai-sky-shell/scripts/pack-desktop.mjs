import { packager } from "@electron/packager";
import { isValidPluginId } from "@hikoo-core/ai-law-contracts";
import { createPublicKey } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
// The packager runs inside the vortex workspace, so it reaches the shared release helpers directly.
import { formatNotices, packageNoticesForTree } from "../../ai-tide-core/scripts/release-notices.mjs";
import { findReleaseApp, resolveDesktopIconPath } from "../../../scripts/release/release-catalog.mjs";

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
    "hikoo-home": { type: "string" },
    "private-home": { type: "string" },
    "market-repo": { type: "string" },
    overwrite: { type: "boolean", default: false },
  },
});
if (!values.key) throw Error("Supply the approved Ed25519 publisher PUBLIC key via --key.");
async function readPublicKey(file, option) {
  const text = await readFile(resolve(file), "utf8");
  if (!text.startsWith("-----BEGIN PUBLIC KEY-----") || createPublicKey(text).asymmetricKeyType !== "ed25519") {
    throw Error("Expected an Ed25519 public key for --" + option + ".");
  }
  return text;
}
const keyText = await readPublicKey(values.key, "key");
const revocationsKey = values["revocations-key"] && await readPublicKey(values["revocations-key"], "revocations-key");
const root = fileURLToPath(new URL("../", import.meta.url)),
  workspace = resolve(root, "../..");
const out = resolve(values.out ?? join(workspace, "out"));
const platform = values.platform ?? process.platform;
if ((values.dmg || values.zip) && (platform !== "darwin" || process.platform !== "darwin"))
  throw Error("DMG and ZIP outputs require a macOS build host and target.");
if (values.notarize && (platform !== "darwin" || process.platform !== "darwin"))
  throw Error("macOS notarization requires a macOS build host and darwin target.");
if ((values.notarize || values["require-signed"]) && platform === "darwin") {
  if (!values.identity || values.identity.trim() === "" || values.identity.trim() === "-") {
    throw Error("Signed/notarized macOS releases require a Developer ID --identity (ad-hoc '-' is not allowed).");
  }
}

function notaryAuthArgs() {
  const profile = values["notary-profile"]?.trim() || process.env.APPLE_NOTARY_KEYCHAIN_PROFILE?.trim();
  if (profile) return ["--keychain-profile", profile];
  const apiKey = process.env.APPLE_API_KEY?.trim();
  const apiKeyId = process.env.APPLE_API_KEY_ID?.trim();
  const apiIssuer = process.env.APPLE_API_ISSUER?.trim();
  if (apiKey && apiKeyId && apiIssuer) {
    return ["--key", apiKey, "--key-id", apiKeyId, "--issuer", apiIssuer];
  }
  const appleId = process.env.APPLE_ID?.trim();
  const teamId = process.env.APPLE_TEAM_ID?.trim();
  const appPassword = process.env.APPLE_APP_SPECIFIC_PASSWORD?.trim();
  if (appleId && teamId && appPassword) {
    return ["--apple-id", appleId, "--team-id", teamId, "--password", appPassword];
  }
  throw Error(
    "macOS notarization requires APPLE_NOTARY_KEYCHAIN_PROFILE (or --notary-profile), " +
    "APPLE_API_KEY/APPLE_API_KEY_ID/APPLE_API_ISSUER, or APPLE_ID/APPLE_TEAM_ID/APPLE_APP_SPECIFIC_PASSWORD.",
  );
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
  await writeFile(join(runtime, "official-key.pem"), keyText, { mode: 0o644 });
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
    ...(values["bundle-id"] || standalonePlugin ? { appBundleId } : {}),
    ...(standalonePlugin ? { standalonePlugin } : {}),
    ...(appTitle ? { title: appTitle } : {}),
    ...(hasStandaloneRuntimeIcon ? { runtimeIcon: standaloneRuntimeIconFile } : {}),
  };
  await writeFile(join(stage, "desktop", "package.json"), JSON.stringify(stagedProduct) + "\n");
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
      ? ["desktop/Hikoo-open.png", "desktop/Hikoo-open.ico", "desktop/tray.png", "desktop/tray@2x.png"]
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
    arch: values.arch ?? process.arch,
    extraResource,
    icon: iconPath,
    // ASAR matches basenames for patterns without a slash, including under hidden staging directories.
    asar: { unpack: "{*.node,hikoo-pty-helper,module-worker.mjs,host-mcp.mjs,external-mcp.mjs,daemon-entry.mjs,official-key.pem,main.mjs,service-entry.mjs}" },
    prune: false,
    derefSymlinks: false,
    overwrite: values.overwrite,
    ...(usesPlist ? { extendInfo: {
      ...(!standalonePlugin ? { CFBundleURLTypes: [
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
  const run = promisify(execFile);
  const authArgs = values.notarize ? notaryAuthArgs() : [];
  const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
  const parseNotaryJson = (stdout) => {
    const trimmed = String(stdout ?? "").trim();
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start === -1 || end === -1 || end < start) {
      throw Error(`Unexpected notarytool output: ${trimmed.slice(0, 300)}`);
    }
    return JSON.parse(trimmed.slice(start, end + 1));
  };
  const isTransientNotaryError = (err) => {
    const text = [err?.message, err?.stderr, err?.stdout].filter(Boolean).join("\n");
    return /NSURLErrorDomain|appears to be offline|timed out|network|ECONNRESET|ETIMEDOUT|502|503|504|temporarily unavailable|connection was lost/i.test(text);
  };
  async function notarizeWithRetry(artifactPath) {
    let submitted;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const { stdout } = await run("xcrun", [
          "notarytool",
          "submit",
          artifactPath,
          "--output-format",
          "json",
          ...authArgs,
        ]);
        submitted = parseNotaryJson(stdout);
        break;
      } catch (err) {
        if (attempt === 3 || !isTransientNotaryError(err)) throw err;
        console.warn(`[notarize] submit attempt ${attempt} hit transient network error; retrying in ${attempt * 15}s...`);
        await sleep(attempt * 15_000);
      }
    }
    const submissionId = submitted?.id;
    if (!submissionId) {
      throw Error(`notarytool submit did not return a submission id: ${JSON.stringify(submitted)}`);
    }
    console.error(`[notarize] submitted ${basename(artifactPath)} -> id=${submissionId} (status=${submitted?.status ?? "unknown"})`);
    if (submitted?.status === "Accepted") return;

    const timeoutMin = Number(process.env.APPLE_NOTARY_TIMEOUT_MINUTES || 90);
    const deadline = Date.now() + Math.max(5, timeoutMin) * 60_000;
    const pollIntervalMs = 20_000;
    let consecutiveErrors = 0;

    while (Date.now() < deadline) {
      await sleep(pollIntervalMs);
      let info;
      try {
        const { stdout } = await run("xcrun", [
          "notarytool",
          "info",
          submissionId,
          "--output-format",
          "json",
          ...authArgs,
        ]);
        info = parseNotaryJson(stdout);
        consecutiveErrors = 0;
      } catch (err) {
        consecutiveErrors += 1;
        if (!isTransientNotaryError(err) || consecutiveErrors > 15) throw err;
        console.warn(`[notarize] transient polling error #${consecutiveErrors} for ${submissionId}: ${String(err?.stderr || err?.message).trim().slice(0, 200)}`);
        continue;
      }
      const status = String(info?.status ?? "");
      if (status === "Accepted") {
        console.error(`[notarize] Accepted id=${submissionId} (${basename(artifactPath)})`);
        return;
      }
      if (status === "Invalid" || status === "Rejected") {
        let logText = "";
        try {
          const { stdout } = await run("xcrun", ["notarytool", "log", submissionId, ...authArgs]);
          logText = `\n${stdout.slice(0, 4000)}`;
        } catch {
          // Best-effort log fetch
        }
        throw Error(`Apple notarization failed for ${basename(artifactPath)} (id=${submissionId}, status=${status}).${logText}`);
      }
    }
    throw Error(`Apple notarization timed out after ${timeoutMin}m for ${basename(artifactPath)} (id=${submissionId}).`);
  }
  for (const path of paths) {
    const app = join(path, `${appName}.app`);
    if (usesPlist && values.identity && values.identity !== "-") {
      await run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
    }
    if (values.notarize) {
      const submitZip = join(temp, `${appName}-notarize.zip`);
      await run("ditto", ["-ck", "--keepParent", app, submitZip]);
      await notarizeWithRetry(submitZip);
      await rm(submitZip, { force: true });
      await run("xcrun", ["stapler", "staple", app]);
      await run("xcrun", ["stapler", "validate", app]);
      await run("spctl", ["--assess", "--type", "execute", "--verbose=2", app]);
    }
    if (values.dmg) {
      const dmgPath = path + ".dmg";
      const dmgStage = join(temp, `dmg-${basename(path)}`);
      await mkdir(dmgStage, { recursive: true });
      await run("ditto", [app, join(dmgStage, `${appName}.app`)]);
      // Never place a Hikoo/ folder inside the DMG: dragging it into /Applications would overwrite sibling apps.
      await writeFile(
        join(dmgStage, "Install to Applications-Hikoo.txt"),
        [
          `Install ${appName} into /Applications/Hikoo/`,
          "",
          `1. Open ${appName}.app directly and confirm the prompt to move it safely into /Applications/Hikoo/${appName}.app (recommended; preserves sibling Hikoo apps).`,
          `2. Or drag ${appName}.app manually into /Applications/Hikoo/ (create the Hikoo folder inside /Applications first if needed).`,
          "",
          `安装 ${appName} 到 /Applications/Hikoo/：`,
          `1. 直接打开 ${appName}.app，按提示一键安全移入 /Applications/Hikoo/${appName}.app（推荐，不会覆盖同目录其他 Hikoo 应用）。`,
          `2. 或手动将 ${appName}.app 拖入 /Applications/Hikoo/ 目录中（如目录不存在请先新建）。`,
          "",
        ].join("\n"),
        "utf8",
      );
      try {
        for (let attempt = 1; attempt <= 4; attempt++) {
          try {
            await run("hdiutil", ["create", "-volname", appName, "-srcfolder", dmgStage, "-format", "ULFO", dmgPath]);
            break;
          } catch (err) {
            const text = [err?.message, err?.stderr, err?.stdout].filter(Boolean).join("\n");
            if (attempt === 4 || !/Resource busy|temporarily unavailable/i.test(text)) throw err;
            await rm(dmgPath, { force: true }).catch(() => {});
            console.warn(`[pack-desktop] hdiutil create hit transient Resource busy (attempt ${attempt}/4); retrying in ${attempt * 4}s...`);
            await sleep(attempt * 4_000);
          }
        }
      } finally {
        await rm(dmgStage, { recursive: true, force: true });
      }
      if (values.identity && values.identity !== "-") {
        await run("codesign", ["--force", "--sign", values.identity, "--timestamp", dmgPath]);
        await run("codesign", ["--verify", "--verbose=2", dmgPath]);
      }
      if (values.notarize) {
        await notarizeWithRetry(dmgPath);
        await run("xcrun", ["stapler", "staple", dmgPath]);
        await run("xcrun", ["stapler", "validate", dmgPath]);
      }
    }
    if (values.zip) await run("ditto", ["-ck", "--keepParent", app, path + ".zip"]);
  }
  console.log(paths.join("\n"));
} finally {
  await rm(temp, { recursive: true, force: true });
}
