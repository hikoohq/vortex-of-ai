import { createHash, createPrivateKey, sign } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { releaseStatement, validatePluginManifest } from "@hikoo-core/ai-law-contracts";
import { create } from "tar";
import { formatNotices, ownLegalFiles, packageNoticesForFiles } from "./release-notices.mjs";

const string = { type: "string" };
const { values } = parseArgs({ options: { dir: string, out: string, key: string, target: string, unsigned: { type: "boolean" } } });
const root = resolve(values.dir ?? process.cwd());
const pkgJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const plugin = validatePluginManifest(JSON.parse(await readFile(join(root, "plugin.json"), "utf8")));
if (pkgJson.version !== plugin.version)
  throw new Error(`package.json version (${pkgJson.version}) does not match plugin.json (${plugin.version}).`);
if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(plugin.version)) throw new Error("Invalid release version.");
const supportedPlatforms = plugin.platforms?.length ? plugin.platforms : ["any"];
const target = values.target ?? (supportedPlatforms.includes("any") ? "any" : `${process.platform}-${process.arch}`);
if (!supportedPlatforms.includes(target)) throw new Error(`Release target "${target}" is not supported by plugin.platforms (${supportedPlatforms.join(", ")}).`);

const require = createRequire(join(root, "package.json"));
const { build } = require("esbuild");
const keyFile = values.key ?? process.env.HIKOO_RELEASE_KEY_FILE;
if (values.unsigned && keyFile) throw new Error("Unsigned plugin packaging does not accept a signing key.");
if (!values.unsigned && !keyFile) throw new Error("Supply the Ed25519 signing key file with --key or HIKOO_RELEASE_KEY_FILE.");
const key = keyFile ? createPrivateKey(await readFile(keyFile)) : undefined;
if (key && key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 release key.");
const out = resolve(values.out ?? join(root, "dist", "release"));
await mkdir(out, { recursive: true });
const stage = await mkdtemp(join(out, ".pack-"));
try {
  const payload = join(stage, "package");
  const bannerJs = plugin.kind === "harness-adapter"
    ? "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url);"
    : "import { createRequire as makeRequire } from 'node:module'; import { dirname as makeDirname } from 'node:path'; import { fileURLToPath as makeFilename } from 'node:url'; const require = makeRequire(import.meta.url); const __filename = makeFilename(import.meta.url); const __dirname = makeDirname(__filename);";
  const commonEsbuild = {
    absWorkingDir: root, bundle: true, platform: "node", format: "esm", target: "node20", banner: { js: bannerJs },
  };
  const extras = pkgJson.hikooPack?.entries ?? [];
  if (!Array.isArray(extras)) throw new Error("Expected an array of hikooPack.entries.");
  const relativePath = (path) => typeof path === "string" && path.trim() && !isAbsolute(path) &&
    !/^[a-z]:|[\\\x00-\x1f]/i.test(path) && !path.split("/").includes("..");
  const outputs = new Set(), bundledInputs = new Set();
  for (const entry of [{ in: "src/index.ts", out: "dist/index.js" }, ...extras]) {
    if (!relativePath(entry?.in) || !relativePath(entry.out) || !entry.out.startsWith("dist/"))
      throw new Error("hikooPack.entries require relative input paths and outputs under dist/.");
    outputs.add(posix.normalize(entry.out));
    const result = await build({ ...commonEsbuild, entryPoints: [entry.in], outfile: join(payload, entry.out), metafile: true });
    for (const input of Object.keys(result.metafile.inputs)) bundledInputs.add(resolve(root, input));
  }
  const binaries = pkgJson.hikooPack?.binaries ?? [];
  if (!Array.isArray(binaries)) throw new Error("Expected an array of hikooPack.binaries.");
  const executable = new Set();
  for (const entry of binaries) {
    if (!relativePath(entry?.in) || !relativePath(entry.out) || !posix.normalize(entry.out).startsWith("dist/"))
      throw new Error("hikooPack.binaries require relative input paths and outputs under dist/.");
    const name = posix.normalize(entry.out);
    if (outputs.has(name)) throw new Error("Duplicate hikooPack output: " + name);
    outputs.add(name);
    if (process.platform !== "darwin" || (target !== "any" && !target.startsWith("darwin-"))) continue;
    const input = join(root, entry.in);
    const location = relative(await realpath(root), await realpath(input));
    const info = await lstat(input);
    if (!info.isFile() || isAbsolute(location) || location === ".." || location.startsWith(".." + sep) || (info.mode & 0o111) === 0)
      throw new Error("Expected executable plugin binary inside its package: " + entry.in);
    const destination = join(payload, name);
    await mkdir(dirname(destination), { recursive: true });
    await cp(input, destination, { errorOnExist: true, force: false });
    await chmod(destination, 0o755);
    executable.add(name);
  }
  await cp(join(root, "plugin.json"), join(payload, "plugin.json"));
  const payloadPackage = {
    type: "module",
    ...(pkgJson.engines && typeof pkgJson.engines === "object" && !Array.isArray(pkgJson.engines) && Object.keys(pkgJson.engines).length > 0
      ? { engines: pkgJson.engines }
      : {}),
  };
  await writeFile(join(payload, "package.json"), JSON.stringify(payloadPackage) + "\n");
  const entries = ["plugin.json", "package.json", "dist"];
  if (plugin.ui) {
    const ui = join(payload, "ui");
    await mkdir(ui, { recursive: true });
    for (const file of ["index.html", "styles.css", "app.js"]) {
      await cp(join(root, "ui", file), join(ui, file));
    }
    await cp(join(root, "ui", "assets"), join(ui, "assets"), { recursive: true }).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
    entries.push("ui");
    const uiInputs = await readFile(join(root, "dist", "ui-bundle-inputs.json"), "utf8").catch(() => "[]");
    for (const input of JSON.parse(uiInputs)) bundledInputs.add(input);
  }
  // Legal files: the plugin's own LICENSE and NOTICE, and the license of every bundled package.
  for (const [kind, file] of Object.entries(await ownLegalFiles(root))) {
    const name = kind === "license" ? "LICENSE" : "NOTICE";
    await cp(file, join(payload, name));
    entries.push(name);
  }
  const thirdParty = await packageNoticesForFiles([...bundledInputs].filter((input) => isAbsolute(input)), root);
  if (thirdParty.length) {
    await writeFile(join(payload, "THIRD_PARTY_NOTICES.txt"), formatNotices(`Software bundled in ${plugin.id} ${plugin.version}`, thirdParty));
    entries.push("THIRD_PARTY_NOTICES.txt");
  }
  const name = plugin.id + "-" + plugin.version + "-" + target;
  const basename = name + ".tar.gz";
  const artifacts = join(stage, "artifacts");
  await mkdir(artifacts);
  const archive = join(artifacts, basename);
  await create({
    file: archive, cwd: payload, gzip: true, portable: true, noMtime: true,
    // Public JS and UI assets use the same archive permissions under any build umask.
    onWriteEntry(entry) { entry.mode = entry.type === "Directory" || executable.has(posix.normalize(entry.path)) ? 0o755 : 0o644; },
  }, entries);
  const suffixes = [""];
  if (key) {
    const sha256 = createHash("sha256").update(await readFile(archive)).digest("hex");
    const statement = { pluginId: plugin.id, version: plugin.version, target, sha256 };
    const signature = sign(null, Buffer.from(releaseStatement(statement)), key).toString("base64");
    await writeFile(archive + ".sha256", sha256 + "  " + basename + "\n");
    await writeFile(archive + ".signature.json", JSON.stringify({ ...statement, signature }, null, 2) + "\n");
    suffixes.push(".sha256", ".signature.json");
  } else if (binaries.length) {
    await rename(payload, join(artifacts, "payload"));
  }
  const destination = join(out, name);
  try { await rename(artifacts, destination); }
  catch (error) {
    if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes(error.code)) throw error;
    for (const suffix of suffixes) {
      const prior = await readFile(join(destination, basename + suffix));
      if (!prior.equals(await readFile(archive + suffix))) throw new Error("A different release already exists at " + destination);
    }
  }
  console.log(join(destination, basename));
} finally { await rm(stage, { recursive: true, force: true }); }
