import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, verify } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { releaseStatement } from "../../packages/ai-law-contracts/dist/plugin.js";
import {
  artifactFormat,
  assertSingleSpkiPublicKeyPem,
  assertUniqueAssetNames,
  CORE_PLUGIN_REPOS,
  findReleaseApp,
  normalizeArtifactFilename,
  resolveDesktopIconPath,
} from "./release-catalog.mjs";

const string = { type: "string" }, flag = { type: "boolean" };
const { values } = parseArgs({ options: {
  out: string, key: string, pub: string, workspace: string, plugin: { ...string, multiple: true },
  "reuse-plugins": string, "standalone-plugin": string, "app-name": string, "bundle-id": string,
  "app-title": string, "app-version": string, icon: string,
  build: string, label: string, identity: string, platform: string, arch: string, dmg: flag, zip: flag,
  notarize: flag, "notary-profile": string, "require-signed": flag, "win-sign": flag,
  "installer-formats": string, "skip-installer": flag, "min-supported-version": string,
  "skip-desktop": flag,
} });
const reusePluginsDir = values["reuse-plugins"] ? resolve(values["reuse-plugins"]) : undefined;
const keyFile = values.key ?? process.env.HIKOO_RELEASE_KEY_FILE;
if (!values.out || !values.pub || (!reusePluginsDir && !keyFile))
  throw new Error("Supply --out, --pub, and either --key (or HIKOO_RELEASE_KEY_FILE) or --reuse-plugins.");
const root = fileURLToPath(new URL("../../", import.meta.url)), out = resolve(values.out);
const key = keyFile ? resolve(keyFile) : undefined, pub = resolve(values.pub);
const pack = join(root, "packages/ai-tide-core/scripts/pack-release.mjs");
const platform = values.platform ?? process.platform, arch = values.arch ?? process.arch;
const build = values.build ?? new Date().toISOString().replace(/[-:.TZ]/g, "");
const pem = await readFile(pub, "utf8"), publicKey = assertSingleSpkiPublicKeyPem(pem);
if (!reusePluginsDir) {
  try {
    const signingKey = createPrivateKey(await readFile(key));
    if (signingKey.asymmetricKeyType !== "ed25519" || !createPublicKey(signingKey).equals(publicKey)) {
      throw new Error();
    }
  } catch {
    throw new Error("Release signing requires a matching Ed25519 keypair.");
  }
}
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const runPnpm = (args, opts) => {
  if (process.platform === "win32") {
    const execPath = process.env.npm_execpath;
    if (!execPath || !existsSync(execPath)) {
      throw new Error("Windows assembly requires npm_execpath to point to an existing pnpm.cjs or pnpm.exe file.");
    }
    if (/\.(?:c|m)?js$/i.test(execPath)) {
      return execFileSync(process.execPath, [resolve(execPath), ...args], opts);
    }
    if (/\.exe$/i.test(execPath)) {
      return execFileSync(resolve(execPath), args, opts);
    }
    throw new Error("Windows assembly requires npm_execpath to point to an existing pnpm.cjs or pnpm.exe file.");
  }
  return execFileSync("pnpm", args, opts);
};
const relativePath = (file) => relative(out, file).split(sep).join("/");
const standalonePlugin = values["standalone-plugin"]?.trim() || undefined;
const workspace = resolve(values.workspace ?? join(root, ".."));
const marketDirs = async (kind) => {
  const modern = join(workspace, "market-of-ai", "plugins", kind);
  const group = existsSync(modern) ? modern : join(workspace, "market-of-ai", kind), found = [];
  if (!existsSync(group)) return found;
  for (const entry of await readdir(group, { withFileTypes: true }))
    if (entry.isDirectory() && existsSync(join(group, entry.name, "plugin.json"))) found.push(join(group, entry.name));
  return found;
};
const dirs = values.plugin ? [...values.plugin] : [];
let standaloneManifest;
if (standalonePlugin) {
  if (!values.plugin) {
    const candidates = [...CORE_PLUGIN_REPOS.map(name => join(workspace, name)), ...await marketDirs("system")];
    for (const dir of candidates) {
      const manifestFile = join(dir, "plugin.json");
      if (!existsSync(manifestFile)) continue;
      const manifest = await readJson(manifestFile);
      if (manifest.id === standalonePlugin) {
        standaloneManifest = manifest;
        dirs.push(dir);
        break;
      }
    }
    if (!standaloneManifest) throw new Error(`Standalone plugin "${standalonePlugin}" was not found in workspace "${workspace}".`);
    if (standaloneManifest.privileges?.includes("harness")) dirs.push(...await marketDirs("harness-adapters"));
  } else {
    for (const dir of dirs) {
      const manifest = await readJson(join(resolve(dir), "plugin.json"));
      if (manifest.id === standalonePlugin) { standaloneManifest = manifest; break; }
    }
    if (!standaloneManifest) throw new Error(`Explicit --plugin list does not contain "${standalonePlugin}".`);
  }
  if (!standaloneManifest.ui || (standaloneManifest.ui.modes && !standaloneManifest.ui.modes.includes("standalone"))) {
    throw new Error(`Plugin "${standalonePlugin}" does not support standalone mode.`);
  }
  if (!values["skip-desktop"] && (!values["app-name"]?.trim() || !values["bundle-id"]?.trim())) {
    throw new Error("Standalone desktop releases require explicit --app-name and --bundle-id.");
  }
} else if (!values.plugin) {
  dirs.push(...CORE_PLUGIN_REPOS.map(name => join(workspace, name)));
  for (const kind of ["channels", "harness-adapters", "system"]) dirs.push(...await marketDirs(kind));
}

const pluginOut = join(out, "plugins"), manifestPath = join(out, "release-manifest.json"), sumsPath = join(out, "SHA256SUMS.txt");
const plugins = [], files = [manifestPath];
const checksumsByPath = new Map();
await mkdir(pluginOut, { recursive: true });
const bundled = values["skip-desktop"] ? undefined : await mkdtemp(join(out, ".bundled-"));
const pluginBuildEnv = {
  ...process.env,
  ...(process.platform === "darwin" && values.identity && values.identity !== "-"
    ? { MACOS_SIGN_IDENTITY: values.identity }
    : {}),
};
if (!reusePluginsDir) {
  for (const prebuildDir of [
    join(workspace, "market-of-ai", "plugins", "harness-adapters", "agent-desktop-core"),
    join(workspace, "market-of-ai", "plugins", "system", "_shared"),
  ]) {
    if (existsSync(join(prebuildDir, "package.json"))) {
      runPnpm(["run", "build"], { cwd: prebuildDir, env: pluginBuildEnv, stdio: ["ignore", 2, 2] });
    }
  }
}
try {
  for (const dir of new Set(dirs.map(path => resolve(path)).sort())) {
    const { id: pluginId, version, platforms } = await readJson(join(dir, "plugin.json"));
    const target = !platforms?.length || platforms.includes("any") ? "any" : platform + "-" + arch;
    let archive;
    if (reusePluginsDir) {
      const name = `${pluginId}-${version}-${target}`, archiveName = `${name}.tar.gz`;
      const srcDir = join(reusePluginsDir, name), dstDir = join(pluginOut, name);
      await mkdir(dstDir, { recursive: true });
      for (const suffix of ["", ".sha256", ".signature.json"]) {
        await copyFile(join(srcDir, archiveName + suffix), join(dstDir, archiveName + suffix));
      }
      archive = join(dstDir, archiveName);
    } else {
      runPnpm(["run", "build"], { cwd: dir, env: pluginBuildEnv, stdio: ["ignore", 2, 2] });
      if (process.platform === "darwin" && values.identity && values.identity !== "-") {
        const axHelper = join(dir, "dist", "hikoo-ax-helper");
        if (existsSync(axHelper)) {
          execFileSync("/usr/bin/codesign", ["--force", "--sign", values.identity, "--options", "runtime", "--timestamp", axHelper], { stdio: ["ignore", 2, 2] });
          execFileSync("/usr/bin/codesign", ["--verify", "--strict", axHelper], { stdio: ["ignore", 2, 2] });
        }
      }
      const args = [pack, "--dir", dir, "--out", pluginOut, "--key", key, "--target", target];
      archive = execFileSync(process.execPath, args, { encoding: "utf8" }).trim().split(/\r?\n/).at(-1);
    }
    const signaturePath = archive + ".signature.json", sig = await readJson(signaturePath);
    const digest = sha256(await readFile(archive));
    const sumLine = (await readFile(archive + ".sha256", "utf8")).trim();
    if (sig.pluginId !== pluginId || sig.version !== version || sig.target !== target ||
        digest !== sig.sha256 || !sumLine.startsWith(digest + "  ") ||
        !verify(null, Buffer.from(releaseStatement(sig)), publicKey, Buffer.from(sig.signature, "base64")))
      throw new Error("Release identity, digest or signature failed verification: " + archive);
    plugins.push({ pluginId, version, target, sha256: sig.sha256, archive: relativePath(archive), signaturePath: relativePath(signaturePath) });
    files.push(archive, signaturePath, archive + ".sha256");
    checksumsByPath.set(relativePath(archive), digest);
    if (bundled) for (const file of [archive, signaturePath]) await copyFile(file, join(bundled, basename(file)));
  }
  const appName = values["app-name"]?.trim() || undefined;
  const bundleId = values["bundle-id"]?.trim() || undefined;
  const defaultDesktopPkg = await readJson(join(root, "packages/ai-sky-shell/desktop/package.json"));
  const appVersion = values["app-version"]?.trim() || standaloneManifest?.version || defaultDesktopPkg.version || undefined;
  const appTitle = values["app-title"]?.trim() || (standaloneManifest ? (standaloneManifest.ui?.title ?? standaloneManifest.name) : undefined);
  const desktopDir = join(root, "packages/ai-sky-shell/desktop");
  const catalogApp = standalonePlugin
    ? findReleaseApp({ pluginId: standalonePlugin, bundleId, name: appName })
    : findReleaseApp({ appCode: "desktop-main" });
  const resolvedDefaultIcon = catalogApp ? resolveDesktopIconPath(desktopDir, catalogApp, platform) : undefined;
  const icon = values.icon ? resolve(values.icon) : (resolvedDefaultIcon && existsSync(resolvedDefaultIcon) ? resolvedDefaultIcon : undefined);
  const desktopArtifacts = [];
  if (bundled) {
    const desktopOut = join(out, "desktop"), formats = ["dmg", "zip"].filter(name => values[name]).map(name => "--" + name);
    const extraArgs = [
      ...(values.identity ? ["--identity", values.identity] : []),
      ...(values.notarize ? ["--notarize"] : []),
      ...(values["notary-profile"] ? ["--notary-profile", values["notary-profile"]] : []),
      ...(values["require-signed"] ? ["--require-signed"] : []),
      ...(standalonePlugin ? ["--standalone-plugin", standalonePlugin] : []),
      ...(appName ? ["--name", appName] : []),
      ...(bundleId ? ["--bundle-id", bundleId] : []),
      ...(appTitle ? ["--title", appTitle] : []),
      ...(appVersion ? ["--version", appVersion] : []),
      ...(icon ? ["--icon", icon] : []),
    ];
    const packOut = runPnpm(["--silent", "--filter", "@hikoo-core/ai-sky-shell", "run", "pack:desktop", "--", "--out", desktopOut,
      "--key", pub, "--bundled", bundled, "--build", build, "--platform", platform, "--arch", arch, ...extraArgs, ...formats], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", 2] });
    const builtDirs = packOut
      .trim()
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(s => s && !s.startsWith(">") && existsSync(s) && statSync(s).isDirectory());
    if ((platform === "win32" || platform === "linux") && !values["skip-installer"]) {
      if (builtDirs.length === 0) {
        throw new Error(`pack:desktop produced no output directory for ${platform}-${arch}. Raw stdout:\n${packOut}`);
      }
      const packInstaller = join(root, "packages/ai-sky-shell/scripts/pack-installer.mjs");
      for (const builtDir of builtDirs) {
        const installerArgs = [
          packInstaller, "--input", builtDir, "--out", desktopOut,
          ...(appName ? ["--app-name", appName] : []),
          ...(bundleId ? ["--bundle-id", bundleId] : []),
          ...(standalonePlugin ? ["--standalone-plugin", standalonePlugin] : []),
          ...(appVersion ? ["--version", appVersion] : []),
          ...(values["installer-formats"] ? ["--formats", values["installer-formats"]] : []),
          ...(icon ? ["--icon", icon] : []),
          ...(values["win-sign"] ? ["--win-sign"] : []),
          ...(values["require-signed"] ? ["--require-signed"] : []),
        ];
        execFileSync(process.execPath, installerArgs, { cwd: root, stdio: ["ignore", 2, 2] });
      }
    }
    const isSigned = platform === "darwin"
      ? Boolean(values.identity && values.identity.trim() !== "-")
      : platform === "win32"
        ? Boolean(values["win-sign"] || values["require-signed"] || process.env.HIKOO_WIN_SIGN_COMMAND || process.env.WIN_CSC_LINK || process.env.WIN_CSC_SHA1)
        : false;
    const isNotarized = platform === "darwin" && Boolean(values.notarize);
    const entries = await readdir(desktopOut, { withFileTypes: true });
    const artifacts = entries.filter((entry) => entry.isFile()).map(({ name }) => ({
      name,
      normalized: artifactFormat(name) === "file" ? name : normalizeArtifactFilename(name),
    }));
    assertUniqueAssetNames(artifacts.map(({ normalized }) => normalized));
    const occupied = new Set(entries.map(({ name }) => name.toLowerCase()));
    for (const { name, normalized } of artifacts) {
      if (name !== normalized && occupied.has(normalized.toLowerCase())) {
        throw new Error(`Artifact normalization would overwrite ${normalized}.`);
      }
    }
    for (const { name, normalized } of artifacts.sort((a, b) => a.normalized.localeCompare(b.normalized))) {
      const fullPath = join(desktopOut, normalized);
      if (name !== normalized) await rename(join(desktopOut, name), fullPath);
      files.push(fullPath);
      const info = await stat(fullPath);
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(fullPath)) hash.update(chunk);
      const digest = hash.digest("hex");
      const path = relativePath(fullPath);
      checksumsByPath.set(path, digest);
      desktopArtifacts.push({
        format: artifactFormat(normalized),
        path,
        sha256: digest,
        bytes: info.size,
        signed: isSigned,
        notarized: isNotarized,
      });
    }
  }
  const nextPaths = files.map(relativePath).sort();
  const priorManifest = !existsSync(sumsPath) && existsSync(manifestPath) ? await readJson(manifestPath) : undefined;
  const prior = existsSync(sumsPath)
    ? (await readFile(sumsPath, "utf8")).trim().split(/\r?\n/).filter(Boolean).map(line => line.slice(66))
    : [...(priorManifest?.plugins?.flatMap(p => [p.archive, p.signaturePath]) ?? []), ...(priorManifest?.desktop ? ["desktop/"] : [])];
  const missing = prior.filter(path => path === "desktop/" ? !nextPaths.some(p => p.startsWith("desktop/")) : !nextPaths.includes(path));
  if (missing.length) throw new Error(`Output directory already has a broader release (missing ${missing[0]}); use a fresh --out.`);
  const minSupportedVersion = values["min-supported-version"]?.trim() || undefined;
  const desktopMeta = bundled ? {
    path: "desktop", platform, arch,
    ...(standalonePlugin ? { standalonePlugin } : {}),
    ...(appName ? { appName } : {}),
    ...(bundleId ? { bundleId } : {}),
    ...(appVersion ? { appVersion } : {}),
    ...(minSupportedVersion ? { minSupportedVersion } : {}),
    artifacts: desktopArtifacts,
  } : undefined;
  const manifest = { specVersion: "2", label: values.label ?? build, build, publicKeySha256: sha256(pem),
    officialKeyFingerprint: sha256(publicKey.export({ type: "spki", format: "der" })).slice(0, 16),
    bundledPluginCount: plugins.length, plugins, desktop: desktopMeta };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  const checksums = [];
  for (const path of nextPaths) {
    const digest = checksumsByPath.get(path) ?? sha256(await readFile(join(out, path)));
    checksums.push(`${digest}  ${path}`);
  }
  await writeFile(sumsPath, checksums.join("\n") + "\n");
  console.log(manifestPath);
} finally {
  if (bundled) await rm(bundled, { recursive: true, force: true });
}
