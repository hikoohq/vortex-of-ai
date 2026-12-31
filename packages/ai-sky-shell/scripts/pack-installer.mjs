import { spawnSync } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { findReleaseApp, resolveDesktopIconPath } from "../../../scripts/release/release-catalog.mjs";

const MAIN_APP = "Hikoo";
const MAIN_BUNDLE_ID = "com.hikoohq.desktop";
const MAIN_DEB_PACKAGE = "hikoo-desktop";
const FAMILY_DIR = "Hikoo";
const LINUX_FAMILY_DIR = "hikoo";
const pkgRoot = fileURLToPath(new URL("../", import.meta.url));
const desktopDir = join(pkgRoot, "desktop");
const scripts = fileURLToPath(new URL("./installers/", import.meta.url));

export function deriveLinuxSlug(bundleId, isMainApp) {
  if (typeof bundleId !== "string" || !/^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/.test(bundleId)) {
    throw Error("Expected a valid --bundle-id.");
  }
  if (isMainApp) return LINUX_FAMILY_DIR;

  const prefix = "com.hikoohq.";
  const slug = bundleId.startsWith(prefix)
    ? bundleId.slice(prefix.length)
    : bundleId.replaceAll(".", "-");
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(slug) || slug === LINUX_FAMILY_DIR || slug === "." || slug === "..") {
    throw Error(`Invalid or reserved Linux install slug: ${slug}.`);
  }
  return slug;
}

export function toDebianVersion(version) {
  const clean = String(version ?? "").trim().replace(/^v/, "");
  const plus = clean.indexOf("+");
  const core = plus === -1 ? clean : clean.slice(0, plus);
  const build = plus === -1 ? "" : `+${clean.slice(plus + 1).replaceAll("-", ".")}`;
  const dash = core.indexOf("-");
  if (dash === -1) return `${core}${build}`;
  const base = core.slice(0, dash);
  const prerelease = core.slice(dash + 1).replaceAll("-", ".");
  return `${base}~${prerelease}${build}`;
}

export function resolveInstallerIconPath(meta, explicitIcon) {
  if (explicitIcon) {
    const resolved = resolve(explicitIcon);
    if (!existsSync(resolved)) throw Error(`Installer icon file not found: ${resolved}`);
    return resolved;
  }
  const app = meta.isMainApp
    ? findReleaseApp({ appCode: "desktop-main" })
    : findReleaseApp({ bundleId: meta.bundleId, name: meta.appName });
  if (!app) return undefined;
  const candidate = resolveDesktopIconPath(desktopDir, app, meta.platform);
  return existsSync(candidate) ? candidate : undefined;
}

export function deriveDebPackageName(bundleId, isMainApp) {
  if (typeof bundleId !== "string" || !/^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/.test(bundleId)) {
    throw Error("Expected a valid --bundle-id.");
  }
  if (isMainApp) return MAIN_DEB_PACKAGE;

  const prefix = "com.hikoohq.";
  const name = bundleId.startsWith(prefix)
    ? `hikoo-${bundleId.slice(prefix.length)}`
    : bundleId.replaceAll(".", "-");
  if (!/^[a-z0-9][a-z0-9.+-]+$/.test(name) || name === MAIN_DEB_PACKAGE) {
    throw Error(`Invalid or reserved Debian package name: ${name}.`);
  }
  return name;
}

export function resolveInstallerMetadata({ inputDir, appName, bundleId, standalonePlugin, platform, arch }) {
  const target = /^(.+)-(win32|linux)-(x64|arm64)$/.exec(basename(inputDir));
  if (!target) throw Error("Expected a desktop build directory named <Name>-<win32|linux>-<x64|arm64>.");
  const [, inputName, inputPlatform, inputArch] = target;
  if (appName !== undefined && appName !== inputName) {
    throw Error("--app-name must match the application name in --input.");
  }
  appName = inputName;
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(appName)) {
    throw Error("Invalid application name. Use 1–64 ASCII letters, digits, spaces, periods, underscores, or hyphens, starting with a letter or digit.");
  }
  if ((platform !== undefined && platform !== inputPlatform) || (arch !== undefined && arch !== inputArch)) {
    throw Error("Installer target must match the platform and architecture in --input.");
  }

  const standalone = standalonePlugin !== undefined || appName !== MAIN_APP;
  if (standalone && (bundleId === undefined || bundleId === MAIN_BUNDLE_ID)) {
    throw Error(`Standalone apps require an explicit --bundle-id distinct from ${MAIN_BUNDLE_ID}.`);
  }
  if (bundleId === undefined) bundleId = MAIN_BUNDLE_ID;
  const isMainApp = !standalone && bundleId === MAIN_BUNDLE_ID;
  const debPackageName = deriveDebPackageName(bundleId, isMainApp);
  const linuxSlug = deriveLinuxSlug(bundleId, isMainApp);

  return {
    appName,
    bundleId,
    platform: inputPlatform,
    arch: inputArch,
    executable: inputPlatform === "win32" ? `${appName}.exe` : appName,
    isMainApp,
    registerProtocol: isMainApp,
    winInstallDirName: `${FAMILY_DIR}\\${appName}`,
    winUninstallKey: `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${bundleId}`,
    winShortcutName: `${FAMILY_DIR}\\${appName}.lnk`,
    desktopFileName: `${bundleId}.desktop`,
    debPackageName,
    linuxSlug,
    linuxOptDirName: `${LINUX_FAMILY_DIR}/${linuxSlug}`,
    linuxBinName: isMainApp ? "hikoo" : debPackageName,
    linuxIconName: bundleId,
  };
}

export function buildNsisArgs(stagedApp, stagedArtifact, scriptPath, meta, iconPath, version) {
  return [
    "-NOCD",
    `-DAPP_DIR=${stagedApp}`,
    `-DOUTPUT_FILE=${stagedArtifact}`,
    `-DAPP_NAME=${meta.appName}`,
    `-DAPP_EXE=${meta.executable}`,
    `-DBUNDLE_ID=${meta.bundleId}`,
    `-DINSTALL_DIR_NAME=${meta.winInstallDirName}`,
    ...(version ? [`-DAPP_VERSION=${version}`] : []),
    ...(iconPath ? [`-DAPP_ICON=${iconPath}`] : []),
    ...(meta.registerProtocol ? ["-DREGISTER_PROTOCOL=1"] : []),
    scriptPath,
  ];
}

export function renderLinuxInstallScript(template, meta) {
  const lines = template.split(/\r?\n/);
  const assignments = [
    ["app_name", MAIN_APP, meta.appName],
    ["app_exec", MAIN_APP, meta.executable],
    ["bundle_id", MAIN_BUNDLE_ID, meta.bundleId],
    ["app_slug", LINUX_FAMILY_DIR, meta.linuxSlug],
    ["register_protocol", "1", meta.registerProtocol ? "1" : "0"],
  ];
  for (const [key, defaultValue, value] of assignments) {
    const assignment = `${key}='${defaultValue}'`;
    const index = lines.indexOf(assignment);
    if (index === -1 || index !== lines.lastIndexOf(assignment)) {
      throw Error(`Expected exactly one ${key} assignment in the Linux installer template.`);
    }
    lines[index] = `${key}='${value}'`;
  }
  return lines.join("\n");
}

const signingEnvironment = /^(?:HIKOO_RELEASE_|HIKOO_PLATFORM_|HIKOO_(?:RELEASES_TOKEN|ORG_READ_TOKEN|INTERNAL_SECRET|WIN_SIGN_COMMAND)$|MACOS_|APPLE_|WIN_CSC_|CSC_|(?:GH|GITHUB)_TOKEN$)/i;

export function installerToolEnv(overrides = {}) {
  return Object.fromEntries(Object.entries({ ...process.env, ...overrides }).filter(([name]) => !signingEnvironment.test(name)));
}

function hasCommand(cmd) {
  const probe = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore", env: installerToolEnv() });
  return probe.status === 0;
}

function run(command, args, env = installerToolEnv()) {
  const result = spawnSync(command, args, { stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`${command} failed (${result.status ?? result.signal}).`);
}

async function signWindowsBinary(filePath, tempDir, { wantWinSign, timestampUrl }) {
  const customCmd = process.env.HIKOO_WIN_SIGN_COMMAND?.trim();
  const cscLink = process.env.WIN_CSC_LINK?.trim();
  const cscPass = process.env.WIN_CSC_KEY_PASSWORD ?? "";
  const cscSha1 = process.env.WIN_CSC_SHA1?.trim();
  const signtool = process.env.WIN_SIGNTOOL_PATH?.trim() || "signtool";
  if (!customCmd && !cscLink && !cscSha1) {
    if (wantWinSign) {
      throw Error(
        "Windows Authenticode signing requires HIKOO_WIN_SIGN_COMMAND, " +
        "WIN_CSC_LINK (+ WIN_CSC_KEY_PASSWORD), or WIN_CSC_SHA1.",
      );
    }
    return;
  }
  const pathLiteral = filePath.replace(/'/g, "''");
  const verifyAuthenticode = () => {
    run(signtool, ["verify", "/pa", "/v", filePath]);
    run("powershell", ["-NoProfile", "-NonInteractive", "-Command",
      `$status = (Get-AuthenticodeSignature -LiteralPath '${pathLiteral}' -ErrorAction Stop).Status; ` +
      `if ($status -ne 'Valid') { throw "Invalid Authenticode status: $status" }`]);
  };
  if (customCmd) {
    run(customCmd, [filePath], process.env);
    verifyAuthenticode();
    return;
  }
  let pfxPath;
  let cleanupPfx = false;
  try {
    const signArgs = ["sign", "/fd", "SHA256", "/tr", timestampUrl, "/td", "SHA256"];
    if (cscSha1) {
      signArgs.push("/sha1", cscSha1);
    } else if (existsSync(cscLink)) {
      pfxPath = cscLink;
      signArgs.push("/f", pfxPath);
      if (cscPass) signArgs.push("/p", cscPass);
    } else {
      pfxPath = join(tempDir, "codesign.pfx");
      await writeFile(pfxPath, Buffer.from(cscLink, "base64"), { mode: 0o600 });
      cleanupPfx = true;
      signArgs.push("/f", pfxPath);
      if (cscPass) signArgs.push("/p", cscPass);
    }
    signArgs.push(filePath);
    run(signtool, signArgs, process.env);
    verifyAuthenticode();
  } finally {
    if (cleanupPfx && pfxPath) await rm(pfxPath, { force: true });
  }
}

export async function stageLinuxDeb(appSource, debRoot, meta, version, iconPath) {
  const debArch = meta.arch === "arm64" ? "arm64" : "amd64";
  const appPath = `/opt/${meta.linuxOptDirName}`;
  const optDir = join(debRoot, "opt", ...meta.linuxOptDirName.split("/"));
  const binDir = join(debRoot, "usr", "bin");
  const appsDir = join(debRoot, "usr", "share", "applications");
  const controlDir = join(debRoot, "DEBIAN");
  const description = meta.isMainApp ? "Hikoo AI Desktop Workspace" : `${meta.appName} standalone app`;
  const resolvedIcon = resolveInstallerIconPath({ ...meta, platform: "linux" }, iconPath);
  await mkdir(optDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(appsDir, { recursive: true });
  await mkdir(controlDir, { recursive: true });
  await cp(appSource, optDir, { recursive: true, verbatimSymlinks: true });

  if (resolvedIcon) {
    const iconsDir = join(debRoot, "usr", "share", "icons", "hicolor", "512x512", "apps");
    await mkdir(iconsDir, { recursive: true });
    const iconDest = join(iconsDir, `${meta.linuxIconName}.png`);
    await copyFile(resolvedIcon, iconDest);
    await chmod(iconDest, 0o644);
  }

  const launcher = join(binDir, meta.linuxBinName);
  await writeFile(launcher, `#!/bin/sh\nexec "${appPath}/${meta.executable}" "$@"\n`, { mode: 0o755 });

  await writeFile(
    join(appsDir, meta.desktopFileName),
    [
      "[Desktop Entry]",
      "Type=Application",
      `Name=${meta.appName}`,
      `Comment=${description}`,
      `Exec=/usr/bin/${meta.linuxBinName}${meta.registerProtocol ? " %u" : ""}`,
      ...(resolvedIcon ? [`Icon=${meta.linuxIconName}`] : []),
      "Terminal=false",
      "Categories=Development;Utility;",
      ...(meta.registerProtocol ? ["MimeType=x-scheme-handler/hikoo;"] : []),
      "",
    ].join("\n"),
    { mode: 0o644 },
  );

  await writeFile(
    join(controlDir, "control"),
    [
      `Package: ${meta.debPackageName}`,
      `Version: ${toDebianVersion(version)}`,
      "Section: utils",
      "Priority: optional",
      `Architecture: ${debArch}`,
      "Maintainer: Hikoo Studio <releases@hikoohq.com>",
      "Depends: libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1, libsecret-1-0",
      `Description: ${description}`,
      meta.isMainApp
        ? " Unified cross-platform desktop workbench for AI secretaries, project groups, and Market of AI."
        : " Standalone application from the Hikoo desktop suite.",
      "",
    ].join("\n"),
    { mode: 0o644 },
  );

  await writeFile(
    join(controlDir, "postinst"),
    [
      "#!/bin/sh",
      "set -e",
      `if [ -f "${appPath}/chrome-sandbox" ]; then chown root:root "${appPath}/chrome-sandbox" && chmod 4755 "${appPath}/chrome-sandbox"; fi`,
      "if command -v update-desktop-database >/dev/null 2>&1; then update-desktop-database /usr/share/applications || true; fi",
      "if command -v gtk-update-icon-cache >/dev/null 2>&1; then gtk-update-icon-cache -f -t /usr/share/icons/hicolor >/dev/null 2>&1 || true; fi",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  await writeFile(
    join(controlDir, "postrm"),
    [
      "#!/bin/sh",
      "set -e",
      "if command -v update-desktop-database >/dev/null 2>&1; then update-desktop-database /usr/share/applications || true; fi",
      "if command -v gtk-update-icon-cache >/dev/null 2>&1; then gtk-update-icon-cache -f -t /usr/share/icons/hicolor >/dev/null 2>&1 || true; fi",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
}

export async function stageLinuxAppImage(appSource, appDir, meta, iconPath) {
  const libDir = join(appDir, "usr", "lib", meta.linuxBinName);
  await mkdir(libDir, { recursive: true });
  await cp(appSource, libDir, { recursive: true, verbatimSymlinks: true });

  await writeFile(
    join(appDir, "AppRun"),
    `#!/bin/sh\nHERE=$(dirname "$(readlink -f "$0")")\nexec "$HERE/usr/lib/${meta.linuxBinName}/${meta.executable}" "$@"\n`,
    { mode: 0o755 },
  );
  await writeFile(
    join(appDir, meta.desktopFileName),
    [
      "[Desktop Entry]",
      "Type=Application",
      `Name=${meta.appName}`,
      `Exec=AppRun${meta.registerProtocol ? " %u" : ""}`,
      `Icon=${meta.linuxBinName}`,
      "Terminal=false",
      "Categories=Development;Utility;",
      ...(meta.registerProtocol ? ["MimeType=x-scheme-handler/hikoo;"] : []),
      "",
    ].join("\n"),
    { mode: 0o644 },
  );
  const iconPng = resolveInstallerIconPath({ ...meta, platform: "linux" }, iconPath);
  if (iconPng) {
    await copyFile(iconPng, join(appDir, `${meta.linuxBinName}.png`));
  }
}

async function buildLinuxAppImage(appSource, outputFile, stage, meta, iconPath) {
  const appDir = join(stage, `${meta.appName}.AppDir`);
  await stageLinuxAppImage(appSource, appDir, meta, iconPath);
  const appImageArch = meta.arch === "arm64" ? "aarch64" : "x86_64";
  run("appimagetool", [appDir, outputFile], installerToolEnv({ ARCH: appImageArch }));
  await chmod(outputFile, 0o755);
}

async function main() {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      out: { type: "string" },
      formats: { type: "string" },
      version: { type: "string" },
      "app-name": { type: "string" },
      "bundle-id": { type: "string" },
      "standalone-plugin": { type: "string" },
      icon: { type: "string" },
      "win-sign": { type: "boolean", default: false },
      "require-signed": { type: "boolean", default: false },
      "timestamp-url": { type: "string" },
    },
  });
  if (!values.input) throw Error("Pass --input with the win32 or linux directory from pack:desktop.");
  const input = resolve(values.input);
  const meta = resolveInstallerMetadata({
    inputDir: input,
    appName: values["app-name"],
    bundleId: values["bundle-id"],
    standalonePlugin: values["standalone-plugin"],
  });
  const { executable, platform } = meta;
  if (!(await stat(join(input, executable))).isFile()) throw Error(`Missing ${executable} in ${input}.`);

  const defaultProduct = JSON.parse(await readFile(join(pkgRoot, "desktop", "package.json"), "utf8"));
  const version = (values.version?.trim() || defaultProduct.version || "0.1.0").replace(/^v/, "");
  const out = resolve(values.out ?? dirname(input));
  const stage = await mkdtemp(join(tmpdir(), "hikoo-installer-"));
  const signing = {
    timestampUrl: values["timestamp-url"]?.trim() || process.env.WIN_TIMESTAMP_URL?.trim() || "http://timestamp.digicert.com",
    wantWinSign: Boolean(values["win-sign"] || values["require-signed"]),
  };
  const requestedFormats = values.formats
    ? values.formats.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    : platform === "win32"
      ? ["exe"]
      : ["tar.gz", ...(hasCommand("dpkg-deb") ? ["deb"] : []), ...(hasCommand("appimagetool") ? ["appimage"] : [])];

  const produced = [];
  try {
    await mkdir(out, { recursive: true });
    if (platform === "win32") {
      const stagedApp = join(stage, "win-app");
      await cp(input, stagedApp, { recursive: true, verbatimSymlinks: true });
      await signWindowsBinary(join(stagedApp, executable), stage, signing);
      const ptyHelper = join(stagedApp, "resources", "app.asar.unpacked", "node_modules", "@hikoo-core",
        "ai-throne-runtime", "dist", "hikoo-pty-helper.exe");
      if (existsSync(ptyHelper)) await signWindowsBinary(ptyHelper, stage, signing);
      const artifact = `${basename(input)}-setup.exe`;
      const stagedArtifact = join(stage, artifact);
      const winIcon = resolveInstallerIconPath(meta, values.icon);
      const makensisBin =
        hasCommand("makensis")
          ? "makensis"
          : ["C:\\Program Files (x86)\\NSIS\\makensis.exe", "C:\\Program Files\\NSIS\\makensis.exe"].find((p) => existsSync(p)) ?? "makensis";
      run(makensisBin, buildNsisArgs(stagedApp, stagedArtifact, join(scripts, "hikoo.nsi"), meta, winIcon, version));
      await signWindowsBinary(stagedArtifact, stage, signing);
      const destination = join(out, artifact);
      await copyFile(stagedArtifact, destination, constants.COPYFILE_EXCL);
      produced.push(destination);
    } else {
      const linuxIcon = resolveInstallerIconPath(meta, values.icon);
      for (const fmt of requestedFormats) {
        let artifact;
        if (fmt === "tar.gz") {
          const tarStage = join(stage, "tar-stage");
          await mkdir(tarStage, { recursive: true });
          await cp(input, join(tarStage, "app"), { recursive: true, verbatimSymlinks: true });
          const template = await readFile(join(scripts, "install-linux.sh"), "utf8");
          await writeFile(join(tarStage, "install.sh"), renderLinuxInstallScript(template, meta), { mode: 0o755 });
          const tarMembers = ["install.sh", "app"];
          if (linuxIcon) {
            await copyFile(linuxIcon, join(tarStage, "icon.png"));
            tarMembers.push("icon.png");
          }
          artifact = `${basename(input)}-installer.tar.gz`;
          run("tar", ["--no-xattrs", "-czf", join(stage, artifact), "-C", tarStage, ...tarMembers],
            installerToolEnv({ COPYFILE_DISABLE: "1" }));
        } else if (fmt === "deb") {
          if (!hasCommand("dpkg-deb")) throw Error("Linux .deb packaging requires dpkg-deb.");
          artifact = `${basename(input)}.deb`;
          const debRoot = join(stage, "deb-root");
          await stageLinuxDeb(input, debRoot, meta, version, linuxIcon);
          run("dpkg-deb", ["--build", "--root-owner-group", debRoot, join(stage, artifact)]);
        } else if (fmt === "appimage") {
          if (!hasCommand("appimagetool")) throw Error("Linux AppImage packaging requires appimagetool.");
          artifact = `${basename(input)}.AppImage`;
          await buildLinuxAppImage(input, join(stage, artifact), stage, meta, linuxIcon);
        } else {
          throw Error(`Unsupported Linux installer format: ${fmt}`);
        }
        const destination = join(out, artifact);
        await copyFile(join(stage, artifact), destination, constants.COPYFILE_EXCL);
        produced.push(destination);
      }
    }
    console.log(produced.join("\n"));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
