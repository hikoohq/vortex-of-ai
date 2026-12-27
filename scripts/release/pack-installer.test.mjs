import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildNsisArgs,
  deriveDebPackageName,
  deriveLinuxSlug,
  renderLinuxInstallScript,
  resolveInstallerIconPath,
  resolveInstallerMetadata,
  stageLinuxAppImage,
  stageLinuxDeb,
  toDebianVersion,
} from "../../packages/ai-sky-shell/scripts/pack-installer.mjs";
import { APPS } from "./release-catalog.mjs";
import { resolveWindowsPtyHelperArtifact } from "../../packages/ai-throne-runtime/scripts/build-pty-helper.mjs";

const installer = new URL("../../packages/ai-sky-shell/scripts/pack-installer.mjs", import.meta.url);
const nsisScript = new URL("./installers/hikoo.nsi", installer);
const linuxScript = new URL("./installers/install-linux.sh", installer);
const desktopDir = fileURLToPath(new URL("../../packages/ai-sky-shell/desktop", import.meta.url));
const expectedPackages = {
  "desktop-main": "hikoo-desktop",
  "sub-gateway": "hikoo-gate-of-ai",
  "sub-skill-mcp": "hikoo-hand-of-ai",
  "sub-identity": "hikoo-path-of-ai",
  "sub-workspace": "hikoo-library-of-ai",
  "sub-session": "hikoo-echoes-of-ai",
};
const expectedLinuxSlugs = {
  "desktop-main": "hikoo",
  "sub-gateway": "gate-of-ai",
  "sub-skill-mcp": "hand-of-ai",
  "sub-identity": "path-of-ai",
  "sub-workspace": "library-of-ai",
  "sub-session": "echoes-of-ai",
};

function metadata(app, platform = "linux") {
  return resolveInstallerMetadata({
    inputDir: `${app.name}-${platform}-x64`,
    appName: app.name,
    bundleId: app.bundleId,
    standalonePlugin: app.pluginId,
  });
}

async function tempFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "hikoo-installer-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function run(command, args, options) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${command} ${args.join(" ")}\n${result.stdout}${result.stderr}`);
  return result;
}

test("Windows setup signs and verifies both layers and withholds the installer when Authenticode rejects it", async t => {
  const root = await tempFixture(t);
  const input = join(root, "Hikoo-win32-x64");
  const preload = join(root, "windows-signing-tools.mjs");
  const trace = join(root, "signing-trace");
  await mkdir(input);
  await writeFile(join(input, "Hikoo.exe"), "fixture application");
  await writeFile(preload, String.raw`
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
childProcess.spawnSync = (command, args, options) => {
  const env = options?.env ?? process.env;
  if (command === "signtool" && args[0] === "sign") {
    assert.ok(env.WIN_CSC_LINK && env.WIN_CSC_KEY_PASSWORD, "signing receives its Windows credentials");
  } else {
    for (const name of ["WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD", "win_csc_fixture", "MACOS_CERTIFICATE_P12",
      "APPLE_API_KEY", "HIKOO_RELEASE_PRIVATE_KEY_PEM", "HIKOO_RELEASE_APP_PRIVATE_KEY", "HIKOO_INTERNAL_SECRET"]) {
      assert.ok(!Object.hasOwn(env, name), command + " must not receive " + name);
    }
  }
  const record = value => appendFileSync(process.env.FIXTURE_TRACE, value + "\n");
  if (command === "signtool") {
    if (args[0] === "verify") assert.deepEqual(args.slice(1, 3), ["/pa", "/v"]);
    record(args[0] + " " + basename(args.at(-1)));
  } else if (command === "powershell") {
    assert.match(args.at(-1), /Get-AuthenticodeSignature -LiteralPath/);
    assert.match(args.at(-1), /-ne 'Valid'/);
    const layer = args.at(-1).includes("-setup.exe") ? "outer" : args.at(-1).includes("hikoo-pty-helper.exe") ? "helper" : "inner";
    record("auth " + layer);
    if (layer === process.env.FIXTURE_REJECT_LAYER) return { status: 1 };
  } else if (command === "makensis") {
    record("package");
    const output = args.find(arg => arg.startsWith("-DOUTPUT_FILE=")).slice("-DOUTPUT_FILE=".length);
    writeFileSync(output, "fixture installer");
  } else {
    assert.ok(command === "which" || command === "where");
    assert.deepEqual(args, ["makensis"]);
  }
  return { status: 0 };
};
syncBuiltinESMExports();
`);

  const app = "Hikoo.exe", setup = "Hikoo-win32-x64-setup.exe";
  const inner = ["sign " + app, "verify " + app, "auth inner"];
  const complete = [...inner, "package", "sign " + setup, "verify " + setup, "auth outer"];
  const helper = join(input, "resources", "app.asar.unpacked", "node_modules", "@hikoo-core", "ai-throne-runtime", "dist", "hikoo-pty-helper.exe");
  for (const [withHelper, rejected] of [[false, "inner"], [false, "outer"], [false, ""], [true, "helper"], [true, ""]]) {
    if (withHelper) {
      await mkdir(dirname(helper), { recursive: true });
      await writeFile(helper, "fixture helper");
    }
    const out = join(root, (withHelper ? "with-helper-" : "") + (rejected || "accepted"));
    await writeFile(trace, "");
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, fileURLToPath(installer),
      "--input", input, "--out", out, "--win-sign"], {
      encoding: "utf8",
      env: { ...process.env, WIN_SIGNTOOL_PATH: "signtool", WIN_CSC_LINK: Buffer.from("fixture PFX").toString("base64"),
        WIN_CSC_KEY_PASSWORD: "fixture", HIKOO_WIN_SIGN_COMMAND: "", WIN_CSC_SHA1: "", win_csc_fixture: "fixture",
        MACOS_CERTIFICATE_P12: "fixture", APPLE_API_KEY: "fixture", HIKOO_RELEASE_PRIVATE_KEY_PEM: "fixture",
        HIKOO_RELEASE_APP_PRIVATE_KEY: "fixture", HIKOO_INTERNAL_SECRET: "fixture",
        FIXTURE_TRACE: trace, FIXTURE_REJECT_LAYER: rejected },
    });
    assert.ifError(result.error);
    const helperTrace = ["sign hikoo-pty-helper.exe", "verify hikoo-pty-helper.exe", "auth helper"];
    const expected = withHelper
      ? rejected ? [...inner, ...helperTrace] : [...inner, ...helperTrace, ...complete.slice(inner.length)]
      : rejected === "inner" ? inner : complete;
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), expected);
    if (rejected) {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /powershell failed/);
      assert.deepEqual(await readdir(out), []);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(await readdir(out), [setup]);
    }
  }
});

test("Windows desktop packaging preflight accepts supplied PE and rejects missing or non-PE helpers", async t => {
  const root = await tempFixture(t), helper = join(root, "test helper.exe");
  assert.throws(() => resolveWindowsPtyHelperArtifact(helper, true), /Missing Windows PTY helper/);
  await writeFile(helper, Buffer.from("MZ"));
  assert.throws(() => resolveWindowsPtyHelperArtifact(helper, true), /Invalid Windows PTY helper PE file/);
  const image = Buffer.alloc(68);
  image.write("MZ");
  image.writeUInt32LE(64, 0x3c);
  image.write("PE\0\0", 64);
  await writeFile(helper, image);
  assert.equal(resolveWindowsPtyHelperArtifact(helper, true), helper);
});

test("macOS disk image creation and app copies run without signing credentials", async t => {
  const root = await tempFixture(t);
  const app = join(root, "Hikoo.app"), artifactBase = join(root, "Hikoo-macos-arm64");
  const preload = join(root, "macos-tool-environment.mjs");
  await mkdir(app);
  await writeFile(preload, String.raw`
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { cpSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

childProcess.execFile = (command, args, { env }, callback) => {
  for (const name of ["APPLE_API_KEY_ID", "MACOS_CERTIFICATE_P12", "HIKOO_RELEASE_PRIVATE_KEY_PEM", "HIKOO_INTERNAL_SECRET"]) {
    assert.ok(!Object.hasOwn(env, name), command + " must not receive " + name);
  }
  if (command === "ditto") {
    cpSync(args[0], args[1], { recursive: true });
  } else {
    assert.equal(command, "hdiutil");
    assert.equal(args[0], "create");
    writeFileSync(args.at(-1), "fixture disk image");
  }
  callback(null, "", "");
};
syncBuiltinESMExports();
`);
  const packer = new URL("./sign-and-pack-release.mjs", import.meta.url);
  run(process.execPath, ["--import", pathToFileURL(preload).href, "--input-type=module", "-e", `
import { packMacosArtifacts } from ${JSON.stringify(packer.href)};
await packMacosArtifacts({
  app: process.argv[1], appName: "Hikoo", artifactBase: process.argv[2], temp: process.argv[3], dmg: true,
});
`, app, artifactBase, root], { env: {
    ...process.env, APPLE_API_KEY_ID: "fixture", MACOS_CERTIFICATE_P12: "fixture",
    HIKOO_RELEASE_PRIVATE_KEY_PEM: "fixture", HIKOO_INTERNAL_SECRET: "fixture",
  } });
  assert.equal(await readFile(artifactBase + ".dmg", "utf8"), "fixture disk image");
});

test("the six release apps have distinct installer identities under the Hikoo family directories", () => {
  const apps = APPS.map((app) => {
    const linux = metadata(app);
    const win = metadata(app, "win32");
    const main = app.appCode === "desktop-main";
    assert.equal(linux.debPackageName, expectedPackages[app.appCode]);
    assert.match(linux.debPackageName, /^[a-z0-9][a-z0-9.+-]+$/);
    assert.equal(linux.linuxSlug, expectedLinuxSlugs[app.appCode]);
    assert.equal(linux.linuxOptDirName, `hikoo/${expectedLinuxSlugs[app.appCode]}`);
    assert.equal(linux.linuxIconName, app.bundleId);
    assert.equal(win.winInstallDirName, `Hikoo\\${app.name}`);
    assert.equal(win.winShortcutName, `Hikoo\\${app.name}.lnk`);
    assert.equal(linux.registerProtocol, main);
    assert.equal(win.registerProtocol, main);
    assert.equal(linux.executable, app.name);
    assert.equal(win.executable, `${app.name}.exe`);
    assert.ok(resolveInstallerIconPath(linux), `Linux PNG icon should resolve for ${app.name}`);
    assert.ok(resolveInstallerIconPath(win), `Windows ICO icon should resolve for ${app.name}`);
    return linux;
  });
  for (const field of [
    "debPackageName", "linuxBinName", "linuxSlug", "linuxOptDirName", "linuxIconName",
    "desktopFileName", "winInstallDirName", "winUninstallKey", "winShortcutName",
  ]) {
    assert.equal(new Set(apps.map((app) => app[field])).size, APPS.length, field);
  }

  const main = resolveInstallerMetadata({ inputDir: "Hikoo-win32-arm64" });
  assert.equal(main.arch, "arm64");
  assert.equal(main.bundleId, "com.hikoohq.desktop");
  assert.equal(main.registerProtocol, true);
  assert.equal(deriveDebPackageName("org.example.standalone", false), "org-example-standalone");
  assert.equal(deriveLinuxSlug("org.example.standalone", false), "org-example-standalone");
});

test("installer metadata rejects mismatched names and invalid or reserved standalone identities", () => {
  const gate = { inputDir: "Gate of AI-linux-x64", standalonePlugin: "hikoo.gate-of-ai" };
  const bundleId = "com.hikoohq.gate-of-ai";
  assert.throws(() => resolveInstallerMetadata(gate), /--bundle-id/);
  assert.throws(() => resolveInstallerMetadata({ inputDir: gate.inputDir }), /--bundle-id/);
  assert.throws(() => resolveInstallerMetadata({ ...gate, bundleId: "com.hikoohq.desktop" }), /--bundle-id/);
  assert.throws(() => resolveInstallerMetadata({
    inputDir: "Hikoo-linux-x64", standalonePlugin: gate.standalonePlugin, bundleId: "com.hikoohq.desktop",
  }), /--bundle-id/);
  assert.throws(() => resolveInstallerMetadata({ ...gate, bundleId, appName: "Hand of AI" }), /--app-name/);
  for (const invalid of ["", "Com.hikoohq.gate-of-ai", "com..gate", "com.gate/ai", "com.gate\n", "com.gate%"]) {
    assert.throws(() => resolveInstallerMetadata({ ...gate, bundleId: invalid }), /--bundle-id/);
  }
  for (const name of ['Gate"of AI', "Gate'of AI", "Gate$of AI", "Gate%of AI", "Gate=of AI", "Gate\nof AI", "A".repeat(65)]) {
    assert.throws(() => resolveInstallerMetadata({ inputDir: `${name}-linux-x64`, bundleId }), /application name|build directory/);
  }
  assert.throws(() => deriveDebPackageName("com.hikoohq.desktop", false), /reserved/);
  assert.throws(() => deriveLinuxSlug("com.hikoohq.hikoo", false), /reserved/);
});

test("NSIS uses Hikoo family install/Start Menu paths, migrates verified legacy flat installs, sets registry metadata, and never recursively deletes parent dirs", async () => {
  const scriptPath = fileURLToPath(nsisScript);
  for (const app of APPS) {
    const winMeta = metadata(app, "win32");
    const icon = resolveInstallerIconPath(winMeta);
    const args = buildNsisArgs("staged app", "setup file.exe", scriptPath, winMeta, icon, "0.1.0");
    for (const arg of [
      "-DAPP_DIR=staged app", "-DOUTPUT_FILE=setup file.exe",
      `-DAPP_NAME=${app.name}`, `-DAPP_EXE=${app.name}.exe`, `-DBUNDLE_ID=${app.bundleId}`,
      `-DINSTALL_DIR_NAME=Hikoo\\${app.name}`, "-DAPP_VERSION=0.1.0", `-DAPP_ICON=${icon}`,
    ]) {
      assert.ok(args.includes(arg), arg);
    }
    const protocolFlags = args.filter((arg) => arg.startsWith("-DREGISTER_PROTOCOL"));
    assert.deepEqual(protocolFlags, app.pluginId ? [] : ["-DREGISTER_PROTOCOL=1"]);
  }

  const source = await readFile(nsisScript, "utf8");
  assert.doesNotMatch(source, /Hikoo\.(exe|lnk)\b/i);
  for (const regField of ["DisplayName", "DisplayVersion", "Publisher", "DisplayIcon", "InstallLocation", "UninstallString"]) {
    assert.match(source, new RegExp(`WriteRegStr HKCU "\\$\\{UNINSTALL\\}" "${regField}"`), regField);
  }
  assert.match(source, /CreateDirectory "\$\{SM_FAMILY_DIR\}"/);
  assert.match(source, /!define SHORTCUT "\$\{SM_FAMILY_DIR\}\\\$\{APP_NAME\}\.lnk"/);
  assert.match(source, /RMDir "\$\{SM_FAMILY_DIR\}"/);
  assert.match(source, /RMDir "\$LOCALAPPDATA\\Programs\\\$\{FAMILY_DIR_NAME\}"/);
  assert.match(source, /退出 Hikoo 与后台服务/);

  // Legacy flat install migration must read previous UninstallString BEFORE overwriting it and guard deletions.
  const readOldIdx = source.indexOf('ReadRegStr $1 HKCU "${UNINSTALL}" "UninstallString"');
  const writeNewIdx = source.indexOf('WriteRegStr HKCU "${UNINSTALL}" "UninstallString"');
  const legacyGuardIdx = source.indexOf('StrCmp $1 \'"${LEGACY_UNINSTALLER}"\' 0 skip_legacy_cleanup');
  const legacyDeleteIdx = source.indexOf('RMDir /r "${LEGACY_DIR}\\app"');
  assert.ok(readOldIdx > 0 && writeNewIdx > readOldIdx, "must read old UninstallString before overwriting");
  assert.ok(legacyGuardIdx > writeNewIdx && legacyDeleteIdx > legacyGuardIdx, "legacy cleanup must be guarded by exact legacy UninstallString match");
  assert.match(source, /StrCmp "\$INSTDIR" "\$\{LEGACY_DIR\}" skip_legacy_cleanup 0/);
  assert.match(source, /Delete "\$\{LEGACY_UNINSTALLER\}"/);
  assert.match(source, /Delete "\$\{LEGACY_SHORTCUT\}"/);
  assert.match(source, /RMDir "\$\{LEGACY_DIR\}"/);
  const legacyIfErrorsIdx = source.indexOf("IfErrors legacy_cleanup_busy 0");
  const legacyParentRmdirIdx = source.indexOf('RMDir "${LEGACY_DIR}"');
  assert.ok(
    legacyDeleteIdx < legacyIfErrorsIdx && legacyIfErrorsIdx < legacyParentRmdirIdx,
    "IfErrors must check targeted legacy deletions before non-recursive parent RMDir",
  );

  // Redline: RMDir /r may ONLY target "$INSTDIR\app" or verified "${LEGACY_DIR}\app", NEVER parent/family directories.
  const recursiveDeletes = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^RMDir\s+\/r\b/i.test(line));
  assert.deepEqual(recursiveDeletes, ['RMDir /r "${LEGACY_DIR}\\app"', 'RMDir /r "$INSTDIR\\app"']);

  const guards = [];
  const protocolOperations = new Set();
  for (const sourceLine of source.split(/\r?\n/)) {
    const line = sourceLine.trim();
    if (/^!if(?:def|ndef)?\s/i.test(line)) guards.push(/^!ifdef\s+REGISTER_PROTOCOL\b/i.test(line));
    if (/^!else\b/i.test(line)) guards[guards.length - 1] = false;
    if (/^!endif\b/i.test(line)) guards.pop();
    if (/Software\\Classes\\hikoo|\$\{PROTOCOL\}/i.test(line)) {
      assert.ok(guards.includes(true), `Protocol reference outside REGISTER_PROTOCOL: ${line}`);
      protocolOperations.add(line.split(/\s+/)[0].toLowerCase());
    }
  }
  for (const operation of ["writeregstr", "readregstr", "deleteregkey"]) {
    assert.ok(protocolOperations.has(operation), `Missing guarded ${operation} operation`);
  }
});

test("Linux installer rendering rejects incomplete templates", async () => {
  const template = await readFile(linuxScript, "utf8");
  const gate = metadata(APPS.find((app) => app.appCode === "sub-gateway"));
  for (const assignment of ["app_name", "app_exec", "bundle_id", "app_slug", "register_protocol"]) {
    const incomplete = template.replace(new RegExp(`^${assignment}=.*$`, "m"), "");
    assert.throws(() => renderLinuxInstallScript(incomplete, gate), new RegExp(assignment));
  }
});

test("Linux installers run through sh, coexist under hikoo/<slug> with icons, and uninstall in isolation", {
  skip: process.platform === "win32" && "Requires POSIX sh.",
}, async (t) => {
  const template = await readFile(linuxScript, "utf8");
  const main = metadata(APPS.find((app) => app.appCode === "desktop-main"));
  const gate = metadata(APPS.find((app) => app.appCode === "sub-gateway"));
  const root = await tempFixture(t);
  const familyDir = join(root, "data home", "hikoo");
  const applications = join(root, "data home", "applications");
  const iconsDir = join(root, "data home", "icons", "hicolor", "512x512", "apps");
  const configHome = join(root, "config home");
  const associations = join(configHome, "mimeapps.list");
  const calls = join(configHome, "xdg-mime.calls");
  await mkdir(configHome);
  await mkdir(join(root, "home"));
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin", "xdg-mime"), String.raw`#!/bin/sh
set -eu
[ "$1" = default ]
printf '%s %s %s\n' "$@" >> "$XDG_CONFIG_HOME/xdg-mime.calls"
printf '[Default Applications]\n%s=%s;\n' "$3" "$2" > "$XDG_CONFIG_HOME/mimeapps.list"
`, { mode: 0o755 });

  function installScript(app, ...args) {
    const scriptPath = args.length ? `data home/hikoo/${app.linuxSlug}/install.sh` : `${app.appName}/install.sh`;
    const result = run("sh", ["-c", `
root=$(pwd -P)
export HOME="$root/home" XDG_DATA_HOME="$root/data home" XDG_CONFIG_HOME="$root/config home" PATH="$root/bin:$PATH"
script=$1
shift
exec sh "$script" "$@"
`, "sh", scriptPath, ...args], { cwd: root });
    t.diagnostic(`${app.appName} ${args[0] ?? "install"} exit=${result.status}`);
  }

  for (const app of [main, gate]) {
    const source = join(root, app.appName);
    await mkdir(join(source, "app"), { recursive: true });
    await writeFile(join(source, "app", app.executable), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await copyFile(resolveInstallerIconPath(app), join(source, "icon.png"));
    await writeFile(join(source, "install.sh"), renderLinuxInstallScript(template, app));
  }

  installScript(main);
  const mainDesktop = join(applications, main.desktopFileName);
  const mainEntry = await readFile(mainDesktop, "utf8");
  const mainAssociations = await readFile(associations, "utf8");
  const mainMimeCommand = `default ${main.desktopFileName} x-scheme-handler/hikoo\n`;
  assert.match(mainEntry, /^Icon=com\.hikoohq\.desktop$/m);
  assert.match(mainEntry, /^MimeType=x-scheme-handler\/hikoo;$/m);
  assert.ok(existsSync(join(iconsDir, `${main.bundleId}.png`)));
  assert.ok(mainAssociations.includes(`x-scheme-handler/hikoo=${main.desktopFileName};`));

  installScript(gate);
  const gateDir = join(familyDir, gate.linuxSlug);
  const gateDesktop = join(applications, gate.desktopFileName);
  const gateEntry = await readFile(gateDesktop, "utf8");
  assert.ok(existsSync(join(gateDir, "app", "Gate of AI")));
  assert.ok(existsSync(join(iconsDir, `${gate.bundleId}.png`)));
  assert.match(gateEntry, /^Name=Gate of AI$/m);
  assert.match(gateEntry, /^Icon=com\.hikoohq\.gate-of-ai$/m);
  assert.match(gateEntry, /^Exec=\/usr\/bin\/env "[^\n]+\/hikoo\/gate-of-ai\/app\/Gate of AI"$/m);
  assert.doesNotMatch(gateEntry, /^MimeType=/m);
  assert.equal(await readFile(associations, "utf8"), mainAssociations);
  assert.equal(await readFile(calls, "utf8"), mainMimeCommand);

  installScript(gate, "--uninstall");
  assert.equal(existsSync(gateDir), false);
  assert.equal(existsSync(gateDesktop), false);
  assert.equal(existsSync(join(iconsDir, `${gate.bundleId}.png`)), false);
  // Family parent directory and main app must stay intact while sibling remains.
  assert.equal(existsSync(familyDir), true);
  assert.ok(existsSync(join(familyDir, main.linuxSlug, "app", "Hikoo")));
  assert.ok(existsSync(join(iconsDir, `${main.bundleId}.png`)));
  assert.equal(await readFile(mainDesktop, "utf8"), mainEntry);
  assert.equal(await readFile(associations, "utf8"), mainAssociations);
  assert.equal(await readFile(calls, "utf8"), mainMimeCommand);

  installScript(main, "--uninstall");
  assert.equal(existsSync(join(familyDir, main.linuxSlug)), false);
  assert.equal(existsSync(familyDir), false, "empty hikoo family directory should be cleanly rmdir'd");
  assert.equal(existsSync(mainDesktop), false);
  assert.equal(existsSync(join(iconsDir, `${main.bundleId}.png`)), false);
  assert.doesNotMatch(await readFile(associations, "utf8"), /x-scheme-handler\/hikoo/);
});

test("Linux installer migrates verified legacy flat install, guards symlink redirection, and verifies desktop Exec ownership on uninstall", {
  skip: process.platform === "win32" && "Requires POSIX sh.",
}, async (t) => {
  const template = await readFile(linuxScript, "utf8");
  const gate = metadata(APPS.find((app) => app.appCode === "sub-gateway"));
  const hand = metadata(APPS.find((app) => app.appCode === "sub-skill-mcp"));
  const root = await tempFixture(t);
  const dataHome = join(root, "data home");
  const familyDir = join(dataHome, "hikoo");
  const applications = join(dataHome, "applications");
  const configHome = join(root, "config home");
  await Promise.all([mkdir(configHome), mkdir(join(root, "home"))]);

  function runSh(scriptPath, ...args) {
    return spawnSync("sh", ["-c", `
root=$(pwd -P)
export HOME="$root/home" XDG_DATA_HOME="$root/data home" XDG_CONFIG_HOME="$root/config home"
script=$1
shift
exec sh "$script" "$@"
`, "sh", scriptPath, ...args], { cwd: root, encoding: "utf8" });
  }

  for (const app of [gate, hand]) {
    const source = join(root, app.appName);
    await mkdir(join(source, "app"), { recursive: true });
    await writeFile(join(source, "app", app.executable), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await copyFile(resolveInstallerIconPath(app), join(source, "icon.png"));
    await writeFile(join(source, "install.sh"), renderLinuxInstallScript(template, app));
  }

  // 1) Pre-populate verified legacy flat install at $XDG_DATA_HOME/<bundleId> and install Hand as sibling.
  const legacyGateDir = join(dataHome, gate.bundleId);
  await mkdir(join(legacyGateDir, "app"), { recursive: true });
  await writeFile(join(legacyGateDir, "app", gate.executable), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(legacyGateDir, "install.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  assert.equal(runSh(`${hand.appName}/install.sh`).status, 0);
  assert.equal(runSh(`${gate.appName}/install.sh`).status, 0);
  assert.equal(existsSync(legacyGateDir), false, "verified legacy flat install should be cleaned up after upgrade");
  assert.equal(existsSync(join(familyDir, gate.linuxSlug, "app", gate.executable)), true);
  assert.equal(existsSync(join(familyDir, hand.linuxSlug, "app", hand.executable)), true);

  // 2) Uninstall must preserve .desktop if Exec now belongs to another location.
  const gateDesktop = join(applications, gate.desktopFileName);
  const customDesktop = "[Desktop Entry]\nType=Application\nName=Gate of AI\nExec=/opt/hikoo/gate-of-ai/Gate of AI\n";
  await writeFile(gateDesktop, customDesktop);
  assert.equal(runSh(`data home/hikoo/${gate.linuxSlug}/install.sh`, "--uninstall").status, 0);
  assert.equal(await readFile(gateDesktop, "utf8"), customDesktop);

  // 3) Symlink redirecting gate-of-ai to hand-of-ai must be refused on both install and uninstall without harming Hand.
  await symlink(join(familyDir, hand.linuxSlug), join(familyDir, gate.linuxSlug));
  const blockedInstall = runSh(`${gate.appName}/install.sh`);
  assert.notEqual(blockedInstall.status, 0);
  const blockedUninstall = runSh(`${gate.appName}/install.sh`, "--uninstall");
  assert.notEqual(blockedUninstall.status, 0);
  assert.equal(existsSync(join(familyDir, hand.linuxSlug, "app", hand.executable)), true);
});

test("toDebianVersion maps SemVer prereleases to dpkg tilde ordering and leaves stable versions unchanged", async (t) => {
  assert.equal(toDebianVersion("0.1.0"), "0.1.0");
  assert.equal(toDebianVersion("v0.1.0"), "0.1.0");
  assert.equal(toDebianVersion("0.1.0-beta.1"), "0.1.0~beta.1");
  assert.equal(toDebianVersion("0.1.0-rc.1+build-2"), "0.1.0~rc.1+build.2");

  const root = await tempFixture(t);
  const main = metadata(APPS.find((app) => app.appCode === "desktop-main"));
  const input = join(root, "Hikoo-linux-x64");
  const debBeta = join(root, "deb-beta");
  const debStable = join(root, "deb-stable");
  await mkdir(input);
  await writeFile(join(input, main.executable), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await stageLinuxDeb(input, debBeta, main, "0.1.0-beta.1");
  await stageLinuxDeb(input, debStable, main, "0.1.0");
  const betaControl = await readFile(join(debBeta, "DEBIAN", "control"), "utf8");
  const stableControl = await readFile(join(debStable, "DEBIAN", "control"), "utf8");
  assert.equal(/^Version: (.+)$/m.exec(betaControl)?.[1], "0.1.0~beta.1");
  assert.equal(/^Version: (.+)$/m.exec(stableControl)?.[1], "0.1.0");

  const dpkgCheck = spawnSync("dpkg", ["--compare-versions", "0.1.0~beta.1", "lt", "0.1.0"], { stdio: "ignore" });
  if (dpkgCheck.error?.code !== "ENOENT") {
    assert.equal(dpkgCheck.status, 0, "dpkg must sort 0.1.0~beta.1 strictly before 0.1.0");
  }
});

function assertDisjoint(ownedPaths, paths) {
  for (const path of ownedPaths) {
    assert.ok(!paths.has(path), `Overlapping .deb payload path: ${path}`);
    paths.add(path);
  }
}

test("Debian packages and AppImage staging use /opt/hikoo/<slug> and distinct per-app icons across all six apps", async (t) => {
  const root = await tempFixture(t);
  const paths = new Set();
  const archivePaths = new Set();
  const trayIconBytes = await readFile(join(desktopDir, "tray@2x.png"));
  const dpkg = spawnSync("dpkg-deb", ["--version"], { stdio: "ignore" });
  const hasDpkg = dpkg.error?.code !== "ENOENT";
  if (hasDpkg) {
    assert.ifError(dpkg.error);
    assert.equal(dpkg.status, 0);
  }

  for (const app of APPS) {
    const meta = metadata(app);
    const packageName = expectedPackages[app.appCode];
    const main = app.appCode === "desktop-main";
    const slug = expectedLinuxSlugs[app.appCode];
    const optName = `hikoo/${slug}`;
    const binName = main ? "hikoo" : packageName;
    const desktopFile = `${app.bundleId}.desktop`;
    const input = join(root, `${app.name}-linux-x64`);
    const debRoot = join(root, packageName);
    await mkdir(input);
    await writeFile(join(input, app.name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await stageLinuxDeb(input, debRoot, meta, "1.2.3");

    const control = await readFile(join(debRoot, "DEBIAN", "control"), "utf8");
    assert.equal(/^Package: (.+)$/m.exec(control)?.[1], packageName);
    const launcher = await readFile(join(debRoot, "usr", "bin", binName), "utf8");
    assert.ok(launcher.includes(`exec "/opt/${optName}/${app.name}" "$@"\n`));
    const desktop = await readFile(join(debRoot, "usr", "share", "applications", desktopFile), "utf8");
    assert.equal(/^Exec=(.+)$/m.exec(desktop)?.[1], `/usr/bin/${binName}${main ? " %u" : ""}`);
    assert.equal(/^Icon=(.+)$/m.exec(desktop)?.[1], app.bundleId);
    assert.equal(/^MimeType=(.+)$/m.exec(desktop)?.[1], main ? "x-scheme-handler/hikoo;" : undefined);
    const postinst = await readFile(join(debRoot, "DEBIAN", "postinst"), "utf8");
    assert.ok(postinst.includes(`chmod 4755 "/opt/${optName}/chrome-sandbox"`));
    const postrm = await readFile(join(debRoot, "DEBIAN", "postrm"), "utf8");
    assert.doesNotMatch(postrm, /rm\s+-rf?\s+\/opt\/hikoo/i);

    const stagedIcon = await readFile(join(debRoot, "usr", "share", "icons", "hicolor", "512x512", "apps", `${app.bundleId}.png`));
    const expectedIcon = await readFile(resolveInstallerIconPath(meta));
    assert.deepEqual(stagedIcon, expectedIcon);

    // AppImage staging must use the app's own 512x512 icon, never tray@2x.png.
    const appDir = join(root, `appimage-${slug}`);
    await stageLinuxAppImage(input, appDir, meta);
    const appImageIcon = await readFile(join(appDir, `${binName}.png`));
    assert.deepEqual(appImageIcon, expectedIcon);
    assert.notDeepEqual(appImageIcon, trayIconBytes);

    const files = (await readdir(debRoot, { recursive: true, withFileTypes: true }))
      .filter((entry) => !entry.isDirectory())
      .map((entry) => relative(debRoot, join(entry.parentPath, entry.name)).split(sep).join("/"))
      .filter((file) => !file.startsWith("DEBIAN/"));
    assert.ok(files.includes(`opt/${optName}/${app.name}`));
    assert.ok(files.includes(`usr/share/icons/hicolor/512x512/apps/${app.bundleId}.png`));
    const optAppDirs = (await readdir(join(debRoot, "opt", "hikoo"))).map((dir) => `opt/hikoo/${dir}`);
    assertDisjoint([...optAppDirs, ...files], paths);

    if (hasDpkg) {
      const identity = ["--app-name", app.name, "--bundle-id", app.bundleId];
      if (app.pluginId) identity.push("--standalone-plugin", app.pluginId);
      const { stdout } = run(process.execPath, [fileURLToPath(installer), "--input", input,
        "--out", root, "--version", "1.2.3", "--formats", "deb", ...identity]);
      const artifact = stdout.trim().split(/\r?\n/).at(-1);
      assert.equal(run("dpkg-deb", ["-f", artifact, "Package"]).stdout.trim(), packageName);
      const listing = run("dpkg-deb", ["-c", artifact]).stdout;
      const archiveFiles = listing.split(/\r?\n/).filter((line) => line && !line.startsWith("d"))
        .map((line) => line.split(" ./")[1]);
      assert.deepEqual(archiveFiles.sort(), files.sort());
      assertDisjoint(archiveFiles, archivePaths);
    }
  }
  t.diagnostic(hasDpkg ? "dpkg-deb -f/-c verified all six packages" : "dpkg-deb unavailable, verified all six package staging trees");
});
async function legacyAutostart(t, root, app, platform) {
  const { DesktopAutostart } = await import("../../packages/ai-sky-shell/dist/autostart.js");
  const config = join(root, "config home"), home = join(root, "profile home");
  const original = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HIKOO_PRIVATE_HOME: process.env.HIKOO_PRIVATE_HOME };
  process.env.XDG_CONFIG_HOME = config;
  process.env.HIKOO_PRIVATE_HOME = join(root, "private home");
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const entry = join("resources", "app.asar.unpacked", "node_modules", "@hikoo-core", "ai-throne-runtime", "dist", "service-entry.mjs");
  const executable = join(app, platform === "win32" ? "Hikoo.exe" : "Hikoo");
  await mkdir(join(app, dirname(entry)), { recursive: true });
  await writeFile(join(app, entry), "");
  await writeFile(executable, "", { mode: 0o755 });
  const startup = new DesktopAutostart(home, executable, async () => ({ stdout: "" }), platform);
  t.mock.method(startup, "allowed", async () => true);
  await startup.ensure();
  return { config, home, entry, executable };
}

test("W8-37 upgrading a flat install rewrites both systemd paths before cleanup without enabling or starting units", {
  skip: process.platform === "win32" && "Requires POSIX sh.",
}, async t => {
  const root = await tempFixture(t);
  const data = join(root, 'data "%$ home'), legacy = join(data, "com.hikoohq.desktop"), old = join(legacy, "app");
  const current = join(data, "hikoo", "hikoo", "app"), source = join(root, "package"), bin = join(root, "bin");
  const { config, home, entry } = await legacyAutostart(t, root, old, "linux");
  const units = join(config, "systemd", "user"), wants = join(units, "default.target.wants");
  const [name] = await readdir(units);
  const unit = join(units, name), original = await readFile(unit, "utf8");
  const disabled = join(units, "com.hikoohq.throne.111111111111.service");
  const foreign = join(units, "com.hikoohq.throne.222222222222.service");
  const link = join(units, "com.hikoohq.throne.333333333333.service");
  const sibling = original.replace("service-entry.mjs", "other-entry.mjs");
  await mkdir(wants);
  await symlink("../" + name, join(wants, name));
  await writeFile(disabled, original);
  await writeFile(foreign, sibling);
  await writeFile(join(root, "external"), original);
  await symlink(join(root, "external"), link);
  await writeFile(join(legacy, "install.sh"), "");
  await mkdir(join(source, "app", dirname(entry)), { recursive: true });
  await writeFile(join(source, "app", entry), "");
  await writeFile(join(source, "app", "Hikoo"), "", { mode: 0o755 });
  await copyFile(linuxScript, join(source, "install.sh"));
  await mkdir(bin);
  const log = join(root, "systemctl.log");
  await writeFile(join(bin, "systemctl"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$LOG"\nexit 1\n', { mode: 0o755 });
  await writeFile(join(bin, "xdg-mime"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const install = () => run("/bin/sh", [join(source, "install.sh")], {
    env: { ...process.env, HOME: home, XDG_DATA_HOME: data, XDG_CONFIG_HOME: config, PATH: bin + ":" + process.env.PATH, LOG: log },
  });
  // A failed unit replacement must leave the old executable usable.
  await writeFile(join(bin, "mv"), '#!/bin/sh\ncase "$*" in *.service) exit 1;; esac\nexec /bin/mv "$@"\n', { mode: 0o755 });
  install();
  assert.ok(existsSync(join(old, "Hikoo")));
  assert.equal(await readFile(unit, "utf8"), original);
  await rm(join(bin, "mv"));
  install();
  const migrated = original.replaceAll("/com.hikoohq.desktop/app/", "/hikoo/hikoo/app/");
  assert.notEqual(original, migrated);
  for (const path of [unit, disabled, join(wants, name)]) assert.equal(await readFile(path, "utf8"), migrated);
  assert.deepEqual(await readdir(wants), [name]);
  assert.equal(await readFile(foreign, "utf8"), sibling);
  assert.equal(await readFile(link, "utf8"), original);
  assert.ok(existsSync(join(current, entry)) && existsSync(join(current, "Hikoo")));
  assert.equal(existsSync(old), false);
  assert.equal(await readFile(log, "utf8"), "--user daemon-reload\n");
});

test("W8-37 NSIS migration is guarded by legacy ownership and writes the task XML before cleanup", async t => {
  const root = await tempFixture(t);
  const { home, executable } = await legacyAutostart(t, root, join(root, "legacy app"), "win32");
  const xml = await readFile(join(home, "desktop", "autostart-task.xml"), "utf8");
  assert.ok(xml.includes("<Command>" + executable + "</Command>"));
  assert.match(xml, /service-entry\.mjs&quot; &quot;--throne-service&quot; &quot;--hikoo-home&quot;.*--hikoo-private-home/);
  const source = await readFile(nsisScript, "utf8");
  const guard = source.indexOf('StrCmp $1');
  const migration = source.indexOf("-Migrate", guard);
  const cleanup = source.indexOf("RMDir /r", guard);
  assert.ok(guard > 0 && migration > guard && cleanup > migration);
  assert.match(source.slice(migration, cleanup), /skip_legacy_cleanup/);
  const powershell = source.replaceAll("$$", () => "$");
  const pattern = new RegExp(powershell.match(/\$arguments -notmatch '([^']+)'/)[1], "i");
  const args = xml.match(/<Arguments>([^<]+)<\/Arguments>/)[1].replaceAll("&quot;", '"').replaceAll("/", "\\");
  const [, base, suffix, tail] = pattern.exec(args);
  assert.equal(base, dirname(executable).replaceAll("/", "\\"));
  assert.ok(suffix.endsWith("\\dist\\service-entry.mjs"));
  assert.equal(tail, args.slice(args.indexOf('" ', 1)));
  assert.equal(pattern.test(args.replace("service-entry.mjs", "other.mjs")), false);
  assert.equal(pattern.test(args.replace("--throne-service", "--other")), false);
  assert.match(powershell, /\$action\.Arguments = '"'.*\$entry.*\$Matches\[3\]/);
  assert.match(powershell, /LogonTrigger[\s\S]*service-entry[\s\S]*--throne-service/);
  assert.match(powershell, /\.Command = [^\n]+[\s\S]*\.Arguments = [^\n]+[\s\S]*\.Save\([\s\S]*\/Create .*\/XML/);
  assert.doesNotMatch(powershell, /\/(?:Run|Enable|Disable)\b/);
});

test("Linux uninstall stops and removes only systemd units owned by the installation, including without a user bus", {
  skip: process.platform === "win32",
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "hikoo systemd uninstall-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "data"), config = join(root, "config"), bin = join(root, "bin");
  const units = join(config, "systemd", "user"), log = join(root, "systemctl.log");
  const target = join(data, "hikoo", "hikoo", "app", "Hikoo");
  await Promise.all([mkdir(units, { recursive: true }), mkdir(bin)]);
  const unit = name => join(units, "com.hikoohq.throne." + name + ".service");
  const invocation = executable => '[Service]\nExecStart="' + executable + '" "service-entry.mjs" "--throne-service"\n';
  await writeFile(unit("owned"), invocation(target));
  await writeFile(unit("neighbor"), invocation(target + "-other"));
  await writeFile(unit("argument"), invocation("/other/executable") + "Description=" + target + "\n");
  await symlink(unit("neighbor"), unit("link"));
  await writeFile(join(bin, "systemctl"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HIKOO_TEST_LOG"\nexit 1\n', { mode: 0o700 });
  const result = spawnSync("/bin/sh", [fileURLToPath(linuxScript), "--uninstall"], {
    env: { ...process.env, XDG_DATA_HOME: data, XDG_CONFIG_HOME: config, PATH: bin + ":" + process.env.PATH, HIKOO_TEST_LOG: log },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(existsSync(unit("owned")), false);
  assert.equal(existsSync(unit("neighbor")), true);
  assert.equal(existsSync(unit("argument")), true);
  assert.equal(existsSync(unit("link")), true);
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n"),
    ["--user disable --now com.hikoohq.throne.owned.service", "--user daemon-reload"]);
});

test("NSIS stops the exact current and legacy executables before copying and removes only owned tasks on uninstall", async t => {
  const source = await readFile(nsisScript, "utf8");
  const install = source.slice(source.indexOf('Section "${APP_NAME}"'), source.indexOf('Section "Uninstall"'));
  const uninstall = source.slice(source.indexOf('Section "Uninstall"'));
  assert.match(install, /StopHikooProcesses.*\$\{EXE\}.*\$\{LEGACY_DIR\}.*\n[\s\S]*File \/r/);
  assert.match(uninstall, /StopHikooProcesses.*\$\{EXE\}.*[\s\S]*RMDir \/r/);
  assert.match(source, /-ExecutionPolicy Bypass -File/);
  assert.doesNotMatch(source, /app\.asar|hikoo-stop\.mjs|ELECTRON_RUN_AS_NODE/);
  const scripts = source.match(/FileOpen \$2 "[^"]+hikoo-stop\.(?:mjs|ps1)" w[\s\S]*?FileClose \$2/g);
  assert.equal(scripts?.length, 1);
  const contents = [...scripts[0].matchAll(/FileWrite \$2 `(.*)\$\\r\$\\n`/g)]
    .map(([, line]) => line.replaceAll("$$", () => "$")).join("\n");
  assert.match(contents, /schtasks\.exe/);
  assert.match(contents, /\/Query \/TN \$name \/XML/);
  assert.match(contents, /\$owned -notcontains \$command[\s\S]*\/End \/TN \$name/);
  assert.match(contents, /\$Uninstall -and .*LogonTrigger[\s\S]*\/Delete \/TN \$name \/F/);
  assert.match(contents, /\[IO\.Path\]::GetFullPath/);
  assert.match(contents, /\$owned -contains \$path[\s\S]*\.CloseMainWindow\(\)[\s\S]*\.AddMilliseconds\(2500\)[\s\S]*\.WaitForExit\(/);
  assert.match(contents, /\(Get-FullExecutablePath \$current\.Path\) -ne \$item\.Path[\s\S]*Stop-Process -Id \$current\.Id -Force/);
  assert.match(contents, /Stop-Process -Id \$current\.Id -Force[\s\S]*\.AddSeconds\(5\)[\s\S]*\.WaitForExit\(/);
  if (process.platform === "win32") {
    const root = await mkdtemp(join(tmpdir(), "hikoo-installer-ps-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "stop.ps1");
    await writeFile(path, contents);
    const parse = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$tokens = $null; $parseErrors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:HIKOO_TEST_STOP_SCRIPT, [ref]$tokens, [ref]$parseErrors); if ($parseErrors) { $parseErrors; exit 1 }"],
    { env: { ...process.env, HIKOO_TEST_STOP_SCRIPT: path }, encoding: "utf8" });
    assert.equal(parse.status, 0, parse.stderr || parse.stdout);
  }
});
