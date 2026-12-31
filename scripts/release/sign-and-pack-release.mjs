import { execFile } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { copyFile, cp, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { createGzip } from "node:zlib";
import { installerToolEnv } from "../../packages/ai-sky-shell/scripts/pack-installer.mjs";
import { APPS, artifactFormat, assertSingleSpkiPublicKeyPem, assertUniqueAssetNames, isStrictSemver,
  isMainBundledPlugin, normalizeArtifactFilename, RELEASE_TARGETS } from "./release-catalog.mjs";

const shellScripts = fileURLToPath(new URL("../../packages/ai-sky-shell/scripts/", import.meta.url));
const exec = promisify(execFile);
const run = (command, args, { env = installerToolEnv(), ...options } = {}) => exec(command, args, { ...options, env });
const codeSign = "/usr/bin/codesign";
const pluginSuffixes = ["", ".sha256", ".signature.json"];
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const json = value => JSON.stringify(value, null, 2) + "\n";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

async function fileSha256(path) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

function inside(root, path) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

async function checkedPath(path, kind) {
  const info = await lstat(path);
  const matches = kind === "file" ? info.isFile() && info.nlink === 1 : info.isDirectory();
  if (!matches || await realpath(path) !== path) throw new Error("Invalid staged " + kind + ": " + path);
  return path;
}

async function* walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const item of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const path = join(dir, item.name);
    yield { path, item };
    if (item.isDirectory()) yield* walk(path);
  }
}

function ustarHeader(name, size, mode, directory) {
  const header = Buffer.alloc(512);
  let prefix = "";
  if (Buffer.byteLength(name) > 100) {
    const parts = name.split("/");
    const tail = [parts.pop()];
    while (parts.length && Buffer.byteLength(parts.join("/")) > 155) tail.unshift(parts.pop());
    prefix = parts.join("/");
    name = tail.join("/");
  }
  if (Buffer.byteLength(name) > 100 || size > 0o77777777777) throw new Error("Plugin path or size exceeds USTAR limits: " + name);
  const octal = (value, offset, width) => header.write(value.toString(8).padStart(width - 1, "0"), offset, width - 1);
  header.write(name, 0, 100);
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  header.fill(0x20, 148, 156);
  header.write(directory ? "5" : "0", 156);
  header.write("ustar\0" + "00", 257);
  header.write(prefix, 345, 155);
  const checksum = header.reduce((sum, value) => sum + value, 0);
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return header;
}

export async function packPluginPayload(payload, archive) {
  async function* tar() {
    for await (const { path, item } of walk(payload)) {
      if (!item.isDirectory() && !item.isFile()) throw new Error("Invalid plugin payload entry: " + path);
      const name = relative(payload, path).split(sep).join("/");
      const directory = item.isDirectory();
      const info = await lstat(path);
      yield ustarHeader(name, directory ? 0 : info.size, directory || (info.mode & 0o111) ? 0o755 : 0o644, directory);
      if (!directory) {
        yield* createReadStream(path);
        if (info.size % 512 !== 0) yield Buffer.alloc(512 - (info.size % 512));
      }
    }
    yield Buffer.alloc(1024);
  }
  await pipeline(Readable.from(tar()), createGzip(), createWriteStream(archive, { flags: "wx" }));
}

function parseStage(stage) {
  const target = RELEASE_TARGETS.find(({ platform, arch }) => platform === stage.platform && arch === stage.arch);
  if (stage.specVersion !== "1" || !target || !isStrictSemver(stage.appVersion) || typeof stage.windowsSigned !== "boolean" ||
      !Array.isArray(stage.plugins) || !Array.isArray(stage.apps) || ![1, APPS.length].includes(stage.apps.length)) {
    throw new Error("Invalid unsigned-stage.json.");
  }
  const ids = new Set();
  for (const plugin of stage.plugins) {
    const { pluginId, version, target: pluginTarget, archive } = plugin;
    const name = pluginId + "-" + version + "-" + pluginTarget;
    if (typeof pluginId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(pluginId) ||
        typeof version !== "string" || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version) ||
        !["any", target.platform + "-" + target.arch].includes(pluginTarget) ||
        archive !== "plugins/" + name + "/" + name + ".tar.gz" || ids.has(pluginId)) {
      throw new Error("Invalid unsigned-stage plugin: " + pluginId);
    }
    ids.add(pluginId);
  }
  for (const [index, app] of stage.apps.entries()) {
    const catalog = APPS[index];
    if (app.appCode !== catalog.appCode || !Array.isArray(app.pluginIds) || app.pluginIds.some(id => !ids.has(id)) ||
        new Set(app.pluginIds).size !== app.pluginIds.length ||
        (catalog.pluginId ? !app.pluginIds.includes(catalog.pluginId)
          : [...ids].some(id => app.pluginIds.includes(id) !== isMainBundledPlugin(id)))) {
      throw new Error("Invalid unsigned-stage application: " + app.appCode);
    }
  }
}

async function signPlugins(stageRoot, pluginsDir, plugins, keys, macIdentity) {
  for (const plugin of plugins) {
    const { archive, pluginId, version, target } = plugin;
    const source = await checkedPath(join(stageRoot, archive), "file");
    const signedArchive = join(pluginsDir, archive);
    await mkdir(dirname(signedArchive), { recursive: true });

    const payload = join(dirname(source), "payload");
    const hasPayload = macIdentity && await lstat(payload).then(() => true, error => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (hasPayload) {
      await checkedPath(payload, "directory");
      const payloadCopy = join(dirname(signedArchive), "payload");
      await cp(payload, payloadCopy, { recursive: true, verbatimSymlinks: true });
      try {
        const helper = await checkedPath(join(payloadCopy, "dist", "hikoo-ax-helper"), "file");
        await run(codeSign, ["--force", "--sign", macIdentity, "--options", "runtime", "--timestamp", helper]);
        await run(codeSign, ["--verify", "--strict", helper]);
        await packPluginPayload(payloadCopy, signedArchive);
      } finally {
        await rm(payloadCopy, { recursive: true, force: true });
      }
    } else {
      await copyFile(source, signedArchive, constants.COPYFILE_EXCL);
    }

    const digest = await fileSha256(signedArchive);
    // Keep the signed bytes identical to ai-law-contracts releaseStatement.
    const statement = { pluginId, version, target, sha256: digest };
    const message = Buffer.from(JSON.stringify(statement));
    const signature = sign(null, message, keys.privateKey);
    if (!verify(null, message, keys.publicKey, signature)) throw new Error("Plugin signature failed verification: " + archive);
    await writeFile(signedArchive + ".sha256", digest + "  " + basename(archive) + "\n");
    const signaturePath = archive + ".signature.json";
    await writeFile(join(pluginsDir, signaturePath), json({ ...statement, signature: signature.toString("base64") }));
    Object.assign(plugin, { sha256: digest, signaturePath });
  }
}

async function validateDesktopTree(root) {
  await checkedPath(root, "directory");
  for await (const { item, path } of walk(root)) {
    if (item.isSymbolicLink()) {
      if (isAbsolute(await readlink(path)) || !inside(root, await realpath(path))) {
        throw new Error("Desktop symlink points outside the application: " + path);
      }
    } else if (!item.isDirectory() && !item.isFile()) {
      throw new Error("Invalid desktop entry: " + path);
    }
  }
}

async function hasMachHeader(path) {
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await file.read(header);
    if (bytesRead < header.length) return false;
    const magic = header.readUInt32BE();
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic)) return true;
    // Universal Mach-O files have a short architecture table. Java class files share CAFEBABE.
    if (magic === 0xcafebabe || magic === 0xcafebabf) return header.readUInt32BE(4) <= 32;
    if (magic === 0xbebafeca || magic === 0xbfbafeca) return header.readUInt32LE(4) <= 32;
    return false;
  } finally {
    await file.close();
  }
}

async function signMacosApp(app, identity) {
  const stages = [];
  const unpacked = join(app, "Contents", "Resources", "app.asar.unpacked");
  for await (const { path, item } of walk(join(app, "Contents"))) {
    if (inside(unpacked, path)) {
      if (item.isFile() && await hasMachHeader(path)) throw new Error("Native code must be staged outside ASAR: " + path);
    } else if (item.isFile() && item.name.endsWith(".cstemp")) {
      await rm(path);
    } else if ((item.isDirectory() && /\.(?:app|framework)$/.test(item.name)) ||
        (item.isFile() && await hasMachHeader(path))) {
      stages.push(path);
    }
  }
  const signingRank = path => path.split(sep).length * 2 + (dirname(path).endsWith(join("Contents", "MacOS")) ? 0 : 1);
  stages.sort((a, b) => signingRank(b) - signingRank(a));
  for (const path of [...stages, app]) {
    const helper = /\((GPU|Plugin|Renderer)\)\.app(?:[/\\]|$)/.exec(path)?.[1]?.toLowerCase();
    const entitlements = join(shellScripts, "entitlements", "default.darwin" + (helper ? "." + helper : "") + ".plist");
    await run(codeSign, ["--sign", identity, "--force", "--timestamp", "--options", "runtime", "--entitlements", entitlements, path]);
  }
}

async function writeAppRelease({ stage, stageRoot, app, staging, output, pem, fingerprint, ephemeral, macIdentity, windowsSigned, notaryProfile }) {
  const { platform, arch, appVersion } = stage;
  const catalog = APPS.find(item => item.appCode === app.appCode);
  const desktopName = catalog.name + "-" + platform + "-" + arch;
  const source = join(stageRoot, "desktop", catalog.appCode, desktopName);
  await validateDesktopTree(source);
  const work = await mkdtemp(join(staging, "app-"));
  try {
    const desktop = join(work, desktopName);
    await cp(source, desktop, { recursive: true, verbatimSymlinks: true });
    const mac = platform === "darwin";
    const bundle = mac ? join(desktop, catalog.name + ".app") : desktop;
    const resources = await checkedPath(mac ? join(bundle, "Contents", "Resources") : join(bundle, "resources"), "directory");
    const bundled = join(resources, "bundled-plugins");
    await mkdir(bundled);
    await writeFile(join(resources, "official-key.pem"), pem, { flag: "wx", mode: 0o644 });
    if (ephemeral) await writeFile(join(resources, "release-key.json"), json({ releaseKeyMode: "ephemeral" }), { flag: "wx" });

    const appOut = join(output, catalog.appCode);
    const desktopOut = join(appOut, "desktop");
    await mkdir(desktopOut, { recursive: true });
    const plugins = stage.plugins.filter(plugin => app.pluginIds.includes(plugin.pluginId));
    const checksums = new Map();
    for (const plugin of catalog.pluginId ? plugins : stage.plugins) {
      await mkdir(dirname(join(appOut, plugin.archive)), { recursive: true });
      for (const suffix of pluginSuffixes) {
        const signedFile = join(staging, plugin.archive + suffix);
        await copyFile(signedFile, join(appOut, plugin.archive + suffix));
        if (suffix !== ".sha256" && app.pluginIds.includes(plugin.pluginId)) await copyFile(signedFile, join(bundled, basename(signedFile)));
        checksums.set(plugin.archive + suffix, suffix ? await fileSha256(signedFile) : plugin.sha256);
      }
    }
    await writeFile(join(bundled, "manifest.json"), json({ specVersion: "1", releases: plugins.map(({ archive }) => basename(archive)).sort() }));
    if (mac) {
      if (macIdentity) await signMacosApp(bundle, macIdentity);
      await packMacosArtifacts({
        app: bundle, appName: catalog.name, artifactBase: join(desktopOut, desktopName), temp: work,
        dmg: true, zip: true, identity: macIdentity, notarize: Boolean(macIdentity), notaryProfile,
      });
    } else {
      const env = installerToolEnv();
      // The stage flag, not incidental runner configuration, determines whether installers are signed.
      if (windowsSigned) {
        env.WIN_CSC_LINK = process.env.WIN_CSC_LINK;
        env.WIN_CSC_KEY_PASSWORD = process.env.WIN_CSC_KEY_PASSWORD;
      }
      const { stdout, stderr } = await run(process.execPath, [
        join(shellScripts, "pack-installer.mjs"), "--input", desktop, "--out", desktopOut,
        "--app-name", catalog.name, "--bundle-id", catalog.bundleId, "--version", appVersion,
        ...(catalog.pluginId ? ["--standalone-plugin", catalog.pluginId] : []),
        ...(windowsSigned ? ["--win-sign"] : []),
        ...(platform === "linux" ? ["--formats", "deb,tar.gz"] : []),
      ], { env, maxBuffer: 8 * 1024 * 1024 });
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
    }

    const files = (await readdir(desktopOut)).sort();
    const normalized = files.map(normalizeArtifactFilename);
    assertUniqueAssetNames(normalized);
    const expected = RELEASE_TARGETS.find(target => target.platform === platform && target.arch === arch).suffixes;
    if (files.length !== expected.length || !expected.every(suffix => normalized.includes(catalog.filenamePrefix + "-" + platform + "-" + arch + suffix))) {
      throw new Error("Missing or unexpected installer for " + catalog.appCode);
    }
    const artifacts = [];
    for (const [index, name] of normalized.entries()) {
      const path = join(desktopOut, name);
      if (files[index] !== name) await rename(join(desktopOut, files[index]), path);
      const digest = await fileSha256(path);
      checksums.set("desktop/" + name, digest);
      artifacts.push({ format: artifactFormat(name), path: "desktop/" + name, sha256: digest, bytes: (await lstat(path)).size,
        signed: Boolean(macIdentity) || windowsSigned, notarized: Boolean(macIdentity) });
    }
    const manifest = json({
      specVersion: "2", label: stage.label, build: stage.build, publicKeySha256: sha256(pem), officialKeyFingerprint: fingerprint,
      bundledPluginCount: plugins.length, plugins,
      desktop: { path: "desktop", platform, arch, standalonePlugin: catalog.pluginId, appName: catalog.name, bundleId: catalog.bundleId,
        appVersion, minSupportedVersion: stage.minSupportedVersion, artifacts },
    });
    await writeFile(join(appOut, "release-manifest.json"), manifest);
    checksums.set("release-manifest.json", sha256(manifest));
    await writeFile(join(appOut, "SHA256SUMS.txt"), [...checksums.keys()].sort().map(path => checksums.get(path) + "  " + path).join("\n") + "\n");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function main() {
  const string = { type: "string" }, flag = { type: "boolean" };
  const { values } = parseArgs({ options: {
    stage: string, out: string, pub: string, "ephemeral-key": flag, "macos-signed": flag, "windows-signed": flag, "notary-profile": string,
  } });
  if (!values.stage || !values.out || !process.env.RUNNER_TEMP) {
    throw new Error("Pass --stage and --out with RUNNER_TEMP set to the signing runner's temporary directory.");
  }
  const runnerTemp = await realpath(process.env.RUNNER_TEMP);
  const keyPath = join(runnerTemp, "release-key.pem");
  let privatePem = process.env.HIKOO_RELEASE_PRIVATE_KEY_PEM;
  delete process.env.HIKOO_RELEASE_PRIVATE_KEY_PEM;
  let staging;
  let temporaryOutput;
  try {
    const stageRoot = await realpath(values.stage);
    const output = resolve(values.out);
    const stage = await readJson(await checkedPath(join(stageRoot, "unsigned-stage.json"), "file"));
    parseStage(stage);
    const windowsSigned = Boolean(values["windows-signed"]);
    const macIdentity = values["macos-signed"] ? process.env.MACOS_SIGN_IDENTITY?.trim() : undefined;
    if (windowsSigned !== stage.windowsSigned || (windowsSigned && (stage.platform !== "win32" || process.platform !== "win32" ||
        !process.env.WIN_CSC_LINK?.trim() || !process.env.WIN_CSC_KEY_PASSWORD))) {
      throw new Error("Windows signing requires a matching staged policy and both credentials on a Windows runner.");
    }
    if (values["macos-signed"] && (stage.platform !== "darwin" || process.platform !== "darwin" || !macIdentity || macIdentity === "-")) {
      throw new Error("Mac signing requires a Developer ID identity on a macOS runner.");
    }
    await mkdir(dirname(output), { recursive: true });
    temporaryOutput = await mkdtemp(join(dirname(output), ".signed-release-"));
    staging = await mkdtemp(join(runnerTemp, "release-sign-"));

    let pem = values.pub ? await readFile(values.pub, "utf8") : process.env.HIKOO_RELEASE_PUBLIC_KEY_PEM;
    let fingerprint;
    {
      let ephemeralKey;
      if (values["ephemeral-key"]) {
        if (pem || privatePem) throw new Error("--ephemeral-key cannot be combined with publisher credentials.");
        const pair = generateKeyPairSync("ed25519");
        pem = pair.publicKey.export({ type: "spki", format: "pem" });
        ephemeralKey = pair.privateKey;
      }
      const publicKey = assertSingleSpkiPublicKeyPem(pem);
      const privateKey = ephemeralKey ?? createPrivateKey(privatePem || await readFile(await checkedPath(keyPath, "file")));
      privatePem = undefined;
      if (privateKey.asymmetricKeyType !== "ed25519" || !createPublicKey(privateKey).equals(publicKey)) {
        throw new Error("Release signing requires a matching Ed25519 keypair.");
      }
      fingerprint = sha256(publicKey.export({ type: "spki", format: "der" })).slice(0, 16);
      await signPlugins(stageRoot, staging, stage.plugins, { privateKey, publicKey }, macIdentity);
    }

    for (const app of stage.apps) {
      await writeAppRelease({ stage, stageRoot, app, staging, output: temporaryOutput, pem, fingerprint, macIdentity,
        ephemeral: values["ephemeral-key"], windowsSigned, notaryProfile: values["notary-profile"] });
    }
    await rename(temporaryOutput, output);
    console.log(output);
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
    if (temporaryOutput) await rm(temporaryOutput, { recursive: true, force: true });
  }
}

function notaryAuthArgs(notaryProfile) {
  const profile = notaryProfile?.trim() || process.env.APPLE_NOTARY_KEYCHAIN_PROFILE?.trim();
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

export async function stapleWithRetry(artifactPath, { run: execute = run, sleep: wait = sleep } = {}) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      return await execute("xcrun", ["stapler", "staple", artifactPath]);
    } catch (err) {
      // After acceptance, a ticket still propagating can produce just "Error 65".
      if (attempt === 5 || err?.code !== 65) throw err;
      // execFile echoes the command, and stapler can repeat the artifact path in its output.
      const diagnostic = [err.message, err.stderr, err.stdout].join("\n")
        .replaceAll(`Command failed: xcrun stapler staple ${artifactPath}`, "").replaceAll(artifactPath, "");
      const fatal = /not (?:code[- ])?signed|unsigned|permission denied|read-only|no such file|does not exist|invalid (?:path|ticket)|revoked/i;
      if (fatal.test(diagnostic)) throw err;
      const ms = 4_000 * 2 ** (attempt - 1);
      console.warn(`[stapler] ${basename(artifactPath)} attempt ${attempt}/5 failed with Error 65; retrying in ${ms / 1_000}s...`);
      await wait(ms);
    }
  }
}

export async function packMacosArtifacts({ app, appName, artifactBase, temp, dmg, zip, identity, notarize, notaryProfile }) {
  const authArgs = notarize ? notaryAuthArgs(notaryProfile) : [];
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
  if (identity && identity !== "-") {
    await run(codeSign, ["--verify", "--deep", "--strict", "--verbose=2", app]);
  }
  if (notarize) {
    const submitZip = join(temp, `${appName}-notarize.zip`);
    await run("ditto", ["-ck", "--keepParent", app, submitZip]);
    await notarizeWithRetry(submitZip);
    await rm(submitZip, { force: true });
    await stapleWithRetry(app);
    await run("xcrun", ["stapler", "validate", app]);
    await run("spctl", ["--assess", "--type", "execute", "--verbose=2", app]);
  }
  if (dmg) {
    const dmgPath = artifactBase + ".dmg";
    const dmgStage = join(temp, `dmg-${basename(artifactBase)}`);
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
    if (identity && identity !== "-") {
      await run(codeSign, ["--force", "--sign", identity, "--timestamp", dmgPath]);
      await run(codeSign, ["--verify", "--verbose=2", dmgPath]);
    }
    if (notarize) {
      await notarizeWithRetry(dmgPath);
      await stapleWithRetry(dmgPath);
      await run("xcrun", ["stapler", "validate", dmgPath]);
    }
  }
  if (zip) await run("ditto", ["-ck", "--keepParent", app, artifactBase + ".zip"]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
