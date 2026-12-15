import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildNsisArgs,
  deriveDebPackageName,
  renderLinuxInstallScript,
  resolveInstallerMetadata,
  stageLinuxDeb,
} from "../../packages/ai-sky-shell/scripts/pack-installer.mjs";
import { APPS } from "./release-catalog.mjs";

const installer = new URL("../../packages/ai-sky-shell/scripts/pack-installer.mjs", import.meta.url);
const nsisScript = new URL("./installers/hikoo.nsi", installer);
const linuxScript = new URL("./installers/install-linux.sh", installer);
const expectedPackages = {
  "desktop-main": "hikoo-desktop",
  "sub-gateway": "hikoo-gate-of-ai",
  "sub-skill-mcp": "hikoo-hand-of-ai",
  "sub-identity": "hikoo-path-of-ai",
  "sub-workspace": "hikoo-library-of-ai",
  "sub-session": "hikoo-echoes-of-ai",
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

test("the six release apps have distinct installer identities", () => {
  const apps = APPS.map((app) => {
    const linux = metadata(app);
    const win = metadata(app, "win32");
    const main = app.appCode === "desktop-main";
    assert.equal(linux.debPackageName, expectedPackages[app.appCode]);
    assert.match(linux.debPackageName, /^[a-z0-9][a-z0-9.+-]+$/);
    assert.equal(linux.registerProtocol, main);
    assert.equal(win.registerProtocol, main);
    assert.equal(linux.executable, app.name);
    assert.equal(win.executable, `${app.name}.exe`);
    return linux;
  });
  for (const field of [
    "debPackageName", "linuxBinName", "linuxOptDirName", "desktopFileName",
    "winInstallDirName", "winUninstallKey", "winShortcutName",
  ]) {
    assert.equal(new Set(apps.map((app) => app[field])).size, APPS.length, field);
  }

  const main = resolveInstallerMetadata({ inputDir: "Hikoo-win32-arm64" });
  assert.equal(main.arch, "arm64");
  assert.equal(main.bundleId, "com.hikoohq.desktop");
  assert.equal(main.registerProtocol, true);
  assert.equal(deriveDebPackageName("org.example.standalone", false), "org-example-standalone");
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
});

test("NSIS gets one argument per identity field and guards protocol operations", async () => {
  const scriptPath = fileURLToPath(nsisScript);
  for (const app of APPS) {
    const args = buildNsisArgs("staged app", "setup file.exe", scriptPath, metadata(app, "win32"));
    for (const arg of [
      "-DAPP_DIR=staged app", "-DOUTPUT_FILE=setup file.exe",
      `-DAPP_NAME=${app.name}`, `-DAPP_EXE=${app.name}.exe`, `-DBUNDLE_ID=${app.bundleId}`, `-DINSTALL_DIR_NAME=${app.name}`,
    ]) {
      assert.ok(args.includes(arg), arg);
    }
    const protocolFlags = args.filter((arg) => arg.startsWith("-DREGISTER_PROTOCOL"));
    assert.deepEqual(protocolFlags, app.pluginId ? [] : ["-DREGISTER_PROTOCOL=1"]);
  }

  const source = await readFile(nsisScript, "utf8");
  assert.doesNotMatch(source, /Hikoo\.(exe|lnk)\b|Programs\\Hikoo\b/i);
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
  for (const assignment of ["app_name", "app_exec", "bundle_id", "register_protocol"]) {
    const incomplete = template.replace(new RegExp(`^${assignment}=.*$`, "m"), "");
    assert.throws(() => renderLinuxInstallScript(incomplete, gate), new RegExp(assignment));
  }
});

test("Linux installers run through sh, coexist, and uninstall in isolation", {
  skip: process.platform === "win32" && "Requires POSIX sh.",
}, async (t) => {
  const template = await readFile(linuxScript, "utf8");
  const main = metadata(APPS.find((app) => app.appCode === "desktop-main"));
  const gate = metadata(APPS.find((app) => app.appCode === "sub-gateway"));
  const root = await tempFixture(t);
  const applications = join(root, "data home", "applications");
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
    const scriptPath = args.length ? `data home/${app.bundleId}/install.sh` : `${app.appName}/install.sh`;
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
    await writeFile(join(source, "install.sh"), renderLinuxInstallScript(template, app));
  }

  installScript(main);
  const mainDesktop = join(applications, main.desktopFileName);
  const mainEntry = await readFile(mainDesktop, "utf8");
  const mainAssociations = await readFile(associations, "utf8");
  const mainMimeCommand = `default ${main.desktopFileName} x-scheme-handler/hikoo\n`;
  assert.match(mainEntry, /^MimeType=x-scheme-handler\/hikoo;$/m);
  assert.ok(mainAssociations.includes(`x-scheme-handler/hikoo=${main.desktopFileName};`));

  installScript(gate);
  const gateDir = join(root, "data home", gate.bundleId);
  const gateDesktop = join(applications, gate.desktopFileName);
  const gateEntry = await readFile(gateDesktop, "utf8");
  assert.ok(existsSync(join(gateDir, "app", "Gate of AI")));
  assert.match(gateEntry, /^Name=Gate of AI$/m);
  assert.match(gateEntry, /^Exec=\/usr\/bin\/env "[^\n]+\/com\.hikoohq\.gate-of-ai\/app\/Gate of AI"$/m);
  assert.doesNotMatch(gateEntry, /^MimeType=/m);
  assert.equal(await readFile(associations, "utf8"), mainAssociations);
  assert.equal(await readFile(calls, "utf8"), mainMimeCommand);

  installScript(gate, "--uninstall");
  assert.equal(existsSync(gateDir), false);
  assert.equal(existsSync(gateDesktop), false);
  assert.ok(existsSync(join(root, "data home", main.bundleId, "app", "Hikoo")));
  assert.equal(await readFile(mainDesktop, "utf8"), mainEntry);
  assert.equal(await readFile(associations, "utf8"), mainAssociations);
  assert.equal(await readFile(calls, "utf8"), mainMimeCommand);

  installScript(main, "--uninstall");
  assert.equal(existsSync(join(root, "data home", main.bundleId)), false);
  assert.equal(existsSync(mainDesktop), false);
  assert.doesNotMatch(await readFile(associations, "utf8"), /x-scheme-handler\/hikoo/);
});

function assertDisjoint(ownedPaths, paths) {
  for (const path of ownedPaths) {
    assert.ok(!paths.has(path), `Overlapping .deb payload path: ${path}`);
    paths.add(path);
  }
}

test("Debian package metadata and payload paths are unique across the six applications", async (t) => {
  const root = await tempFixture(t);
  const paths = new Set();
  const archivePaths = new Set();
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
    const optName = main ? "Hikoo" : packageName;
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
    assert.equal(/^MimeType=(.+)$/m.exec(desktop)?.[1], main ? "x-scheme-handler/hikoo;" : undefined);
    const postinst = await readFile(join(debRoot, "DEBIAN", "postinst"), "utf8");
    assert.ok(postinst.includes(`chmod 4755 "/opt/${optName}/chrome-sandbox"`));
    const files = (await readdir(debRoot, { recursive: true, withFileTypes: true }))
      .filter((entry) => !entry.isDirectory())
      .map((entry) => relative(debRoot, join(entry.parentPath, entry.name)).split(sep).join("/"))
      .filter((file) => !file.startsWith("DEBIAN/"));
    assert.ok(files.includes(`opt/${optName}/${app.name}`));
    const optRoots = (await readdir(join(debRoot, "opt"))).map((dir) => `opt/${dir}`);
    assertDisjoint([...optRoots, ...files], paths);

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
